'use strict';
const fs = require('node:fs');
const path = require('node:path');
const {randomUUID}=require('node:crypto');
const {stable}=require('./model-catalog.cjs');

exports.create=function create(folder,hub) {
    const file=path.join(folder,'model-selections.json');
    const {groups,byId}=hub.catalog;
    const groupOf=new Map(groups.flatMap(g=>g.choices.map(c=>[c.alias,g])));
    let state={revision:0,threads:{},projects:{},global:'',favorites:[],hidden:[],order:[],memory:{}};
    const pending=new Map();
    let readError=false;
    try {
        if (fs.existsSync(file)) {
            const existing=JSON.parse(fs.readFileSync(file,'utf8'));
            const record=x=>x && typeof x==='object' && !Array.isArray(x);
            const string=x=>typeof x==='string' && x.length<=256;
            const good=x=>Number.isSafeInteger(x) && x>=0;
            if(!record(existing)||existing.version!==2||!good(existing.revision)||
                !record(existing.threads)||!Object.values(existing.threads).every(x=>record(x)&&
                    string(x.alias)&&string(x.instanceId)&&good(x.revision)&&string(x.previous||'')&&(!x.runs||Array.isArray(x.runs)))||
                !record(existing.projects)||!Object.values(existing.projects).every(string)||
                !record(existing.memory)||!Object.values(existing.memory).every(string)||!string(existing.global)||
                !['favorites','hidden','order'].every(k=>Array.isArray(existing[k])&&existing[k].every(string)))throw Error('version');
            state={...state,...existing};
        }
    }catch{readError=true;}
    function write(next) {
        if(readError)throw Error('invalid state');
        fs.mkdirSync(folder,{recursive:true});
        const temp=file+'.'+randomUUID()+'.tmp';
        const data={...next,revision:state.revision+1,version:2};
        try {
            fs.writeFileSync(temp,JSON.stringify(data),{flag:'wx',mode:0o600});
            fs.renameSync(temp,file);
        } finally {
            if(fs.existsSync(temp))fs.unlinkSync(temp);
        }
        state=data;
    }
    return function handle(req,owner) {
        const valid=x=>typeof x==='string' && x.length>0 && x.length<=512;
        const thread=valid(req.thread)?stable('thread',req.thread):null;
        const project=valid(req.project)?stable('project',req.project):null;
        if(req.thread && !thread || req.project && !project)return {ok:false,error:'会话或项目标识无效。'};
        for(const [id,t] of pending)if(t.until<=Date.now())pending.delete(id);
        const key=thread || 'draft-'+owner;
        const saved=thread && state.threads[thread] || {};
        const status=hub.getStatus();
        function snapshot(){
            const record=thread && state.threads[thread] || {};
            return {ok:true,revision:state.revision,selected:record.alias||'',sourceInstance:record.instanceId||'',previous:record.previous||'',
                selectedRevision:record.revision||0,invalid:!!record.alias&&!byId.has(record.alias),
                projectDefault:project?state.projects[project]||'':'',globalDefault:state.global,
                memory:state.memory,favorites:state.favorites,hidden:state.hidden,order:state.order,readError,...status};
        }
        const fail=error=>({ok:false,error});
        if (req.action==='snapshot')return snapshot();
        if(readError)return fail('无法读取会话选择，保留了原文件。');
        const alias=req.alias;
        const dest=byId.get(alias);
        const ready=dest&&!status.disabled.includes(dest.instanceId)&&!status.rejected.includes(alias);
        try {
            if(req.action==='preference') {
                if (req.revision!==state.revision)return fail('偏好已更新，请重新打开菜单。');
                if (['favorites','hidden','order'].includes(req.kind)) {
                    if(!groups.some(g=>g.key===req.key))return fail('该模型已下线。');
                    const a=state[req.kind].filter(k=>k!==req.key);
                    if(req.kind==='order'||!state[req.kind].includes(req.key))a.unshift(req.key);
                    write({...state,[req.kind]:a});
                }else if (req.kind==='global' || req.kind==='project'&&project) {
                    if (alias!==''&&!ready)return fail('默认模型不可用。');
                    if (dest?.effort==='persistent')return fail('持续推理需要在会话里明确选择。');
                    if(req.kind==='project')write({...state,projects:{...state.projects,[project]:alias}});
                    else write({...state,global:alias});
                }else return fail('此处不能设置该偏好。');
                return snapshot();
            }
            if(req.action==='abort') {
                if(pending.get(key)?.ticket===req.ticket && pending.get(key).owner===owner)pending.delete(key);
                return snapshot();
            }
            if(req.action==='adopt'){
                if(!thread||!ready||saved.alias||req.current!==alias||pending.has(key))return snapshot();
                if(dest.effort==='persistent'&&req.confirmed!==true)return fail('持续推理需重新确认。');
                write({...state,threads:{...state.threads,[thread]:{alias,instanceId:dest.instanceId,previous:'',revision:1}}});
                return snapshot();
            }
            const retry=req.action==='stage'&&req.confirmed===true&&req.retry===true&&
                dest?.effort==='persistent'&&!status.disabled.includes(dest.instanceId)&&status.rejected.includes(alias);
            if(!ready&&!retry&&!(req.action==='commit'&&pending.get(key)?.retry&&dest&&
                !status.disabled.includes(dest.instanceId)))return fail('当前模型或参数不可用，请重新选择。');
            if(req.action==='stage') {
                if((saved.revision||0)!==req.selectedRevision)return fail('此会话已在其他窗口更改，请刷新。');
                const prev=byId.get(saved.alias||req.current);
                if(thread&&!prev&&!saved.instanceId)return fail('无法确认旧会话的服务商，请新建会话。');
                if(thread&&((prev&&prev.instanceId!==dest.instanceId)||(saved.instanceId&&saved.instanceId!==dest.instanceId)))
                    return fail('已有会话不跨服务商传递历史，请新建会话。');
                if(dest.effort==='persistent'&&req.confirmed!==true)return fail('请先确认持续推理的用量。');
                if(pending.get(key)?.until>Date.now())return fail('正在应用上一次选择，请稍后重试。');
                const ticket=randomUUID();
                pending.set(key,{ticket,alias,owner,retry,until:Date.now()+6000,revision:saved.revision||0});
                return {ok:true,ticket};
            }
            if(req.action==='commit') {
                const t=pending.get(key);
                if(!t||t.ticket!==req.ticket||t.alias!==alias||t.owner!==owner||t.until<Date.now()||
                    t.revision!==(saved.revision||0))return fail('选择已过期，请重试。');
                pending.delete(key);
                const next={...state};
                if(thread)next.threads={...state.threads,[thread]:{...saved,alias,instanceId:dest.instanceId,
                    previous:saved.alias===alias?saved.previous:saved.alias||'',revision:t.revision+1}};
                // Persistent reasoning is always an explicit per-chat decision.
                if(dest.effort!=='persistent')next.memory={...state.memory,[groupOf.get(alias).key]:alias};
                write(next);
                if(t.retry){
                    hub.allowManualRetry(alias);
                    Object.assign(status,hub.getStatus());
                }
                return snapshot();
            }
        } catch { return fail('无法保存，原选择仍保留。请检查增强启动目录权限。'); }
        return fail('无法识别的操作。');
    };
};
