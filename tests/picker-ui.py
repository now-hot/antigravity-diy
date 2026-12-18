"""Exercise the integrated picker and settings preload in a synthetic offline composer."""
import json,os,shutil,subprocess,tempfile
from pathlib import Path
from playwright.sync_api import sync_playwright,expect

ROOT=Path(__file__).resolve().parents[1]
NODE=r"""
const {catalogFor}=require('./session-models/model-catalog.cjs');
const fake=[{name:'日常',id:'primary',url:'https://demo.invalid',protocol:'openai',enabled:true,route:'chat',
    models:['gpt-6.3-astra','gpt-image-2.6-flare','claude-opus-4-6','simple','openai/gpt-image-2.6-sunburst'],options:[{modelId:'gpt-6.3-astra',allowParallelTools:true}],allowPersistent:true},
    {name:'备用',id:'b'.repeat(32),url:'https://demo2.invalid',protocol:'openai',enabled:true,route:'chat',
    models:['gpt-6.3-astra','another-id'],options:[{modelId:'another-id',displayName:'蓝色模型'}],allowPersistent:false}];
const catalog=catalogFor(fake),status={errors:{},disabled:[],rejected:[]};
require('./session-models/effort-gateway.cjs').hub={catalog,getStatus:()=>status,settingsSaved(){},allowManualRetry(a){status.rejected=[];delete status.errors[a]}};
const sender={id:1,once(){},isDestroyed(){return false;},send(){},getURL(){return 'http://127.0.0.1:20001/';}};
let invoke,undo=false;
const electron={ipcMain:{handle:(name,fn)=>{invoke=fn}},app:{getPath(){return process.cwd()}},
    session:{defaultSession:{registerPreloadScript(){}}}};
process.env.ANTIGRAVITY_ZH='1';process.env.AGY_ENHANCED_SETTINGS='1';process.env.AGY_LLM_GATEWAY_URL='http://127.0.0.1:1';
require('./session-models/model-settings-host.cjs').install(electron,{isLocalHubTopFrame:()=>true},{isHubPageUrl:()=>true});
const lines=require('readline').createInterface({input:process.stdin});
lines.on('line',async s=>{
    const req=JSON.parse(s);
    let result;
    if(req.action==='fixture'){
        if(req.status)Object.assign(status,req.status);undo=!!req.undo;result={ok:true};
    }else if(req.action==='list'){
        const server=require('node:http').createServer((q,res)=>{
            res.setHeader('content-type','application/json');
            res.end(JSON.stringify({data:[{id:'gpt-image-2.6-sunburst'},{id:'art-alias',output_modalities:['image']},
                {id:'vision-chat',input_modalities:['text','image'],output_modalities:['text']}]}));
        });
        await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
        try {
            result=await invoke({sender,senderFrame:{url:sender.getURL()}},{...req,url:'http://127.0.0.1:'+server.address().port});
        }finally{server.close()}
    }else if(req.action==='commit'&&undo){undo=false;result={ok:false,error:'保存失败，测试回滚'};}
    else result=await invoke({sender,senderFrame:{url:sender.getURL()}},req);
    process.stdout.write(JSON.stringify(result)+'\n');
});
"""
HTML="""<!doctype html><html lang="zh"><meta charset="utf-8">
<style>
:root{font:14px system-ui;--color-border:#d3d7de;--color-foreground:#252832;--color-muted-foreground:#606978;--color-background:#fff}
body{margin:auto;max-width:760px;background:#f7f8fa}main{padding:10px;min-width:0}
article{margin-top:15px;background:white;border:1px solid #ccd1d6;border-radius:18px;padding:18px}
[contenteditable]{min-height:42px}
[data-testid="input-box-bottom-toolbar"]{display:flex;justify-content:space-between;gap:6px;align-items:center}
#terminal{margin:14px 8px}aside{padding:16px 0}h2{font-size:16px;font-weight:500}
</style>
<body><main><h2>会话测试</h2>
<section id="fixture"></section><input class="xterm" id="terminal">
<aside data-testid="settings-sidebar"><button data-testid="settings-nav-item-Models">模型</button></aside>
<section data-testid="settings-main-scroller"></section></main></body></html>"""
INIT=r"""
({groups})=>{
 window.require=()=>({ipcRenderer:{invoke:(name,data)=>window.fixtureIPC(data),on(){}}});
 window.sends=0;
 const options=groups.flatMap(g=>g.choices.map(c=>c.label));
 function composer(thread,project,id){
    const host=document.createElement('article');
    host.innerHTML='<div data-testid="agent-input-box"><div contenteditable="true" data-lexical-editor="true">保存我的草稿</div><div data-testid="input-box-bottom-toolbar"><div class="slot"><button data-testid="model-selector-trigger">模型</button></div><button data-testid="send-button">发送</button></div></div>';
    host.id=id;
    const item=host.querySelector('.slot');
    Object.assign(item.dataset,{agv2Scope:thread,agv2Project:project,agv2Options:JSON.stringify(options),
       agv2Selected:options[0],agv2Locked:'0'});
    item.addEventListener('agv2-choose',e=>{
        if(options.includes(e.detail)){e.preventDefault();item.dataset.agv2Selected=e.detail;}
    });
    host.querySelector('[data-testid="send-button"]').onclick=()=>window.sends++;
    document.getElementById('fixture').append(host);
 }
 window.composer=composer;
 composer('','alpha','one');
 composer('existing','beta','two');
}
"""
def exercise(page,request):
    failures=[]
    page.on('pageerror',lambda e: failures.append(str(e)))
    page.set_default_timeout(5400)
    page.route('**/*',lambda r:r.fulfill(status=200,body=HTML,content_type='text/html') if r.request.url=='http://127.0.0.1:20001/' else r.abort())
    page.expose_function('fixtureIPC',request)
    page.goto('http://127.0.0.1:20001/',wait_until='networkidle')
    catalog=request({'action':'ready'})['picker']
    assert len(catalog)==5 and all('gpt-image' not in g['model'] for g in catalog)
    page.evaluate(INIT,{'groups':catalog})
    source=(ROOT/'session-models/model-settings-ui.cjs').read_text('utf8').replace("mode:'closed'","mode:'open'").replace("mode: 'closed'","mode: 'open'")
    page.add_script_tag(content=source)
    a,b=page.locator('#one'),page.locator('#two')
    trigger,other=a.locator('#trigger'),b.locator('#trigger')
    panel=a.locator('#panel')
    def select(context,name):
        context.locator('[aria-label="选择 '+name+'"]').click()
    def choose_effort(context,level):
        target=context.locator('#level')
        value=target.locator('option').evaluate_all("(opts,needle)=>opts.find(o=>o.text.endsWith(needle))?.value",level)
        assert value,level
        target.select_option(value=value)
    def check_closed(context):
        expect(context.locator('#panel')).not_to_be_visible()
        expect(context.locator('.slot')).not_to_have_attribute('data-agv2-block',__import__('re').compile('.+'))
    expect(trigger).to_be_visible()
    expect(other).to_be_visible()
    check_closed(b)
    expect(page.locator('[data-testid="model-selector-trigger"]').first).not_to_be_visible()
    page.locator('#terminal').press('Control+Shift+M')
    expect(panel).not_to_be_visible()
    a.locator('[contenteditable]').press('Control+Shift+M')
    expect(panel).to_be_visible()
    expect(panel.locator('#runs,#logs')).to_have_count(0)
    expect(panel).not_to_contain_text('运行记录')
    expect(panel).not_to_contain_text('gpt-image')
    a.locator('#tabs').get_by_text('日常').click()
    search=a.locator('#search')
    search.fill('another-id')
    expect(a.locator('.main')).to_have_count(1)
    expect(a.locator('.main')).to_contain_text('蓝色模型')
    search.dispatch_event('keydown',{'key':'Enter','isComposing':True})
    expect(panel).to_be_visible()
    search.press('Escape')
    expect(panel).not_to_be_visible()
    expect(a.locator('[contenteditable]')).to_have_text('保存我的草稿')
    trigger.click()
    a.locator('[aria-label="收藏 蓝色模型"]').click()
    expect(a.locator('[aria-label="取消收藏 蓝色模型"]')).to_be_visible()
    a.locator('[aria-label="置顶 蓝色模型"]').click()
    expect(a.locator('.main').first).to_contain_text('蓝色模型')
    a.locator('[aria-label="隐藏模型 蓝色模型"]').click()
    expect(a.locator('[aria-label="选择 备用 蓝色模型"]')).to_have_count(0)
    a.locator('#tabs').get_by_text('隐藏').click()
    a.locator('[aria-label="恢复显示 蓝色模型"]').click()
    expect(a.locator('.main')).to_have_count(0)
    a.locator('#tabs').get_by_text('全部').click()
    search.fill('another')
    search.press('ArrowDown');page.keyboard.press('Enter')
    check_closed(a)
    expect(trigger).to_contain_text('蓝色模型')
    trigger.click()
    expect(a.locator('#effortField')).to_be_hidden()
    a.locator('#project').click()
    expect(a.locator('#project')).to_have_text('恢复项目继承')
    select(a,'日常 gpt-6.3-astra');check_closed(a)
    trigger.click()
    choose_effort(a,'xhigh');check_closed(a)
    expect(trigger).to_contain_text('xhigh')
    trigger.click()
    expect(a.locator('#parallelField')).to_be_visible()
    a.locator('#parallel').click()
    check_closed(a)
    expect(trigger).to_contain_text('并行')
    trigger.click()
    a.locator('#parallel').click()
    check_closed(a)
    expect(trigger).to_contain_text('串行')
    trigger.click()
    select(a,'日常 simple');check_closed(a)
    trigger.click()
    expect(a.locator('#parallelField')).to_be_hidden()
    select(a,'日常 gpt-6.3-astra');check_closed(a)
    expect(trigger).to_contain_text('串行')
    expect(other).to_contain_text('默认')
    trigger.click()
    a.locator('#global').click()
    expect(a.locator('#global')).to_have_text('清除全局默认')
    expect(a.locator('#level option')).to_have_count(7)
    a.locator('#resetParallel').click();check_closed(a)
    trigger.click()
    choose_effort(a,'24h')
    expect(a.get_by_text('确认启用持续推理',exact=True)).to_be_visible()
    a.locator('#close').click()
    expect(trigger).to_contain_text('xhigh')
    trigger.click()
    choose_effort(a,'24h')
    a.get_by_text('确认启用持续推理',exact=True).click()
    check_closed(a)
    expect(trigger).to_contain_text('persistent')
    alias=next(c['alias'] for c in catalog[0]['choices'] if c['effort']=='persistent')
    request({'action':'fixture','status':{'rejected':[alias],'errors':{alias:'HTTP 400 · clock'}}})
    trigger.click()
    expect(a.locator('#message')).to_contain_text('HTTP 400')
    a.locator('#close').click()
    a.locator('[data-testid="send-button"]').click()
    expect(panel).to_be_visible()
    assert page.evaluate('window.sends')==0
    a.get_by_text('重新允许此档位…',exact=True).click()
    a.get_by_text('确认恢复持续推理，下次手动发送',exact=True).click()
    check_closed(a)
    assert request({'action':'snapshot'})['rejected']==[]
    trigger.click()
    select(a,'日常 claude-opus-4-6');check_closed(a)
    trigger.click()
    choose_effort(a,'max');check_closed(a)
    expect(trigger).to_contain_text('max')
    other.click()
    expect(b.locator('[aria-label="选择 备用 gpt-6.3-astra"]')).to_be_disabled()
    request({'action':'fixture','undo':True})
    select(b,'日常 claude-opus-4-6')
    expect(b.locator('#message')).to_contain_text('测试回滚')
    expect(other).to_contain_text('gpt-6.3-astra')
    select(b,'日常 claude-opus-4-6');check_closed(b)
    expect(other).to_contain_text('claude-opus-4-6')
    page.evaluate("""()=>{document.querySelector('#two').remove();window.composer('existing','beta','two');
      window.composer('','alpha','three');window.composer('','beta','four')}""")
    expect(other).to_contain_text('claude-opus-4-6')
    expect(page.locator('#three #trigger')).to_contain_text('蓝色模型')
    expect(page.locator('#four #trigger')).to_contain_text('xhigh')
    other.click()
    b.locator('#list').evaluate("""list=>{
      list.querySelector('[aria-label="选择 日常 simple"]').click()
      list.querySelector('[aria-label="选择 日常 gpt-6.3-astra"]').click()
    }""")
    check_closed(b)
    expect(other).to_contain_text('gpt-6.3-astra')
    saved_alias=request({'action':'snapshot','thread':'existing'})['selected']
    assert saved_alias in [x['alias'] for x in catalog[0]['choices']]
    print('rapid click saved the last model')
    assert not failures,failures
    print('UI: search, keyboard, IME, draft, favorites, hide/show, pin, effort, persistence guard, 400, rollback, project/global, restore OK')
    page.locator('[data-testid="settings-nav-item-CustomModels"]').click()
    settings=page.locator('#zh-model-settings')
    def setting(id):return settings.locator('#'+id)
    def preset(name):return settings.locator('[data-preset="'+name+'"]')
    def preview(name):
        if os.environ.get('AGY_SETTINGS_PREVIEW')=='1':
            settings.screenshot(path=ROOT/'tests'/('settings-'+name+'.png'),animations='disabled')
    expect(setting('name')).to_be_enabled()
    expect(setting('presets').locator('button')).to_have_count(3)
    expect(setting('presets').locator('b')).to_have_text(['Codex / GPT','Claude','DeepSeek'])
    expect(preset('openai')).to_have_attribute('aria-pressed','true')
    expect(setting('name')).to_have_value('Codex / GPT')
    expect(setting('url')).to_have_value('https://api.openai.com/v1')
    expect(setting('enable')).not_to_be_checked()
    expect(setting('defaultRoute')).to_have_value('responses')
    expect(setting('models')).to_contain_text('gpt-6.3-astra')
    preset('anthropic').click()
    expect(setting('wire')).to_have_value('anthropic')
    expect(setting('defaultRouteRow')).to_be_hidden()
    expect(setting('url')).to_have_value('https://api.anthropic.com')
    expect(setting('models')).to_contain_text('claude-opus-5-5')
    expect(setting('enable')).not_to_be_checked()
    preset('deepseek').click()
    expect(setting('url')).to_have_value('https://api.deepseek.com')
    expect(setting('defaultRoute')).to_have_value('chat')
    expect(setting('models')).to_contain_text('deepseek-flash')
    expect(setting('enable')).not_to_be_checked()
    expect(setting('key')).to_have_value('')
    setting('connectionTab').press('ArrowRight')
    expect(setting('paramsTab')).to_be_focused()
    expect(setting('allowRow')).to_be_hidden()
    expect(setting('allowedEfforts')).to_have_value('none,low,high,max')
    expect(setting('supportsThoughtCirculation')).to_have_value('true')
    expect(setting('nativeLevels').locator('option')).to_have_count(4)
    setting('paramsTab').press('Home')
    expect(setting('connection')).to_be_visible()
    assert request({'action':'load'})['providers']==[]
    preset('openai').click()
    setting('newProvider').click()
    expect(setting('name')).to_have_value('')
    expect(setting('models')).to_be_empty()
    setting('name').fill('实例 A')
    setting('url').fill('https://gateway-a.invalid')
    setting('key').fill('dummy-local-only')
    setting('enable').check()
    expect(settings.get_by_text('可添加支持图片输入的对话模型。',exact=False)).to_be_visible()
    for model,action in [('gpt-image-2.6-flare','add'),('gpt-6.3-astra，openai/GPT-IMAGE-2.6-sunburst','save')]:
        setting('manual').fill(model)
        setting(action).click()
        expect(setting('message')).to_contain_text('无法添加生图专用模型')
        expect(setting('count')).to_contain_text('0 / 32')
        expect(setting('manual')).to_have_value(model)
    assert not request({'action':'load'})['providers']
    setting('manual').fill('art-alias')
    setting('add').click()
    expect(setting('count')).to_contain_text('1 / 32')
    setting('fetch').click()
    expect(setting('message')).to_contain_text('已过滤 2 个生图专用模型',timeout=10000)
    expect(setting('models')).to_contain_text('vision-chat')
    expect(setting('models')).not_to_contain_text('art-alias')
    expect(setting('models')).not_to_contain_text('gpt-image')
    expect(setting('count')).to_contain_text('0 / 32')
    setting('manual').fill('art-alias')
    setting('manual').press('Enter')
    expect(setting('message')).to_contain_text('无法添加生图专用模型')
    print('UI: run log removed, image add, save, discovery, opaque alias and image-input chat filtering OK')
    setting('manual').fill('gpt-6.3-astra,claude-opus-4-6')
    setting('add').click()
    setting('models').get_by_role('button',name='编辑 gpt-6.3-astra 的参数').click()
    expect(setting('allowRow')).to_be_visible()
    setting('modelId').select_option(value='gpt-6.3-astra')
    setting('allowedEfforts').fill('low,xhigh,ultra')
    setting('allowedEfforts').press('Tab')
    setting('allowParallelTools').select_option('true')
    setting('save').click()
    expect(setting('message')).to_contain_text('已保存',timeout=10000)
    expect(setting('key')).to_have_value('')
    setting('newProvider').click()
    expect(setting('name')).to_have_value('')
    setting('name').fill('实例 B')
    setting('url').fill('https://gateway-b.invalid')
    setting('key').fill('fake-only-b')
    setting('enable').check()
    setting('manual').fill('gpt-6.3-astra')
    setting('save').click()
    expect(setting('message')).to_contain_text('已保存',timeout=10000)
    expect(setting('instance').locator('option')).to_have_count(3)
    setting('instance').select_option(label='实例 A')
    expect(setting('name')).to_have_value('实例 A')
    expect(setting('count')).to_contain_text('2 / 32')
    setting('name').fill('临时草稿')
    setting('instance').select_option(label='实例 B')
    expect(setting('name')).to_have_value('临时草稿')
    expect(setting('message')).to_contain_text('未保存')
    setting('reset').click()
    setting('instance').select_option(label='实例 B')
    expect(setting('count')).to_contain_text('1 / 32')
    settings_data=request({'action':'load'})
    assert len(settings_data['providers'])==2 and 'dummy-local-only' not in str(settings_data)
    param=settings_data['providers'][0]['options'][0]
    assert param['allowedEfforts']==['low','xhigh','ultra'] and param['allowParallelTools'] is True,param
    assert not failures,failures
    print('Settings: new provider, encrypted profile, instance switch, draft retention OK')
    expect(preset('openai')).to_have_attribute('aria-pressed','true')
    expect(preset('openai')).to_contain_text('已启用')
    expect(setting('url')).to_have_value('https://gateway-b.invalid')
    expect(setting('defaultRoute')).to_have_value('chat')
    expect(setting('clear')).to_be_visible()
    # Two instances with the same family remain distinct. An unconfigured preset must get no key.
    preset('anthropic').click()
    expect(setting('key')).to_have_value('')
    expect(setting('clear')).to_be_hidden()
    expect(setting('name')).to_have_value('Claude')
    setting('key').fill('synthetic-fixture-c')
    preset('deepseek').click()
    expect(setting('message')).to_contain_text('未保存')
    expect(setting('name')).to_have_value('Claude')
    expect(setting('key')).to_have_value('synthetic-fixture-c')
    setting('reset').click()
    expect(setting('key')).to_have_value('')
    expect(setting('models')).to_contain_text('claude-opus-5-5')
    setting('name').fill('备用代码助手')
    setting('key').fill('synthetic-fixture-c')
    setting('enable').check()
    setting('save').click()
    expect(setting('message')).to_contain_text('已保存',timeout=10000)
    expect(preset('anthropic')).to_contain_text('已启用')
    preset('deepseek').click()
    expect(setting('clear')).to_be_hidden()
    expect(setting('enable')).not_to_be_checked()
    preview('deepseek')
    setting('paramsTab').click()
    preview('parameters')
    setting('advanced').locator('summary').click()
    setting('maxTokens').fill('0')
    setting('connectionTab').click()
    setting('save').click()
    expect(setting('message')).to_contain_text('请填写 1')
    expect(setting('maxTokens')).to_be_visible()
    setting('reset').click()
    setting('key').fill('synthetic-fixture-d')
    setting('enable').check()
    setting('save').click()
    expect(setting('message')).to_contain_text('已保存',timeout=10000)
    state=request({'action':'load'})
    assert len(state['providers'])==4
    c,d=state['providers'][-2:]
    assert (c['preset'],c['route'],c['models'])==('anthropic','messages',['claude-opus-5-5'])
    assert (d['preset'],d['route'],d['models'])==('deepseek','chat',['deepseek-flash'])
    assert d['options'][0]['allowedEfforts']==['none','low','high','max'] and d['options'][0]['supportsThoughtCirculation']
    assert all(key not in str(state) for key in ['synthetic-fixture-c','synthetic-fixture-d'])
    page.locator('[data-testid="settings-nav-item-Models"]').click()
    page.locator('[data-testid="settings-nav-item-CustomModels"]').click()
    expect(setting('name')).to_be_enabled()
    preset('anthropic').click()
    expect(setting('name')).to_have_value('备用代码助手')
    expect(setting('key')).to_have_value('')
    expect(setting('clear')).to_be_visible()
    preset('openai').click()
    expect(setting('name')).to_have_value('实例 A')
    expect(setting('defaultRoute')).to_have_value('chat')
    expect(setting('url')).to_have_value('https://gateway-a.invalid')
    preview('classic')
    page.add_style_tag(content=':root{color-scheme:dark;--color-border:#333538;--color-foreground:#e5e7ea;--color-muted-foreground:#a7a9b0;--color-background:#18191b}body{background:#18191b}')
    preset('deepseek').click()
    preview('dark')
    for width in (560,400,350,316):
        page.set_viewport_size(dict(width=width,height=720))
        for tab in ['connectionTab','paramsTab']:
            setting(tab).click()
            overflow=settings.evaluate('(h)=>h.scrollWidth-h.clientWidth')
            assert overflow<=1,(width,tab,overflow)
        setting('connectionTab').click()
        if width==400:preview('narrow')
    assert not failures,failures
    print('Settings: presets, separate credentials, tabs, initial state, parameter validation, re-open and responsive layout OK')
def main():
    with tempfile.TemporaryDirectory(dir=ROOT/'tests',prefix='ui-') as folder:
        shutil.copytree(ROOT/'session-models',Path(folder)/'session-models')
        node=subprocess.Popen(['node','-e',NODE],cwd=folder,stdin=subprocess.PIPE,stdout=subprocess.PIPE,encoding='utf8',
                              env={**os.environ,'LOCALAPPDATA':folder,'ProgramData':folder})
        try:
            def request(req):
                node.stdin.write(json.dumps(req)+'\n');node.stdin.flush()
                return json.loads(node.stdout.readline())
            with sync_playwright() as pw:
                browser=pw.chromium.launch(headless=True,executable_path=os.environ.get('AGY_TEST_CHROMIUM'))
                try:
                    page=browser.new_page(viewport={'width':920,'height':820})
                    exercise(page,request)
                finally:browser.close()
        finally:
            node.stdin.close()
            node.wait(timeout=8)
if __name__=='__main__':main()
