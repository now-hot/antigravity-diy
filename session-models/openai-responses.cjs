'use strict';
const {createHash, randomUUID} = require('node:crypto');

function check(ok) {
    if (!ok) throw new Error('Unsupported or incomplete OpenAI Responses payload');
}
const nonblank = value=>typeof value==='string' && !!value.trim();
const streamLimit = 64 * 1024 * 1024; // Same byte ceiling as the gateway's JSON reader.

function content(parts) {
    if (typeof parts === 'string') return parts;
    check(Array.isArray(parts));
    return parts.map(part => {
        if (part.type === 'text' && typeof part.text === 'string') return {type:'input_text',text:part.text};
        if (part.type === 'image_url' && part.image_url?.url)
            return {type:'input_image',image_url:part.image_url.url,detail:part.image_url.detail || 'auto'};
        if (part.type === 'file' && part.file?.file_data)
            return {type:'input_file',file_data:part.file.file_data,filename:part.file.filename};
        check(false);
    });
}

// Stateless tool continuations need the original clock, deadline, phase and encrypted reasoning.
// Keep only response items, scoped by the exact input prefix, model and ordered call set.
const replay = new Map();
const budget = 8 * 1024 * 1024;
const ttl = 24 * 60 * 60 * 1000;
let bytes = 0;
function fingerprint(scope, model, input, calls, text, refusal) {
    const hash = createHash('sha256').update(JSON.stringify([scope,model,input,text,refusal]));
    for (const call of calls) hash.update(JSON.stringify([call.call_id,call.name,call.arguments]));
    return hash.digest('hex');
}
function remember(request, output, text, refusal) {
    if (!request?.reasoning?.experimental?.persistent) return;
    const calls = output.filter(item=>item.type==='function_call');
    if (!calls.length) return;
    const key = fingerprint(request.scopeKey||request.model,request.model,request.input,calls,text,refusal);
    const data = JSON.stringify(output);
    const size = Buffer.byteLength(data);
    if (size > budget) return;
    function drop(k) {
        const entry = replay.get(k);
        if (!entry) return;
        clearTimeout(entry.timer);
        bytes -= entry.size;
        replay.delete(k);
    }
    drop(key);
    while (bytes + size > budget || replay.size >= 128) drop(replay.keys().next().value);
    const timer = setTimeout(()=>drop(key),ttl).unref();
    replay.set(key,{data,size,timer,expires:Date.now()+ttl});
    bytes += size;
}

exports.request = function request(chat, effort, scope=chat.model) {
    const persistent = effort === 'persistent';
    check(!effort || persistent || ['none','minimal','low','medium','high','xhigh','max','ultra'].includes(effort));
    check(nonblank(chat.model) && Array.isArray(chat.messages) && chat.messages.length &&
        (chat.n ?? 1)===1 && !chat.stop && !chat.functions);
    check(chat.tools==null || Array.isArray(chat.tools));
    const input = [], pending = new Set();
    for (const m of chat.messages) {
        const role = m.role;
        if (role === 'tool') {
            check(pending.delete(m.tool_call_id));
            input.push({type:'function_call_output',call_id:m.tool_call_id,output:content(m.content)});
            continue;
        }
        check(!pending.size && ['system','developer','user','assistant'].includes(role) && !m.function_call && !m.audio);
        check(m.tool_calls==null || Array.isArray(m.tool_calls));
        const calls = (m.tool_calls || []).map(c=>{
            check(role==='assistant' && c?.type==='function' && nonblank(c.id) && !pending.has(c.id) &&
                nonblank(c.function?.name) && typeof c.function.arguments==='string');
            pending.add(c.id);
            return {type:'function_call',call_id:c.id,name:c.function.name,arguments:c.function.arguments};
        });
        let text=content(m.content ?? m.refusal ?? '');
        if (role==='assistant' && Array.isArray(text)) {
            check(text.every(x=>x.type==='input_text'));
            text=text.map(x=>x.text).join('');
        }
        if (persistent && calls.length) {
            const entry = replay.get(fingerprint(scope,chat.model,input,calls,m.content==null?'':text,m.refusal??''));
            if (entry && entry.expires>Date.now()) {
                input.push(...JSON.parse(entry.data));
                continue;
            }
        }
        if (text || !calls.length) input.push({role,content:text});
        input.push(...calls);
    }
    check(!pending.size);
    const tools = (chat.tools || []).map(t=>{
        check(t?.type==='function' && nonblank(t.function?.name));
        const {name,description,parameters,strict=false} = t.function;
        return {type:'function',name,description,parameters,strict};
    });
    const body = {model:chat.model,input,store:false,stream:!!chat.stream};
    if (persistent) {
        tools.push({type:'clock'});
        body.include = ['reasoning.encrypted_content'];
        body.reasoning = {experimental:{persistent:{deadline:'24h'}}};
    } else if(effort) body.reasoning = {effort};
    if (tools.length) body.tools = tools;
    if (!chat.tools?.length) {
        check(chat.tool_choice==null || ['none','auto'].includes(chat.tool_choice));
        if (tools.length && chat.tool_choice==='none') body.tool_choice='none';
    } else if (chat.tool_choice != null) {
        const c = chat.tool_choice;
        check(['auto','none','required'].includes(c) || (c.type==='function' &&
            tools.some(t=>t.type==='function' && t.name===c.function?.name)));
        body.tool_choice = typeof c==='string' ? c : {type:'function',name:c.function.name};
    }
    if (chat.tools?.length && chat.parallel_tool_calls != null) {
        check(typeof chat.parallel_tool_calls==='boolean');
        body.parallel_tool_calls = chat.parallel_tool_calls;
    }
    const max = chat.max_completion_tokens ?? chat.max_tokens;
    if (max != null) {
        check(Number.isSafeInteger(max) && max>0);
        body.max_output_tokens = max;
    }
    const fmt = chat.response_format;
    if (fmt) {
        check(['json_schema','json_object','text'].includes(fmt.type));
        body.text = {format:fmt.type==='json_schema' ? {...fmt.json_schema,type:fmt.type} : {type:fmt.type}};
    }
    Object.defineProperty(body,'scopeKey',{value:scope});
    return body;
};

function usage(u) {
    if (!u) return undefined;
    return {prompt_tokens:u.input_tokens,completion_tokens:u.output_tokens,total_tokens:u.total_tokens,
        prompt_tokens_details:u.input_tokens_details,completion_tokens_details:u.output_tokens_details};
}
function finish(body,model,request,streamText='',streamRefusal='') {
    const short = body.status==='incomplete' && body.incomplete_details?.reason==='max_output_tokens';
    check(!body.error && (!body.status || body.status==='completed' || short) && Array.isArray(body.output));
    let text = '', refusal = '';
    const calls = [], ids = new Set();
    for (const item of body.output) {
        if (item.type==='message') {
            check(Array.isArray(item.content) && (short || !item.status || item.status==='completed'));
            for (const p of item.content) {
                if (p.type==='output_text') {
                    check(typeof p.text==='string');
                    text += p.text;
                }
                if (p.type==='refusal') {
                    check(typeof p.refusal==='string');
                    refusal += p.refusal;
                }
            }
        } else if (item.type==='function_call' && !short) {
            check(nonblank(item.call_id) && !ids.has(item.call_id) && nonblank(item.name) &&
                typeof item.arguments==='string' && (!item.status || item.status==='completed'));
            if (request) {
                check(request.tools?.some(t=>t.type==='function' && t.name===item.name) &&
                    request.tool_choice!=='none' && (!request.tool_choice?.name || request.tool_choice.name===item.name) &&
                    (!calls.length || request.parallel_tool_calls!==false));
            }
            let args;
            try { args=JSON.parse(item.arguments); } catch { check(false); }
            check(args && typeof args==='object' && !Array.isArray(args));
            ids.add(item.call_id);
            calls.push({id:item.call_id,type:'function',function:{name:item.name,arguments:item.arguments}});
        }
    }
    check(text || refusal || calls.length || short);
    // Already streamed bytes cannot be replaced. Do not cache or release tools on divergence.
    check(text.startsWith(streamText) && refusal.startsWith(streamRefusal));
    if (calls.length) remember(request,body.output,text,refusal);
    const message = {role:'assistant',content:text || null};
    if (refusal) message.refusal = refusal;
    if (calls.length) message.tool_calls = calls;
    return {id:body.id || 'chatcmpl-'+randomUUID(),object:'chat.completion',model,
        created:body.created_at || Math.floor(Date.now()/1000),usage:usage(body.usage),
        choices:[{index:0,message,finish_reason:short?'length':calls.length?'tool_calls':'stop'}]};
}
exports.completion = finish;

exports.stream = async function* stream(events, model, request) {
    const meta = {id:'chatcmpl-'+randomUUID(),object:'chat.completion.chunk',created:Math.floor(Date.now()/1000),model};
    const chunk = (delta,finish_reason=null)=>({...meta,choices:[{index:0,delta,finish_reason}]});
    const done = [];
    let text = '', refusal = '', started = false, buffered = 0;
    for await (const e of events) {
        check(e?.type && !e.error && !['response.failed','error','response.cancelled'].includes(e.type));
        if (!started) {
            started = true;
            if (e.response?.id) meta.id=e.response.id;
            yield chunk({role:'assistant',content:''});
        }
        if (e.type==='response.output_text.delta' || e.type==='response.refusal.delta') {
            check(typeof e.delta==='string');
            buffered += Buffer.byteLength(e.delta);
            check(buffered<=streamLimit);
        }
        if (e.type==='response.output_text.delta') {
            text += e.delta;
            yield chunk({content:e.delta});
        } else if (e.type==='response.refusal.delta') {
            refusal += e.delta;
            yield chunk({refusal:e.delta});
        } else if (e.type==='response.output_item.done') {
            check(e.item?.type);
            buffered += Buffer.byteLength(JSON.stringify(e.item));
            check(buffered<=streamLimit);
            done.push(e.item);
        } else if (e.type==='response.completed' || e.type==='response.incomplete') {
            const body = e.response;
            check(body && (e.type==='response.completed' ? !body.status || body.status==='completed' : body.status==='incomplete'));
            const result = finish({...body,output:body.output?.length ? body.output : done},model,request,text,refusal);
            const {message,finish_reason} = result.choices[0];
            if (message.content?.length > text.length) yield chunk({content:message.content.slice(text.length)});
            if (message.refusal?.length > refusal.length) yield chunk({refusal:message.refusal.slice(refusal.length)});
            // Emit tool calls only once the upstream confirms the complete argument set.
            if (message.tool_calls) yield chunk({tool_calls:message.tool_calls.map((call,index)=>({index,...call}))});
            yield chunk({},finish_reason);
            if (result.usage) yield {...meta,choices:[],usage:result.usage};
            return;
        }
    }
    check(false);
};
