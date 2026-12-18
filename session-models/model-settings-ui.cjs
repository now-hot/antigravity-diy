'use strict';
// Electron isolated world. Never expose the IPC channel or a saved key on window.
(() => {
    if (window.top !== window || location.hostname !== '127.0.0.1' || location.protocol !== 'http:') return;
    const {ipcRenderer} = require('electron');
    const channelName='antigravity-zh:model-settings';
    const invoke = data => ipcRenderer.invoke(channelName, data);
    const sidebar = '[data-testid="settings-sidebar"]';
    const scroller = '[data-testid="settings-main-scroller"]';
    const navButton = '[data-testid^="settings-nav-item-"]';
    let nav, content, liveBar, oldScroll = 0, nativeEffort = false;

    const composer = '[data-testid="agent-input-box"]';
    const toolbar = '[data-testid="input-box-bottom-toolbar"]';
    const shortcut = '[data-testid="zh-goal-shortcut"]';
    function insertGoal(event) {
        if (!event.isTrusted) return;
        const button = event.currentTarget;
        const editors = button.closest(composer)?.querySelectorAll('[data-lexical-editor="true"][contenteditable="true"]');
        const editor = editors?.length === 1 ? editors[0] : null;
        const fallback = '请在输入框手动输入 /goal 和任务目标。';
        function tip(text) {
            const message = document.createElement('span');
            message.className = 'zh-goal-tip';
            message.role = 'status';
            message.textContent = text;
            button.replaceChildren('持续任务',message);
            setTimeout(()=>message.remove(),3500);
        }
        if (!editor?.getClientRects().length) return tip(fallback);
        if (editor.textContent || editor.querySelector('[data-lexical-decorator],img,[contenteditable="false"]'))
            return tip('已保留草稿。请在开头手动加上 /goal 和空格。');
        try {
            editor.focus();
            const selection = document.getSelection();
            if (document.activeElement !== editor || !selection?.isCollapsed ||
                !editor.contains(selection.anchorNode) || editor.textContent) return tip(fallback);
            document.execCommand('insertText',false,'/goal ');
            requestAnimationFrame(()=>{ if (!editor.textContent?.startsWith('/goal')) tip(fallback); });
        } catch { tip(fallback); }
    }

    let goalObserver;
    function setGoalShortcut(enabled) {
        if (!enabled) {
            goalObserver?.disconnect();
            goalObserver = null;
            document.querySelectorAll(shortcut).forEach(node=>node.remove());
            return;
        }
        if (goalObserver) return;
        function addButton(bar) {
            if (!bar.closest(composer) || bar.querySelector(shortcut)) return;
            const button = document.createElement('button');
            button.type = 'button';
            button.dataset.testid = 'zh-goal-shortcut';
            button.textContent = '持续任务';
            button.title = '在空白输入框填入 /goal，写好任务后手动发送';
            button.addEventListener('click',insertGoal);
            bar.insertBefore(button,bar.lastElementChild);
        }
        goalObserver = new MutationObserver(records=>{
            for (const record of records) {
                for (const node of record.addedNodes) {
                    if (node.nodeType !== 1) continue;
                    if (node.matches(toolbar)) addButton(node);
                    else node.querySelectorAll(toolbar).forEach(addButton);
                }
            }
        });
        goalObserver.observe(document.body,{subtree:true,childList:true});
        document.querySelectorAll(toolbar).forEach(addButton);
    }

    const levelNames = {none:'关闭',minimal:'极低',ultra:'Ultra',low:'低',medium:'中',high:'高',xhigh:'超高',max:'最高',persistent:'持续 · Beta'};
    const basic = ['low','medium','high'];
    const full = [...basic,'xhigh','max'];
    const routes = {
        chat:'/v1/chat/completions 的 reasoning_effort',
        responses:'/v1/responses 的 reasoning.effort',
        messages:'/v1/messages 的 output_config.effort'
    };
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

    let refreshPicker, imageOnly;
    // The desktop bundle supplies the exact registered label, scope and lock state per composer.
    function installChatPicker(groups) {
        document.documentElement.setAttribute('data-enhanced-picker','1');
        const byAlias=new Map(), named=new Map(), attached=new WeakMap();
        const scope='[data-agv2-scope]';
        let confirmedDraft='';
        for(const group of groups)for(const option of group.choices) {
            const choice={...option,group};
            byAlias.set(choice.alias,choice);
            named.set(choice.label,choice);
            named.set(choice.alias,choice);
            if(choice.wire)named.set(choice.wire,choice);
        }
        const accessible=x=>x && x.group.name+' · '+x.group.instance+' · '+(x.effort||'默认')+(x.parallel===undefined?'':x.parallel?' · 并行':' · 串行');
        const create=(tag,cls,text)=>{
            const el=document.createElement(tag);
            if(cls)el.className=cls;
            if(text!==undefined)el.textContent=text;
            return el;
        };
        function bind(node) {
            const host=create('span');
            host.dataset.testid='v2-model-picker';
            host.style.cssText='display:flex;min-width:0;max-width:100%';
            const root=host.attachShadow({mode:'closed'});
            root.innerHTML=`
            <style>
             *{box-sizing:border-box} [hidden]{display:none!important}
             button,input,select{color:inherit;background:transparent;font:inherit;border:0;min-width:0;border-radius:7px}
             button,select{cursor:pointer}button:disabled{cursor:default;opacity:.45}
             .row .main:disabled{opacity:.65} .row .main{min-width:70px}
             button:hover:enabled,.row:hover,.row.focus{background:var(--wash)}
             :host{--ink:var(--color-foreground,CanvasText);--sub:var(--color-muted-foreground,GrayText);--stroke:var(--color-border,ButtonBorder);--wash:color-mix(in srgb,var(--ink) 6%,transparent);--accent:var(--color-primary,#4071bc);font:inherit}
             button:focus-visible,input:focus-visible,select:focus-visible{outline:2px solid var(--accent);outline-offset:-2px}
             #trigger{display:flex;align-items:center;gap:5px;height:28px;padding:3px 8px;border-radius:14px;font-size:13px;max-width:100%;color:var(--ink)}
             b{font-weight:500;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;text-align:left}
             #chip{font-size:11px;color:var(--sub);border-radius:5px;padding:1px 5px;background:var(--wash)}
             #panel{position:fixed;margin:0;width:min(365px,calc(100vw - 20px));max-height:min(590px,calc(100dvh - 20px));inset:auto;
              border:1px solid var(--stroke);border-radius:15px;background:var(--color-background,Canvas);color:var(--ink);
              font:13px/1.5 system-ui,sans-serif;box-shadow:0 8px 32px #0002;padding:7px;overflow:auto}
             #panel:popover-open{display:flex;flex-direction:column}
             .search,.row,footer,.field,.tabs,header{display:flex;align-items:center;gap:6px}
             .search{border:1px solid var(--stroke);border-radius:9px;padding:2px 6px;flex:none}
             #search{padding:5px;flex:1}.tabs{padding:6px 0;overflow-x:auto;flex:none}
             .tabs button,footer button{padding:4px 8px;white-space:nowrap;color:var(--sub);font-size:12px}
             [aria-pressed=true]{background:var(--wash);color:var(--ink)!important}
             #list{min-height:50px;max-height:232px;overflow-y:auto;flex:auto;scrollbar-width:thin}
             .heading{font-size:11px;letter-spacing:.35px;color:var(--sub);margin:6px 9px 3px;overflow-wrap:anywhere}
             .row{border-radius:9px;padding:3px 5px;gap:1px}
             .row button{padding:5px;flex:none}.row button.main{display:flex;align-items:center;flex:1;gap:8px;text-align:left}
             .main span{font-size:12px;width:14px;color:var(--accent)}.main b{flex:1}
             .row button.star{font-size:16px;line-height:20px}.star.on{color:#cf8b20}
             .row button:hover{background:color-mix(in srgb,var(--ink) 8%,transparent)}
             small,#message,#where{font-size:11px;line-height:1.5;color:var(--sub);overflow-wrap:anywhere}
             #config{border-top:1px solid var(--stroke);margin-top:6px;padding:10px 5px 3px;flex:none}
             header{justify-content:space-between}#where{flex:none}
             .field{margin:7px 0}.field span{font-size:12px;color:var(--sub)}
             .field select{flex:1;padding:5px 6px;border:1px solid var(--stroke);background:var(--wash)}
             option{background:var(--color-background,Canvas);color:var(--ink)}
             #message{padding:2px 1px;min-height:19px}#message.error{color:var(--color-destructive,#cd5638)}
             footer{border-top:1px solid var(--stroke);margin-top:6px;padding-top:6px;flex-wrap:wrap;flex:none;gap:1px}
             footer button{padding:4px 6px}
             #restore{margin-left:auto}
            </style>
            <button id="trigger" type="button" aria-haspopup="dialog" aria-expanded="false"><b></b><span id="chip"></span>⌄</button>
            <section id="panel" popover="auto" role="dialog" aria-label="选择会话模型">
              <div class="search"><input id="search" type="search" autocomplete="off" aria-label="搜索模型" placeholder="搜索模型、服务商或 ID"><button id="close" aria-label="关闭">✕</button></div>
              <div class="tabs" id="tabs"></div>
              <div id="list" aria-label="可用模型"></div>
              <div id="config">
                <header><b id="active"></b><small id="where"></small></header>
                <label class="field" id="effortField"><span>思考等级</span><select id="level"></select></label>
                <div class="field" id="parallelField"><label><input id="parallel" type="checkbox" role="switch"> 并行工具调用</label><button id="resetParallel">恢复默认</button><small id="parallelHint"></small></div>
                <div id="message" role="status" aria-live="polite"></div>
              </div>
              <footer><button id="global">设为全局默认</button><button id="project">设为项目默认</button>
                <button id="restore">恢复默认</button></footer>
            </section>`;
            const el=id=>root.getElementById(id), panel=el('panel'), trigger=el('trigger'), list=el('list');
            let thread,project,session,queuedChoice=null,busy=false,version=0,visible=[],index=0,filter='all',remembered='',block='',autoApplied='';
            const current=()=>named.get(node.dataset.agv2Selected);
            function registered(){
                try{return new Set(JSON.parse(node.dataset.agv2Options||'[]'));}catch{return new Set();}
            }
            function nativeLabel(c) {
                const available=registered();
                return c && (available.has(c.label)?c.label:available.has(c.wire)?c.wire:available.has(c.alias)?c.alias:'');
            }
            const scoped=(action,data={})=>invoke({action,thread,project,...data}).catch(()=>({ok:false,error:'无法与增强版连接。'}));
            function notice(text='',error=false){
                el('message').textContent=text;
                el('message').classList.toggle('error',error);
            }
            function buttonState(){
                const c=current();
                const invalid=block||session?.invalid;
                trigger.querySelector('b').textContent=invalid?'请重新选择':c?c.group.name+' · '+c.group.instance:'选择模型';
                el('chip').textContent=invalid?'!':(c?.effort||'默认')+(c?.parallel===undefined?'':c.parallel?' · 并行':' · 串行');
                trigger.title=invalid?block||'保存的模型已下线':accessible(c)||'选择本轮模型';
                trigger.setAttribute('aria-label',trigger.title);
                const ok=node.dataset.agv2Locked!=='1' && (!!c||groups.some(g=>g.choices.some(nativeLabel)));
                node.toggleAttribute('data-agv2-active',ok);
                host.hidden=!ok;
                host.style.display=ok?'flex':'none';
            }
            function unavailable(group){
                if(session.disabled.includes(group.instanceId))return '服务商已变更，请重启增强版';
                const old=session.sourceInstance||byAlias.get(session.selected)?.group.instanceId||current()?.group.instanceId;
                if(thread&&!old)return '来源不明，请新建聊天';
                if(thread && old && old!==group.instanceId)return '请新建聊天切换服务商';
                if(!group.choices.some(nativeLabel))return '此会话无法使用该模型';
                return '';
            }
            async function prefs(kind,extra) {
                if(busy)return;
                const t=thread,p=project;
                const res=await scoped('preference',{kind,revision:session.revision,...extra});
                if(!matches(t,p))return;
                if(!res.ok)return notice(res.error,true);
                session=res;render();notice('偏好已保存。');
            }
            function drawList(){
                const search=el('search').value.trim().toLowerCase();
                const pos=g=>session.order.includes(g.key)?session.order.indexOf(g.key):1000;
                const entries=groups.filter(g=>(filter==='hidden'?session.hidden.includes(g.key):!session.hidden.includes(g.key)) &&
                   (search?[g.name,g.model,g.instance].some(v=>v.toLowerCase().includes(search)):
                    filter==='all'||filter==='hidden'||filter==='fav'&&session.favorites.includes(g.key)||g.instanceId===filter));
                entries.sort((a,b)=>pos(a)-pos(b));
                const fragment=document.createDocumentFragment();
                let section='', c=current();visible=[];
                for(const g of entries){
                    if(g.instanceId!==section){
                        section=g.instanceId;
                        const note=unavailable(g);
                        fragment.append(create('div','heading',g.instance+(note&&note!=='此会话无法使用该模型'?' · '+note:'')));
                    }
                    const row=create('div','row'), pick=create('button','main');
                    const active=c?.group.key===g.key, reason=unavailable(g);
                    const saved=active?c:byAlias.get(session.memory[g.key])||g.choices[0];
                    pick.append(create('span','',active?'✓':''),create('b','',g.name),create('small','',reason==='此会话无法使用该模型'?'不可用':saved.effort||''));
                    pick.disabled=!!reason;
                    pick.title=reason||g.instance+' / '+g.model;
                    pick.setAttribute('aria-label','选择 '+g.instance+' '+g.name);
                    pick.setAttribute('aria-pressed',String(active));
                    pick.onclick=()=>apply(saved.alias);
                    if (!reason)visible.push(pick);
                    const star=create('button','star');
                    const starred=session.favorites.includes(g.key);
                    star.textContent=starred?'★':'☆';star.classList.toggle('on',starred);
                    star.title=starred?'取消收藏':'收藏';star.setAttribute('aria-label',star.title+' '+g.name);
                    star.onclick=()=>prefs('favorites',{key:g.key});
                    const hide=create('button','',filter==='hidden'?'显示':'−');
                    hide.title=filter==='hidden'?'恢复显示':'隐藏模型';hide.setAttribute('aria-label',hide.title+' '+g.name);
                    hide.onclick=()=>prefs('hidden',{key:g.key});
                    const top=create('button','','↑');top.title='置顶';top.setAttribute('aria-label','置顶 '+g.name);
                    top.onclick=()=>prefs('order',{key:g.key});
                    row.append(pick,star,top,hide);fragment.append(row);
                }
                if(!entries.length)fragment.append(create('div','heading',search?'未找到匹配项，清空搜索后重试。':'这个分组暂时没有模型。'));
                list.replaceChildren(fragment);
                index=Math.min(Math.max(index,0),Math.max(0,visible.length-1));
            }
            function render() {
                if(!session)return;
                buttonState();
                const c=current();
                const tabs=new Map([['all','全部'],['fav','收藏'],...groups.map(g=>[g.instanceId,g.instance]),['hidden','隐藏']]);
                el('tabs').replaceChildren(...Array.from(tabs,([id,text])=>{
                    const b=create('button','',text);b.setAttribute('aria-pressed',String(id===filter));
                    b.onclick=()=>{filter=id;index=0;el('search').value='';render();};return b;
                }));
                drawList();
                if(!c){
                    el('active').textContent=(node.dataset.agv2Selected||'原模型未加载').slice(0,92);
                    el('where').textContent='待确认';
                    el('effortField').hidden=el('parallelField').hidden=true;
                    el('global').disabled=el('restore').disabled=el('project').disabled=true;
                    return notice(block||'原模型未识别。请核对来源，或新建会话。',true);
                }
                el('global').disabled=el('restore').disabled=el('project').disabled=false;
                el('active').textContent=c.group.name;
                el('active').title=c.group.model;
                el('where').textContent=({chat:'Chat',messages:'Messages',responses:'Responses',genai:'Gemini'})[c.api];
                const same=c.group.choices.filter(x=>x.effort===c.effort);
                const available=same.filter(x=>x.parallel!==undefined&&nativeLabel(x));
                el('parallelField').hidden=available.length<2;
                el('parallel').checked=!!c.parallel;
                el('parallel').indeterminate=c.parallel===undefined;
                el('parallelHint').textContent=c.parallel===undefined?'跟随网关':c.parallel?'已开启':'已关闭';
                el('resetParallel').disabled=c.parallel===undefined;
                el('parallel').onchange=()=>apply(same.find(x=>x.parallel===el('parallel').checked)?.alias);
                el('resetParallel').onclick=()=>apply(same.find(x=>x.parallel===undefined)?.alias);
                const choices=c.group.choices.filter(opt=>opt.parallel===undefined);
                el('effortField').hidden=choices.length<2;
                const options=choices.map(base=>{
                    const opt=c.group.choices.find(x=>x.effort===base.effort&&x.parallel===c.parallel)||base;
                    const text=opt.effort==='persistent'?'持续推理 · Beta · 24h':opt.effort?levelNames[opt.effort]+' · '+opt.effort:'模型默认';
                    const element=new Option(text,opt.alias);
                    element.disabled=!nativeLabel(opt);
                    if(session.rejected.includes(opt.alias))element.textContent+=' · 曾被拒绝';
                    if(c.parallel!==undefined&&opt.parallel===undefined)element.textContent+=' · 并行恢复默认';
                    return element;
                });
                el('level').replaceChildren(...options);el('level').value=c.alias;
                el('project').hidden=!project;
                el('project').textContent=session.projectDefault===c.alias?'恢复项目继承':'设为项目默认';
                el('global').textContent=session.globalDefault===c.alias?'清除全局默认':'设为全局默认';
                el('restore').textContent=byAlias.has(session.previous)&&session.previous!==c.alias?'回到上次':'恢复默认';
                const error=session.errors?.[c.alias];
                retryButton.hidden=!session.rejected.includes(c.alias);
                retryButton.onclick=()=>apply(c.alias);
                if(block||session.invalid||session.readError)return notice(block||'上次选择不可用，请重新选择可用模型。',true);
                if(error)return notice(error,true);
                if(unavailable(c.group))return notice(unavailable(c.group),true);
                const tip=c.group.skipped?'目录已达 32 个组合，部分档位未加载。':c.effort==='persistent'?'当前为持续推理，可能产生较高费用。':
                    (thread?'仅当前会话':'新会话草稿')+' · '+c.group.instance;
                notice(tip);
            }

            const expanded=()=>panel.matches(':popover-open');
            function position(){
                if(!expanded())return;
                const {left,top,bottom}=trigger.getBoundingClientRect();
                const x=Math.min(left,innerWidth-panel.offsetWidth-10);
                const y=top-panel.offsetHeight-7;
                panel.style.left=Math.max(10,x)+'px';
                panel.style.top=Math.max(10,y>8?y:Math.min(bottom+7,innerHeight-panel.offsetHeight-10))+'px';
            }
            function close(focus=true){
                if(expanded())panel.hidePopover();
                if(focus && trigger.isConnected)trigger.focus({preventScroll:true});
            }
            function lock(why){
                node.dataset.agv2Block=why;
                if(!why)delete node.dataset.agv2Block;
            }
            const matches=(t,p)=>node.isConnected && t===(node.dataset.agv2Scope||'') && p===(node.dataset.agv2Project||'');
            async function nativePick(choice,t,p){
                const label=nativeLabel(choice);
                if(!label||!matches(t,p)||node.dataset.agv2Locked==='1')return false;
                if(current()?.alias===choice.alias)return true;
                const e=new CustomEvent('agv2-choose',{detail:label,cancelable:true});
                if(node.dispatchEvent(e))return false;
                const until=performance.now()+1450;
                do {
                    if(!matches(t,p))return false;
                    if(current()?.alias===choice.alias)return true;
                    await new Promise(resolve=>setTimeout(resolve,20));
                }while(performance.now()<until);
                return false;
            }
            const retryButton=create('button','','重新允许此档位…');
            retryButton.style.cssText='margin:3px 0;padding:4px 9px;border:1px solid currentColor';
            retryButton.hidden=true;
            el('config').append(retryButton);
            const confirmButton=create('button','','确认启用持续推理');
            confirmButton.style.cssText='margin:5px 0;padding:4px 9px;border:1px solid currentColor';
            confirmButton.hidden=true;
            el('config').append(confirmButton);
            function applyLatest(){
                const next=queuedChoice;
                queuedChoice=null;
                if(!next||!matches(next.thread,next.project))return false;
                queueMicrotask(()=>apply(next.alias));
                return true;
            }
            async function apply(alias,confirmed=false){
                if(!session||!matches(thread,project))return;
                if(busy){
                    queuedChoice={thread,project,alias};
                    notice('正在处理最后一次选择…');
                    return;
                }
                const dest=byAlias.get(alias),prev=current(),t=thread,p=project;
                const reason=dest?unavailable(dest.group):'所选模型已下线。';
                const retry=session.rejected.includes(alias)&&dest?.effort==='persistent';
                if(reason||!nativeLabel(dest)||(session.rejected.includes(alias)&&!retry)) {
                    render();return notice(reason||'网关暂不支持该档位，请切换其他档位。',true);
                }
                confirmButton.hidden=true;
                if(dest.effort==='persistent' && !confirmed) {
                    confirmButton.textContent=retry?'确认恢复持续推理，下次手动发送':'确认启用持续推理';
                    el('level').value=prev?.alias||'';
                    notice('持续推理最长可达 24 小时，可能产生较高费用。仅在确认网关支持后启用。',true);
                    confirmButton.hidden=false;
                    confirmButton.onclick=()=>{if(matches(t,p))apply(alias,true);};
                    position();return;
                }
                busy=true;++version;lock('正在应用模型，请稍后发送。');
                const doAction=(action,data)=>scoped(action,{thread:t,project:p,...data});
                let ticket,committed=false,changed=false;
                try{
                    const plan=await doAction('stage',{alias,current:prev?.alias,selectedRevision:session.selectedRevision,confirmed,retry});
                    if(!plan.ok)throw Error(plan.error);
                    ticket=plan.ticket;
                    if(!matches(t,p))return;
                    changed=await nativePick(dest,t,p);
                    if(!changed)throw Error('原生会话未确认切换，请重新选择。');
                    const saved=await doAction('commit',{ticket,alias});
                    if(!saved.ok)throw Error(saved.error);
                    committed=true;
                    if(!matches(t,p))return;
                    session=saved;remembered=alias;autoApplied=alias;block='';
                    if(!t)confirmedDraft=confirmed?alias:'';
                    if(queuedChoice)return;
                    render();close(false);
                    node.closest(composer)?.querySelector('[data-lexical-editor="true"][contenteditable="true"]')?.focus({preventScroll:true});
                }catch(e){
                    queuedChoice=null;
                    if(matches(t,p)){
                        if(changed&&(!prev||!await nativePick(prev,t,p)))block='切换未保存，请重新选择。';
                        if(matches(t,p)){render();notice(e.message||'未能保存，请重新选择。',true);}
                    }
                }finally{
                    if(ticket&&!committed)await doAction('abort',{ticket});
                    busy=false;
                    if(applyLatest())return;
                    if(matches(t,p))lock(block|| (session?.invalid?'模型已下线，请重新选择。':''));
                    else sync(true);
                }
            }
            async function sync(force=false){
                const t=node.dataset.agv2Scope||'',p=node.dataset.agv2Project||'';
                if(!node.isConnected)return;
                if(thread!==t||project!==p){
                    close(false);thread=t;project=p;
                    block='';session=null;queuedChoice=null;remembered='';autoApplied='';confirmButton.hidden=true;
                    ++version;
                }
                buttonState();
                if(busy)return;
                if(node.dataset.agv2Locked==='1'){
                    close(false);lock('');return;
                }
                const c=current();
                if(!c&&!groups.some(g=>g.choices.some(nativeLabel))){lock('等待模型目录加载。');return;}
                if(c&&!force && session && !block && (t?session.selected:remembered||autoApplied)===c.alias && !expanded())return;
                const v=++version;
                if(!session)lock('正在恢复会话模型。');
                let snap=await scoped('snapshot');
                if(v!==version||!matches(t,p))return;
                if(!snap.ok){
                    block=snap.error||'读取会话模型失败，请重新打开。';lock(block);buttonState();notice(block,true);return;
                }
                if(c&&t&&!snap.selected&&!snap.readError){
                    const adopted=await scoped('adopt',{current:c.alias,alias:c.alias,confirmed:confirmedDraft===c.alias});
                    if(v!==version||!matches(t,p))return;
                    if(adopted.ok){snap=adopted;confirmedDraft='';}
                    else {
                        session=snap;block=adopted.error;lock(block);render();return;
                    }
                }
                session=snap;
                block='';
                const wanted=t?snap.selected:remembered||snap.projectDefault||snap.globalDefault||groups[0].choices[0].alias;
                const target=byAlias.get(wanted)||c;
                if(snap.readError)block='无法读取会话选择，原文件已保留。';
                else if(wanted&&!byAlias.has(wanted))block='保存的模型或档位已下线，请重新选择。';
                else if(!target)block='无法确认旧模型的来源，请新建聊天。';
                else if(snap.disabled.includes(target.group.instanceId))block='此服务商已变更，请重启增强版。';
                else if(snap.rejected.includes(target.alias))block=snap.errors?.[target.alias]||'网关已拒绝此档位，请另选。';
                else if(!t&&!remembered&&!wanted&&target.effort==='persistent')block='请明确选择新会话的推理档位。';
                else if(target.alias!==c?.alias){
                    lock('正在恢复会话模型。');
                    busy=true;
                    try{
                        if(!await nativePick(target,t,p))block='恢复失败，请手动选择模型。';
                    }finally{busy=false;}
                    if(!matches(t,p)||v!==version)return sync(true);
                    if(applyLatest())return;
                }
                if(!block)autoApplied=current()?.alias||'';
                lock(block);render();position();
            }
            function open(focusLevel=false){
                if(host.hidden||busy)return;
                el('search').value='';index=0;filter='all';confirmButton.hidden=true;
                if(!expanded())panel.showPopover();
                trigger.setAttribute('aria-expanded','true');
                if(!session)notice('正在读取模型…');
                else render();
                position();
                sync(true).then(()=>{
                    if(expanded()) (focusLevel&&!el('effortField').hidden?el('level'):el('search')).focus();
                });
            }
            trigger.onclick=()=>expanded()?close():open();
            el('close').onclick=()=>close();
            panel.addEventListener('toggle',()=>{
                trigger.setAttribute('aria-expanded',String(expanded()));
                if(expanded())position();else confirmButton.hidden=true;
            });
            el('level').onchange=()=>apply(el('level').value);
            el('search').oninput=()=>{index=0;if(session)drawList();position();};
            for(const kind of ['project','global'])el(kind).onclick=()=>{
                const c=current();
                if(c&&session)prefs(kind,{alias:session[kind+'Default']===c.alias?'':c.alias});
            };
            el('restore').onclick=()=>{
                const c=current();
                if(c&&session)apply(byAlias.has(session.previous)&&session.previous!==c.alias?session.previous:
                    c.group.choices.find(x=>!x.effort)?.alias||c.group.choices[0].alias);
            };
            root.addEventListener('keydown',e=>{
                if(!expanded())return;
                e.stopPropagation();
                if(e.isComposing||e.keyCode===229)return;
                if(e.key==='Escape'){e.preventDefault();close();return;}
                if(e.metaKey||e.ctrlKey){
                    if(e.shiftKey&&['ArrowUp','ArrowDown'].includes(e.key)){
                        e.preventDefault();
                        const tabs=Array.from(el('tabs').children);
                        const active=tabs.findIndex(b=>b.getAttribute('aria-pressed')==='true');
                        const target=tabs[(active+(e.key==='ArrowUp'?-1:1)+tabs.length)%tabs.length];
                        if(target){target.click();el('search').focus();}
                        return;
                    }
                    if(!e.shiftKey&&/^[1-9]$/.test(e.key)){
                        e.preventDefault();visible[Number(e.key)-1]?.click();return;
                    }
                }
                if(e.target!==el('search')&&!visible.includes(e.target))return;
                if(['ArrowUp','ArrowDown'].includes(e.key)&&visible.length){
                    e.preventDefault();
                    const delta=e.key==='ArrowUp'?-1:1;
                    const now=visible.indexOf(e.target);
                    index=now<0?(delta===1?0:visible.length-1):(now+delta+visible.length)%visible.length;
                    visible[index].focus();visible[index].scrollIntoView({block:'nearest'});
                }else if(e.key==='Enter'&&e.target===el('search')){
                    e.preventDefault();visible[index]?.click();
                }
            });
            root.addEventListener('click',e=>e.stopPropagation());
            const controls={host,sync,open,position,close};
            attached.set(node,controls);
            node.append(host);sync();
            return controls;
        }
        function refresh(){
            for(const node of document.querySelectorAll(scope)){
                const controls=attached.get(node);
                if(!controls?.host.isConnected)bind(node);else controls.sync(true);
            }
        }
        const watch=new MutationObserver(changes=>{
            const seen=new Set();
            for(const change of changes){
                const node=change.target;
                if(node.nodeType===1&&node.matches(scope))seen.add(node);
                for(const child of change.addedNodes)if(child.nodeType===1){
                    if(child.matches(scope))seen.add(child);
                    child.querySelectorAll(scope).forEach(n=>seen.add(n));
                }
            }
            for(const node of seen)if(node.isConnected){
                const controls=attached.get(node);
                if(!controls?.host.isConnected)bind(node);else controls.sync();
            }
        });
        watch.observe(document.body,{subtree:true,childList:true,attributes:true,
            attributeFilter:['data-agv2-scope','data-agv2-project','data-agv2-locked','data-agv2-options','data-agv2-selected']});
        ipcRenderer.on(channelName+':changed',refresh);
        window.addEventListener('focus',refresh);
        // Keep the draft intact while the selector is restoring or waiting for a native acknowledgement.
        const guard=e=>{
            if(e.type==='keydown'&&(e.key!=='Enter'||e.shiftKey||e.isComposing||e.keyCode===229))return;
            const target=e.target;
            if(e.type==='click'&&!target.closest?.('[data-testid="send-button"]'))return;
            if(e.type==='keydown'&&!target.closest?.('[data-lexical-editor="true"]'))return;
            const node=target.closest?.(composer)?.querySelector(scope+'[data-agv2-block]');
            if(!node)return;
            e.preventDefault();e.stopImmediatePropagation();
            attached.get(node)?.open();
        };
        document.addEventListener('click',guard,true);
        document.addEventListener('keydown',guard,true);
        window.addEventListener('resize',()=>document.querySelectorAll(scope).forEach(n=>attached.get(n)?.position()));
        document.addEventListener('keydown',e=>{
            if(e.isComposing||e.keyCode===229||e.altKey||!(e.ctrlKey||e.metaKey)||!e.shiftKey||
                !['KeyM','KeyE'].includes(e.code)||e.target.closest?.('.xterm,[role=terminal]'))return;
            const container=e.target.closest?.(composer);
            const node=container?.querySelector(scope+'[data-agv2-active]');
            if(!node)return;
            e.preventDefault();e.stopImmediatePropagation();attached.get(node)?.open(e.code==='KeyE');
        },true);
        refresh();
        return refresh;
    }

    function buildPage(host) {
        const root = host.attachShadow({mode:'closed'});
        root.innerHTML = `
        <style>
          :host{display:block;flex:1;min-width:0;color:var(--color-foreground,CanvasText);
                --line:var(--color-border,ButtonBorder);--muted:var(--color-muted-foreground,GrayText);
                --fill:color-mix(in srgb,currentColor 5%,transparent);font-size:14px;line-height:1.5}
          *{box-sizing:border-box} [hidden]{display:none!important}
          article{max-width:788px;margin:auto;padding:18px clamp(12px,3.6%,30px) 0;container-type:inline-size;
            --paper:var(--color-background,Canvas);--ink:var(--color-foreground,CanvasText);
            --hair:color-mix(in srgb,var(--ink) 11%,transparent);--ok:light-dark(#147855,#63d4a4)}
          h2,h3,p,fieldset{margin:0;padding:0;border:none;min-inline-size:0}
          h2{font-size:22px;font-weight:600;line-height:30px;letter-spacing:-.35px}
          h3{font-weight:550;font-size:14px} p,.note,small{font-size:12px;color:var(--muted)}
          header, .row, .tools, footer, .field, .choice{display:flex;align-items:center;gap:10px}
          header,.row,footer{justify-content:space-between}
          .section{margin-top:13px} .box{border:1px solid var(--line);border-radius:11px;overflow:hidden;margin-top:7px}
          .row{padding:12px 14px}.field{padding:10px 14px}.field+.field,.row+.row{border-top:1px solid var(--line)}
          .field>label{width:88px;flex:none} .field>div,.grow{flex:1;min-width:0}
          input,button,select{color:inherit;font:inherit;font-size:13px;background:transparent;border:1px solid var(--line);
             padding:7px 10px;min-width:0;line-height:19px;border-radius:8px;outline-offset:2px}
          input,select{background:var(--fill);width:100%}option{background:var(--color-background,Canvas)}
          input::placeholder{color:var(--muted)}button,select,input[type=checkbox]{cursor:pointer}
          button{white-space:nowrap;font-weight:500}button:hover,.item:hover{background:var(--fill)}
          :focus-visible{outline:2px solid color-mix(in srgb,var(--ink) 67%,transparent);outline-offset:2px}
          button:active{opacity:.8}
          button:disabled,fieldset:disabled{opacity:.62;cursor:wait}
          .primary{background:var(--color-foreground,CanvasText);color:var(--color-background,Canvas);border-color:transparent;padding-inline:17px}
          .primary:hover{background:var(--color-foreground,CanvasText);opacity:.85}
          input[type=checkbox]{width:16px;height:16px;accent-color:var(--color-foreground,Highlight);margin:0;flex:none}
          input[role=switch]{appearance:none;position:relative;border:0;width:36px;height:21px;border-radius:16px;
              background:color-mix(in srgb,currentColor 26%,transparent)}
          input[role=switch]:before{content:"";position:absolute;width:15px;height:15px;top:3px;left:3px;background:var(--color-background,Canvas);border-radius:50%}
          input[role=switch]:checked{background:var(--color-foreground,CanvasText)}input[role=switch]:checked:before{left:18px}
          .grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:10px 14px;padding:12px 14px;border-top:1px solid var(--line)}
          .grid label{display:flex;flex-direction:column;gap:4px;font-size:13px}
          .wide{grid-column:1/-1} .grid p{font-size:12px} #modelId{flex:1}
          #mode{font-size:12px;color:var(--muted);margin-top:2px}.intro{margin-top:5px}
          .head{display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap;padding-right:32px}
          .head .tools{min-width:0;max-width:100%;flex-wrap:wrap;justify-content:flex-end}
          #instance{width:auto;max-width:180px;text-overflow:ellipsis}
          #newProvider{display:inline-flex;align-items:center;gap:5px;padding-inline:11px}
          #presets{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:10px;margin:15px 0 10px}
          #presets button{position:relative;display:flex;text-align:left;gap:10px;align-items:center;
            padding:12px;border-radius:12px;white-space:normal;transition:background .14s,border-color .14s}
          #presets svg{width:26px;height:26px;flex:none;color:var(--brand)}
          #presets b{display:block;font-size:14px;font-weight:600;line-height:20px}
          #presets small{display:block;font-size:12px;margin-top:2px;line-height:18px}
          #presets [data-preset="openai"]{--brand:var(--ink)}
          #presets [data-preset="anthropic"]{--brand:light-dark(#c45c35,#f18e66)}
          #presets [data-preset="deepseek"]{--brand:light-dark(#3768da,#80acff)}
          #presets button[aria-pressed="true"]{border-color:color-mix(in srgb,var(--brand) 80%,var(--line));
            background:color-mix(in srgb,var(--brand) 5%,transparent)}
          #presets button[aria-pressed="true"]:after{content:"";position:absolute;right:10px;top:10px;
            width:4px;height:8px;transform:rotate(45deg);border:solid var(--brand);border-width:0 1.6px 1.6px 0}
          #presets [data-enabled="true"] small{color:var(--ok)}
          .tabs{display:flex;align-items:center;justify-content:space-between;gap:8px;border-bottom:1px solid var(--line);margin-bottom:12px}
          .tabs [role=tablist]{display:flex;gap:20px}
          .tabs button{border:0;border-bottom:2px solid transparent;padding:9px 1px;margin-bottom:-1px;border-radius:0;
            color:var(--muted);font-size:14px;background:none}
          .tabs button:hover,.tabs [aria-selected=true]{color:var(--ink)}
          .tabs [aria-selected=true]{border-color:var(--ink);font-weight:600}
          .enable{display:flex;align-items:center;gap:8px;font-size:13px;cursor:pointer}
          #connection .grid{padding:0;border:0;gap:8px 12px}
          .grid .span{display:flex;align-items:center;gap:7px}
          .grid .span input,.add input{flex:1;min-width:0}
          .grid .span button,.add button{flex:none}
          .grid .wide>label{display:block;font-size:13px;margin-bottom:4px}
          #url,#manual,#models .item span{font-family:"Cascadia Mono",Consolas,monospace;font-size:12.5px}
          #models .item{padding:6px 12px}
          .item+.item{border-top:1px solid var(--hair)}
          .item label{display:flex;align-items:center;gap:9px;flex:1;min-width:0;cursor:pointer}
          .item button{padding:2px 6px;border:none;color:var(--muted);font-size:12px}
          .item button:hover{color:var(--ink)}
          #test{padding:7px 10px}#fetch{padding:4px 9px}#count{font-weight:400;margin-left:6px}
          #activeInfo{font-size:12px;margin-top:6px}
          #goalSection{margin-top:9px}
          #goalSection summary,#params summary{font-size:13px;cursor:pointer;user-select:none;font-weight:500}
          #goalSection .row{padding-inline:0}#params details{border-top:1px solid var(--line);padding-top:12px}
          #params details .grid{padding:10px 0 0;border:none}
          .tabs+section{margin-top:0}
          #params .row{padding:7px 0}
          #params #allowRow{padding-top:12px;border-top:1px solid var(--hair)}
          #params small,#params p{font-size:12px}
          #params #thinkingHint{margin-top:-3px}
          #modelPanel .row>label{flex-shrink:0}
          .tools{gap:7px}.choice{align-items:flex-start}.list{max-height:196px;overflow:auto}
          #clear{padding-inline:8px}#search{margin:8px;width:calc(100% - 16px)}
          .item{display:flex;gap:10px;padding:8px 14px;align-items:center;overflow-wrap:anywhere;font-size:13px;cursor:pointer}
          #empty{padding:15px;text-align:center}.add{border-top:1px solid var(--line);padding:8px 12px}
          #message,#thinkingHint{white-space:normal;overflow-wrap:anywhere} .error{color:var(--color-destructive,#d05e46)}
          footer{position:sticky;bottom:0;background:var(--paper);z-index:1;border-top:1px solid var(--line);
            margin-top:13px;gap:10px;padding:11px 0 12px;flex-wrap:wrap}
          footer .tools{flex-wrap:wrap;justify-content:flex-end;margin-left:auto}
          .status{min-height:18px;flex:1 1 200px;min-width:0}
          #message{line-height:18px}
          #restart{color:var(--ok)}
          @container(max-width:590px){
            #presets button{flex-direction:column;align-items:start;gap:7px;padding:12px}
            #presets svg{height:22px;width:22px}
            #instance{max-width:145px}
          }
          @container(max-width:460px){header{flex-wrap:wrap}.tabs [role=tablist]{gap:14px}
            #presets{gap:6px;margin:14px 0 8px}#presets button{padding:10px 8px}
            #presets b{font-size:13px}#presets small{font-size:11px}
            .row{padding:10px}.tools button{padding:6px 8px}.head .tools{justify-content:flex-start}
            .grid{grid-template-columns:minmax(0,1fr)}#modelPanel .row{flex-wrap:wrap}#modelId{flex-basis:100%}
            .enable{font-size:12px}.tabs button{font-size:13px}footer{gap:7px;padding-block:9px}
          }
          @container(max-width:325px){
            #presets{grid-template-columns:1fr}#presets button{flex-direction:row;align-items:center}
            #presets span{display:flex;gap:8px;align-items:center}#presets small{margin:0}
            .tabs{flex-wrap:wrap;padding-bottom:5px}.enable{margin-left:auto}
            .add,.grid .span{flex-wrap:wrap}.grid .span input{flex:1 1 135px}
            .add input{flex:1 1 130px}.add button{margin-left:auto}
          }
          @media(prefers-reduced-motion:reduce){#presets button{transition:none}}
        </style>
        <article>
          <fieldset disabled>
            <header class="head">
              <div><h2>自定义模型</h2><p id="mode"></p></div>
              <div class="tools">
                <select id="instance" aria-label="服务商实例" title="切换已保存的服务商" hidden></select>
                <button id="newProvider" title="新增自定义服务商">
                  <svg aria-hidden="true" width="14" height="14" viewBox="0 0 16 16" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"><path d="M8 2v12M2 8h12"/></svg>自定义
                </button>
              </div>
            </header>
            <div id="presets" role="group" aria-label="常用服务商">
              <button data-preset="openai" aria-pressed="false">
                <svg aria-hidden="true" viewBox="0 0 28 28" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round">
                  <rect x="2.5" y="3.5" width="23" height="21" rx="6"/><path d="m8 10 4 4-4 4m7 0h5"/>
                </svg>
                <span><b>Codex / GPT</b><small>待配置</small></span>
              </button>
              <button data-preset="anthropic" aria-pressed="false">
                <svg aria-hidden="true" viewBox="0 0 28 28" fill="none" stroke="currentColor" stroke-linecap="round" stroke-width="2.6">
                  <path d="M14.5 2 13 26M2 13l24 2M5.4 5.5l17 17M5 22 23 6M9.8 2.7 18 25M3 18l22-8M3 8l22 12M8 25 20 3"/>
                </svg>
                <span><b>Claude</b><small>待配置</small></span>
              </button>
              <button data-preset="deepseek" aria-pressed="false">
                <svg aria-hidden="true" viewBox="0 0 28 28" fill="currentColor">
                  <path fill-rule="evenodd" d="M1 10c4-6 10-6 15 0l4 4c2-2 2-5 0-8 2 0 4 1 5 3l2-1c0 4-2 7-5 9 0 4-5 7-10 6C6 22 3 17 1 10Zm5 3c2 5 7 8 12 6-4 0-7-3-9-6H6Zm4-3a1.18 1.18 0 1 0-2.36 0A1.18 1.18 0 0 0 10 10Z"/>
                </svg>
                <span><b>DeepSeek</b><small>待配置</small></span>
              </button>
            </div>
            <div class="tabs">
              <div role="tablist" aria-label="服务商设置">
                <button role="tab" id="connectionTab" aria-selected="true" aria-controls="connection">连接与模型</button>
                <button role="tab" id="paramsTab" aria-selected="false" aria-controls="parameters" tabindex="-1">模型参数</button>
              </div>
              <label class="enable">启用此服务商<input type="checkbox" role="switch" id="enable" aria-label="启用此服务商"></label>
            </div>
            <section id="connection" role="tabpanel" aria-labelledby="connectionTab">
              <div class="grid">
                <label>显示名称<input id="name" maxlength="50" placeholder="例如 研发网关"></label>
                <label>接口协议<select id="wire">
                  <option value="openai">OpenAI 兼容</option><option value="anthropic">Anthropic · Messages</option><option value="genai">Gemini 兼容 · GenerateContent</option>
                </select></label>
                <label id="addressRow">网关地址 · Base URL<input type="url" id="url" autocomplete="off" spellcheck="false" maxlength="2048" placeholder="https://example.com/v1"></label>
                <label id="defaultRouteRow">默认接口<select id="defaultRoute">
                  <option value="chat">Chat Completions</option><option value="responses">Responses</option>
                </select></label>
                <p class="wide error" id="protocolWarning" role="alert" hidden>Gemini 请使用模型默认值或 Token 预算，使用其他原生档位的模型请单独配置。</p>
                <div class="wide"><label for="key">API Key</label><div class="span">
                  <input id="key" type="password" autocomplete="new-password" maxlength="4096" spellcheck="false" placeholder="输入网关密钥">
                  <button type="button" id="clear" hidden>移除</button>
                  <button id="test" title="仅读取模型目录，不发送推理请求">测试连接</button>
                </div></div>
              </div>
              <p id="activeInfo">密钥仅在本机加密保存。启用后，请求和代码上下文将发往上方地址。</p>
            <section class="section">
              <header><h3>对话模型<small id="count"></small></h3><button id="fetch">获取模型</button></header>
              <div class="box">
                <input type="search" placeholder="筛选模型" aria-label="筛选模型" id="search" hidden>
                <div class="list" id="models"></div><p id="empty">获取列表或手动添加模型。启用前需勾选模型。</p>
                <div class="tools add"><input id="manual" autocomplete="off" spellcheck="false" maxlength="8192" aria-label="模型 ID" placeholder="模型 ID，多个用逗号分隔"><button id="add">添加</button></div>
              </div>
              <p class="intro"><span id="omittedImages"></span><span id="imageHelp">可添加支持图片输入的对话模型。此处不支持生成图片。</span></p>
              <p class="intro" id="deepseekInfo" hidden>DeepSeek 思考模式下调用工具需回传前几轮推理。可在「模型参数」中调整。</p>
            </section>
            <details id="goalSection">
              <summary>聊天选项 · 所有服务商</summary>
              <label class="row" for="goalShortcut">
                <div>在输入框显示「持续任务」按钮<p>保存后本窗口立即生效。按钮会在空白输入框填入 /goal，发送后生效，原有审批仍有效。</p></div>
                <input id="goalShortcut" role="switch" type="checkbox" aria-label="在聊天框显示持续任务按钮">
              </label>
              <p>远程网关请使用 HTTPS。本地服务无需密钥时可填 local。</p>
            </details>
            </section>
            <section id="parameters" role="tabpanel" aria-labelledby="paramsTab" hidden>
              <p id="noModel" class="intro">请先在「连接与模型」中勾选或添加一个对话模型。</p>
              <div id="modelPanel" hidden>
                <div class="box">
                  <div class="row"><label for="modelId">正在编辑</label><select id="modelId"></select>
                    <button id="modelDefaults">恢复默认参数</button></div>
                  <div class="grid" id="params">
                    <label>模型显示名称<input id="displayName" maxlength="80" placeholder="默认使用模型 ID"></label>
                    <label>默认思考等级<select id="effort" aria-describedby="thinkingHint">
                      <option value="">默认</option>
                      <optgroup id="nativeLevels" label="原生思考档位"></optgroup>
                      <optgroup label="Token 预算">
                        <option value="0">关闭</option><option value="-1">自动</option>
                        <option value="512">极低 · 512</option><option value="1024">低 · 1,024</option>
                        <option value="4096">中 · 4,096</option><option value="12288">高 · 12,288</option>
                        <option value="custom">自定义预算</option>
                      </optgroup>
                    </select></label>
                    <label id="routeRow" hidden>发送接口<select id="effortRoute">
                      <option value="chat">Chat Completions · 兼容</option>
                      <option value="responses">OpenAI Responses</option>
                      <option value="messages">Anthropic Messages</option>
                    </select></label>
                    <label id="budgetRow" hidden>思考预算（Token）<input id="thinkingBudget" inputmode="numeric" maxlength="10" placeholder="填写正整数"></label>
                    <p class="wide" id="thinkingHint"></p>
                    <p class="wide" id="persistentHint" hidden>persistent 仍在 Beta 阶段，需要 Responses 接口和 clock 工具。一次请求最长可达 24 小时，费用可能较高，客户端也可能提前超时。/goal 控制的是 Agent 何时结束任务。</p>
                    <label class="wide" id="levelsRow">会话中可选的思考等级
                      <input id="allowedEfforts" type="text" placeholder="留空按模型推断，或填写 low,medium,high,xhigh,max" maxlength="96">
                      <small>用逗号分隔。仅在网关支持时填写 none、minimal 或 ultra。</small>
                    </label>
                    <label id="parallelRow">并行工具调用
                      <select id="allowParallelTools"><option value="">使用网关默认</option><option value="true">网关支持，显示在会话菜单</option></select>
                    </label>
                    <label>多轮推理回传<select id="supportsThoughtCirculation"></select></label>
                    <p class="wide">开启多轮推理回传后，前几轮的推理内容会发回当前服务商。Gemini 请保留默认。</p>
                    <div id="allowRow" class="wide row">
                      <div>允许 GPT-6.3 Astra 持续推理<p>网关须支持 Responses 和 clock。最长 24 小时，需在会话中确认，费用可能较高。</p></div>
                      <input id="allowPersistent" type="checkbox" role="switch" aria-label="允许持续推理">
                    </div>
                    <details id="advanced" class="wide"><summary>上下文、附件和其他参数</summary>
                      <div class="grid">
                        <label>输入上下文上限（Token）<input id="maxTokens" inputmode="numeric" maxlength="10" placeholder="默认"></label>
                        <label>最大输出（Token）<input id="maxOutputTokens" inputmode="numeric" maxlength="10" placeholder="默认"></label>
                        <label>图片输入<select id="supportsImages"></select></label>
                        <label>视频输入<select id="supportsVideo"></select></label>
                        <label>PDF 输入<select id="supportsPdf"></select></label>
                        <label>客户端厂商标识<select id="provider"><option value="">自动</option><option value="google">Google</option>
                          <option value="anthropic">Anthropic</option><option value="openai">OpenAI</option></select></label>
                        <label class="wide">说明<input id="description" maxlength="240" placeholder="选填"></label>
                        <p class="wide">仅开启模型和网关都支持的附件类型。</p>
                      </div>
                    </details>
                  </div>
                </div>
                <p class="intro">在聊天框切换本次会话的模型与档位。所有服务商共用 32 个组合，优先保留每个模型的默认档位。</p>
              </div>
            </section>
            <footer><div class="status"><p id="message" role="status" aria-live="polite"></p></div>
              <div class="tools"><button id="restart" hidden>重启增强版</button><button id="reset">还原修改</button><button class="primary" id="save">保存配置</button></div>
            </footer>
          </fieldset>
        </article>`;
        const el = id => root.getElementById(id);
        if (!nativeEffort) {
            el('mode').textContent = '请从托盘完全退出，再双击 Start.cmd 以更新设置。';
            return;
        }
        const fields = root.querySelector('fieldset');
        // Presets are unsaved forms. Only an explicit save may create a provider.
        const presets = {
            openai:{name:'Codex / GPT',url:'https://api.openai.com/v1',protocol:'openai',route:'responses',
                models:['gpt-6.3-astra']},
            anthropic:{name:'Claude',url:'https://api.anthropic.com',protocol:'anthropic',route:'messages',
                models:['claude-opus-5-5']},
            deepseek:{name:'DeepSeek',url:'https://api.deepseek.com',protocol:'openai',route:'chat',
                models:['deepseek-flash'],options:[{modelId:'deepseek-flash',allowedEfforts:['none','low','high','max'],supportsThoughtCirculation:true}]}
        };
        const presetButtons=Array.from(el('presets').querySelectorAll('button'));
        function family(p) {
            if (Object.hasOwn(presets,p.preset)) return p.preset;
            // Match previously saved gateways without changing the instance, URL, route or key.
            let hostname='';
            try { hostname=new URL(p.url).hostname; } catch {}
            if (hostname==='api.deepseek.com') return 'deepseek';
            if (hostname==='api.anthropic.com') return 'anthropic';
            if (hostname==='api.openai.com') return 'openai';
            for (const id of p.models||[]) {
                if (/(?:^|[/:._-])deepseek(?:[/:._-]|$)/i.test(id)) return 'deepseek';
                if (/(?:^|[/:._-])(?:claude|opus|sonnet|haiku)(?:[/:._-]|$)/i.test(id)) return 'anthropic';
                if (/(?:^|[/:._-])(?:gpt|codex|o[134])(?:[/:._-]|$)/i.test(id)) return 'openai';
            }
            return p.protocol==='anthropic'?'anthropic':'';
        }
        const tabs=[el('connectionTab'),el('paramsTab')];
        function showTab(active) {
            for (const tab of tabs) {
                tab.setAttribute('aria-selected',String(tab===active));
                tab.tabIndex=tab===active?0:-1;
                el(tab.getAttribute('aria-controls')).hidden=tab!==active;
            }
        }
        for (const tab of tabs) {
            tab.onclick=()=>showTab(tab);
            tab.onkeydown=e=>{
                if (!['ArrowLeft','ArrowRight','Home','End'].includes(e.key))return;
                e.preventDefault();
                const next=e.key==='Home'?tabs[0]:e.key==='End'?tabs[1]:tabs.find(t=>t!==tab);
                showTab(next);next.focus();
            };
        }
        const selected = new Set();
        const drafts = new Map();
        const booleans = ['supportsImages','supportsVideo','supportsPdf','supportsThoughtCirculation'];
        for (const key of booleans) {
            el(key).append(new Option('默认',''),new Option('开启','true'),new Option('关闭','false'));
        }
        const controls = el('params').querySelectorAll('input:not(#allowPersistent),select');
        let ids = [], saved, keepKey = false, imageModels = new Set();
        function notice(text, error=false) {
            el('message').textContent = text;
            el('message').classList.toggle('error', error);
        }
        function count() { el('count').textContent = '已选 ' + selected.size + ' / 32'; }
        function explainThinking() {
            const isOpenAI = el('wire').value === 'openai';
            const isMessages = el('wire').value === 'anthropic';
            const effort = el('effort').value;
            const exact = Object.hasOwn(levelNames,effort);
            const persistent = effort === 'persistent';
            const route = el('effortRoute');
            if (persistent) route.value = 'responses';
            else if (isMessages) route.value = 'messages';
            route.disabled = persistent||isMessages;
            el('levelsRow').hidden=el('parallelRow').hidden=!isOpenAI||exact&&route.value==='messages';
            el('routeRow').hidden = !isOpenAI || !exact;
            el('budgetRow').hidden = effort !== 'custom';
            el('persistentHint').hidden = !isOpenAI || !persistent;
            const levels = declaredLevels(el('modelId').value,el('allowedEfforts').value);
            const hint = el('thinkingHint');
            const incompatible = exact && (!(isOpenAI||isMessages) || levels && !levels.includes(effort));
            hint.classList.toggle('error',!!incompatible);
            if (incompatible) hint.textContent = '当前协议或模型不支持所选档位。已保留原选择，请切回原协议或改用其他设置。';
            else if (isMessages) hint.textContent = 'Messages 使用 Claude 原生档位，具体支持范围取决于模型版本和网关。';
            else if (!isOpenAI) hint.textContent = 'Gemini 使用思考 Token 预算，自动表示由模型决定。可用范围和能否关闭取决于具体模型。预算应小于最大输出，为回答留出空间。';
            else if (exact) hint.textContent = (levels ? '' : '此模型 ID 的可用档位未确认。') +
                '通过 ' + routes[route.value] + ' 发送 ' + effort + '。同一网关须支持该接口和模型，兼容网关可能忽略该字段。';
            else if (!effort) hint.textContent = levels?.length===0 ? '此版本没有已确认的原生档位。使用 Token 预算前，请核对模型的推理能力。'
                : (levels ? '按模型版本列出原生档位。' : '此模型 ID 的档位未确认，可按网关支持情况手动选择。') + '默认沿用客户端设置，也可改用 Token 预算。';
            else hint.textContent = 'OpenAI 兼容接口按预算映射 reasoning_effort。1–512 为 minimal，513–1024 为 low，1025–8192 为 medium，更高为 high。关闭或自动不传该字段，模型仍可能自行推理。';
        }
        function checkProtocol() {
            el('protocolWarning').hidden = el('wire').value!=='genai' ||
                !Array.from(selected).some(id=>Object.hasOwn(levelNames,drafts.get(id)?.effort));
        }
        const manualNames=['none','minimal',...full,'ultra'];
        function declaredLevels(id,raw){
            const inferred=availableLevels(id);
            if(el('wire').value!=='openai'||!raw?.trim())return inferred;
            const chosen=[...new Set(raw.toLowerCase().split(/[\s,，]+/).filter(x=>manualNames.includes(x)))];
            if(inferred?.includes('persistent'))chosen.push('persistent');
            return chosen;
        }
        function showDraft() {
            const id = el('modelId').value;
            const draft = drafts.get(id);
            el('allowRow').hidden=el('wire').value!=='openai'||!availableLevels(id)?.includes('persistent');
            const group = el('nativeLevels');
            const levels = el('wire').value!=='genai' ? (declaredLevels(id,draft?.allowedEfforts) ?? full)
                .filter(x=>x!=='persistent') : [];
            group.replaceChildren(...levels.map(level=>new Option(level+' · '+levelNames[level],level)));
            if (Object.hasOwn(levelNames,draft?.effort) && !levels.includes(draft.effort)) {
                const stale = new Option(draft.effort+' · 当前不可用',draft.effort);
                stale.disabled = true;
                group.append(stale);
            }
            group.hidden = !group.childElementCount;
            for (const control of controls) {
                control.setCustomValidity('');
                control.value = draft?.[control.id] ?? '';
            }
            if (!el('effortRoute').value) el('effortRoute').value = el('wire').value==='anthropic'?'messages':el('defaultRoute').value||'chat';
            explainThinking();
            checkProtocol();
        }
        function updateModels() {
            const picker = el('modelId');
            const previous = picker.value;
            picker.replaceChildren(...Array.from(selected,id=>new Option(id,id)));
            if (selected.has(previous)) picker.value = previous;
            el('modelPanel').hidden = !selected.size;
            el('noModel').hidden = !!selected.size;
            el('deepseekInfo').hidden=![...selected].some(id=>/^(?:[^/]+\/)?deepseek(?:-|$)/i.test(id));
            showDraft();
        }
        function rememberDraft(event) {
            if(event.target.id==='allowPersistent')return;
            const draft = {};
            explainThinking();
            for (const control of controls) {
                control.setCustomValidity('');
                draft[control.id] = control.value;
            }
            drafts.set(el('modelId').value,draft);
            checkProtocol();
        }
        el('params').oninput = el('params').onchange = rememberDraft;
        el('modelId').onchange = showDraft;
        el('modelDefaults').onclick = () => {
            drafts.delete(el('modelId').value);
            showDraft();
            notice('已恢复此模型的默认值。保存后生效。');
        };
        function collectOptions() {
            const options = [];
            for (const modelId of selected) {
                const draft = drafts.get(modelId);
                if (!draft) continue;
                const item = {modelId};
                function invalid(key,reason) {
                    el('modelId').value = modelId;
                    showTab(el('paramsTab'));
                    showDraft();
                    if (el('advanced').contains(el(key)))el('advanced').open=true;
                    el(key).setCustomValidity(reason);
                    el(key).reportValidity();
                    notice(modelId + ' · ' + reason,true);
                    return null;
                }
                for (const key of ['displayName','description','provider']) {
                    const text = draft[key]?.trim();
                    if (text) item[key] = text;
                }
                for (const key of booleans) {
                    if (draft[key] === 'true' || draft[key] === 'false') item[key] = draft[key] === 'true';
                }
                for (const key of ['maxTokens','maxOutputTokens','thinkingBudget']) {
                    const raw = draft[key]?.trim() || '';
                    if (key === 'thinkingBudget' ? draft.effort !== 'custom' : !raw) continue;
                    if (!/^\d+$/.test(raw) || Number(raw)<1 || Number(raw)>2147483647)
                        return invalid(key,'请填写 1 至 2147483647 之间的整数。');
                    item[key] = Number(raw);
                }
                if (Object.hasOwn(levelNames,draft.effort)) {
                    if (el('wire').value === 'genai')
                        return invalid('effort','该档位需要 Chat、Responses 或 Messages 协议。');
                    if (draft.effort==='persistent')return invalid('effort','请将默认档位改为普通档，持续推理需在聊天窗口手动确认。');
                    if (!(declaredLevels(modelId,draft.allowedEfforts) ?? full).includes(draft.effort))
                        return invalid('effort','当前模型不支持所选档位，请重新选择。');
                    item.effort = draft.effort;
                    item.effortRoute = el('wire').value==='anthropic'?'messages':draft.effortRoute;
                } else if (draft.effort) {
                    if (draft.effort !== 'custom') item.thinkingBudget = Number(draft.effort);
                    item.supportsThinking = item.thinkingBudget !== 0;
                    if (item.maxOutputTokens && item.thinkingBudget >= item.maxOutputTokens)
                        return invalid(draft.effort==='custom'?'thinkingBudget':'effort','思考预算须小于最大输出，请为回答留出空间。');
                }
                if(el('wire').value==='openai'&&item.effortRoute!=='messages'){
                    if(draft.allowedEfforts?.trim()){
                        const a=[...new Set(draft.allowedEfforts.toLowerCase().split(/[\s,，]+/).filter(Boolean))];
                        if(!a.length||a.some(x=>!manualNames.includes(x)))
                            return invalid('allowedEfforts','请按网关文档填写支持的档位。');
                        item.allowedEfforts=a;
                    }
                    if(draft.allowParallelTools==='true')item.allowParallelTools=true;
                }
                if (Object.keys(item).length>1) options.push(item);
            }
            return options;
        }
        function draw() {
            const filter = el('search').value.trim().toLowerCase();
            const rows = document.createDocumentFragment();
            for (const id of ids) {
                if (!id.toLowerCase().includes(filter)) continue;
                const line = document.createElement('div');
                line.className = 'item';
                const label=document.createElement('label'), title=document.createElement('span');
                const edit=document.createElement('button');
                title.textContent=id;
                edit.textContent='参数 ›';
                edit.setAttribute('aria-label','编辑 '+id+' 的参数');
                edit.hidden=!selected.has(id);
                edit.onclick=()=>{
                    el('modelId').value=id;
                    showDraft();
                    showTab(el('paramsTab'));
                    el('modelId').focus();
                };
                const check = document.createElement('input');
                check.type = 'checkbox';
                check.checked = selected.has(id);
                check.onchange = () => {
                    if (check.checked && selected.size >= 32) {
                        check.checked = false;
                        return notice('最多可添加 32 个自定义模型。',true);
                    }
                    if (check.checked) selected.add(id); else selected.delete(id);
                    edit.hidden=!check.checked;
                    count();
                    updateModels();
                };
                label.append(check,title);
                line.append(label,edit);
                rows.append(line);
            }
            el('search').hidden = ids.length < 6;
            el('empty').hidden = !!rows.childElementCount;
            el('empty').textContent = filter ? '没有匹配的模型。' : '获取列表或手动添加模型。启用前需勾选模型。';
            el('models').replaceChildren(rows);
            count();
        }
        function setKey(retain) {
            keepKey = retain;
            el('key').value = '';
            el('key').placeholder = retain ? '已加密保存，输入新密钥可替换' : '输入网关密钥';
            el('clear').hidden = !retain;
        }
        function resetList(list=[]) {
            el('manual').value = el('search').value = '';
            selected.clear();
            list.forEach(id => selected.add(id));
            ids = [...selected];
            draw();
            updateModels();
        }
        let dirty=false;
        function loadInstance(id,preset='') {
            const p=saved.providers.find(x=>x.id===id)||presets[preset];
            if (id!==saved.id || el('url').value.trim()!==p?.url || el('wire').value!==p?.protocol) imageModels.clear();
            const base={id:'',preset,name:'',enabled:false,hasKey:false,url:'',protocol:'openai',models:[],options:[],route:'chat',allowPersistent:false,omittedImages:0};
            saved={...saved,...base,...p};
            showTab(el('connectionTab'));
            el('advanced').open=el('goalSection').open=false;
            restore();
        }
        function switchInstance(id,preset='') {
            if (!saved || fields.disabled) return;
            if (id===saved.id && (id||preset===saved.preset))return;
            if (dirty) {
                el('instance').value=saved.id||'';
                notice('有未保存的修改。请先保存，或点「还原修改」后切换。',true);
                return;
            }
            loadInstance(id,preset);
        }
        function drawPresets(){
            for (const button of presetButtons) {
                const key=button.dataset.preset;
                const matches=saved.providers.filter(p=>family(p)===key);
                const item=matches.find(p=>p.id===saved.id)||matches.find(p=>p.enabled)||matches[0];
                const configured=!!(item?.hasKey&&item.models.length);
                button.dataset.enabled=String(configured&&item.enabled);
                button.setAttribute('aria-pressed',String(family(saved)===key));
                button.querySelector('small').textContent=!configured?'待配置':
                    (item.enabled?'已启用':'未启用')+' · '+item.models.length+' 个模型';
                button.title=item?item.name+' · '+(item.models.join('、')||'尚未选择模型'):presets[key].models[0]+' · 点击配置';
                button.onclick=()=>item?switchInstance(item.id):switchInstance('',key);
            }
        }
        el('instance').onchange=()=>switchInstance(el('instance').value);
        el('newProvider').onclick=()=>switchInstance('');
        fields.addEventListener('input',e=>{
            if(!['instance','search','modelId'].includes(e.target.id)) {
                if(!dirty)notice('有未保存的修改。');
                dirty=true;
            }
        });
        el('modelDefaults').addEventListener('click',()=>{dirty=true;});
        el('clear').addEventListener('click',()=>{dirty=true;});
        function syncProtocol(){
            el('defaultRouteRow').hidden=el('wire').value!=='openai';
            el('addressRow').classList.toggle('wide',el('defaultRouteRow').hidden);
        }
        function restore() {
            dirty=false;
            drawPresets();
            el('instance').replaceChildren(...saved.providers.map(p=>new Option(p.name+(p.enabled?'':' · 未启用'),p.id)),
                new Option(!saved.id&&saved.preset?'新建 · '+saved.name:'新服务商',''));
            el('instance').hidden=!saved.providers.length;
            el('instance').value=saved.id||'';
            el('name').value=saved.name||'';
            el('restart').hidden=!saved.needsRestart;
            el('defaultRoute').value=saved.route==='responses'?'responses':'chat';
            el('allowPersistent').checked=!!saved.allowPersistent;

            el('mode').textContent = saved.runningCustom ? '当前使用自定义网关' : '当前使用官方模型';
            el('enable').checked = saved.enabled;
            el('url').value = saved.url || '';
            el('wire').value = saved.protocol || 'openai';
            syncProtocol();
            el('goalShortcut').checked = !!saved.goalShortcut;
            drafts.clear();
            for (const item of saved.options || []) {
                const draft = {};
                for (const control of controls) draft[control.id] = String(item[control.id] ?? '');
                const budget = item.supportsThinking === false ? '0' : draft.thinkingBudget;
                if (!draft.effort) draft.effort = Array.from(el('effort').options).some(o=>o.value===budget) ? budget : 'custom';
                if (draft.effort !== 'custom') draft.thinkingBudget = '';
                drafts.set(item.modelId,draft);
            }
            setKey(saved.hasKey);
            resetList(saved.models.filter(id=>!imageModels.has(id)));
            el('omittedImages').textContent=saved.omittedImages?'已隐藏 '+saved.omittedImages+' 个生图专用模型，保存此服务商时会移除。':'';
            el('imageHelp').textContent=saved.omittedImages?'对话模型仍可输入图片。':'可添加支持图片输入的对话模型。此处不支持生成图片。';
            notice(!saved.id&&saved.preset?'已预填示例。请核对模型 ID，填写密钥并开启服务商。':
                saved.needsRestart?'已保存的服务商更改将在重启后生效。':'保存后重启增强版，更新会话模型列表。');
        }
        function addManual() {
            const list = el('manual').value.split(/[,，]/).map(x=>x.trim()).filter(Boolean);
            if (!list.length || list.some(id=>/[\s\p{C}]/u.test(id) || id.length>256))
                return notice('请填写有效模型 ID，不含空格，每项最多 256 个字符。',true);
            const blocked = list.find(id=>imageOnly?.test(id)||imageModels.has(id));
            if (blocked) return notice('无法添加生图专用模型 '+blocked+'。请移除该 ID 后重试。',true);
            if (new Set([...selected,...list]).size > 32) return notice('最多可添加 32 个自定义模型。',true);
            list.forEach(id=>selected.add(id));
            ids = [...new Set([...list,...ids])];
            el('manual').value = el('search').value = '';
            draw();
            updateModels();
            el('models').scrollTop=0;
            notice('已勾选新模型。点击「保存配置」保留选择。');
            return true;
        }
        async function run(action) {
            if (action === 'save' && el('manual').value.trim() && !addManual()) {
                showTab(el('connectionTab'));
                el('manual').focus();
                return;
            }
            const options = action==='save' ? collectOptions() : [];
            if (!options) return;
            fields.disabled = true;
            notice(action==='load'?'正在读取配置…':action==='save'?'正在保存…':'正在获取模型列表…');
            try {
                const result = await invoke(action==='load' ? {action} : {
                    action:action==='save'?'save':'list', enabled:el('enable').checked, url:el('url').value.trim(),
                    providerId:saved?.id||'',revision:saved?.revision||0,name:el('name').value.trim(),
                    route:el('defaultRoute').value,allowPersistent:el('allowPersistent').checked,
                    protocol:el('wire').value, key:el('key').value.trim(), keepKey:keepKey && !el('key').value.trim(),
                    models:Array.from(selected),
                    ...(action==='save' ? {options,preset:saved.preset||'',goalShortcut:el('goalShortcut').checked} : {})
                });
                let filtered='';
                if (result.imageModels) {
                    imageModels=new Set(result.imageModels);
                    if (imageModels.size) filtered='已过滤 '+imageModels.size+' 个生图专用模型。';
                    const removed=[...selected].filter(id=>imageModels.has(id));
                    if (removed.length) {
                        removed.forEach(id=>selected.delete(id));
                        dirty=true;
                        updateModels();
                        filtered+='其中 '+removed.length+' 个已从当前选择移除，尚未保存。';
                    }
                    ids=ids.filter(id=>!imageModels.has(id));
                    draw();
                }
                if (!result.ok) {
                    if(!saved||!el('name').value.trim()||!el('url').value.trim()||(!keepKey&&!el('key').value))showTab(el('connectionTab'));
                    return notice((result.error || '操作失败，请检查增强启动器。')+filtered,true);
                }
                if (action==='save'||action==='load') {
                    saved = result;
                    if (action==='load')loadInstance(saved.id||'',saved.id?'':'openai');
                    else restore();
                    if (action==='save') {
                        setGoalShortcut(saved.goalShortcut);
                        refreshPicker?.();
                        notice(saved.enabled?'已保存。重启增强版后可在会话中选择模型。':'已保存。此服务商未启用，不会出现在会话中。');
                    }
                } else if (action==='fetch') {
                    ids = [...new Set([...selected,...result.models])];
                    el('search').value = '';
                    draw();
                    notice('已获取 '+result.models.length+' 个模型。'+filtered+'勾选需要的模型后保存。');
                } else notice('连接成功，读取到 '+result.models.length+' 个模型。'+filtered+'未调用推理接口。');
            } catch { notice('暂时无法连接增强启动器，请完全退出后重新启动。',true); }
            finally { fields.disabled = false; }
        }
        el('url').oninput = () => {
            imageModels.clear();
            el('omittedImages').textContent='';
            if (keepKey || el('key').value) notice('地址已变更，请重新输入该网关的密钥。');
            setKey(false);
            drafts.clear();
            resetList();
        };
        el('wire').onchange = () => {
            imageModels.clear();
            setKey(false);syncProtocol();showDraft();
            notice('协议变更时请重新输入密钥。');
        };
        el('defaultRoute').onchange = () => {
            if (!Object.hasOwn(levelNames,el('effort').value)) el('effortRoute').value=el('defaultRoute').value;
        };
        el('key').addEventListener('input',()=>imageModels.clear());
        el('allowPersistent').onchange=showDraft;
        el('allowedEfforts').addEventListener('change',()=>queueMicrotask(showDraft));
        el('clear').onclick = () => { imageModels.clear();setKey(false);notice('点击保存后移除密钥。先关闭自定义网关或输入新密钥。'); };
        el('search').oninput = draw;
        el('add').onclick = addManual;
        el('manual').onkeydown = e=>{if (e.key==='Enter' && !e.isComposing) { e.preventDefault(); addManual(); }};
        el('restart').onclick=async event=>{
            if(!event.isTrusted)return;
            if(dirty)return notice('请先保存或还原当前修改。',true);
            const result=await invoke({action:'restart'}).catch(()=>null);
            if(!result?.ok)notice(result?.error||'请从托盘退出增强版 后重新启动。',true);
        };
        el('reset').onclick = () => saved ? loadInstance(saved.id,saved.preset||'') : run('load');
        for(const action of ['save','test','fetch']) el(action).onclick = ()=>run(action);
        run('load');
    }

    function close() {
        if (!content) return;
        const pane = content.parentElement;
        content.remove();
        content = null;
        liveBar?.removeAttribute('data-zh-models');
        if (pane) { pane.removeAttribute('data-zh-models'); pane.scrollTop = oldScroll; }
        nav?.querySelector('button')?.classList.remove('bg-sidebar-secondary');
        nav?.querySelector('button')?.removeAttribute('aria-current');
    }

    function open() {
        const pane = document.querySelector(scroller);
        if (!pane || content?.isConnected) return;
        close();
        const section = document.createElement('section');
        section.id = 'zh-model-settings';
        oldScroll = pane.scrollTop;
        content = section;
        pane.append(section);
        pane.setAttribute('data-zh-models','');
        liveBar.setAttribute('data-zh-models','');
        nav.querySelector('button').classList.add('bg-sidebar-secondary');
        nav.querySelector('button').setAttribute('aria-current','page');
        pane.scrollTop = 0;
        buildPage(section);
    }

    function mount() {
        if (nav?.isConnected && (!content || content.isConnected)) return;
        close();
        const bar = document.querySelector(sidebar);
        if (!bar) return;
        const models = bar.querySelector('[data-testid="settings-nav-item-Models"]');
        const ref = models || bar.querySelector('[data-testid="settings-nav-item-Permissions"],[data-testid="settings-nav-item-Browser"],[data-testid="settings-nav-item-General"]');
        if (!ref || !document.querySelector(scroller)) return;
        if (bar !== liveBar) {
            liveBar = bar;
            bar.addEventListener('click', e => { if (!nav?.contains(e.target)) close(); }, true);
            bar.addEventListener('input',close);
        }
        nav?.remove();
        nav = document.createElement('div');
        nav.className = 'relative group/nav-item mx-2';
        nav.innerHTML = `<button type="button" data-testid="settings-nav-item-CustomModels"
            class="flex items-center gap-1.5 w-full px-2 py-1 rounded-lg cursor-pointer border-none text-left transition-all outline-none hover:bg-sidebar-muted">
            <svg class="text-muted-foreground" aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" stroke="currentColor" fill="none" stroke-width="1.75" stroke-linejoin="round">
              <path d="M12 2 3 7l9 5 9-5zM3 12l9 5 9-5M3 17l9 5 9-5"/></svg>
            <span class="transition-colors select-none truncate flex-1 text-secondary-foreground">自定义模型</span>
        </button>`;
        nav.querySelector('button').addEventListener('click', open);
        const target = ref.parentElement.classList.contains('group/nav-item') ? ref.parentElement : ref;
        if (models) target.after(nav); else target.before(nav);
    }

    async function init() {
        const ready = await invoke({action:'ready'}).catch(()=>null);
        if (!ready?.ok || typeof ready.goalShortcut !== 'boolean') return;
        nativeEffort = ready.nativeEffort === true;
        if (ready.imageOnly) imageOnly=new RegExp(ready.imageOnly,'i');
        const style = document.createElement('style');
        style.textContent = `
          [data-agv2-active] [data-testid="model-selector-trigger"]{display:none!important}
          [data-testid="model-selector-trigger"][data-zh-effort]::after{content:attr(data-zh-effort);font-size:11px;line-height:1.4;
            padding:1px 5px;color:var(--color-muted-foreground,GrayText);border-radius:5px;background:color-mix(in srgb,currentColor 7%,transparent)}
          [data-testid="zh-goal-shortcut"]{position:relative;flex:none;background:none;border:0;border-radius:8px;
            font:inherit;font-size:12px;padding:4px 7px;white-space:nowrap;cursor:pointer;color:var(--color-muted-foreground,inherit)}
          [data-testid="zh-goal-shortcut"]:hover{background:var(--color-sidebar-muted,ButtonFace);color:var(--color-foreground,CanvasText)}
          [data-testid="zh-goal-shortcut"]>.zh-goal-tip{position:absolute;right:0;bottom:100%;padding:6px 10px;white-space:normal;
            width:min(240px,68vw);border-radius:8px;background:var(--color-foreground,CanvasText);color:var(--color-background,Canvas);pointer-events:none}
          [data-testid="settings-main-scroller"][data-zh-models]>:not(#zh-model-settings){display:none!important}
          [data-testid="settings-sidebar"][data-zh-models] button[data-testid^="settings-nav-item-"]:not([aria-current="page"]){background:transparent}
          [data-testid="settings-sidebar"][data-zh-models] button[data-testid^="settings-nav-item-"]:hover{background:var(--color-sidebar-muted)}
          [data-testid="settings-nav-item-CustomModels"]:focus-visible{outline:2px solid currentColor}
          [data-testid="settings-nav-item-CustomModels"][aria-current="page"]>*{color:var(--color-foreground)}`;
        document.head.append(style);
        setGoalShortcut(ready.goalShortcut);
        if (ready.picker?.length) refreshPicker=installChatPicker(ready.picker);
        let scheduled = false;
        const observer = new MutationObserver(records => {
            if (scheduled || (nav?.isConnected && (!content || content.isConnected))) return;
            if (!nav && !records.some(r => Array.from(r.addedNodes).some(n => n.nodeType===1 &&
                    (n.matches(sidebar+','+scroller+','+navButton) || n.querySelector(sidebar+','+scroller+','+navButton))))) return;
            scheduled = true;
            requestAnimationFrame(()=>{scheduled=false;mount();if(!nav?.isConnected)nav=null;});
        });
        observer.observe(document.body,{subtree:true,childList:true});
        document.addEventListener('keydown',e=>{ if (e.key==='Escape' && content) close(); },true);
        mount();
    }
    if (document.readyState==='loading') window.addEventListener('DOMContentLoaded',init,{once:true});
    else init();
})();
