'use strict';
// Synthetic providers only. The fake transport never makes an upstream connection.
const test = require('node:test');
const assert = require('node:assert/strict');
const gateway = require('../session-models/effort-gateway.cjs');

const providers = [
    {id:'primary',name:'Codex / GPT',url:'https://api.openai.com/v1',protocol:'openai',route:'responses',models:['gpt-6.3-astra']},
    {id:'b'.repeat(32),name:'Claude',url:'https://api.anthropic.com',protocol:'anthropic',route:'messages',models:['claude-opus-5-5']},
    {id:'c'.repeat(32),name:'DeepSeek',url:'https://api.deepseek.com',protocol:'openai',route:'chat',models:['deepseek-flash'],
        options:[{modelId:'deepseek-flash',allowedEfforts:['none','low','high','max'],supportsThoughtCirculation:true}]},
    {id:'d'.repeat(32),name:'Other',url:'https://proxy.invalid/myapi/v1',protocol:'openai',route:'chat',models:['deepseek-flash']},
    {id:'e'.repeat(32),name:'Gemini',url:'https://gemini.invalid/v1beta',protocol:'genai',route:'genai',models:['gemini-2.5-flash']}
].map((p,i)=>({...p,enabled:true,key:'local-fixture-'+i}));

test('route model aliases, effort and provider-specific credentials',async t=>{
    const hits=[];
    const hub=await gateway.start({providers},async(url,opts)=>{
        const body=JSON.parse(opts.body);
        hits.push({url,headers:opts.headers,body});
        if(url.endsWith('/responses'))return Response.json({id:'resp-fixture',status:'completed',model:body.model,
            output:[{type:'message',role:'assistant',content:[{type:'output_text',text:'ok'}]}]});
        if(url.endsWith('/messages'))return Response.json({id:'msg-fixture',model:body.model,content:[{type:'text',text:'ok'}],stop_reason:'end_turn'});
        if(url.endsWith(':generateContent'))return Response.json({candidates:[{content:{role:'model',parts:[{text:'ok'}]},finishReason:'STOP'}]});
        return Response.json({id:'chat-fixture',model:body.model,choices:[{index:0,message:{role:'assistant',content:'ok'},finish_reason:'stop'}]});
    });
    t.after(()=>hub.close());
    const call=async(i,effort)=>{
        const provider=providers[i];
        const pick=hub.catalog.groups.find(g=>g.instanceId===provider.id).choices.find(c=>c.effort===effort);
        assert.ok(pick);
        const response=await fetch(hub.url+'/v1/chat/completions',{method:'POST',
            headers:{authorization:'Bearer '+hub.token,'content-type':'application/json'},
            body:JSON.stringify({model:pick.wire,messages:[{role:'user',content:'local mock call'}],max_completion_tokens:512})});
        const record=await response.json();
        assert.equal(response.status,200,JSON.stringify(record));
        assert.equal(record.choices[0].message.content,'ok');
        assert.equal(record.model,pick.wire);
        const data=hits.at(-1);
        if(provider.protocol!=='genai')assert.equal(data.body.model,provider.models[0]);
        assert.equal(data.headers['x-api-key'],provider.protocol==='anthropic'?provider.key:undefined);
        assert.equal(data.headers['x-goog-api-key'],provider.protocol==='genai'?provider.key:undefined);
        assert.equal(data.headers.authorization,provider.protocol==='openai'?'Bearer '+provider.key:undefined);
        return data;
    };
    const gpt=await call(0,'xhigh');
    assert.equal(gpt.url,'https://api.openai.com/v1/responses');
    assert.equal(gpt.body.reasoning.effort,'xhigh');
    const claude=await call(1,'max');
    assert.equal(claude.url,'https://api.anthropic.com/v1/messages');
    assert.equal(claude.body.output_config.effort,'max');
    for(const level of ['','none','low','high','max']){
        const r=await call(2,level);
        assert.equal(r.url,'https://api.deepseek.com/chat/completions');
        assert.equal(r.body.reasoning_effort,level||undefined);
        assert.equal(r.body.max_tokens,512);
        assert.equal(r.body.max_completion_tokens,undefined);
    }
    const other=await call(3,'');
    assert.equal(other.url,'https://proxy.invalid/myapi/v1/chat/completions');
    assert.equal(other.body.max_completion_tokens,512);
    const gemini=await call(4,'');
    assert.equal(gemini.url,'https://gemini.invalid/v1beta/models/gemini-2.5-flash:generateContent');
    assert.equal(hits.length,9);
});

test('pass only a loopback token and model identifiers to the language service',async t=>{
    const hub=await gateway.start({providers},()=>assert.fail('unexpected upstream request'));
    t.after(()=>hub.close());
    const env={NO_PROXY:'local.invalid',AGY_DIY_SOURCE:'fixture',AGY_PROVIDER_KEY_primary:providers[0].key,
        AGY_ENHANCED_EFFORT:'fixture',AGY_LLM_GATEWAY_API_KEY:'obsolete'};
    gateway.applyLocalGateway(env,hub);
    assert.equal(env.AGY_LLM_GATEWAY_API_KEY,hub.token);
    assert.equal(env.AGY_LLM_GATEWAY_URL,hub.url);
    assert.equal(env.NO_PROXY,'local.invalid,127.0.0.1,localhost');
    assert.equal(env.AGY_LLM_GATEWAY_MODELS.split(',').length,hub.catalog.entries.length);
    for(const p of providers)assert.ok(!JSON.stringify(env).includes(p.key));
    const denied=await fetch(hub.url+'/v1/models');
    assert.equal(denied.status,403);
    await denied.body.cancel();
    const models=await fetch(hub.url+'/v1/models',{headers:{authorization:'Bearer '+hub.token}});
    assert.equal(models.status,200);
    assert.deepEqual((await models.json()).data.map(m=>m.id),env.AGY_LLM_GATEWAY_MODELS.split(','));
    gateway.applyLocalGateway(env,null);
    assert.deepEqual(Object.keys(env),['NO_PROXY']);
});
