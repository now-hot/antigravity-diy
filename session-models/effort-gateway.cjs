'use strict';
// 只在增强版主进程内按需运行。上游密钥不会传给语言服务。
const http = require('node:http');
const crypto = require('node:crypto');
const {once} = require('node:events');
const adapters = {messages:require('./claude-messages.cjs'), responses:require('./openai-responses.cjs')};
const limit = 64 * 1024 * 1024;

async function readJSON(stream) {
    let bytes = 0;
    const chunks = [];
    for await (const chunk of stream) {
        bytes += chunk.length;
        if (bytes > limit) throw Error('size');
        chunks.push(chunk);
    }
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

async function* events(body) {
    const decoder = new TextDecoder();
    let pending = '';
    for await (const buf of body) {
        pending += decoder.decode(buf, {stream:true});
        if (pending.length > limit) throw Error('size');
        let match;
        while ((match = /\r?\n\r?\n/.exec(pending))) {
            const data = pending.slice(0,match.index).split(/\r?\n/).filter(x=>x.startsWith('data:'))
                .map(x=>x.slice(5).trimStart()).join('\n');
            pending = pending.slice(match.index+match[0].length);
            if (data === '[DONE]') return;
            if (data) yield JSON.parse(data);
        }
    }
    if (pending.trim() && !pending.trim().startsWith(':')) throw Error('incomplete');
}

function json(res,code,value) {
    res.writeHead(code,{'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store'});
    res.end(JSON.stringify(value));
}


const {catalogFor}=require('./model-catalog.cjs');
const {describeFailure}=require('./gateway-errors.cjs');

// The desktop's automatic title request uses the first catalog model, even
// for a conversation on another provider. Resolve it before touching a key.
function localTitle(chat,res) {
    const [instruction,input]=chat.messages;
    if(chat.messages.length!==2 || chat.tools?.length ||
        instruction?.role!=='system' || input?.role!=='user' || !/(?:\btitle\b|标题)/i.test(JSON.stringify(instruction.content)))return false;
    const raw=typeof input.content==='string'?input.content:Array.isArray(input.content)?
        input.content.find(x=>x.type==='text')?.text:'';
    const text=String(raw||'').trim().split(/[\r\n]/)[0].replace(/[\p{Cc}\p{Cf}]/gu,'').replace(/^[#*>\s]+/,'');
    const title=!text||/(?:key|token|secret|password|密钥|口令|密码|bearer\s|\S+@\S+|(?:\d[ -]?){7,}|https?:\/\/|[a-zA-Z0-9_-]{22,})/i.test(text)?
        '会话 '+new Date().toLocaleTimeString('zh-CN'):Array.from(text).slice(0,32).join('');
    const base={id:'local-'+crypto.randomUUID(),model:chat.model,created:Math.floor(Date.now()/1000)};
    const message={role:'assistant',content:title};
    if(!chat.stream)json(res,200,{...base,object:'chat.completion',choices:[{index:0,message,finish_reason:'stop'}]});
    else {
        res.writeHead(200,{'content-type':'text/event-stream','cache-control':'no-store'});
        for (const [delta,finish_reason] of [[message,null],[{},'stop']])
            res.write('data: '+JSON.stringify({...base,object:'chat.completion.chunk',choices:[{index:0,delta,finish_reason}]})+'\n\n');
        res.end('data: [DONE]\n\n');
    }
    return true;
}

async function start(cfg,send) {
    const catalog=catalogFor(cfg.providers);
    const secrets=new Map(cfg.providers.map(p=>[p.id,p.key]));
    const token=crypto.randomBytes(32).toString('hex');
    const disabled=new Set(), rejected=new Map(), errors=new Map();
    let activeRequests=0;
    const server=http.createServer(async (req,res)=>{
        const fail=(code,message)=>json(res,code,{error:{message,type:'gateway_error',code}});
        if (req.headers.authorization!=='Bearer '+token || req.headers.origin ||
            req.headers.host!=='127.0.0.1:'+server.address().port) return fail(403,'本机会话无效。');
        if (req.method==='GET' && req.url==='/v1/models')
            return json(res,200,{object:'list',data:catalog.entries.map(x=>({id:x.modelId,object:'model'}))});
        if (req.method!=='POST'||req.url!=='/v1/chat/completions')return fail(404,'不支持的模型接口。');
        activeRequests++;
        res.once('close',()=>activeRequests--);
        const cancel=new AbortController();
        res.on('close',()=>cancel.abort());
        let activeAlias;
        const error=(code,message)=>{
            if (activeAlias) errors.set(activeAlias,message);
            if(!res.headersSent&&!res.destroyed)fail(code,message);
            else if(!res.destroyed)res.destroy();
        };
        try {
            const chat=await readJSON(req);
            const wire=chat.model;
            const route=catalog.byId.get(catalog.wireIds.get(wire)||wire);
            if (!route||!Array.isArray(chat.messages))return fail(400,'模型配置没有匹配项，请重新选择模型。');
            if(localTitle(chat,res))return;
            if(chat.n!=null && chat.n!==1)return fail(400,'只支持单条模型回复。');
            const {api,alias,root,model,instanceId,effort}=route;
            activeAlias=alias;
            errors.delete(alias);
            if (disabled.has(instanceId)) return error(409,'服务商设置已更改，请重启增强版后再使用。');
            if (rejected.has(alias)) return error(400,rejected.get(alias));
            const key=secrets.get(instanceId);
            if(!key)return error(403,'所选实例没有可用的密钥。');
            const headers={'content-type':'application/json',accept:chat.stream?'text/event-stream':'application/json'};
            chat.model=model;
            if(typeof route.parallel==='boolean'&&chat.tools?.length)chat.parallel_tool_calls=route.parallel;
            else if(!chat.tools?.length)delete chat.parallel_tool_calls;
            if(route.maxOutputTokens) {
                const limits=[route.maxOutputTokens,chat.max_completion_tokens,chat.max_tokens].filter(x=>Number.isSafeInteger(x)&&x>0);
                delete chat.max_tokens;
                chat.max_completion_tokens=Math.min(...limits);
            }
            let url;
            if (api==='genai') {
                headers['x-goog-api-key']=key;
                chat.v2ThinkingBudget=route.thinkingBudget;
                if (!/^[A-Za-z0-9_.-]+$/.test(model)||model==='.'||model==='..')return error(400,'Gemini 模型 ID 必须为单个名称。');
                url=root+'/v1beta/models/'+encodeURIComponent(model)+(chat.stream?':streamGenerateContent?alt=sse':':generateContent');
            } else {
                if(root==='https://api.deepseek.com'&&api==='chat'){
                    url=root+'/chat/completions';
                    const limits=[chat.max_completion_tokens,chat.max_tokens].filter(x=>Number.isSafeInteger(x)&&x>0);
                    if(limits.length)chat.max_tokens=Math.min(...limits);
                    delete chat.max_completion_tokens;
                }else url=root+'/v1/'+(api==='chat'?'chat/completions':api);
                if(api==='messages'){
                    headers['x-api-key']=key;
                    headers['anthropic-version']='2023-06-01';
                }else headers.authorization='Bearer '+key;
            }
            const adapter=api==='genai'?require('./gemini-content.cjs'):adapters[api];
            let payload=chat;
            if(adapter) {
                try {
                    payload=adapter.request(chat,effort,alias);
                }catch{return error(400,'当前模型接口不支持此输入、档位或工具格式，未发送到网关。');}
            } else if(effort)chat.reasoning_effort=effort;
            else if (route.thinkingBudget==null || route.thinkingBudget<=0)delete chat.reasoning_effort;
            const response=await send(url,{method:'POST',redirect:'error',credentials:'omit',cache:'no-store',
                headers,body:JSON.stringify(payload),signal:cancel.signal});
            if (!response.ok) {
                const status=response.status;
                const message=await describeFailure(response,api,effort==='persistent');
                if(effort==='persistent'&&[400,422].includes(status))rejected.set(alias,message);
                return error(status>=400?status:502,message);
            }
            if (!chat.stream) {
                const result=await readJSON(response.body);
                const reply=adapter?adapter.completion(result,model,payload):result;
                errors.delete(alias);
                return json(res,200,{...reply,model:wire});
            }
            if (!(response.headers.get('content-type')||'').toLowerCase().includes('text/event-stream')) {
                await response.body?.cancel();
                return error(502,'网关没有返回流式响应，请检查所选协议。');
            }
            const source=async function*(){
                for await(const event of events(response.body)){
                    if(event.error)throw Error('stream');
                    yield event;
                }
            };
            const chunks=adapter?adapter.stream(source(),model,payload):source();
            let ended=false;
            for await(const item of chunks) {
                if(!res.headersSent)res.writeHead(200,{'content-type':'text/event-stream','cache-control':'no-store'});
                if(item.choices?.some(c=>c.finish_reason&&(c.index??0)===0))ended=true;
                if(!res.write('data: '+JSON.stringify({...item,model:wire})+'\n\n'))await once(res,'drain',{signal:cancel.signal});
            }
            if (!ended)throw Error('truncated');
            errors.delete(alias);
            res.end('data: [DONE]\n\n');
        } catch {
            error(502,cancel.signal.aborted?'请求已取消。':'请求失败或回复中断，请检查网络、网关和接口协议。');
        }
    });
    server.listen(0,'127.0.0.1');
    await once(server,'listening');
    server.unref();
    return {
        catalog,server,token,url:'http://127.0.0.1:'+server.address().port,
        getStatus(){return {errors:Object.fromEntries([...errors,...rejected]),disabled:[...disabled],rejected:[...rejected.keys()]};},
        inFlight(){return activeRequests>0;},
        allowManualRetry(alias){rejected.delete(alias);errors.delete(alias);},
        settingsSaved(record,keepKey){
            const id=record.providerId;
            const p=record.providers.find(x=>x.id===id), old=cfg.providers.find(x=>x.id===id);
            if(old && (!p || !p.enabled || !keepKey || p.url!==old.url || p.protocol!==old.protocol ||
                old.route!==p.route || old.models.some(m=>!p.models.includes(m)) ||
                JSON.stringify(old.options||[])!==JSON.stringify(p.options||[]) || (old.allowPersistent&&!p.allowPersistent)))disabled.add(id);
        },
        close(){server.close();server.closeAllConnections();secrets.clear();}
    };
}

let active, pendingConfig;
exports.start=start;
// Read the launcher's environment once, before the desktop app creates child processes.
exports.capture=function capture() {
    const env=process.env;
    if (env.ANTIGRAVITY_ZH!=='1'||env.AGY_ENHANCED_SETTINGS!=='1'||!env.AGY_ENHANCED_EFFORT)return;
    const cfg=JSON.parse(env.AGY_ENHANCED_EFFORT);
    delete env.AGY_ENHANCED_EFFORT;
    for(const p of cfg.providers) {
        const name='AGY_PROVIDER_KEY_'+p.id;
        p.key=env[name];delete env[name];
        if(!p.key)throw Error('服务商未配置密钥。');
    }
    pendingConfig=cfg;
};
exports.prepare=function prepare(electron) {
    if(active)return active;
    if(!pendingConfig)return;
    const cfg=pendingConfig;
    pendingConfig=null;
    const session=electron.session.fromPartition('agy-enhanced-models',{cache:false});
    active=start(cfg,(url,opts)=>session.fetch(url,opts)).then(hub=>{
        for(const p of cfg.providers)delete p.key;
        exports.hub=hub;
        electron.app.once('will-quit',()=>hub.close());
        return hub;
    });
    return active;
};

// Only the local language service receives a short-lived loopback token.
exports.applyLocalGateway=function applyLocalGateway(env,hub) {
    for(const name of Object.keys(env)){
        if (/^(AGY_PROVIDER_KEY_|AGY_LLM_GATEWAY_|AGY_ENHANCED_|AGY_DIY_)/i.test(name))delete env[name];
    }
    if(!hub)return;
    env.AGY_LLM_GATEWAY_MODELS=hub.catalog.entries.map(x=>x.modelId).join(',');
    env.AGY_LLM_GATEWAY_WIRE_PROTOCOL='openai';
    env.AGY_LLM_GATEWAY_URL=hub.url;
    env.AGY_LLM_GATEWAY_API_KEY=hub.token;
    env.NO_PROXY=[env.NO_PROXY,'127.0.0.1','localhost'].filter(Boolean).join(',');
};
