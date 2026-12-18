#requires -Version 5.1
# The release includes the launcher only. Never archive a whole working tree.
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'runtime.ps1')
Add-Type -AssemblyName System.IO.Compression
Add-Type -AssemblyName System.IO.Compression.FileSystem

$root = [IO.Directory]::GetParent($PSScriptRoot).FullName
$files = @('README.md','docs/settings.png','docs/picker.png',
    'Start.cmd','launch-antigravity.ps1','tools/runtime.ps1','tools/compat-2.42.0.ps1')
$files += @(foreach ($module in $DiyModules) { 'session-models/' + $module })
$out = Join-Path $root 'dist'
[void][IO.Directory]::CreateDirectory($out)
foreach ($dir in 'dist','docs','tools','session-models') {
    if ((Get-Item -LiteralPath (Join-Path $root $dir)).Attributes -band [IO.FileAttributes]::ReparsePoint) {
        throw "拒绝对链接目录打包 $dir"
    }
}

$name = "antigravity-diy-win-x64-$($DiyBuild.Version).zip"
$dest = Join-Path $out $name
$temp = Join-Path $out ([guid]::NewGuid().ToString('N') + '.tmp')
try {
    $zip = [IO.Compression.ZipFile]::Open($temp,[IO.Compression.ZipArchiveMode]::Create)
    try {
        foreach ($relative in $files) {
            $source = Get-Item -LiteralPath (Get-DiyChildPath $root $relative)
            if ($source.PSIsContainer -or ($source.Attributes -band [IO.FileAttributes]::ReparsePoint) -or !$source.Length) {
                throw "缺少有效的发布文件 $relative"
            }
            $entry = $zip.CreateEntry('antigravity-diy/'+$relative)
            $entry.LastWriteTime = [DateTimeOffset]::new(2000,1,1,0,0,0,[TimeSpan]::Zero)
            $bytes = [IO.File]::ReadAllBytes($source.FullName)
            $stream = $entry.Open()
            try { $stream.Write($bytes,0,$bytes.Length) }
            finally { $stream.Dispose() }
        }
    } finally { $zip.Dispose() }

    $check = [IO.Compression.ZipFile]::OpenRead($temp)
    try {
        if ($check.Entries.Count -ne $files.Count) { throw '发布清单数量不匹配。' }
        foreach ($relative in $files) {
            $entry = $check.GetEntry('antigravity-diy/'+$relative)
            if (!$entry) { throw "压缩包缺少 $relative" }
            $stream = $entry.Open()
            try { $actual = (Get-FileHash -InputStream $stream -Algorithm SHA256).Hash }
            finally { $stream.Dispose() }
            if ($actual -ne (Get-FileHash -LiteralPath (Join-Path $root $relative) -Algorithm SHA256).Hash) {
                throw "压缩包文件校验失败 $relative"
            }
        }
    } finally { $check.Dispose() }

    if ([IO.File]::Exists($dest)) { [IO.File]::Replace($temp,$dest,[NullString]::Value) }
    else { [IO.File]::Move($temp,$dest) }
    $hash = (Get-FileHash -LiteralPath $dest -Algorithm SHA256).Hash.ToLowerInvariant()
    [IO.File]::WriteAllText("$dest.sha256", "$hash  $name" + [char]10, [Text.Encoding]::ASCII)
    Write-Host "已打包并校验 $($files.Count) 个文件 $dest"
    Write-Host "SHA-256  $hash"
} finally {
    if ([IO.File]::Exists($temp)) { [IO.File]::Delete($temp) }
}
