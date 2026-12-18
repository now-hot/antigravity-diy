param([switch]$Request)

# 仅增强启动器读取此文件。网关参数和密钥一起加密，旧版未设置 Enabled 时保持关闭。
Add-Type -AssemblyName System.Security
$gatewayDataDir = Join-Path $env:LOCALAPPDATA 'antigravity-diy\data'
$gatewayProfileFile = Join-Path $gatewayDataDir 'gateway-profile.dat'

# Image input on a dialogue model is supported. Filter only image-generation endpoints and IDs.
$imageOnlyId = ([IO.File]::ReadAllText((Join-Path $PSScriptRoot 'image-only.json')) | ConvertFrom-Json -ErrorAction Stop).modelId
if (!$imageOnlyId) { throw '缺少图片模型识别规则。' }
function Stop-GatewayProfile([string]$Message) {
    $exception = [Exception]::new($Message)
    $exception.Data['GatewayNotice'] = $true
    throw $exception
}

function Read-GatewayProfile {
    if (![IO.File]::Exists($gatewayProfileFile)) { return $null }
    try {
        $data = [Security.Cryptography.ProtectedData]::Unprotect([IO.File]::ReadAllBytes($gatewayProfileFile), $null, 'CurrentUser')
        try { return ([Text.Encoding]::UTF8.GetString($data) | ConvertFrom-Json -ErrorAction Stop) }
        finally { [Array]::Clear($data, 0, $data.Length) }
    } catch { Stop-GatewayProfile '无法读取加密配置，请重新填写并保存。' }
}

function Save-GatewayProfile($Profile) {
    [void][IO.Directory]::CreateDirectory($gatewayDataDir)
    $temp = "$gatewayProfileFile.$([guid]::NewGuid().ToString('N')).tmp"
    $data = [Text.Encoding]::UTF8.GetBytes(($Profile | ConvertTo-Json -Depth 8 -Compress))
    try {
        $bytes = [Security.Cryptography.ProtectedData]::Protect($data, $null, 'CurrentUser')
        [IO.File]::WriteAllBytes($temp, $bytes)
        if ([IO.File]::Exists($gatewayProfileFile)) {
            [IO.File]::Replace($temp, $gatewayProfileFile, [NullString]::Value)
        } else { [IO.File]::Move($temp, $gatewayProfileFile) }
    } catch { Stop-GatewayProfile '无法加密保存配置，请检查启动器目录权限。' }
    finally {
        [Array]::Clear($data, 0, $data.Length)
        if ([IO.File]::Exists($temp)) { [IO.File]::Delete($temp) }
    }
}

# 只接受网关模型目录支持的字段。未设置的值保留厂商默认，显式 false 必须保留。
function Resolve-GatewayOptions($Values, $Ids) {
    if ($null -eq $Values.options) { return }
    if ($Values.options -isnot [array] -or $Values.options.Count -gt 32) {
        Stop-GatewayProfile '模型参数格式不正确。'
    }
    $seen = [Collections.Generic.HashSet[string]]::new([StringComparer]::Ordinal)
    foreach ($item in $Values.options) {
        $id = $item.modelId
        if ($id -isnot [string] -or !$Ids.Contains($id) -or !$seen.Add($id)) {
            Stop-GatewayProfile '模型参数与所选模型不匹配，请重新选择。'
        }
        $entry = [ordered]@{modelId=$id}
        foreach ($field in $item.PSObject.Properties) {
            $name = $field.Name
            $value = $field.Value
            if ($name -ceq 'modelId') { continue }
            if ($name -cin 'displayName','description') {
                $limit = if ($name -ceq 'displayName') { 80 } else { 240 }
                if ($value -isnot [string] -or $value.Length -gt $limit -or $value -match '[\p{Cc}\p{Cf}]') {
                    Stop-GatewayProfile '名称或说明过长，或含有控制字符。'
                }
                $value = $value.Trim()
                if (!$value) { continue }
            } elseif ($name -ceq 'allowedEfforts') {
                if ($value -isnot [array] -or $Values.protocol -cne 'openai' -or $value.Count -gt 8) {
                    Stop-GatewayProfile '仅 OpenAI 兼容协议可手动设置网关支持的档位。'
                }
                $allowed = [Collections.Generic.List[string]]::new()
                foreach ($level in $value) {
                    if ($level -isnot [string] -or $level -cnotin 'none','minimal','low','medium','high','xhigh','max','ultra') {
                        Stop-GatewayProfile '自定义思考档位无效。持续推理需在会话里单独确认。'
                    }
                    if (!$allowed.Contains($level)) { $allowed.Add($level) }
                }
                $value=$allowed.ToArray()
            } elseif ($name -ceq 'allowParallelTools') {
                if ($value -isnot [bool] -or ($value -and $Values.protocol -cne 'openai')) {
                    Stop-GatewayProfile '并行工具开关仅适用于已声明支持的 Chat 或 Responses 网关。'
                }
            } elseif ($name -ceq 'effort') {
                if ($value -isnot [string] -or $value -cnotin 'none','minimal','low','medium','high','xhigh','max','ultra','persistent') {
                    Stop-GatewayProfile '该思考档位无效。'
                }
            } elseif ($name -ceq 'effortRoute') {
                if ($value -isnot [string] -or $value -cnotin 'chat','responses','messages') {
                    Stop-GatewayProfile '该模型接口无效。'
                }
            } elseif ($name -ceq 'provider') {
                if ($value -isnot [string] -or $value -cnotin 'google','anthropic','openai') {
                    Stop-GatewayProfile '请选择受支持的模型厂商。'
                }
            } elseif ($name -cin 'maxTokens','maxOutputTokens','thinkingBudget') {
                $min = if ($name -ceq 'thinkingBudget') { -1 } else { 1 }
                if (($value -isnot [int] -and $value -isnot [long]) -or $value -lt $min -or $value -gt [int]::MaxValue) {
                    Stop-GatewayProfile '上下文、输出上限及思考预算须为有效整数。'
                }
            } elseif ($name -cin 'supportsThinking','supportsImages','supportsVideo','supportsPdf','supportsThoughtCirculation') {
                if ($value -isnot [bool]) { Stop-GatewayProfile '模型能力须选择默认、开启或关闭。' }
            } else { Stop-GatewayProfile '存在不支持的模型参数。' }
            $entry[$name] = $value
        }
        if ($entry.effortRoute -eq 'messages' -and ($entry.allowParallelTools -or $entry.Contains('allowedEfforts'))) {
            Stop-GatewayProfile 'Messages 使用模型原生档位，不能启用 OpenAI 专属参数。'
        }
        if ($entry.effort -and $entry.effort -cne 'persistent' -and
            (($entry.Contains('allowedEfforts') -and $entry.effort -cnotin $entry.allowedEfforts) -or
             ($entry.effort -cin 'none','minimal','ultra' -and !$entry.Contains('allowedEfforts')))) {
            Stop-GatewayProfile '默认档位需要包含在此网关支持的范围内。'
        }
        if ($entry.effort -or $entry.effortRoute) {
            if (!$entry.effort -or !$entry.effortRoute -or $Values.protocol -cnotin 'openai','anthropic' -or
                $entry.Contains('thinkingBudget') -or $entry.Contains('supportsThinking')) {
                Stop-GatewayProfile '精确档位只能在 OpenAI 兼容连接中单独选择，请勿同时设置思考预算。'
            }
            if ($entry.effort -ceq 'persistent' -and ($entry.effortRoute -cne 'responses' -or
                $id -notmatch '(?:^|/)gpt-6\.3-astra(?:[:@-](?:latest|\d{4}-?\d{2}-?\d{2}))?$')) {
                Stop-GatewayProfile '持续推理仅支持使用 Responses 接口的 GPT-6.3 Astra。'
            }
        }
        if ($entry.Contains('thinkingBudget')) {
            $on = $entry.thinkingBudget -ne 0
            if ($entry.Contains('supportsThinking') -and $entry.supportsThinking -ne $on) {
                Stop-GatewayProfile '思考开关与预算不一致。'
            }
            $entry['supportsThinking'] = $on
            if ($entry.maxOutputTokens -and $entry.thinkingBudget -ge $entry.maxOutputTokens) {
                Stop-GatewayProfile '思考预算必须小于最大输出，请给回答留出空间。'
            }
        }
        if ($entry.Count -gt 1) { [pscustomobject]$entry }
    }
}

function Resolve-GatewayProfile($Values, $Saved = $null, [switch]$ForList) {
    $enabled = $Values.enabled -is [bool] -and $Values.enabled
    $wire = [string]$Values.protocol
    if (!$wire) { $wire = 'openai' }
    if ($wire -cnotin 'openai','genai','anthropic') { Stop-GatewayProfile '请选择可用的服务商协议。' }
    $base = ([string]$Values.url).Trim()
    $key = [string]$Values.key
    if (!$key -and $Values.keepKey -is [bool] -and $Values.keepKey) {
        if ($saved.Key) {
            if ($wire -cne $saved.Protocol) { Stop-GatewayProfile '切换协议需要重新填写 API Key。' }
            if (![string]::Equals([string]$saved.Url, [string]$Values.url, [StringComparison]::Ordinal)) {
                Stop-GatewayProfile '网关地址已变更，请重新填写 API Key。'
            }
            $key = $saved.Key
        }
    }
    $local = $false
    if ($base -or $key -or $enabled -or $ForList) {
        $uri = $null
        if ($base -match '[\s\\?#@]' -or ![uri]::TryCreate($base, 'Absolute', [ref]$uri) -or
            $uri.Scheme -notin 'http','https' -or !$uri.Host -or $uri.UserInfo -or !$uri.IsWellFormedOriginalString()) {
            Stop-GatewayProfile '请填写完整的网关基础地址，不含账号、密钥或查询参数。'
        }
        $local = $uri.Host -in 'localhost','127.0.0.1','[::1]'
        if ($base.Length -gt 2048 -or $key.Length -gt 4096) { Stop-GatewayProfile '地址或密钥过长。' }
        if ($uri.Scheme -eq 'http' -and !$local) { Stop-GatewayProfile '远程网关须使用 HTTPS，只有本机回环地址可使用 HTTP。' }
        $base = $uri.AbsoluteUri.TrimEnd('/')
        if ($base -match '/images/(generations|edits|variations)$') { Stop-GatewayProfile '此处仅支持对话模型，不能使用生图接口地址。' }
        if ($base -match '/(chat/completions|responses|models|messages)$') { Stop-GatewayProfile '请去掉地址末尾的具体接口路径。' }
        if ($wire -eq 'genai') { $base = $base -creplace '/v1beta$', '' }
        if ($key -match '[^\x21-\x7e]') { Stop-GatewayProfile 'API Key 不能包含空格、换行或非英文字符。' }
        if (($enabled -or $ForList) -and !$key) { Stop-GatewayProfile '请填写网关 API Key。本机服务忽略密钥时可填 local。' }
    }
    if ($enabled -or $ForList) {
        # 管理策略的地址优先于启动环境，以免用户密钥被发往另一个网关。
        $admin = Join-Path $env:ProgramData 'Antigravity\admin_settings.json'
        if (Test-Path -LiteralPath $admin -ErrorAction Stop) {
            try { $policy = [IO.File]::ReadAllText($admin) | ConvertFrom-Json -ErrorAction Stop }
            catch { Stop-GatewayProfile '无法核对管理员网关策略，已暂停使用自定义密钥。' }
            if ($policy.gateway.url -and ![string]::Equals(([string]$policy.gateway.url).TrimEnd('/'), $base, [StringComparison]::Ordinal)) {
                Stop-GatewayProfile '管理员指定了其他网关地址，已阻止使用自定义密钥。'
            }
        }
    }
    $ids = [Collections.Generic.List[string]]::new()
    if (!$ForList) {
        foreach ($id in $Values.models) {
            if ($id -isnot [string] -or $id -notmatch '\A[^\s,，\p{C}]{1,256}\z') { Stop-GatewayProfile '模型 ID 须为 1 至 256 个字符，不含空格、逗号或控制字符。' }
            if ($id -match $imageOnlyId) { Stop-GatewayProfile '生图专用模型不支持此聊天框，无法添加。可选择支持图片输入的对话模型。' }
            if (!$ids.Contains($id)) { $ids.Add($id) }
            if ($ids.Count -gt 32) { Stop-GatewayProfile '最多选择 32 个自定义模型。' }
        }
    }
    $options = @(if (!$ForList) { Resolve-GatewayOptions $Values $ids })
    if ($enabled -and $policy.gateway.url) {
        Stop-GatewayProfile '管理员已指定网关，不能启用本机精确档位转发。'
    }
    $shortcut = $Values.goalShortcut -is [bool] -and $Values.goalShortcut
    [pscustomobject]@{Url=$base; Protocol=$wire; Local=$local; Key=$key; Enabled=$enabled; Models=$ids.ToArray()
        Options=$options; GoalShortcut=$shortcut}
}

function Get-GatewayModelList($Gateway) {
    Add-Type -AssemblyName System.Net.Http
    $gemini = $Gateway.Protocol -eq 'genai'
    $path = if ($gemini) { '/v1beta/models?pageSize=1000' }
            elseif ($Gateway.Protocol -ceq 'openai' -and $Gateway.Url -ceq 'https://api.deepseek.com') { '/models' }
            elseif ($Gateway.Url -cmatch '/v1$') { '/models' } else { '/v1/models' }
    $handler = [Net.Http.HttpClientHandler]::new()
    $handler.AllowAutoRedirect = $false
    $handler.UseCookies = $false
    if ($Gateway.Local) { $handler.UseProxy = $false }
    $client = [Net.Http.HttpClient]::new($handler)
    $client.Timeout = [timespan]::FromSeconds(12)
    $client.MaxResponseContentBufferSize = 4194304
    $response = $null
    try {
        try {
            if ($Gateway.Protocol -eq 'anthropic') {
                $client.DefaultRequestHeaders.Add('x-api-key',$Gateway.Key)
                $client.DefaultRequestHeaders.Add('anthropic-version','2023-06-01')
            } elseif ($gemini) {
                $client.DefaultRequestHeaders.Add('x-goog-api-key',$Gateway.Key)
            } else {
                $client.DefaultRequestHeaders.Authorization = [Net.Http.Headers.AuthenticationHeaderValue]::new('Bearer', $Gateway.Key)
            }
            $response = $client.GetAsync($Gateway.Url + $path).GetAwaiter().GetResult()
        } catch { Stop-GatewayProfile '无法连接网关，请核对地址、网络和证书。' }
        $code = [int]$response.StatusCode
        if ($code -in 401,403) { Stop-GatewayProfile "网关拒绝访问（HTTP $code），请核对密钥或权限。" }
        if ($code -ge 300 -and $code -lt 400) { Stop-GatewayProfile '已阻止网关重定向，请填写最终地址。' }
        if (!$response.IsSuccessStatusCode) { Stop-GatewayProfile "无法获取模型列表（HTTP $code），可手动添加模型 ID。" }
        try { $json = $response.Content.ReadAsStringAsync().GetAwaiter().GetResult() | ConvertFrom-Json -ErrorAction Stop }
        catch { Stop-GatewayProfile '网关没有返回有效的 JSON 模型列表。' }
        $seen = [Collections.Generic.HashSet[string]]::new([StringComparer]::Ordinal)
        $items = if ($gemini) { $json.models } else { $json.data }
        $excluded = [Collections.Generic.HashSet[string]]::new([StringComparer]::Ordinal)
        foreach ($item in $items) {
            if ($gemini) {
                if ($item.supportedGenerationMethods -and $item.supportedGenerationMethods -notcontains 'generateContent') { continue }
                $id = $item.name -creplace '^models/', ''
            } else { $id = $item.id }
            if ($id -isnot [string] -or $id -cnotmatch '\A[^\s,，\p{C}]{1,256}\z' -or $id -ceq $Gateway.Key) { continue }
            $endpoints=@($item.supported_endpoint_types)+@($item.supportedEndpoints)+@($item.endpoints)+@($item.supported_endpoints)
            $hasChat = @($endpoints -match '(?i)chat|responses|messages|generatecontent').Count -gt 0
            $imageEndpoint = @($endpoints -match '(?i)(^|/)(?:images?(?:/(?:generations|edits|variations))?|image[-_]generation|text[-_]to[-_]image)/?$').Count -gt 0
            $outputs = @($item.output_modalities)+@($item.outputModalities)+@($item.architecture.output_modalities)+@($item.modalities.output)
            if ($id -match $imageOnlyId -or ($outputs -contains 'image' -and $outputs -notcontains 'text') -or
                (!$hasChat -and ($imageEndpoint -or $item.type -in 'image_generation','text-to-image','image-generation'))) {
                [void]$excluded.Add($id)
                continue
            }
            [void]$seen.Add($id)
        }
        $seen.ExceptWith($excluded)
        if (!$seen.Count -and !$excluded.Count) { Stop-GatewayProfile '未找到可用模型，请检查协议或手动添加模型 ID。' }
        $result=@{ok=($seen.Count -gt 0); models=@($seen); imageModels=@($excluded)}
        if (!$seen.Count) { $result.error='列表仅包含生图专用模型。请切换到提供对话模型的服务商。' }
        return $result
    } finally {
        if ($response) { $response.Dispose() }
        $client.Dispose()
    }
}

# 兼容已有单服务商配置。只有用户主动保存时才写入原加密配置文件。
function Read-ProviderStore {
    $raw = Read-GatewayProfile
    if ($raw.Version -eq 2) { return $raw }
    $list = @()
    if ($raw) {
        $list = @([pscustomobject]@{id='primary';name='默认服务商';url=$raw.Url;protocol=$raw.Protocol
            key=$raw.Key;models=@($raw.Models);enabled=($raw.Enabled -eq $true)
            options=@(if ($raw.Options) { $raw.Options }); allowPersistent=$false; route=$(switch ($raw.Protocol) { 'genai' { 'genai' } 'anthropic' { 'messages' } default { 'chat' } })})
    }
    return [pscustomobject]@{version=2;revision=0;goalShortcut=($raw.GoalShortcut -eq $true);providers=$list}
}

function Get-PublicProvider($p) {
    $ids=@($p.models | Where-Object { $_ -and $_ -notmatch $imageOnlyId })
    $opts=@($p.options | Where-Object { $_ -and $_.modelId -cin $ids })
    return [pscustomobject]@{id=$p.id;name=$p.name;url=$p.url;protocol=$p.protocol;preset=[string]$p.preset
        hasKey=[bool]$p.key;models=$ids;enabled=($p.enabled -eq $true)
        omittedImages=@($p.models | Where-Object { $_ -match $imageOnlyId }).Count
        options=$opts; allowPersistent=($p.allowPersistent -eq $true);route=$p.route}
}

function Get-ProviderRuntime($Store) {
    $result = @(foreach ($p in $Store.providers) {
        if ($p.enabled -ne $true -or !$p.models.Count) { continue }
        if ($p.id -cnotmatch '^(primary|[0-9a-f]{32})$') { Stop-GatewayProfile '服务商标识无效。' }
        $pub = Get-PublicProvider $p
        if (!$pub.models.Count) { continue }
        $usable = $p.PSObject.Copy()
        $usable.models = $pub.models
        $usable.options = $pub.options
        $gw = Resolve-GatewayProfile $usable
        $pub.options = $gw.Options
        $pub.url = $gw.Url
        $pub.models = $gw.Models
        [pscustomobject]@{Public=$pub;Key=$gw.Key;Local=$gw.Local}
    })
    return $result
}

function Invoke-GatewayProfileRequest($InputData) {
    if ($InputData.action -cne 'save') { return Invoke-GatewayProfileOperation $InputData }
    # Share a short-lived write lock across settings windows and helper processes.
    $held = $null
    try {
        try {
            [void][IO.Directory]::CreateDirectory($gatewayDataDir)
            $held = [IO.File]::Open("$gatewayProfileFile.lock", 'OpenOrCreate', 'ReadWrite', 'None')
        } catch { Stop-GatewayProfile '另一个窗口正在保存，请重新读取后再试。' }
        return Invoke-GatewayProfileOperation $InputData
    } finally {
        if ($held) { $held.Dispose() }
    }
}

function Invoke-GatewayProfileOperation($InputData) {
    $store = Read-ProviderStore
    $id = [string]$InputData.providerId
    $previous = $store.providers | Where-Object { $_.id -ceq $id } | Select-Object -First 1
    if ($id -and !$previous) { Stop-GatewayProfile '该服务商已变化，请刷新设置。' }
    switch -CaseSensitive ($InputData.action) {
        'load' {}
        'list' {
            $gw = Resolve-GatewayProfile $InputData $previous -ForList
            return Get-GatewayModelList $gw
        }
        'save' {
            if (($InputData.revision -isnot [int] -and $InputData.revision -isnot [long]) -or $InputData.revision -ne $store.revision) {
                Stop-GatewayProfile '另一个窗口已修改配置。请重新读取后再保存。'
            }
            $name=([string]$InputData.name).Trim()
            $preset=if ($null -eq $InputData.preset) { [string]$previous.preset } else { [string]$InputData.preset }
            if ($preset -and $preset -cnotin 'openai','anthropic','deepseek') { Stop-GatewayProfile '请选择有效的服务商预设。' }
            if (!$name -or $name.Length -gt 50 -or $name -match '[\p{C}]') { Stop-GatewayProfile '服务商名称须为 1 到 50 个可见字符。' }
            if (@($store.providers | Where-Object { $_.id -cne $id -and $_.name -eq $name }).Count) {
                Stop-GatewayProfile '请使用不同的服务商名称，以区分同名模型。'
            }
            if (!$id) { $id=[guid]::NewGuid().ToString('N') }
            $gw = Resolve-GatewayProfile $InputData $previous
            if ($gw.Enabled -and !$gw.Models.Count) { Stop-GatewayProfile '请先选择至少一个模型，再启用服务商。' }
            $route = switch ($gw.Protocol) {
                'anthropic' { 'messages' }
                'genai' { 'genai' }
                default { if ($InputData.route -ceq 'responses') { 'responses' } else { 'chat' } }
            }
            $allow = ($gw.Protocol -eq 'openai' -and $InputData.allowPersistent -is [bool] -and $InputData.allowPersistent)
            if (!$allow -and 'persistent' -cin @($gw.Options.effort)) { Stop-GatewayProfile '请先确认网关支持持续推理，或改为固定档位。' }
            $provider = [pscustomobject]@{id=$id;name=$name;url=$gw.Url;protocol=$gw.Protocol
                key=$gw.Key;models=$gw.Models;enabled=$gw.Enabled;options=$gw.Options;route=$route;allowPersistent=$allow}
            if ($preset) { $provider | Add-Member -NotePropertyName preset -NotePropertyValue $preset }
            $all = @(foreach ($entry in $store.providers) {
                if ($entry.id -ceq $id) { $provider } else { $entry }
            })
            if (!$previous) { $all += $provider }
            $count=0
            foreach ($item in $all) { if ($item.enabled) { $count += @($item.models | Where-Object { $_ -notmatch $imageOnlyId }).Count } }
            if ($count -gt 32) { Stop-GatewayProfile '当前客户端最多可同时加载 32 个自定义模型，请减少启用的模型。' }
            $store.providers=$all
            $store.revision=[int]$store.revision+1
            $store.goalShortcut=$gw.GoalShortcut
            Save-GatewayProfile $store
        }
        default { Stop-GatewayProfile '无法识别该操作。' }
    }
    return @{ok=$true;revision=$store.revision;providerId=$id;goalShortcut=$store.goalShortcut
        providers=@(foreach ($entry in $store.providers) { Get-PublicProvider $entry })}
}

if ($Request) {
    $ErrorActionPreference = 'Stop'
    $utf8 = [Text.UTF8Encoding]::new($false)
    try {
        $reader = [IO.StreamReader]::new([Console]::OpenStandardInput(), $utf8)
        $payload = $reader.ReadToEnd() | ConvertFrom-Json
        $result = Invoke-GatewayProfileRequest $payload
    } catch {
        $notice = if ($_.Exception.Data['GatewayNotice']) { $_.Exception.Message } else { '无法处理网关配置，请检查输入。' }
        $result = @{ok=$false; error=$notice}
    }
    $writer = [IO.StreamWriter]::new([Console]::OpenStandardOutput(), $utf8)
    $writer.WriteLine(($result | ConvertTo-Json -Depth 8 -Compress))
    $writer.Flush()
}
