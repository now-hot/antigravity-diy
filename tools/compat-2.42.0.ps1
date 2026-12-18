# Only the Windows desktop build below has been exercised. Never patch an unknown build.
$DiyBuild = @{
    Version = '2.42.0'
    Exe = 'f9287a7e2f7e3b2f9466feaa93882bbd371579762472a4dce72ba90e037035db'
    Asar = 'bbf8e02cfd449ce29ea0f3276dfc536150321ea5c385bf1d95a436a464961d05'
    Server = '2d697d329d0653b2cc0252898e2bf59e877d977aa9e53e554c89f8a6dc91073c'
    # The UI is a ZIP inside the verified, unmodified language service.
    UiOffset = 215832447
    UiLength = 13478617
    UiMain = '99440909c1456a2bfd01f9c5afd20f7df7e9cef1efe98c496e40aa7a5e3990d2'
}

function Set-DiyFragment([ref]$Text, [string]$Anchor, [string]$Replacement) {
    $at = $Text.Value.IndexOf($Anchor, [StringComparison]::Ordinal)
    if ($at -lt 0 -or $at -ne $Text.Value.LastIndexOf($Anchor, [StringComparison]::Ordinal)) {
        throw "不兼容的客户端结构，未找到唯一插入点 $Anchor"
    }
    $Text.Value = $Text.Value.Remove($at, $Anchor.Length).Insert($at, $Replacement)
}

function Set-DiyWebUI([string]$Path) {
    if ((Get-FileHash -LiteralPath $Path -Algorithm SHA256).Hash -ne $DiyBuild.UiMain) {
        throw '客户端界面文件与已验证的版本不同。'
    }
    $ui = [IO.File]::ReadAllText($Path)
    Set-DiyFragment ([ref]$ui) 'enabled:b7e(U,aa),storageService:aa(),appConfigLocale:' 'enabled:!0,storageService:aa(),appConfigLocale:'
    Set-DiyFragment ([ref]$ui) 'function ice({placement:a,conversationId:b,' 'function ice({agv2Project,placement:a,conversationId:b,'
    Set-DiyFragment ([ref]$ui) 'H.createElement(ice,{placement:b,conversationId:na,' 'H.createElement(ice,{agv2Project:ge,placement:b,conversationId:na,'
    $deps = '}),[dd,q,r,rf,qa,jn,t,b,na,xh,lj,tj,ul,Gi,r_,f])'
    Set-DiyFragment ([ref]$ui) $deps ($deps.Replace('[dd,','[ge,dd,'))
    $choose = 'p(xfb({conversationId:b,...(c!==void 0&&{fallbackConversationId:c}),model:wa.value,'
    Set-DiyFragment ([ref]$ui) $choose 'p(xfb({conversationId:b,...((c!==void 0||b!==void 0&&document.documentElement.hasAttribute("data-enhanced-picker"))&&{fallbackConversationId:c??b}),model:wa.value,'

    # Keep the client's own React model selection and conversation lock. Only exchange
    # registered labels and an opaque project key with the isolated settings preload.
    $hook = @'
const agv2Ref=H.useRef(null);
const agv2Context=H.useMemo(()=>{
    const folders=Array.isArray(agv2Project)?agv2Project.map(x=>typeof x==="string"?x:x?.uri||x?.fsPath||"").filter(Boolean).sort():[];
    if(!folders.length)return "";
    let hash=2166136261,second=5381;
    const key=JSON.stringify(folders);
    for(let i=0;i<key.length;i++){
        hash=Math.imul(hash^key.charCodeAt(i),16777619);
        second=Math.imul(second,33)^key.charCodeAt(i);
    }
    return (hash>>>0).toString(36)+"."+(second>>>0).toString(36);
},[agv2Project]);
const agv2Options=[...(v||[]),...(t||[])].filter(x=>x&&!x.disabled&&typeof x.label==="string");
const agv2Locked=L||r!==void 0||d||g?.isBestOfNEnabled;
H.useLayoutEffect(()=>{
    const node=agv2Ref.current;
    if(!node||agv2Locked)return;
    const apply=ev=>{
        const wanted=ev.detail;
        if(!document.documentElement.hasAttribute("data-enhanced-picker")||typeof wanted!=="string"||wanted.length>256)return;
        const entries=agv2Options.filter(x=>x.label===wanted);
        if(entries.length!==1)return;
        V(entries[0]);
        ev.preventDefault();
    };
    node.addEventListener("agv2-choose",apply);
    return ()=>node.removeEventListener("agv2-choose",apply);
},[V,b,agv2Locked,v,t]);
return H.createElement("div",{className:"min-w-0 no-focus-agent-input",ref:agv2Ref,
"data-agv2-scope":b??"","data-agv2-project":agv2Context,"data-agv2-locked":agv2Locked?"1":"0",
"data-agv2-selected":k?.label||"","data-agv2-options":JSON.stringify(agv2Options.map(x=>x.label))},
'@
    $container = 'return H.createElement("div",{className:"min-w-0 no-focus-agent-input"},'
    $child = 'H.createElement(o2.Provider,{value:q},H.createElement(ece,'
    Set-DiyFragment ([ref]$ui) ($container+$child) ($hook+$child)

    # A queued follow-up keeps the model that was selected at submission time.
    $busy = @'
agv2Local:r===void 0&&document.documentElement.hasAttribute("data-enhanced-picker")&&!!t?.label,
agv2Busy:ua=>{
    const value=E(ua)?.getState();
    const status=Yg(value);
    return !!value&&(status===O.CascadeRunStatus.RUNNING||status===O.CascadeRunStatus.CANCELING||status===O.CascadeRunStatus.BUSY);
},
'@
    $readModel = 'getCurrentModelConfig:()=>t,requiresModelConfig:ua=>'
    Set-DiyFragment ([ref]$ui) $readModel ($busy+$readModel)
    Set-DiyFragment ([ref]$ui) 'var L={};T||g?L.initialPlacement="queued":' 'const agv2Queue=l&&b.agv2Local&&(T||b.agv2Busy(G));var L={};T||g||agv2Queue?L.initialPlacement="queued":'
    Set-DiyFragment ([ref]$ui) 'let ja={cascadeId:G,items:S,media:a.media,...(z!==void 0?' 'let ja={agv2Queue,cascadeId:G,items:S,media:a.media,...(z!==void 0?'
    Set-DiyFragment ([ref]$ui) 'modelConfigOverride:p,preservedUserConfig:q,allowEmpty:r,...t}=a;' 'modelConfigOverride:p,preservedUserConfig:q,allowEmpty:r,agv2Queue,...t}=a;'
    $wait = @'
if(agv2Queue&&d){
    let quiet=0;
    while(!d.cancelled&&quiet<3){
        k(await h(new Promise(resolve=>setTimeout(resolve,120))));
        quiet=b.agv2Busy(l)?0:quiet+1;
    }
    if(d.cancelled)return"cancelled";
}
'@
    $ready = 'k(await h(d?.ready));if(d?.cancelled)return"cancelled";'
    Set-DiyFragment ([ref]$ui) $ready ($ready+$wait)
    [IO.File]::WriteAllText($Path,$ui,[Text.UTF8Encoding]::new($false))
}

function Set-DiyDesktop([string]$Dist, [string]$ModuleDir) {
    $gateway = (Join-Path $ModuleDir 'effort-gateway.cjs') | ConvertTo-Json -Compress
    $settings = (Join-Path $ModuleDir 'model-settings-host.cjs') | ConvertTo-Json -Compress
    $utf8 = [Text.UTF8Encoding]::new($false)
    $path = Join-Path $Dist 'main.js'
    $main = [IO.File]::ReadAllText($path)
    $early = 'const electron_1 = require("electron");'
    Set-DiyFragment ([ref]$main) $early ($early + 'require(' + $gateway + ').capture();')
    # The installed client keeps ownership of OS links, installation and updates.
    Set-DiyFragment ([ref]$main) 'electron_1.app.setAsDefaultProtocolClient(PROTOCOL, ...protocolClientArgs);' '/* Keep the official protocol handler. */'
    Set-DiyFragment ([ref]$main) 'await (0, ideInstall_1.maybeShowIdeInstallWizard)(storageManager);' '/* No IDE installer from the local copy. */'
    [IO.File]::WriteAllText($path,$main,$utf8)

    $path = Join-Path $Dist 'updater.js'
    $updater = [IO.File]::ReadAllText($path)
    $init = 'function initAutoUpdater(isHeadless, settingsService) {'
    Set-DiyFragment ([ref]$updater) $init ($init + ' broadcastState({type:types_1.UpdateState.Disabled}); return;')
    foreach ($fn in 'function checkForUpdates(isManual = false) {','async function quitAndInstall(isSilent = false) {','function applyHostUpdate() {') {
        Set-DiyFragment ([ref]$updater) $fn ($fn+' return false;')
    }
    [IO.File]::WriteAllText($path,$updater,$utf8)

    $path = Join-Path $Dist 'languageServer.js'
    $server = [IO.File]::ReadAllText($path)
    $start = 'const { headless, hostBridgeUrl, hostBridgeToken, wsl } = options;'
    $bridge = @'
    const diyGateway = require(__GATEWAY__);
    const diyLocal = !wsl && process.env.AGY_ENHANCED_SETTINGS==="1";
    const diyHub = diyLocal ? await diyGateway.prepare(require("electron")) : null;
    if (diyLocal) require(__SETTINGS__).install(require("electron"),require("./utils"),require("./mcpAppViews"));
'@
    $bridge = $bridge.Replace('__GATEWAY__',$gateway).Replace('__SETTINGS__',$settings)
    Set-DiyFragment ([ref]$server) $start ($start+[char]10+$bridge)
    $spawn = 'let spawnCmd = exports.LS_BINARY;'
    $web = 'if(diyLocal) args.push("--locale","zh-CN","--web_bundle_path",require("path").resolve(process.resourcesPath,"..","webui"));'
    Set-DiyFragment ([ref]$server) $spawn ($web+[char]10+$spawn)
    $envLine = 'const env = { ...process.env, ...loginShellEnv };'
    Set-DiyFragment ([ref]$server) $envLine ($envLine+' diyGateway.applyLocalGateway(env,diyHub);')
    [IO.File]::WriteAllText($path,$server,$utf8)
}
