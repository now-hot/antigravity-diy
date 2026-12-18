"""Offline disposable integration run. No real provider, profile, message, or user client."""
import json, os, shutil, subprocess, tempfile, time, threading, re, sys
FAILURE="--failure" in sys.argv
FRESH="--fresh" in sys.argv
SETTINGS=FRESH or "--settings" in sys.argv
from http.server import ThreadingHTTPServer, BaseHTTPRequestHandler
from pathlib import Path

ROOT=Path(__file__).resolve().parents[1]
TESTS=ROOT/'.tmp'
seen=[]
class Mock(BaseHTTPRequestHandler):
    def log_message(self,*a):pass
    def do_GET(self):
        self.respond({'object':'list','data':[{'id':'gpt-6.3-astra','object':'model'}]})
    def respond(self,data):
        body=json.dumps(data).encode()
        self.send_response(200)
        self.send_header('Content-Type','application/json')
        self.send_header('Content-Length',str(len(body)))
        self.end_headers();self.wfile.write(body)
    def do_POST(self):
        message=json.loads(self.rfile.read(int(self.headers.get('Content-Length',0))))
        assert self.headers.get('Authorization')=='Bearer isolated-fixture' or self.path.startswith('/v1')
        model=message.get('model','')
        if model not in ('gpt-6.3-astra','claude-opus-4-6','fake-small'):
            self.send_error(400);return
        seen.append((self.path.split('?')[0],model,message.get('reasoning_effort')))
        if FAILURE and self.path=='/v1/responses':
            assert message['reasoning']['experimental']['persistent']['deadline']=='24h'
            assert any(t.get('type')=='clock' for t in message['tools'])
            rejection=json.dumps({'error':{'code':'unsupported_parameter','param':'clock','message':'untrusted-test-string'}}).encode()
            self.send_response(400);self.send_header('Content-Type','application/json')
            self.send_header('Content-Length',str(len(rejection)));self.end_headers()
            self.wfile.write(rejection);return
        if len(seen)==1:time.sleep(12)
        data={'id':'mock-test','object':'chat.completion','model':model,'created':int(time.time()),
          'choices':[{'index':0,'message':{'role':'assistant','content':'offline ok'},'finish_reason':'stop'}],
          'usage':{'prompt_tokens':10,'completion_tokens':2,'total_tokens':12}}
        if not message.get('stream'):
            self.respond(data);return
        data['object']='chat.completion.chunk'
        self.send_response(200);self.send_header('Content-Type','text/event-stream');self.end_headers()
        for text,finish in [('offline ok',None),('','stop')]:
            data['choices']=[{'index':0,'delta':{'role':'assistant','content':text},'finish_reason':finish}]
            self.wfile.write(('data: '+json.dumps(data)+'\n\n').encode())
        self.wfile.write(b'data: [DONE]\n\n')
        self.wfile.flush()

# Instrument only a disposable copy. Keep authentication/bootstrap and all app permissions intact.
HARNESS=r"""
;(()=>{
const {app,webContents,BrowserWindow}=require("electron"), f=require('fs'), path=require('path');
const fixture=process.env.USERPROFILE,folder=path.dirname(fixture);
if(require('os').homedir()!==fixture || !path.basename(folder).startsWith("diy-") ||
    !__dirname.startsWith(folder+path.sep)){app.exit(95);throw Error("isolation")}
app.setPath('userData',path.join(fixture,'AppData','Roaming','Antigravity'));
app.setPath('sessionData',app.getPath('userData'));
f.mkdirSync(path.join(folder,'logs'),{recursive:true});
app.setAppLogsPath(path.join(folder,'logs'));
const result=path.join(folder,"ui.txt");
const emit=x=>f.appendFileSync(result,JSON.stringify(x)+'\n');
emit({fixture:true,settings:!!process.env.AGY_ENHANCED_SETTINGS,custom:!!process.env.AGY_ENHANCED_EFFORT,session:!!process.env.AGY_ENHANCED_SESSION});
const clean=message=>String(message).replace(/[\w.-]{20,}/g,'[...]').slice(0,160);
for(const type of ['warn','error']){const log=console[type];console[type]=(...a)=>{emit({type,message:clean(a[0])});return log.apply(console,a);};}
process.on('uncaughtExceptionMonitor',e=>emit({exception:clean(e.message)}));
process.on('unhandledRejection',e=>emit({rejection:clean(e.message)}));
app.on('before-quit',()=>emit({exit:clean(new Error().stack.split('\n').slice(1,4).join('\n'))}));
app.on('browser-window-created',(_,w)=>{w.setSkipTaskbar(true);w.on('show',()=>{w.hide()});});
app.commandLine.appendSwitch('disable-background-timer-throttling');
app.commandLine.appendSwitch('disable-renderer-backgrounding');
app.commandLine.appendSwitch('disable-background-networking');
app.commandLine.appendSwitch('host-resolver-rules','MAP * ~NOTFOUND, EXCLUDE 127.0.0.1, EXCLUDE localhost');
app.whenReady().then(()=>{
    let attempts=0,done=false;
    const inspect=async()=>{
        if(done)return;
        attempts++;
        for(const w of webContents.getAllWebContents()){
            if(w.isDestroyed()||!/^http:\/\/127\.0\.0\.1:[0-9]+(\/|$)/.test(w.getURL()))continue;
            try{
                const info=await w.executeJavaScript('('+__EVALUATE__.toString()+')()');
                if(!info)continue;
                emit(info);
                if(info.capture){
                    const snap=await w.capturePage(info.capture);
                    if(!snap.isEmpty())f.writeFileSync(path.join(folder,info.preview||'picker.png'),snap.toPNG());
                }
                if(info.complete){done=true;break;}
            }catch(e){emit({rendererError:String(e.name)});}
        }
        if(done||attempts>=37){app.quit();return;}
        setTimeout(inspect,820);
    };
    setTimeout(inspect,1700);
});
setTimeout(()=>{app.exit(0)},39000).unref();
})();
"""
SETTINGS_UI=r"""(function(){
    const find=id=>document.querySelector('[data-testid="'+id+'"]');
    const panel=find('settings-main-scroller');
    if(!panel) {
        if(!window.__opening&&find('settings-button')){find('settings-button').click();window.__opening=true;}
        return {awaiting:'settings',opening:!!window.__opening};
    }
    const link=find('settings-nav-item-CustomModels');
    const section=document.querySelector('#zh-model-settings');
    if(!section){link?.click();return {awaiting:'custom',link:!!link};}
    const root=section.shadowRoot, el=id=>root?.getElementById(id);
    if(!el('presets')||el('save').matches(':disabled'))return {awaiting:'load'};
    const stage=window.__check||0;
    const keys=Array.from(el('presets').children);
    const active=keys.find(b=>b.getAttribute('aria-pressed')==='true')?.dataset.preset;
    const info={stage,active,slots:keys.length,enabled:el('enable').checked,kept:!el('clear').hidden,
        keyEmpty:!el('key').value,wire:el('wire').value,model:el('modelId').value,
        options:el('modelId').length,route:el('defaultRoute').value,
        overflow:panel.scrollWidth-panel.clientWidth,hasLog:!!el('logs'),panel:panel.clientWidth,
        footerVisible:el('save').getBoundingClientRect().bottom<=panel.getBoundingClientRect().bottom+1};
    const rect=panel.getBoundingClientRect();
    if(stage===0||stage===2||stage===4||stage===6) {
        info.preview='settings-app-'+stage+'.png';
        info.capture={x:Math.round(rect.x),y:Math.round(rect.y),width:Math.round(rect.width),height:Math.round(rect.height)};
    }else if(stage===1){keys[1].click();}
    else if(stage===3){keys[2].click();}
    else if(stage===5){el('paramsTab').click();}
    else if(stage===7){keys[0].click();}
    else if(stage===8){info.complete=true;}
    window.__check=stage+1;
    return info;
})"""
EVALUATE=r"""(function(){
    const all=x=>Array.from(document.querySelectorAll(x));
    const node=all('[data-agv2-scope]')[0],chip=all('[data-testid="v2-model-picker"]')[0];
    const picker=chip?.shadowRoot,el=id=>picker?.getElementById(id);
    if(!picker||chip.hidden||!node)return {pending:1,field:!!node,picker:!!picker,locked:node?.dataset.agv2Locked,native:node?.dataset.agv2Selected,options:node?.dataset.agv2Options?.slice(0,216)};
    const editor=all('[data-testid="agent-input-box"] [data-lexical-editor="true"]')[0];
    const send=all('[data-testid="send-button"]')[0];
    const info={
        hasThread:!!node.dataset.agv2Scope,lock:node.dataset.agv2Locked,
        busy:node.dataset.agv2Block,selected:node.dataset.agv2Selected,
        chip:el('trigger').title,open:el('panel').matches(':popover-open'),
        cleanMenu:!el('logs')&&!el('runs')&&!el('panel').textContent.includes('运行记录')&&!node.dataset.agv2Options.includes('gpt-image'),
        canWrite:!!editor,canSend:!!send&&!send.disabled,
        message:el('message').textContent,received:document.body.innerText.includes('offline ok'),
        stage:window.__fixture||0
    };
    if(sessionStorage.getItem('fixture:reload')){
        info.afterReload=true;
        info.complete=!!info.hasThread&&info.chip.includes('fake-small')&&!info.busy&&((window.__ticks=(window.__ticks||0)+1)>=3);
        return info;
    }
    if(info.busy)return info;
    if([1,5,7,12,13,15].includes(info.stage)&&!info.open){el('trigger').click();return info;}
    if(!info.stage){
        el('trigger').click();window.__fixture=1;
    }else if(info.stage===1&&info.open){
        el('list').querySelector('[aria-label*="选择 Demo B gpt"]').click();
        window.__fixture=11;
    }else if(info.stage===11&&info.chip.includes('Demo B')){
        el('trigger').click();window.__fixture=12;
    }else if(info.stage===12&&info.open){
        const options=Array.from(el('level').options);
        info.levels=options.map(x=>x.text);
        el('level').value=options.find(x=>x.text.includes('xhigh')).value;
        el('level').dispatchEvent(new Event('change',{bubbles:true}));
        window.__fixture=2;
    }else if(info.stage===2&&info.chip.includes('xhigh')&&editor){
        editor.focus();document.execCommand('insertText',false,'Return offline ok. No tools.');
        window.__fixture=3;
    }else if(info.stage===3&&info.canSend){
        send.click();window.__fixture=4;
    }else if(info.stage===4&&info.received&&info.hasThread){
        el('trigger').click();window.__fixture=5;
    }else if(info.stage===5&&info.open){
        const opus=el('list').querySelector('[aria-label*="选择 Demo B claude"]');
        info.crossDisabled=el('list').querySelector('[aria-label*="选择 默认服务商 gpt"]').disabled;
        if(!info.crossDisabled)return info;
        info.opus=!!opus;opus?.click();window.__fixture=6;
    }else if(info.stage===6&&info.chip.includes('claude')){
        el('trigger').click();window.__fixture=7;
    }else if(info.stage===7&&info.open){
        const options=Array.from(el('level').options);
        info.levels=options.map(x=>x.text);
        el('level').value=options.find(x=>x.text.includes('max')).value;
        el('level').dispatchEvent(new Event('change',{bubbles:true}));
        window.__fixture=8;
    }else if(info.stage===8&&info.chip.includes('max')&&editor){
        editor.focus();document.execCommand('insertText',false,'Second test. No tools.');
        window.__fixture=9;
    }else if(info.stage===9&&info.canSend){
        send.click();window.__fixture=10;
    }else if(info.stage===10){
        info.queued=all('[data-testid*="queue"]').map(x=>x.dataset.testid).slice(-7);
        el('trigger').click();window.__fixture=13;
    }else if(info.stage===13&&info.open){
        const r=el('panel').getBoundingClientRect();
        info.capture={x:Math.max(0,Math.round(r.x-10)),y:Math.max(0,Math.round(r.y-10)),width:Math.round(r.width+20),height:Math.round(r.height+20)};
        window.__fixture=15;
    }else if(info.stage===15&&info.open){
        el('list').querySelector('[aria-label*="选择 Demo B fake-small"]').click();
        window.__fixture=14;
    }else if(info.stage===14){
        info.queued=all('[data-testid*="queue"]').map(x=>x.dataset.testid).slice(-7);
        if(!info.queued.length&&info.chip.includes('fake-small')&&((window.__ticks=(window.__ticks||0)+1)>2)){
            sessionStorage.setItem('fixture:reload','yes');setTimeout(()=>location.reload(),50);
        }
    }
    return info;
})"""
FAILURE_UI=r"""(function(){
    const all=x=>Array.from(document.querySelectorAll(x));
    const node=all('[data-agv2-scope]')[0],chip=all('[data-testid="v2-model-picker"]')[0];
    const picker=chip?.shadowRoot,el=id=>picker?.getElementById(id);
    if(!picker||chip.hidden||!node)return {pending:1};
    const editor=all('[data-testid="agent-input-box"] [data-lexical-editor="true"]')[0];
    const send=all('[data-testid="send-button"]')[0];
    const info={
        hasThread:!!node.dataset.agv2Scope,lock:node.dataset.agv2Locked,
        busy:node.dataset.agv2Block,selected:node.dataset.agv2Selected,
        chip:el('trigger').title,open:el('panel').matches(':popover-open'),
        canWrite:!!editor,canSend:!!send&&!send.disabled,
        message:el('message').textContent,received:document.body.innerText.includes('offline ok'),
        stage:window.__fixture||0
    };
    if(info.stage===0 && !info.busy){
        el('trigger').click();window.__fixture=1;
    }else if(info.stage===1 && info.open){
        el('level').value=Array.from(el('level').options).find(x=>x.text.includes('24h')).value;
        el('level').dispatchEvent(new Event('change',{bubbles:true}));window.__fixture=2;
    }else if(info.stage===2){
        const confirm=Array.from(picker.querySelectorAll('button')).find(x=>x.textContent.includes('确认启用持续推理')&&!x.hidden);
        if(confirm){confirm.click();window.__fixture=3;}
    }else if(info.stage===3&&info.chip.includes('persistent')&&editor){
        editor.focus();document.execCommand('insertText',false,'This is a local test. Do not use tools.');window.__fixture=4;
    }else if(info.stage===4&&info.canSend){
        send.click();window.__fixture=5;
    }else if(info.stage===5&&info.hasThread){
        if(!info.open)el('trigger').click();
        else if(info.message.includes('400')&&info.message.includes('clock')){
            el('level').value=Array.from(el('level').options).find(x=>x.text.endsWith('low')).value;
            el('level').dispatchEvent(new Event('change',{bubbles:true}));window.__fixture=6;
        }else if((window.__wait=(window.__wait||0)+1)%2===0)el('close').click();
    }else if(info.stage===6&&info.chip.includes('low')&&editor){
        editor.focus();document.execCommand('insertText',false,'Confirm the new model choice.');window.__fixture=7;
    }else if(info.stage===7&&info.canSend){
        send.click();window.__fixture=8;
    }else if(info.stage===8&&info.received&&info.chip.includes('low')){
        info.complete=true;
    }
    return info;
})"""
def run(d,port):
    assert d.resolve().parent==TESTS.resolve()
    real=Path(os.environ.get('ANTIGRAVITY_APP_DIR',Path(os.environ['LOCALAPPDATA'])/'Programs/antigravity'))
    for name in ['tools','session-models']:
        shutil.copytree(ROOT/name,d/name)
    script=d/'launch-antigravity.ps1'
    shutil.copyfile(ROOT/script.name,script)
    home=d/'home'
    env={k:v for k,v in os.environ.items() if k.upper() in ('PATH','PATHEXT','SYSTEMROOT','WINDIR','COMSPEC','PROGRAMDATA','SYSTEMDRIVE','PROGRAMFILES','PROGRAMFILES(X86)','NUMBER_OF_PROCESSORS','PROCESSOR_ARCHITECTURE','PSMODULEPATH')}
    for key,rel in [('USERPROFILE',''),('HOME',''),('APPDATA','AppData/Roaming'),('TEMP','tmp'),('TMP','tmp')]:
        (home/rel).mkdir(exist_ok=True,parents=True)
        env[key]=str(home/rel)
    env.update(HTTP_PROXY='http://127.0.0.1:1',HTTPS_PROXY='http://127.0.0.1:1',NO_PROXY='localhost,127.0.0.1,::1')
    env['LOCALAPPDATA']=str(d/'L')
    env['ProgramData']=str(d/'system')
    (d/'system').mkdir()
    (d/'L').mkdir()
    ps=['powershell.exe','-NoLogo','-NoProfile','-NonInteractive','-ExecutionPolicy','RemoteSigned','-File']
    subprocess.run([*ps,str(script),'-AppDir',str(real),'-PrepareOnly'],cwd=d,env=env,timeout=90,check=True)
    runtime,=(d/'L/antigravity-diy/cache').iterdir()
    assert runtime.resolve().is_relative_to(d.resolve())
    dist=runtime/'resources/app/dist'
    data_root=d/'L/antigravity-diy/data'
    assert not data_root.exists()
    cfg=home/'.gemini/config'
    (cfg/'projects/sample').mkdir(parents=True)
    (cfg/'projects/sample/.continuity').write_text('existing-project')
    (cfg/'.migrated').write_text('')
    (cfg/'config.json').write_text('{}')
    main=dist/'main.js'
    assert 'setAsDefaultProtocolClient(' not in main.read_text('utf8')
    task=SETTINGS_UI if SETTINGS else FAILURE_UI if FAILURE else EVALUATE
    main.write_text('"use strict";\n'+HARNESS.replace('__EVALUATE__',task)+'\n'+main.read_text('utf8'),encoding='utf8')
    ls=dist/'lsDefaults.js'
    ls.write_text(re.sub('https://[a-z.-]+googleapis.com','http://127.0.0.1:1',ls.read_text('utf8')),encoding='utf8')
    # Only the disposable test runtime carries the offline UI harness.
    import hashlib
    marker=runtime/'ready.json'
    manifest=json.loads(marker.read_text('utf8'))
    manifest[r'resources\app\dist\main.js']=hashlib.sha256(main.read_bytes()).hexdigest()
    marker.write_text(json.dumps(manifest),encoding='utf8')
    ui=d/'session-models/model-settings-ui.cjs'
    ui.write_text(ui.read_text('utf8').replace("mode:'closed'","mode:'open'"),encoding='utf8')
    data={'action':'save','revision':0,'name':'Demo A','url':f'http://127.0.0.1:{port}','key':'synthetic-fixture','protocol':'openai',
          'enabled':True,'models':['gpt-6.3-astra','claude-opus-4-6','fake-small'],'options':[],'allowPersistent':True}
    if FRESH:
        data={'action':'load'}
    elif not FAILURE:
        # Simulate the pre-update encrypted single-provider configuration, with its original raw model IDs.
        oldProfile=d/'seed-legacy.ps1'
        oldProfile.write_text("""$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'session-models/model-profile.ps1')
$legacy=[Console]::In.ReadToEnd() | ConvertFrom-Json
Save-GatewayProfile $legacy
""",encoding='utf-8-sig')
        previous={k:data[k] for k in ['enabled','url','key','protocol','models','options']}
        previous['models']=['gpt-image-2.6-flare',*previous['models'],'gpt-image-2.6-sunburst']
        if SETTINGS:previous['models']=['gpt-6.3-astra','gpt-reserve','gpt-image-2.6-flare','gpt-image-2.6-sunburst']
        previous['quickPicker']=True
        subprocess.run([*ps,str(oldProfile)],cwd=d,env=env,input=json.dumps(previous).encode(),capture_output=True,timeout=15,check=True)
        data={'action':'load'}
    p=subprocess.run([*ps,str(d/'session-models/model-profile.ps1'),'-Request'],cwd=d,env=env,input=json.dumps(data).encode(),capture_output=True,timeout=15)
    info=json.loads(p.stdout.decode('utf8'))
    assert info['ok'], info.get('error')
    if FRESH:
        assert info['providers']==[] and not data_root.exists()
    elif not FAILURE:
        assert info['providers'][0]['id']=='primary' and info['providers'][0]['hasKey']
        assert info['providers'][0]['omittedImages']==2
        assert info['providers'][0]['models']==(['gpt-6.3-astra','gpt-reserve'] if SETTINGS else ['gpt-6.3-astra','claude-opus-4-6','fake-small'])
    data=dict(action='save',protocol='openai',enabled=True,options=[],models=['gpt-6.3-astra','claude-opus-4-6','fake-small'],name='Demo B',revision=info['revision'],url=f'http://127.0.0.1:{port}/second',key='isolated-fixture',allowPersistent=False)
    if not SETTINGS:
        q=subprocess.run([*ps,str(d/'session-models/model-profile.ps1'),'-Request'],cwd=d,env=env,input=json.dumps(data).encode(),capture_output=True,timeout=15)
        assert json.loads(q.stdout.decode('utf8'))['ok']
    rawProfile=None if FRESH else (data_root/'gateway-profile.dat').read_bytes()
    storage=home/'AppData/Roaming/Antigravity'
    storage.mkdir(parents=True,exist_ok=True)
    (storage/'app_storage.json').write_text(json.dumps({'sessionPickerThemeMarker':'existing-theme'}))
    source=script.read_text('utf-8-sig').replace('$child.Dispose()',"$child.WaitForExit(48000) | Out-Null\n        if ($child.HasExited) { Write-Host ('fixture exit ' + $child.ExitCode) }\n        $child.Dispose()")
    source=source.replace('$startInfo.UseShellExecute = $false',"""$startInfo.UseShellExecute = $false
    $startInfo.Arguments='--user-data-dir="' + (Join-Path $env:APPDATA 'Antigravity') + '"'""")
    # The fixture has a separate Electron userData, home and language-service state.
    # Only another process from this same disposable runtime can share its profile.
    assert '--user-data-dir=' in source and Path(env['USERPROFILE']).resolve()==d.resolve()/'home'
    source=source.replace('(Get-Process -Name Antigravity -ErrorAction SilentlyContinue)',
        '(Get-Process -Name Antigravity -ErrorAction SilentlyContinue | Where-Object { $_.Path -eq (Join-Path $runtime "Antigravity.exe") })')
    script.write_text(source,encoding='utf-8-sig')
    p=subprocess.run([*ps,str(script),'-AppDir',str(real),'-SkipProxyCheck'],cwd=d,env=env,stdin=subprocess.DEVNULL,capture_output=True,
        creationflags=subprocess.CREATE_NO_WINDOW,timeout=62)
    if p.returncode!=0:print('test launch code',p.returncode,p.stdout.decode('utf8','replace')[-500:],p.stderr.decode('utf8','replace')[-400:])
    if os.environ.get('AGY_TEST_PREVIEW')=='1':
        for f in d.glob('*.png'):shutil.copyfile(f,ROOT/'tests'/f.name)
    print('launcher',p.returncode,'child',re.findall(rb'fixture exit [-0-9]+',p.stdout))
    datafile=d/'ui.txt'
    rows=[json.loads(s) for s in datafile.read_text('utf8').splitlines()] if datafile.exists() else []
    print('profile directories',[p.name for p in (home/'.gemini').glob('*')])
    print('gateway interactions',seen)
    unique=[]
    for r in rows:
        if r not in unique:unique.append(r)
    print('UI states',json.dumps(unique[-2:],ensure_ascii=False)[:4700])
    if FRESH:
        assert not data_root.exists(),'Previewing presets should not create personal data'
    else:
        assert (data_root/'gateway-profile.dat').read_bytes()==rawProfile,'Unexpected silent migration on boot'
    assert json.loads((storage/'app_storage.json').read_text('utf8')).get('sessionPickerThemeMarker')=='existing-theme','Profile preference marker missing'
    if not any(x.get('complete') for x in rows):print('events',str(unique)[:1600])
    assert (cfg/'projects/sample/.continuity').read_text()=='existing-project'
    if not (home/'.gemini/antigravity').exists():
        print('local diagnostic', [x.name for x in (d/'logs').glob('*')], [x.name for x in (home/'AppData/Roaming/Antigravity').glob('*')][:7])
        lines=(p.stdout+p.stderr).decode('utf8','replace').splitlines()
        for line in lines[-18:]:
            if re.search(r'error|fail|crash|undefined|invalid|already|lock|running|module',line,re.I):
                print(re.sub(r'[A-Za-z0-9_=.-]{19,}','[redacted]',line)[:180])
    assert (home/'.gemini/antigravity').exists()
    assert not (home/'.gemini/config-antigravity-enhanced').exists()
    assert not (home/'.gemini/config-antigravity-v2').exists()
    assert (home/'AppData/Roaming/Antigravity/app_storage.json').exists()
    if not any(x.get('complete') for x in rows):
        print('log files',[(f.name,f.stat().st_size) for f in (d/'logs').glob('*') if f.is_file()])
        for f in (d/'logs').glob('*.log'):
            lines=[s for s in f.read_text('utf8',errors='replace').splitlines() if re.search(r'(?:failed to start|fatal|panic|unexpected|unknown flag|config.*invalid|missing parameter|Uncaught|TypeError|SyntaxError|Cannot find module|not a function|unhandled rejection|gateway.*(?:error|invalid)|invalid.*gateway)',s,re.I)]
            print(f.name,'errors',len(lines))
            for s in lines[:4]:
                print(re.sub(r'[A-Za-z0-9_=-]{18,}','<redacted>',s)[:250])
        raise RuntimeError('No validated native selection')
    if SETTINGS:
        steps={r['stage']:r for r in rows if 'stage' in r}
        assert seen==[] and all(r['slots']==3 and r['keyEmpty'] and not r['hasLog'] and r['overflow']<=1 and r['footerVisible'] for r in steps.values()),steps
        for i in (0,8):
            r=steps[i]
            assert r['active']=='openai' and r['enabled']==r['kept']==(not FRESH),r
            assert r['options']==(1 if FRESH else 2) and r['route']==('responses' if FRESH else 'chat'),r
        for i,preset,model,wire in [(2,'anthropic','claude-opus-5-5','anthropic'),(4,'deepseek','deepseek-flash','openai')]:
            r=steps[i]
            assert r['active']==preset and r['model']==model and r['wire']==wire and not r['enabled'] and not r['kept'],r
        print('Desktop settings: three presets, no writes or model calls OK, fresh =',FRESH)
        return
    if FAILURE:
        assert seen==[('/v1/responses','gpt-6.3-astra',None),('/v1/chat/completions','gpt-6.3-astra','low')],seen
        assert any('clock' in x.get('message','') and '400' in x.get('message','') for x in rows)
        assert 'untrusted-test-string' not in str(rows)
        print('desktop persistent failure and explicit recovery OK')
        return
    assert any(x.get('stage')==0 and x.get('selected')=='gpt-6.3-astra' for x in rows),'Missing legacy model ID'
    assert any(x[1:]==('gpt-6.3-astra','xhigh') for x in seen), seen
    assert any(x[1:]==('claude-opus-4-6','max') for x in seen),seen
    assert any(x.get('afterReload') and x.get('complete') for x in rows)
    assert any(x.get('stage')==14 and x.get('queued') and 'fake-small' in x['chip'] for x in rows)
    assert len(seen)==2 and all(x[0]=='/second/v1/chat/completions' for x in seen), seen
    state=json.loads((data_root/'session-state/model-selections.json').read_text('utf8'))
    assert any(x.get('open') and x.get('cleanMenu') for x in rows)
    assert all(x['cleanMenu'] for x in rows if 'cleanMenu' in x)
    assert len(state['threads'])==1 and all('runs' not in rec for rec in state['threads'].values())
    print('primary profile layout, original app state, image-only models and run log absent')
    print('desktop smoke OK')
if __name__=='__main__':
    with ThreadingHTTPServer(('127.0.0.1',0),Mock) as server:
        threading.Thread(target=server.serve_forever,daemon=True).start()
        try:
            TESTS.mkdir(exist_ok=True)
            with tempfile.TemporaryDirectory(dir=TESTS,prefix='diy-') as work:
                run(Path(work),server.server_port)
        finally:server.shutdown()
