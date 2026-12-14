# Windows x64. Only the optional CPU runtime and model are installed under tmp/.
param([switch]$Large)
$ErrorActionPreference = 'Stop'
$root = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '..')).Path
$dir = Join-Path $root 'tmp\local-model'
foreach ($item in @((Join-Path $root 'tmp'), $dir)) {
    if (-not (Test-Path -LiteralPath $item)) {
        New-Item -ItemType Directory -Path $item | Out-Null
    }
    if ((Get-Item -LiteralPath $item).Attributes -band [IO.FileAttributes]::ReparsePoint) {
        throw "Refusing to install into a linked directory: $item"
    }
}
if ([System.Runtime.InteropServices.RuntimeInformation]::OSArchitecture -ne 'X64') {
    throw 'Use the CPU runtime matching this system instead of the Windows x64 installer.'
}
$env:TEMP = $dir
$env:TMP = $dir
$env:npm_config_cache = Join-Path $root 'tmp\npm-cache'
$expected = '74a4da8c9fdbcd15bd1f6d01d621410d31c6fc00986f5eb687824e7b93d7a9db'
$target = Join-Path $dir 'qwen.gguf'
if ($Large) {
    $expected = '6a1a2eb6d15622bf3c96857206351ba97e1af16c30d7a74ee38970e434e9407e'
    $target = Join-Path $dir 'qwen-1.5b.gguf'
}
function Get-LocalModelDigest([string] $FilePath) {
    $stream = [IO.File]::OpenRead($FilePath)
    $sha = [Security.Cryptography.SHA256]::Create()
    try { return [BitConverter]::ToString($sha.ComputeHash($stream)).Replace('-', '') }
    finally { $sha.Dispose(); $stream.Dispose() }
}
if (-not (Test-Path -LiteralPath $target)) {
    $staging = Join-Path $dir ('download-' + [Guid]::NewGuid().ToString('N') + '.gguf')
    $url = 'https://huggingface.co/Qwen/Qwen2.5-0.5B-Instruct-GGUF/resolve/main/qwen2.5-0.5b-instruct-q4_k_m.gguf'
    if ($Large) { $url = 'https://huggingface.co/Qwen/Qwen2.5-1.5B-Instruct-GGUF/resolve/main/qwen2.5-1.5b-instruct-q4_k_m.gguf' }
    curl.exe --proto '=https' --fail --location --retry 2 --max-time 900 $url -o $staging
    if ($LASTEXITCODE -ne 0) { throw 'Model download failed.' }
    if ((Get-LocalModelDigest $staging) -ne $expected) { throw 'Downloaded model hash mismatch.' }
    Move-Item -LiteralPath $staging -Destination $target
}
if ((Get-LocalModelDigest $target) -ne $expected) { throw 'Existing file has a different hash. Preserved it.' }
npm.cmd install --prefix $dir --save-exact --no-fund --no-audit --ignore-scripts --omit=optional node-llama-cpp@3.22.4 @node-llama-cpp/win-x64@3.22.4
if ($LASTEXITCODE -ne 0) { throw 'Local runtime installation failed.' }
Write-Output "Verified $target"
