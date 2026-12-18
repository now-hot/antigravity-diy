'use strict';
const {createHash} = require('node:crypto');
const imageOnly = new RegExp(require('./image-only.json').modelId,'i');

    const basic = ['low','medium','high'];
    const full = [...basic,'xhigh','max'];
    // Match versioned IDs, including provider prefixes. An unrecognized alias may use any gateway mapping.
    function availableLevels(modelId) {
        const id = modelId.toLowerCase().split('/').pop().replace(/[:@-](?:latest|\d{4}-?\d{2}-?\d{2})$/,'');
        if (id === 'gpt-6.3-astra') return [...full,'persistent'];
        if (/^gpt-5(?:\.[01])?$/.test(id)) return basic;
        if (/^gpt-5\.[2-5]$/.test(id)) return [...basic,'xhigh'];
        if (/^gpt-(?:5\.6-sol|6(?:\.[0-3])?(?:-astra)?)$/.test(id)) return full;
        if (/^gpt-[1-4](?:\.|\d|o|-|$)/.test(id)) return [];
        const claude = id.match(/(?:^|[.-])(opus|sonnet|haiku)-(\d+)(?:[.-](\d+))?(?:[.-]|$)/);
        if (claude) {
            const family = claude[1], major = Number(claude[2]), minor = Number(claude[3] || 0);
            if (family==='opus' && major===4 && minor===5) return basic;
            if (family!=='haiku' && major===4 && minor===6) return [...basic,'max'];
            if (family==='opus' && (major>4 || major===4 && minor>=7) ||
                family==='sonnet' && major===5 || family==='haiku' && major===5 && minor===5) return full;
            if (major<5 || family==='haiku' && major===5 && minor<5) return [];
        }
        if (/(?:^|\.)claude-[1-3](?:[.-]|$)/.test(id)) return [];
        return null;
    }


const stable = (...keys)=>createHash('sha256').update(JSON.stringify(keys)).digest('hex').slice(0,20);

// A label in the native catalog always refers to exactly one immutable upstream selection.
function catalogFor(providers) {
    const groups=[], byId=new Map(), wireIds=new Map(), entries=[];
    for (const p of providers) {
        if (!p.enabled) continue;
        if (!/^(primary|[0-9a-f]{32})$/.test(p.id)) throw Error('Invalid provider id');
        const u=new URL(p.url);
        if (u.username || u.password || u.search || u.hash ||
            (u.protocol!=='https:' && !(u.protocol==='http:' && ['localhost','127.0.0.1','[::1]'].includes(u.hostname)))) throw Error('Invalid endpoint');
        const root = p.url.replace(/\/+$/,'').replace(/\/(v1|v1beta)$/,'');
        for (const id of p.models) {
            if(imageOnly.test(id))continue;
            const opts = (p.options||[]).find(x=>x.modelId===id) || {};
            const {modelId,displayName,effort,effortRoute,allowedEfforts,allowParallelTools,...metadata}=opts;
            const route = p.protocol==='genai' ? 'genai' : p.protocol==='anthropic' ? 'messages' :
                effortRoute || (p.route==='responses'?'responses':'chat');
            const known = availableLevels(id);
            const allowPersistent = p.protocol==='openai' && p.allowPersistent===true && known?.includes('persistent');
            const compatible=['chat','responses'].includes(route);
            const manual=compatible&&Array.isArray(allowedEfforts);
            const extra=allowParallelTools===true&&compatible;
            const presets=route==='genai' ? (/^(?:models\/)?gemini-(?:2\.5|3(?:\.|-))/i.test(id)?basic:[]) :
                manual ? allowedEfforts.filter(v=>[...full,'ultra','none','minimal'].includes(v)) :
                known ?? (effort ? full : []);
            let levels=presets.filter(v=>v!=='persistent');
            if(allowPersistent)levels.push('persistent');
            if (metadata.supportsThinking===false) levels=[];
            const groupId=stable(p.id,id);
            const selected=effort!=='persistent' && levels.includes(effort) ? effort : '';
            const group={key:groupId,instanceId:p.id,instance:p.name,model:id,name:displayName||id,
                defaultEffort:selected,known:!!known||manual,route,choices:[],skipped:0,
                parameters:[...(levels.length?[{id:'reasoningEffort',type:'enum',label:'思考等级',values:levels}]:[]),
                    ...(extra?[{id:'parallelToolCalls',type:'boolean',label:'并行工具调用'}]:[])]};
            const base=[...new Set([selected,'',...levels])];
            const variants=base.map(effort=>({effort}));
            if(extra)for(const option of base){
                if(option!=='persistent')for(const parallel of [false,true])variants.push({effort:option,parallel});
            }
            groups.push({group,variants,metadata,root,route});
        }
    }
    if (!groups.length || groups.length>32) throw Error('增强启动需要 1 至 32 个模型。');
    // Reserve one variant for every model, then distribute available native slots round-robin.
    for (let i=0;groups.some(g=>i<g.variants.length);i++) {
        for (const g of groups) {
            if (i>=g.variants.length) continue;
            const {group,metadata,root}=g;
            if (entries.length>=32) {group.skipped++;continue;}
            const {effort,parallel}=g.variants[i], api=effort==='persistent'?'responses':g.route;
            const settings=[metadata.maxTokens,metadata.maxOutputTokens,metadata.supportsThinking,
                metadata.thinkingBudget,metadata.supportsImages,metadata.supportsPdf,
                metadata.supportsVideo,metadata.supportsThoughtCirculation,parallel];
            const alias='agv2-'+stable(group.key,root,api,effort,...(settings.some(x=>x!==undefined)?[settings]:[]));
            if (byId.has(alias)) throw Error('Duplicate routing id');
            const label=group.name.slice(0,64)+' · '+group.instance.slice(0,20)+' · '+(effort||'默认')+(parallel===undefined?'':parallel?' · 并行':' · 串行')+' ['+alias.slice(-7)+']';
            // Only the original single provider may keep its plain model IDs. Other
            // providers and all non-default choices receive their own native route.
            const wire=group.instanceId==='primary'&&i===0&&!/^agv2-/i.test(group.model)?group.model:alias;
            if(wireIds.has(wire))throw Error('Duplicate local model identifier');
            wireIds.set(wire,alias);
            const info={...metadata,modelId:wire,displayName:label};
            if (effort) {delete info.thinkingBudget;delete info.supportsThinking;}
            // Unknown IDs must not silently acquire an invented context or modality.
            if (metadata.provider===undefined) {
                if (/^(?:[^/]+\/)?(?:gpt-|o[134]-)/i.test(group.model))info.provider='openai';
                else if (/claude|opus|sonnet|haiku/i.test(group.model))info.provider='anthropic';
                else if (/gemini/i.test(group.model))info.provider='google';
            }
            entries.push(info);
            const options=[...(effort?[{id:'reasoningEffort',value:effort}]:[]),
                ...(parallel!==undefined?[{id:'parallelToolCalls',value:parallel}]:[])];
            group.choices.push({alias,wire,label,effort,api,parallel,options});
            byId.set(alias,Object.freeze({alias,api,root,model:group.model,instanceId:group.instanceId,effort,parallel,options,
                thinkingBudget:metadata.thinkingBudget,maxOutputTokens:metadata.maxOutputTokens}));
        }
    }
    return {entries,groups:groups.map(g=>g.group),byId,wireIds};
}

module.exports={availableLevels,catalogFor,stable,imageOnly};
