'use strict';
// Pure protocol conversion. The caller owns the connection, authentication and SSE framing.
const {createHash, randomUUID} = require('node:crypto');
const object = x => !!x && typeof x === 'object' && !Array.isArray(x);
const string = x => typeof x === 'string' && x.length > 0;
const hidden = b => b.type === 'thinking' || b.type === 'redacted_thinking';
const now = () => Math.floor(Date.now() / 1000);
function check(ok) { if (!ok) throw new Error('Claude Messages 不支持此请求或返回了不完整的数据。'); }
function argumentsOf(s) {
    let parsed;
    try { parsed = JSON.parse(s); } catch { check(false); }
    check(object(parsed));
    return parsed;
}

// Tool continuations require verbatim signed blocks. Bind them to the public conversation
// and tool ids. Never expose them in a Chat completion, on disk, or in diagnostics.
const turns = new Map();
function turnKey(model, messages, blocks) {
    const hash = createHash('sha256').update(JSON.stringify(model));
    for (const m of messages) hash.update(JSON.stringify([m.role, m.content.filter(b=>!hidden(b))]));
    hash.update(JSON.stringify([blocks.filter(b=>b.type==='text').map(b=>b.text).join(''),
        blocks.filter(b=>b.type==='tool_use').map(b=>[b.id,b.name,b.input])],
        (_,v)=>object(v) ? Object.fromEntries(Object.keys(v).sort().map(k=>[k,v[k]])) : v));
    return hash.digest('hex');
}
function remember(model, req, blocks) {
    if (!req?.scopeKey || req.model!==model || !blocks.some(hidden) || !blocks.some(b=>b.type==='tool_use')) return;
    const key = turnKey(req.scopeKey, req.messages, blocks);
    const raw = JSON.stringify(blocks);
    check(raw.length <= 1024 * 1024);
    const evict = turns.has(key) ? key : turns.size >= 32 && turns.keys().next().value;
    if (evict) { clearTimeout(turns.get(evict).timer); turns.delete(evict); }
    const timer = setTimeout(()=>turns.delete(key), 15 * 60 * 1000).unref();
    turns.set(key, {raw,timer});
}

function content(value, images) {
    if (value == null || value === '') return [];
    if (typeof value === 'string') return [{type:'text', text:value}];
    check(Array.isArray(value));
    return value.map(part=>{
        if (part.type === 'text' && typeof part.text === 'string') return {type:'text',text:part.text};
        check(images && part.type === 'image_url' && string(part.image_url?.url));
        const url = part.image_url.url;
        const data = /^data:(image\/(?:jpeg|png|gif|webp));base64,([A-Za-z0-9+/]+=*)$/i.exec(url);
        if (data) return {type:'image',source:{type:'base64',media_type:data[1].toLowerCase(),data:data[2]}};
        check(/^https:\/\/[^@\s/?#]+(?:[/?#]|$)/i.test(url));
        return {type:'image',source:{type:'url',url}};
    });
}
function messagesOf(chat,scope) {
    const system = [], messages = [], pending = new Set();
    for (const m of chat.messages) {
        check(object(m) && !m.function_call && (m.tool_calls==null ||
            Array.isArray(m.tool_calls) && (!m.tool_calls.length || m.role==='assistant')));
        if (m.role === 'system' || m.role === 'developer') {
            check(!messages.length);
            system.push(...content(m.content,false));
            continue;
        }
        if (m.role === 'tool') {
            check(pending.delete(m.tool_call_id));
            const result = {type:'tool_result',tool_use_id:m.tool_call_id,content:content(m.content,true)};
            if (messages.at(-1)?.role === 'user') messages.at(-1).content.push(result);
            else messages.push({role:'user',content:[result]});
            continue;
        }
        check(!pending.size && ['user','assistant'].includes(m.role));
        let blocks = content(m.content, m.role === 'user');
        if (m.tool_calls?.length) {
            for (const call of m.tool_calls) {
                check(call.type==='function' && string(call.id) && !pending.has(call.id) && string(call.function?.name));
                pending.add(call.id);
                blocks.push({type:'tool_use',id:call.id,name:call.function.name,input:argumentsOf(call.function.arguments)});
            }
            const saved = turns.get(turnKey(scope, messages, blocks));
            if (saved) blocks = JSON.parse(saved.raw);
        }
        check(blocks.length);
        messages.push({role:m.role,content:blocks});
    }
    check(messages.at(-1)?.role==='user' && !pending.size);
    return system.length ? {system,messages} : {messages};
}

const fields = new Set(['model','messages','stream','stream_options','tools','tool_choice','parallel_tool_calls',
    'max_tokens','max_completion_tokens','reasoning_effort','n','stop','response_format','temperature','top_p']);
exports.request = function request(chat, effort, scope=chat.model) {
    check(object(chat) && string(chat.model) && Array.isArray(chat.messages));
    check(chat.tools==null || Array.isArray(chat.tools));
    check(chat.stream_options==null || Object.keys(chat.stream_options).every(k=>k==='include_usage'));
    check(Object.keys(chat).every(k=>fields.has(k)) && (chat.n??1)===1 && (chat.response_format?.type??'text')==='text');
    check(!effort || ['low','medium','high','xhigh','max'].includes(effort));
    const v45 = /(?:opus|sonnet|haiku)[-.]4[-.]5\b/i.test(chat.model);
    if (effort) {
        check(!/(?:opus|sonnet|haiku)[-.]4(?:[-.]1)?(?:$|[-.]20\d{6}$)/i.test(chat.model));
        check(!(/(?:sonnet|haiku)[-.]4[-.]5\b/i.test(chat.model) || v45 && ['xhigh','max'].includes(effort)));
        check(!(effort==='xhigh' && /(?:opus|sonnet)[-.]4[-.]6\b/i.test(chat.model)));
    }
    const max = chat.max_completion_tokens ?? chat.max_tokens ?? 8192;
    check(Number.isSafeInteger(max) && max>0);
    const instructions = chat.messages.filter(m=>m?.role==='system' || m?.role==='developer');
    const scopeKey = createHash('sha256').update(JSON.stringify([
        scope,chat.model,effort||'',chat.tools,instructions
    ])).digest('hex');
    const body = {model:chat.model, ...messagesOf(chat,scopeKey), max_tokens:max, stream:!!chat.stream,
        ...(effort && {output_config:{effort}})};
    Object.defineProperty(body,'scopeKey',{value:scopeKey});
    if (effort && !v45) body.thinking = {type:'adaptive',display:'omitted'};
    if (chat.stop != null) {
        const stop = Array.isArray(chat.stop) ? chat.stop : [chat.stop];
        check(stop.every(string));
        if (stop.length) body.stop_sequences = stop;
    }
    for (const k of ['temperature','top_p']) if (chat[k] != null) body[k] = chat[k];
    if (chat.tools?.length) {
        check(Array.isArray(chat.tools));
        body.tools = chat.tools.map(({type, 'function':fn})=>{
            check(type==='function' && string(fn?.name) && (fn.parameters==null || object(fn.parameters)));
            const tool = {name:fn.name,input_schema:fn.parameters??{type:'object',properties:{}}};
            if (fn.description != null) tool.description = fn.description;
            if (fn.strict != null) tool.strict = fn.strict;
            return tool;
        });
        const choice = chat.tool_choice ?? 'auto';
        if (choice==='required') body.tool_choice = {type:'any'};
        else if (choice?.type==='function' && string(choice.function?.name))
            body.tool_choice = {type:'tool',name:choice.function.name};
        else {
            check(choice==='auto'||choice==='none');
            body.tool_choice = {type:choice};
        }
        if (chat.parallel_tool_calls===false && choice!=='none') body.tool_choice.disable_parallel_tool_use = true;
    } else check(chat.tool_choice == null || ['none','auto'].includes(chat.tool_choice));
    return body;
};

function usage(u) {
    if (!u) return undefined;
    const prompt = (u.input_tokens||0)+(u.cache_creation_input_tokens||0)+(u.cache_read_input_tokens||0);
    const output = u.output_tokens || 0;
    return {prompt_tokens:prompt,completion_tokens:output,total_tokens:prompt+output};
}
function finish(reason, hasCalls) {
    if (reason==='max_tokens'||reason==='model_context_window_exceeded') return 'length';
    if (reason==='refusal') return 'content_filter';
    if (reason==='tool_use' && hasCalls) return 'tool_calls';
    check(!hasCalls && (reason==='stop_sequence' || reason==='end_turn'));
    return 'stop';
}
function toolCall(b,seen) {
    check(string(b.id) && !seen.has(b.id) && string(b.name) && object(b.input));
    seen.add(b.id);
    return {id:b.id,type:'function',function:{name:b.name,arguments:JSON.stringify(b.input)}};
}
exports.completion = function completion(body,model,req) {
    check(Array.isArray(body?.content));
    const tools=[], text=[], seen=new Set();
    for (const b of body.content) {
        if (b.type==='text' && typeof b.text==='string') text.push(b.text);
        else if (b.type==='tool_use') tools.push(toolCall(b,seen));
        else check(hidden(b));
    }
    const reason = finish(body.stop_reason,tools.length);
    const message = {role:'assistant', content:text.join('') || null};
    if (reason==='tool_calls') {
        remember(model,req,body.content);
        message.tool_calls = tools;
    }
    return {id:body.id||randomUUID(),object:'chat.completion',created:now(),model,
        choices:[{index:0,message,finish_reason:reason}],usage:usage(body.usage)};
};

exports.stream = async function* stream(events,model,req) {
    const blocks = [], created = now();
    let id, active, partial, reason, used={}, tools=0;
    const chunk = (delta,finish_reason=null)=>({id,object:'chat.completion.chunk',created,model,
        choices:[{index:0,delta,finish_reason}]});
    for await (const event of events) {
        if (event.type==='ping') continue;
        if (event.type==='message_start') {
            check(!id && object(event.message));
            id = event.message.id || randomUUID();
            used = {...event.message.usage};
            yield chunk({role:'assistant',content:''});
            continue;
        }
        check(id);
        switch (event.type) {
            case 'content_block_start':
                check(!reason && !active && event.index===blocks.length);
                active = {...event.content_block};
                partial = '';
                check(hidden(active) || active.type==='text' || active.type==='tool_use');
                if (active.type==='text' && string(active.text)) yield chunk({content:active.text});
                break;
            case 'content_block_delta': {
                check(active && event.index===blocks.length);
                const d = event.delta;
                if (active.type==='text' && d.type==='text_delta' && typeof d.text==='string') {
                    active.text = (active.text||'') + d.text;
                    if (d.text) yield chunk({content:d.text});
                } else if (active.type==='tool_use' && d.type==='input_json_delta') {
                    check(typeof d.partial_json==='string');
                    partial += d.partial_json;
                } else if (active.type==='thinking' && d.type==='thinking_delta') {
                    active.thinking = (active.thinking||'') + d.thinking;
                } else if (active.type==='thinking' && d.type==='signature_delta') {
                    active.signature = (active.signature||'') + d.signature;
                } else check(false);
                break;
            }
            case 'content_block_stop':
                check(active && event.index===blocks.length);
                if (active.type==='tool_use') {
                    if (partial) active.input = argumentsOf(partial);
                    tools++;
                }
                blocks.push(active);
                active = null;
                break;
            case 'message_delta':
                check(!active);
                reason = event.delta?.stop_reason || reason;
                Object.assign(used,event.usage);
                break;
            case 'message_stop': {
                check(!active);
                const end = finish(reason, tools);
                if (end==='tool_calls') {
                    const seen = new Set();
                    const calls = blocks.filter(b=>b.type==='tool_use').map((b,index)=>({index,...toolCall(b,seen)}));
                    remember(model,req,blocks);
                    yield chunk({tool_calls:calls});
                }
                yield {...chunk({},end),usage:usage(used)};
                return;
            }
            default: check(false);
        }
    }
    check(false); // A dropped connection must not look like a successful stop.
};
