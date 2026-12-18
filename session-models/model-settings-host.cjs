'use strict';
// Only the local desktop Hub can call this IPC. The settings page has no Node or file access.
const { execFile } = require('node:child_process');
const path = require('node:path');
const channel = 'antigravity-zh:model-settings';
let installed = false;

exports.install = function install(electron, hub, pages) {
    if (installed || process.env.ANTIGRAVITY_ZH !== '1' || process.env.AGY_ENHANCED_SETTINGS !== '1') return;
    if (typeof hub.isLocalHubTopFrame !== 'function' || typeof pages.isHubPageUrl !== 'function') return;
    const { ipcMain, session } = electron;
    const gateway = require('./effort-gateway.cjs').hub;
    const runningCustom = !!gateway;
    const stateDir = path.join(process.env.LOCALAPPDATA,'antigravity-diy','data','session-state');
    const choose = gateway ? require('./selection-store.cjs').create(stateDir,gateway) : null;
    const shell = path.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    const helper = path.join(__dirname, 'model-profile.ps1');
    let pending = false, changed=false, restarting=false;
    let goalShortcut = process.env.AGY_ENHANCED_GOAL === '1';
    const failed = {ok:false, error:'无法读取或保存配置，请检查增强启动器文件。'};
    const clients=new Set();
    function notifyOthers(sender) {
        for(const other of clients){
            if(other===sender||other.isDestroyed())continue;
            if(pages.isHubPageUrl(other.getURL(),''))other.send(channel+':changed');
        }
    }
    function invoke(event, request) {
        if (!hub.isLocalHubTopFrame(event) || !pages.isHubPageUrl(event.senderFrame.url, '')) return {ok:false};
        if(request?.action==='ready'&&!clients.has(event.sender)){
            const sender=event.sender;
            clients.add(sender);
            sender.once('destroyed',()=>clients.delete(sender));
        }
        if (request?.action==='ready')return {ok:true,runningCustom,goalShortcut,nativeEffort:true,imageOnly:require('./model-catalog.cjs').imageOnly.source,picker:gateway?.catalog.groups||[]};
        if (['snapshot','stage','commit','abort','preference','adopt'].includes(request?.action)){
            const result=choose ? choose(request,event.sender.id) : {ok:false,error:'请先启用模型并重启增强版。'};
            if(result.ok&&['commit','preference'].includes(request.action))notifyOthers(event.sender);
            return result;
        }
        if(request?.action==='restart' && changed && !pending && !restarting){
            if(gateway?.inFlight?.())return {ok:false,error:'还有处理中的模型请求，请完成后再重启。'};
            restarting=true;
            return electron.dialog.showMessageBox({
                type:'question',title:'重启 Antigravity 增强启动',
                message:'确认重启增强版并载入已保存的模型目录？',
                detail:'这会关闭当前 Antigravity 的所有窗口。请先保存工作，等排队任务结束后再重启。',
                buttons:['取消','重启增强版'],cancelId:0,defaultId:0,noLink:true,
            }).then(({response})=>{
                if(response!==1){restarting=false;return {ok:true,cancelled:true};}
                if(pending||gateway?.inFlight?.()){restarting=false;return {ok:false,error:'还有请求正在处理，请稍后重试。'};}
                const args=['-NoLogo','-NoProfile','-ExecutionPolicy','RemoteSigned',
                    '-File',path.join(__dirname,'..','launch-antigravity.ps1')];
                if (process.env.AGY_DIY_SOURCE) args.push('-AppDir',process.env.AGY_DIY_SOURCE);
                electron.app.relaunch({execPath:shell,args});
                electron.app.quit();
                return {ok:true};
            }).catch(()=>{restarting=false;return {ok:false,error:'请从托盘退出后双击 Start.cmd。'};});
        }
        if (!['load', 'list', 'save'].includes(request?.action)) return {ok:false};
        if (pending) return {ok:false, error:'上一项操作还在进行，请稍后重试。'};
        const body = JSON.stringify({...request, nativeEffort:true});
        if (Buffer.byteLength(body,'utf8') > 65536) return {ok:false,error:'配置内容过长，请减少所选模型。'};
        const env = {...process.env};
        delete env.AGY_LLM_GATEWAY_API_KEY;
        pending = true;
        return new Promise(resolve => {
            const child = execFile(shell, ['-NoLogo','-NoProfile','-NonInteractive','-ExecutionPolicy','RemoteSigned','-File',helper,'-Request'],
                {windowsHide:true, encoding:'utf8', timeout:30000, maxBuffer:1024*1024, env}, (error, stdout) => {
                    try {
                        if (error) return resolve(failed);
                        const r = JSON.parse(stdout.replace(/^\uFEFF/, ''));
                        if (request.action==='list' && Array.isArray(r.imageModels))
                            return resolve({ok:r.ok,models:r.models,imageModels:r.imageModels,error:r.error});
                        if (!r.ok) return resolve({ok:false,error:r.error || failed.error});
                        if (request.action !== 'list') goalShortcut = !!r.goalShortcut;
                        if (request.action==='save'){
                            changed=true;
                            gateway?.settingsSaved(r,request.keepKey===true&&!request.key);
                            notifyOthers(event.sender);
                        }
                        const list=r.providers||[];
                        const selected=list.find(p=>p.id===r.providerId)||list[0]||{};
                        resolve({...selected,ok:true,runningCustom,goalShortcut,needsRestart:changed,providers:list,revision:r.revision,
                            models:r.models||selected.models||[],options:selected.options||[]});
                    } catch { resolve(failed); }
                });
            child.stdin.on('error', () => resolve(failed));
            child.stdin.end(body, 'utf8');
        }).catch(() => failed).finally(() => {pending = false;});
    }
    const ses = session.defaultSession;
    ses.registerPreloadScript({type:'frame', filePath:path.join(__dirname,'model-settings-ui.cjs')});
    ipcMain.handle(channel, invoke);
    installed = true;
};
