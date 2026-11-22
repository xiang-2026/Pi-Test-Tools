# ============================================================================
# Test Case Studio · 一键启动（Windows）
# 由 start.bat 调用；也可在 PowerShell 中直接运行：
#   powershell -NoProfile -ExecutionPolicy Bypass -File scripts\start.ps1 [选项]
#
# 自动完成：检查 Node.js >= 22.19（不满足时从官方发行版下载便携版到 .runtime\，
# 不修改系统环境、无需管理员权限）→ 由 scripts/launch.mjs 完成依赖安装与服务启动。
# 选项透传给 launch.mjs：--port <N> / --prod / --no-open / --reinstall / -h
#
# 环境变量：NODE_VERSION（固定版本）/ NODE_DIST_MIRROR（镜像）/
#           NODE_SKIP_DOWNLOAD=1（禁止自动下载）
# ============================================================================
$ErrorActionPreference = 'Stop'
# 定位项目根目录（脚本位于 scripts\ 下）
Set-Location -LiteralPath (Join-Path $PSScriptRoot '..')

$NodeMin = '22.19.0'
$NodeVersionFallback = '22.23.5'
$Mirror = if ($env:NODE_DIST_MIRROR) { $env:NODE_DIST_MIRROR.TrimEnd('/') } else { 'https://nodejs.org/dist' }
$RuntimeDir = '.runtime'

function Write-Ok($msg)   { Write-Host ('√ ' + $msg) -ForegroundColor Green }
function Write-Warn2($msg){ Write-Host ('! ' + $msg) -ForegroundColor Yellow }
function Write-Die($msg)  { Write-Host ('× ' + $msg) -ForegroundColor Red; exit 1 }

# Windows PowerShell 5.1 默认协议较旧，强制启用 TLS 1.2
try {
  [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
} catch { }

function Test-NodeVersion([string]$exe) {
  # 返回 $true 当且仅当 exe 可运行且版本 >= $NodeMin
  try {
    $v = & $exe -p 'process.versions.node' 2>$null
    if ($LASTEXITCODE -ne 0 -or -not $v) { return $false }
    return ([version]$v) -ge ([version]$NodeMin)
  } catch { return $false }
}

function Get-NodeArch {
  # 官方发行版目录后缀：win-x64 / win-arm64 / win-x86
  $arch = if ($env:PROCESSOR_ARCHITEW6432) { $env:PROCESSOR_ARCHITEW6432 } else { $env:PROCESSOR_ARCHITECTURE }
  switch ($arch) {
    'AMD64' { 'win-x64'; break }
    'ARM64' { 'win-arm64'; break }
    'x86'   { 'win-x86'; break }
    default { Write-Die ("不支持的处理器架构：$arch"); break }
  }
}

function Resolve-LatestV22 {
  try {
    $resp = Invoke-RestMethod -Uri "$Mirror/index.json" -TimeoutSec 20
    $hit = $resp | Where-Object { $_.version -like 'v22.*' } | Select-Object -First 1
    if ($hit) { return $hit.version }
  } catch { }
  return $null
}

function Get-NodeExe {
  # 1) 系统 Node 可用则直接使用
  $sysNode = Get-Command node -ErrorAction SilentlyContinue
  if ($sysNode -and (Test-NodeVersion $sysNode.Source)) { return $sysNode.Source }

  if ($sysNode) {
    Write-Warn2 "检测到的 Node 版本低于 v$NodeMin，将下载独立运行时（不影响系统 Node）。"
  } else {
    Write-Host '未检测到 Node.js，准备自动下载（官方二进制，存放于 .runtime\，无需管理员权限）。'
  }

  if ($env:NODE_SKIP_DOWNLOAD -eq '1') {
    Write-Die "NODE_SKIP_DOWNLOAD=1 且系统无可用 Node >= $NodeMin，请先安装 Node.js。"
  }

  $arch = Get-NodeArch
  $version = $env:NODE_VERSION
  if (-not $version) { $version = Resolve-LatestV22 }
  if (-not $version) { $version = $NodeVersionFallback }
  $version = $version.TrimStart('v')

  $dir = Join-Path $RuntimeDir "node-v$version-$arch"
  $nodeExe = Join-Path $dir 'node.exe'
  if (-not (Test-Path -LiteralPath $nodeExe)) {
    New-Item -ItemType Directory -Force -Path $RuntimeDir | Out-Null
    $url = "$Mirror/v$version/node-v$version-$arch.zip"
    $zip = Join-Path $RuntimeDir 'node-download.zip'
    Write-Host "下载 Node v$version（$arch）…"
    # 优先 curl.exe（Windows 10+ 自带）；注意 PS 5.1 中 curl 是 Invoke-WebRequest 的别名，必须显式用 curl.exe
    $curl = Get-Command curl.exe -ErrorAction SilentlyContinue
    if ($curl) {
      & curl.exe -fSL --retry 3 --connect-timeout 20 -o "$zip" "$url"
      if ($LASTEXITCODE -ne 0) { Write-Die "Node 下载失败：$url" }
    } else {
      $ProgressPreference = 'SilentlyContinue'
      Invoke-WebRequest -Uri $url -OutFile $zip -UseBasicParsing
    }
    Expand-Archive -Path $zip -DestinationPath $RuntimeDir -Force
    Remove-Item -LiteralPath $zip -Force
  }

  if (-not (Test-NodeVersion $nodeExe)) { Write-Die "下载的 Node 无法运行，请手动安装 Node.js >= $NodeMin 后重试。" }
  Write-Ok "Node 运行时就绪（$dir）"
  return $nodeExe
}

$node = Get-NodeExe
# 交给跨平台编排器：初始化 .env → 安装依赖 → 启动服务 → 打开浏览器
& $node scripts\launch.mjs @args
exit $LASTEXITCODE
