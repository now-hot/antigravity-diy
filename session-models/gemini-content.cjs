'use strict';
// The gateway owns the Gemini model URL, authentication and SSE framing.
const {createHash, randomUUID} = require('node:crypto');
const object = x => !!x && typeof x === 'object' && !Array.isArray(x);
const string = x => typeof x === 'string' && x.length > 0;
function check(ok) {
    if (!ok) throw new Error('Gemini GenerateContent 不支持此请求或返回了不完整的数据。');
}
function parse(value) {
    try { return JSON.parse(value); } catch { return undefined; }
}

// The alias and digest are local only. Replay signed parts verbatim only for the
// same upstream, public conversation prefix, visible answer and ordered calls.
const requests = new WeakMap(), turns = new Map();
const lifetime = 15 * 60 * 1000;
function turnKey(hash, text, calls) {
    const key = [text,calls.map(c=>[c.id,c.function.name,parse(c.function.arguments)])];
    return hash.copy().update(JSON.stringify(key, (_,v)=>object(v)
        ? Object.fromEntries(Object.keys(v).sort().map(k=>[k,v[k]])) : v)).digest('hex');
}
function remember(req, state) {
    const context = requests.get(req);
    if (!context || context.model!==state.model ||
        !state.parts.some(p=>p.thoughtSignature || p.functionCall && !p.functionCall.id)) return;
    const key = turnKey(context.hash, state.text, state.calls);
    const raw = JSON.stringify(state.parts);
    check(Buffer.byteLength(raw) <= 1024 * 1024);
    const evict = turns.has(key) ? key : turns.size >= 32 && turns.keys().next().value;
    if (evict) { clearTimeout(turns.get(evict).timer); turns.delete(evict); }
    const timer = setTimeout(()=>turns.delete(key),lifetime).unref();
    turns.set(key, {raw,timer,expires:Date.now()+lifetime});
}

function content(value, images) {
    if (value == null || value === '') return [];
    if (typeof value === 'string') return [{text:value}];
    check(Array.isArray(value));
    return value.map(p=>{
        if (p.type==='text' && typeof p.text==='string') return {text:p.text};
        check(images && p.type==='image_url' && string(p.image_url?.url));
        const url = p.image_url.url;
        const data = /^data:(image\/(?:jpeg|png|gif|webp|heic|heif));base64,([A-Za-z0-9+/]+={0,2})$/i.exec(url);
        if (data) return {inlineData:{mimeType:data[1].toLowerCase(),data:data[2]}};
        check(/^https:\/\/[^@\s/?#]+(?:[/?#]|$)/i.test(url) && URL.canParse(url));
        const fileData = {fileUri:url};
        const ext = /\.(jpe?g|png|gif|webp|heic|heif)$/i.exec(new URL(url).pathname)?.[1].toLowerCase();
        if (ext) fileData.mimeType = 'image/'+(ext==='jpg'?'jpeg':ext);
        return {fileData};
    });
}

function messagesOf(chat, alias) {
    const system = [], contents = [], pending = new Map();
    const hash = createHash('sha256').update(JSON.stringify([alias,chat.model,chat.tools]));
    for (const m of chat.messages) {
        check(object(m) && !m.function_call && !m.audio);
        if (m.role==='system' || m.role==='developer') {
            check(!contents.length && !m.tool_calls);
            const parts = content(m.content,false);
            system.push(...parts);
            hash.update(JSON.stringify([m.role,parts]));
            continue;
        }
        if (m.role==='tool') {
            const item = pending.get(m.tool_call_id);
            check(item && !item.result && !m.tool_calls);
            const parts = content(m.content,true);
            const text = parts.map(p=>p.text||'').join('');
            const data = parse(text);
            const result = {name:item.call.name,response:object(data)?data:{output:text}};
            if (item.call.id) result.id = item.call.id;
            const files = parts.filter(p=>p.inlineData || p.fileData);
            // Only Gemini 3+ accepts images nested inside a function response.
            if (files.length && /gemini-2[.-]/i.test(chat.model)) item.files = files;
            else if (files.length) result.parts = files;
            item.result = {functionResponse:result};
            // Gemini matches parallel responses in declaration order, even for repeated names.
            const ordered = Array.from(pending.values(),i=>i.result);
            if (ordered.every(Boolean)) {
                for (const entry of pending.values()) if (entry.files) ordered.push(...entry.files);
                contents.push({role:'user',parts:ordered});
                hash.update(JSON.stringify(contents.at(-1)));
                pending.clear();
            }
            continue;
        }
        check(!pending.size && (m.role==='user' || m.role==='assistant'));
        const assistant = m.role==='assistant';
        let parts = content(m.content,!assistant);
        const calls = m.tool_calls ?? [];
        check(Array.isArray(calls) && (assistant || !calls.length));
        for (const call of calls) {
            check(call.type==='function' && string(call.id) && !pending.has(call.id) &&
                string(call.function?.name) && string(call.function.arguments));
            const args = parse(call.function.arguments);
            check(object(args));
            pending.set(call.id,{});
            parts.push({functionCall:{name:call.function.name,args,id:call.id}});
        }
        check(parts.length);
        if (assistant) {
            const key = turnKey(hash,parts.map(p=>p.text||'').join(''),calls);
            const saved = turns.get(key);
            if (saved && Date.now()<saved.expires) parts = JSON.parse(saved.raw);
            const native = parts.filter(p=>p.functionCall);
            calls.forEach((c,i)=>pending.get(c.id).call=native[i].functionCall);
            hash.update(key);
        } else hash.update(JSON.stringify(['user',parts]));
        contents.push({role:assistant?'model':'user',parts});
    }
    check(contents.at(-1)?.role==='user' && !pending.size);
    const body = {contents};
    if (system.length) body.systemInstruction = {parts:system};
    requests.set(body,{hash,model:chat.model,parallel:chat.parallel_tool_calls!==false});
    return body;
}

const fields = new Set(['model','messages','stream','stream_options','tools','tool_choice','parallel_tool_calls',
    'max_tokens','max_completion_tokens','reasoning_effort','v2ThinkingBudget','n','stop','response_format',
    'temperature','top_p','frequency_penalty','presence_penalty','seed']);
exports.request = function request(chat, effort='', alias='') {
    check(object(chat) && string(chat.model) && Array.isArray(chat.messages));
    check(Object.keys(chat).every(k=>fields.has(k)) && (chat.n??1)===1);
    check(chat.stream_options==null || Object.keys(chat.stream_options).every(k=>k==='include_usage'));
    check(chat.tools==null || Array.isArray(chat.tools));
    check(['','low','medium','high'].includes(effort));
    const body = messagesOf(chat,alias), config = {};
    const max = chat.max_completion_tokens ?? chat.max_tokens;
    if (max != null) {
        check(Number.isSafeInteger(max) && max>0);
        config.maxOutputTokens = max;
    }
    for (const [key,field] of Object.entries({temperature:'temperature',top_p:'topP',seed:'seed',
        frequency_penalty:'frequencyPenalty',presence_penalty:'presencePenalty'})) {
        if (chat[key] != null) { check(Number.isFinite(chat[key])); config[field] = chat[key]; }
    }
    if (chat.stop != null) {
        const stop = Array.isArray(chat.stop)?chat.stop:[chat.stop];
        check(stop.length<=5 && stop.every(string));
        if (stop.length) config.stopSequences = stop;
    }
    const format = chat.response_format?.type ?? 'text';
    if (format!=='text') {
        check(format==='json_object' || format==='json_schema');
        config.responseMimeType = 'application/json';
        if (format==='json_schema') {
            check(object(chat.response_format.json_schema?.schema));
            config.responseJsonSchema = chat.response_format.json_schema.schema;
        }
    }
    if (effort) {
        config.thinkingConfig = /gemini-2\.5(?:-|$)/i.test(chat.model)
            ? {thinkingBudget:{low:1024,medium:8192,high:24576}[effort]}
            : {thinkingLevel:effort.toUpperCase()};
    } else if (chat.v2ThinkingBudget != null) {
        check(Number.isSafeInteger(chat.v2ThinkingBudget) && chat.v2ThinkingBudget>=-1);
        config.thinkingConfig = {thinkingBudget:chat.v2ThinkingBudget};
    }
    if (Object.keys(config).length) body.generationConfig = config;
    if (chat.tools?.length) {
        const names = new Set();
        const functionDeclarations = chat.tools.map(({type,'function':fn})=>{
            check(type==='function' && string(fn?.name) && !names.has(fn.name));
            names.add(fn.name);
            const declaration = {name:fn.name};
            if (fn.description!=null) declaration.description = fn.description;
            if (fn.parameters!=null) {
                check(object(fn.parameters));
                declaration.parametersJsonSchema = fn.parameters;
            }
            return declaration;
        });
        body.tools = [{functionDeclarations}];
        const choice = chat.tool_choice ?? 'auto';
        let functionCallingConfig;
        if (choice?.type==='function' && names.has(choice.function?.name)) {
            functionCallingConfig = {mode:'ANY',allowedFunctionNames:[choice.function.name]};
        } else {
            check(['required','none','auto'].includes(choice));
            functionCallingConfig = {mode:choice==='required'?'ANY':choice.toUpperCase()};
        }
        body.toolConfig = {functionCallingConfig};
    } else check(chat.tool_choice==null || ['auto','none'].includes(chat.tool_choice));
    return body;
};

function usage(u) {
    if (!u) return undefined;
    const prompt = (u.promptTokenCount||0)+(u.toolUsePromptTokenCount||0);
    const output = (u.candidatesTokenCount||0)+(u.thoughtsTokenCount||0);
    const result = {prompt_tokens:prompt,completion_tokens:output,total_tokens:u.totalTokenCount??prompt+output};
    if (u.thoughtsTokenCount) result.completion_tokens_details = {reasoning_tokens:u.thoughtsTokenCount};
    if (u.cachedContentTokenCount) result.prompt_tokens_details = {cached_tokens:u.cachedContentTokenCount};
    return result;
}

function response(model) {
    return {model,created:Math.floor(Date.now()/1000),parts:[],calls:[],text:''};
}
function accept(state, event) {
    check(object(event) && !event.error);
    state.id ??= string(event.responseId) ? event.responseId : randomUUID();
    if (event.usageMetadata) state.usage = {...state.usage,...event.usageMetadata};
    const candidates = event.candidates ?? [];
    check(Array.isArray(candidates) && candidates.length<=1);
    if (event.promptFeedback?.blockReason && event.promptFeedback.blockReason!=='BLOCK_REASON_UNSPECIFIED') {
        check(!state.reason && !candidates.length);
        state.reason = 'SAFETY';
        return '';
    }
    if (!candidates.length) {
        check(event.usageMetadata || event.promptFeedback || event.responseId || event.modelVersion);
        return '';
    }
    const candidate = candidates[0], parts = candidate.content?.parts ?? [];
    check(!state.reason && (candidate.index??0)===0 && Array.isArray(parts));
    let delta = '';
    for (const p of parts) {
        check(object(p) && (p.thoughtSignature==null || string(p.thoughtSignature)));
        if (p.thought===true) {
            check(!p.functionCall);
            continue;
        }
        if (p.functionCall) {
            const {name,args={},id} = p.functionCall;
            check(p.text==null && string(name) && object(args) && (id==null || string(id)) && !p.functionCall.partialArgs &&
                !p.functionCall.willContinue && !state.calls.some(c=>c.id===id));
            state.calls.push({id:id??'call_'+randomUUID().replaceAll('-',''),type:'function',
                function:{name,arguments:JSON.stringify(args)}});
        } else if (typeof p.text==='string') delta += p.text;
        else check(string(p.thoughtSignature) && Object.keys(p).length===1);
        state.parts.push(p);
    }
    state.text += delta;
    if (candidate.finishReason && candidate.finishReason!=='FINISH_REASON_UNSPECIFIED') state.reason = candidate.finishReason;
    return delta;
}

function finish(state,req) {
    if (state.reason==='MAX_TOKENS') return 'length';
    if (['SAFETY','RECITATION','BLOCKLIST','PROHIBITED_CONTENT','SPII','IMAGE_SAFETY',
        'IMAGE_PROHIBITED_CONTENT','IMAGE_RECITATION'].includes(state.reason)) return 'content_filter';
    check(state.reason==='STOP' && (state.calls.length || state.text));
    if (state.calls.length && req) {
        const config = req.toolConfig?.functionCallingConfig;
        const names = config?.allowedFunctionNames || req.tools?.[0]?.functionDeclarations?.map(fn=>fn.name);
        check(config?.mode!=='NONE' && state.calls.every(c=>names?.includes(c.function.name)));
        check(state.calls.length<=1 || requests.get(req)?.parallel!==false);
    }
    remember(req,state);
    return state.calls.length ? 'tool_calls':'stop';
}

exports.completion = function completion(body,model,req) {
    const state = response(model);
    accept(state,body);
    const finish_reason = finish(state,req);
    const message = {role:'assistant',content:state.text||null};
    if (finish_reason==='tool_calls') message.tool_calls = state.calls;
    return {id:state.id,object:'chat.completion',created:state.created,model,
        choices:[{index:0,message,finish_reason}],usage:usage(state.usage)};
};

exports.stream = async function* stream(events,model,req) {
    const state = response(model);
    const chunk = (delta,finish_reason=null)=>({id:state.id,object:'chat.completion.chunk',
        created:state.created,model,choices:[{index:0,delta,finish_reason}]});
    for await (const event of events) {
        const first = !state.id;
        const text = accept(state,event);
        if (first) yield chunk({role:'assistant',content:''});
        if (text) yield chunk({content:text});
    }
    // Only release executable calls after a complete STOP, including any trailing usage event.
    const reason = finish(state,req);
    if (reason==='tool_calls') yield chunk({tool_calls:state.calls.map((c,index)=>({index,...c}))});
    yield {...chunk({},reason),usage:usage(state.usage)};
};
