#requires -Version 5.1
[CmdletBinding(DefaultParameterSetName='Run')]
param(
    [string]$AppDir = '',
    [Parameter(ParameterSetName='Check')][switch]$CheckOnly,
    [Parameter(ParameterSetName='Prepare')][switch]$PrepareOnly,
    [switch]$SkipProxyCheck
)

$ErrorActionPreference = 'Stop'
try {
    if (![Environment]::Is64BitOperatingSystem -or [Environment]::OSVersion.Platform -ne [PlatformID]::Win32NT) {
        throw '当前适配仅支持 Windows x64 桌面版。'
    }
    . (Join-Path $PSScriptRoot 'tools\runtime.ps1')
    $modules = Join-Path $PSScriptRoot 'session-models'
    foreach ($name in $DiyModules) {
        if (![IO.File]::Exists((Join-Path $modules $name))) { throw "缺少组件 $name，请完整解压发布包。" }
    }
    $client = Resolve-DiyClient $AppDir
    Write-Host ("Antigravity DIY  ·  Windows x64  ·  {0}" -f $client.Version)
    $runtime = Get-DiyRuntimePath $modules
    $ready = [IO.Directory]::Exists($runtime)
    if ($ready -and !(Test-DiyRuntime $runtime)) {
        throw "运行缓存不完整或已变化。退出客户端后将以下缓存目录改名，再重试。$runtime"
    }
    if ($CheckOnly) {
        if ($ready) { Write-Host '已校验本地运行缓存。' }
        else { Write-Host '首次启动将从本机客户端生成运行缓存。' }
        Write-Host '自检通过。未读取网关配置，未启动客户端。'
        exit 0
    }
    if (!$PrepareOnly -and (Get-Process -Name Antigravity -ErrorAction SilentlyContinue)) {
        throw '检测到 Antigravity 正在运行。请保存工作并从托盘完全退出，再启动增强版。'
    }
    if (!$ready) {
        Write-Host '正在准备本地运行文件，保留原安装目录和用户配置。'
        New-DiyRuntime $client $modules $runtime
    }
    if ($PrepareOnly) {
        Write-Host "缓存已就绪 $runtime"
        exit 0
    }

    # Only the normal launch path reads the per-user DPAPI profile.
    . (Join-Path $modules 'model-profile.ps1')
    try {
        $stored = Read-ProviderStore
        $providers = @(Get-ProviderRuntime $stored)
        $goalShortcut = $stored.goalShortcut -eq $true
        $stored = $null
    } catch {
        throw '无法加载本机自定义网关配置。请检查配置文件和 Windows 账户，原文件已保留。'
    }

    $startInfo = [Diagnostics.ProcessStartInfo]::new((Join-Path $runtime 'Antigravity.exe'))
    $startInfo.UseShellExecute = $false
    $startInfo.WorkingDirectory = $runtime
    $childEnv = $startInfo.EnvironmentVariables
    foreach ($name in @($childEnv.Keys | Where-Object { $_ -match '^(AGY_ENHANCED_|AGY_DIY_|AGY_PROVIDER_KEY_|AGY_LLM_GATEWAY_)' })) {
        $childEnv.Remove($name)
    }
    $childEnv['ANTIGRAVITY_ZH'] = '1'
    $childEnv['AGY_ENHANCED_SETTINGS'] = '1'
    $childEnv['AGY_ENHANCED_SESSION'] = '1'
    $childEnv['AGY_DIY_SOURCE'] = $client.Dir
    if ($goalShortcut) { $childEnv['AGY_ENHANCED_GOAL'] = '1' }

    # Preserve explicit proxy settings. Use a configured system proxy for this child only.
    if (!$SkipProxyCheck -and !$childEnv['HTTPS_PROXY'] -and !$childEnv['HTTP_PROXY'] -and !$childEnv['ALL_PROXY']) {
        $target = [uri]'https://daily-cloudcode-pa.googleapis.com/'
        $system = [Net.WebRequest]::GetSystemWebProxy()
        if ($system -and !$system.IsBypassed($target)) {
            $proxy = $system.GetProxy($target)
            if ($proxy -and !$proxy.UserInfo -and $proxy -ne $target) {
                $childEnv['HTTPS_PROXY'] = $childEnv['HTTP_PROXY'] = $proxy.AbsoluteUri
            }
        }
    }
    try {
        if ($providers.Count) {
            $metadata = @(foreach ($entry in $providers) {
                $childEnv["AGY_PROVIDER_KEY_$($entry.Public.id)"] = $entry.Key
                $entry.Public
            })
            $childEnv['AGY_ENHANCED_EFFORT'] = ConvertTo-Json -InputObject @{providers=$metadata} -Compress -Depth 10
        }
        Write-Host '正在启动 Antigravity，沿用原有主题、项目和会话。'
        $child = [Diagnostics.Process]::Start($startInfo)
        if ($child) { $child.Dispose() }
    } finally {
        foreach ($entry in $providers) {
            $childEnv.Remove("AGY_PROVIDER_KEY_$($entry.Public.id)")
            $entry.Key = $null
        }
        $childEnv.Remove('AGY_ENHANCED_EFFORT')
    }
    exit 0
} catch {
    Write-Host ("启动失败。{0}" -f $_.Exception.Message) -ForegroundColor Red
    exit 1
}
