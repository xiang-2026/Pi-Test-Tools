#!/usr/bin/env bash
# ============================================================================
# Test Case Studio · 一键启动（macOS / Linux）
#
# 自动完成：检查 Node.js ≥ 22.19（不满足时从官方发行版下载便携版到 .runtime/，
# 不修改系统环境）→ 由 scripts/launch.mjs 完成依赖安装与服务启动。
#
# 用法：
#   bash start.sh [选项]        选项透传给 launch.mjs：
#     --port <N>   指定端口（默认 3000）
#     --prod       生产模式（先构建再启动）
#     --no-open    不自动打开浏览器
#     --reinstall  强制重装依赖
#     -h, --help   帮助
#
# 环境变量：
#   NODE_VERSION        指定下载的 Node 版本（默认自动取 v22 最新 LTS，失败回退 22.23.5）
#   NODE_DIST_MIRROR    Node 发行版镜像（默认 https://nodejs.org/dist）
#   NODE_SKIP_DOWNLOAD  设为 1 时禁止自动下载，缺少合适的 Node 直接报错
# ============================================================================
set -euo pipefail
cd "$(dirname "$0")"

NODE_MIN="22.19.0"
NODE_VERSION_FALLBACK="22.23.5"
NODE_DIST_MIRROR="${NODE_DIST_MIRROR:-https://nodejs.org/dist}"
RUNTIME_DIR=".runtime"

# ---------- 输出 ----------
tty_out() { [ -t 1 ] && [ -z "${NO_COLOR:-}" ]; }
info()  { printf '%s\n' "$*"; }
ok()    { if tty_out; then printf '\033[32m√\033[0m %s\n' "$*"; else printf '√ %s\n' "$*"; fi; }
warn()  { if tty_out; then printf '\033[33m!\033[0m %s\n' "$*"; else printf '! %s\n' "$*"; fi; }
die()   { if tty_out; then printf '\033[31m× %s\033[0m\n' "$*" >&2; else printf '× %s\n' "$*" >&2; fi; exit 1; }

# ---------- 版本比较（借助任意版本的 node 做三元组数值比较）----------
node_version_ge() { # $1=实际版本 $2=最低版本
  node -e 'const p=s=>s.split(".").map(Number);const a=p(process.argv[1]),b=p(process.argv[2]);
for(let i=0;i<3;i++){if((a[i]||0)<(b[i]||0))process.exit(1);if((a[i]||0)>(b[i]||0))process.exit(0)}' "$1" "$2" 2>/dev/null
}

# 系统 Node 是否可用且满足版本要求
system_node_ok() {
  command -v node >/dev/null 2>&1 || return 1
  local v
  v="$(node -p 'process.versions.node' 2>/dev/null || true)"
  [ -n "$v" ] && node_version_ge "$v" "$NODE_MIN"
}

# ---------- 平台识别 ----------
detect_dist() { # 输出 node 发行版目录后缀，如 darwin-arm64
  local os machine
  os="$(uname -s | tr '[:upper:]' '[:lower:]')" # darwin / linux
  machine="$(uname -m)"
  case "${os}:${machine}" in
    darwin:arm64)       echo "darwin-arm64" ;;
    darwin:x86_64|darwin:amd64) echo "darwin-x64" ;;
    linux:x86_64|linux:amd64)
      if ldd --version 2>&1 | grep -qi musl; then echo "linux-x64-musl"
      else echo "linux-x64"; fi ;;
    linux:aarch64|linux:arm64)
      if ldd --version 2>&1 | grep -qi musl; then echo ""; else echo "linux-arm64"; fi ;;
    linux:armv7l|linux:armv6l) echo "linux-armv7l" ;;
    *) echo "" ;;
  esac
}

# ---------- 下载工具 ----------
fetch() { # $1=url $2=输出文件
  if command -v curl >/dev/null 2>&1; then
    curl -fSL --retry 3 --connect-timeout 20 -o "$2" "$1"
  elif command -v wget >/dev/null 2>&1; then
    wget --tries=3 --timeout=20 -O "$2" "$1"
  else
    die "系统缺少 curl/wget，无法自动下载 Node。请手动安装 Node.js ≥ ${NODE_MIN} 后重试。"
  fi
}

# 解析 v22 最新版本号（index.json 按发布时间倒序，取第一个 v22.x.y 即最新）
resolve_latest_v22() {
  local idx=""
  if command -v curl >/dev/null 2>&1; then
    idx="$(curl -fsSL --max-time 20 "${NODE_DIST_MIRROR}/index.json" 2>/dev/null || true)"
  elif command -v wget >/dev/null 2>&1; then
    idx="$(wget -qO- --timeout=20 "${NODE_DIST_MIRROR}/index.json" 2>/dev/null || true)"
  fi
  printf '%s' "$idx" | grep -oE '"v22\.[0-9]+\.[0-9]+"' | head -1 | tr -d '"'
}

# ---------- 确保 Node 可用 ----------
ensure_node() { # 设置全局 NODE_BIN
  if system_node_ok; then
    NODE_BIN="$(command -v node)"
    return
  fi

  if command -v node >/dev/null 2>&1; then
    warn "检测到 Node v$(node -p 'process.versions.node' 2>/dev/null || echo '?')，低于 v${NODE_MIN}，将下载独立运行时（不影响系统 Node）。"
  else
    info "未检测到 Node.js，准备自动下载（官方二进制，存放于 ${RUNTIME_DIR}/，无需管理员权限）。"
  fi

  if [ "${NODE_SKIP_DOWNLOAD:-0}" = "1" ]; then
    die "NODE_SKIP_DOWNLOAD=1 且系统无可用 Node ≥ ${NODE_MIN}。请安装后重试。"
  fi

  local dist
  dist="$(detect_dist)"
  if [ -z "$dist" ]; then
    die "当前系统/架构（$(uname -s)-$(uname -m)）没有官方 Node 发行版。请手动安装 Node.js ≥ ${NODE_MIN} 后重试，或设置 NODE_SKIP_DOWNLOAD=1。"
  fi

  local version
  version="${NODE_VERSION:-$(resolve_latest_v22)}"
  [ -n "$version" ] || version="$NODE_VERSION_FALLBACK"
  version="${version#v}" # 去掉可选的 v 前缀

  local dir="${RUNTIME_DIR}/node-v${version}-${dist}"
  if [ ! -x "${dir}/bin/node" ]; then
    mkdir -p "$RUNTIME_DIR"
    local url="${NODE_DIST_MIRROR}/v${version}/node-v${version}-${dist}.tar.gz"
    local tmp="${RUNTIME_DIR}/node-download.tar.gz"
    info "下载 Node v${version}（${dist}）…"
    fetch "$url" "$tmp"
    tar -xzf "$tmp" -C "$RUNTIME_DIR"
    rm -f "$tmp"
  fi

  NODE_BIN="${dir}/bin/node"
  # 校验下载产物可用（glibc 不匹配等问题在此暴露）
  if ! "$NODE_BIN" -v >/dev/null 2>&1; then
    die "下载的 Node 无法在本机运行（可能是 libc 与系统不兼容）。请手动安装 Node.js ≥ ${NODE_MIN}，或使用与系统匹配的发行版。"
  fi
  ok "Node 运行时就绪：$("$NODE_BIN" -v 2>/dev/null)（${dir}）"
}

ensure_node
# 交给跨平台编排器：初始化 .env → 安装依赖 → 启动服务 → 打开浏览器
exec "$NODE_BIN" scripts/launch.mjs "$@"
