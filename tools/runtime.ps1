. (Join-Path $PSScriptRoot 'compat-2.42.0.ps1')

$DiyModules = @(
    'model-profile.ps1','image-only.json','model-settings-host.cjs','model-settings-ui.cjs',
    'model-catalog.cjs','selection-store.cjs','effort-gateway.cjs','gateway-errors.cjs',
    'openai-responses.cjs','claude-messages.cjs','gemini-content.cjs'
)

# A CMD file started from PowerShell 7 can inherit its module search order.
if ($PSVersionTable.PSVersion.Major -eq 5) {
    Import-Module (Join-Path $PSHOME 'Modules\Microsoft.PowerShell.Utility\Microsoft.PowerShell.Utility.psd1') -ErrorAction Stop
}

function Resolve-DiyClient([string]$Requested) {
    $choices = @()
    if ($Requested) {
        $choices += $Requested
    } else {
        foreach ($base in @((Join-Path $env:LOCALAPPDATA 'Programs'),$env:ProgramFiles,$env:ProgramW6432)) {
            if ($base) { $choices += (Join-Path $base 'Antigravity') }
        }
        foreach ($root in 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall','HKLM:\Software\Microsoft\Windows\CurrentVersion\Uninstall') {
            foreach ($entry in (Get-ChildItem -LiteralPath $root -ErrorAction SilentlyContinue)) {
                if ($entry.GetValue('DisplayName') -eq 'Antigravity' -and $entry.GetValue('InstallLocation')) {
                    $choices += $entry.GetValue('InstallLocation')
                }
            }
        }
    }
    foreach ($dir in $choices) {
        if (!(Test-Path -LiteralPath (Join-Path $dir 'Antigravity.exe') -PathType Leaf)) { continue }
        $dir = (Get-Item -LiteralPath $dir).FullName
        $archive = Join-Path $dir 'resources\app.asar'
        if (![IO.File]::Exists($archive)) { $archive = Join-Path $dir 'resources\app.asar.orig-zh' }
        if (![IO.File]::Exists($archive)) { continue }
        $exe = Join-Path $dir 'Antigravity.exe'
        $server = Join-Path $dir 'resources\bin\language_server.exe'
        $version = (Get-Item -LiteralPath $exe).VersionInfo.FileVersion
        if ($version -ne $DiyBuild.Version) {
            throw "当前桌面版 $version 尚未适配。已验证版本为 Windows x64 $($DiyBuild.Version)，请先使用官方入口。"
        }
        foreach ($pair in @(@($exe,$DiyBuild.Exe),@($archive,$DiyBuild.Asar),@($server,$DiyBuild.Server))) {
            if (![IO.File]::Exists($pair[0]) -or (Get-FileHash -LiteralPath $pair[0] -Algorithm SHA256).Hash -ne $pair[1]) {
                throw "文件与已验证的 $version 构建不符，已停止。请核对 $($pair[0])"
            }
        }
        return [pscustomobject]@{Dir=$dir; Archive=$archive; Server=$server; Version=$version}
    }
    throw '未找到受支持的 Antigravity 桌面客户端。请先安装，或使用 -AppDir 指定包含 Antigravity.exe 的目录。'
}

function Get-DiyRuntimePath([string]$ModuleDir) {
    # The generated desktop code links to the current checkout. Moving a checkout
    # creates a new cache, while the settings and the original user profile stay put.
    $parts = @($ModuleDir,$DiyBuild.Version)
    foreach ($name in 'runtime.ps1','compat-2.42.0.ps1') {
        $parts += (Get-FileHash -LiteralPath (Join-Path $PSScriptRoot $name)).Hash
    }
    $sha = [Security.Cryptography.SHA256]::Create()
    try { $id = [BitConverter]::ToString($sha.ComputeHash([Text.Encoding]::UTF8.GetBytes($parts -join '|'))).Replace('-','').Substring(0,16) }
    finally { $sha.Dispose() }
    return Join-Path $env:LOCALAPPDATA ("antigravity-diy\cache\" + $DiyBuild.Version + '-' + $id)
}

function Get-DiyChildPath([string]$Root,[string]$Relative) {
    if (!$Relative -or $Relative -match '(^[\\/]|:|(^|[\\/])\.{1,2}([\\/]|$))') { throw '资源路径无效。' }
    $prefix = [IO.Path]::GetFullPath($Root).TrimEnd('\') + '\'
    $path = [IO.Path]::GetFullPath([IO.Path]::Combine($prefix,$Relative))
    if (!$path.StartsWith($prefix,[StringComparison]::OrdinalIgnoreCase)) { throw '资源路径超出目标目录。' }
    return $path
}

function Expand-DiyArchive($Client,[string]$Destination) {
    $bytes = [IO.File]::ReadAllBytes($Client.Archive)
    $base = 8 + [BitConverter]::ToUInt32($bytes,4)
    $length = [BitConverter]::ToUInt32($bytes,12)
    $header = [Text.Encoding]::UTF8.GetString($bytes,16,$length) | ConvertFrom-Json
    $external = Join-Path $Client.Dir 'resources\app.asar.unpacked'
    $stack = [Collections.Stack]::new()
    $stack.Push(@{Node=$header; Prefix=''})
    while ($stack.Count) {
        $next = $stack.Pop()
        foreach ($item in $next.Node.files.PSObject.Properties) {
            $entry = $item.Value
            $relative = $next.Prefix + $item.Name
            $outPath = Get-DiyChildPath $Destination $relative
            if ($entry.files) {
                [void][IO.Directory]::CreateDirectory($outPath)
                $stack.Push(@{Node=$entry; Prefix=($relative + '\')})
            } elseif ($entry.link) { throw '不支持链接型应用资源。' }
            elseif ($entry.unpacked) {
                $from = Get-DiyChildPath $external $relative
                if ((Get-Item -LiteralPath $from).Length -ne [long]$entry.size) { throw "外部资源长度不符 $relative" }
                [IO.File]::Copy($from,$outPath,$false)
                if ($entry.integrity.algorithm -eq 'SHA256' -and (Get-FileHash -LiteralPath $outPath).Hash -ne $entry.integrity.hash) {
                    throw "外部资源校验失败 $relative"
                }
            } else {
                $stream = [IO.File]::Open($outPath,'CreateNew','Write','None')
                try { $stream.Write($bytes,$base+[int]$entry.offset,[int]$entry.size) }
                finally { $stream.Dispose() }
            }
        }
    }
    $pkg = [IO.File]::ReadAllText((Join-Path $Destination 'package.json')) | ConvertFrom-Json
    if ($pkg.name -ne 'antigravity' -or $pkg.version -ne $Client.Version -or $pkg.main -ne 'dist/main.js') {
        throw '应用包的名称、版本或启动入口与适配版本不符。'
    }
}

function Expand-DiyWebUI([string]$Server,[string]$Destination) {
    Add-Type -AssemblyName System.IO.Compression
    Add-Type -AssemblyName System.IO.Compression.FileSystem
    $stream = [IO.File]::OpenRead($Server)
    $reader = [IO.BinaryReader]::new($stream)
    try {
        $stream.Position = $DiyBuild.UiOffset
        $zipBytes = $reader.ReadBytes($DiyBuild.UiLength)
        if ($zipBytes.Length -ne $DiyBuild.UiLength) { throw '客户端语言资源不完整。' }
    } finally { $reader.Dispose() }
    $memory = [IO.MemoryStream]::new($zipBytes,$false)
    $zip = [IO.Compression.ZipArchive]::new($memory,[IO.Compression.ZipArchiveMode]::Read)
    try {
        foreach ($entry in $zip.Entries) {
            if (!$entry.Name) { continue }
            $outPath = Get-DiyChildPath $Destination $entry.FullName
            [void][IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($outPath))
            [IO.Compression.ZipFileExtensions]::ExtractToFile($entry,$outPath,$false)
        }
    } finally { $zip.Dispose(); $memory.Dispose() }
    foreach ($n in 'index.html','main.js','i18n\zh-CN.json') {
        if (![IO.File]::Exists((Join-Path $Destination $n))) { throw "缺少官方界面资源 $n" }
    }
}

$DiyCheckedFiles = @(
    'Antigravity.exe','resources\bin\language_server.exe','resources\app\package.json',
    'resources\app\dist\main.js','resources\app\dist\languageServer.js','resources\app\dist\updater.js',
    'webui\index.html','webui\main.js','webui\i18n\zh-CN.json'
)

function Write-DiyManifest([string]$Directory) {
    $files = [ordered]@{}
    foreach ($name in $DiyCheckedFiles) {
        $files[$name] = (Get-FileHash -LiteralPath (Join-Path $Directory $name)).Hash
    }
    [IO.File]::WriteAllText((Join-Path $Directory 'ready.json'),($files | ConvertTo-Json -Compress),[Text.UTF8Encoding]::new($false))
}

function Test-DiyRuntime([string]$Directory) {
    $file = Join-Path $Directory 'ready.json'
    if (![IO.File]::Exists($file) -or [IO.File]::Exists((Join-Path $Directory 'resources\app.asar'))) { return $false }
    try { $files = [IO.File]::ReadAllText($file) | ConvertFrom-Json -ErrorAction Stop }
    catch { return $false }
    if ($files.'Antigravity.exe' -ne $DiyBuild.Exe -or $files.'resources\bin\language_server.exe' -ne $DiyBuild.Server) { return $false }
    foreach ($name in $DiyCheckedFiles) {
        $path = Join-Path $Directory $name
        if (![IO.File]::Exists($path) -or (Get-FileHash -LiteralPath $path).Hash -ne $files.$name) { return $false }
    }
    return $true
}

function New-DiyRuntime($Client,[string]$ModuleDir,[string]$Directory) {
    $parent = [IO.Path]::GetDirectoryName($Directory)
    [void][IO.Directory]::CreateDirectory($parent)
    if ((Get-Item -LiteralPath $parent).Attributes -band [IO.FileAttributes]::ReparsePoint) { throw '请使用正常的本地缓存目录。' }
    $stage = Join-Path $parent ('stage-' + [guid]::NewGuid().ToString('N').Substring(0,12))
    if (Test-Path -LiteralPath $stage) { throw '临时目录冲突，请重试。' }
    [void][IO.Directory]::CreateDirectory($stage)
    try {
        # Only the runtime dependencies are copied. Never copy the installed
        # resources/app directory, uninstaller, profiles, shortcuts or prior patches.
        $files = @('Antigravity.exe','chrome_100_percent.pak','chrome_200_percent.pak','d3dcompiler_47.dll',
            'dxcompiler.dll','dxil.dll','ffmpeg.dll','icudtl.dat','LICENSE.electron.txt',
            'LICENSES.chromium.html','resources.pak','snapshot_blob.bin','v8_context_snapshot.bin','version',
            'vk_swiftshader_icd.json','vk_swiftshader.dll','vulkan-1.dll','resources\default_app.asar',
            'resources\bin\agy-desktop-helper.exe','resources\bin\agy-desktop-rtc.exe','resources\bin\language_server.exe')
        foreach ($locale in Get-ChildItem -LiteralPath (Join-Path $Client.Dir 'locales') -Filter '*.pak' -File) {
            $files += 'locales\' + $locale.Name
        }
        foreach ($name in $files) {
            $from = Join-Path $Client.Dir $name
            $to = Join-Path $stage $name
            [void][IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($to))
            [IO.File]::Copy($from,$to,$false)
        }
        $app = Join-Path $stage 'resources\app'
        $ui = Join-Path $stage 'webui'
        Expand-DiyArchive $Client $app
        Expand-DiyWebUI (Join-Path $stage 'resources\bin\language_server.exe') $ui
        Set-DiyWebUI (Join-Path $ui 'main.js')
        Set-DiyDesktop (Join-Path $app 'dist') $ModuleDir
        Write-DiyManifest $stage
        if (!(Test-DiyRuntime $stage)) { throw '新生成的运行文件校验失败。' }
        [IO.Directory]::Move($stage,$Directory)
    } finally {
        # Only discard this call's incomplete staging directory. Never replace an
        # existing cache, remove user data, or modify the original application.
        if ([IO.Directory]::Exists($stage)) {
            $actual = Get-Item -LiteralPath $stage -Force
            if ($actual.Parent.FullName -eq $parent -and $actual.Name -cmatch '^stage-[a-f0-9]{12}$' -and
                !($actual.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
                Remove-Item -LiteralPath $actual.FullName -Recurse -Force
            }
        }
    }
}
