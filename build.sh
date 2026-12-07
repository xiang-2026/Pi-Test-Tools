#!/usr/bin/env bash
# ============================================================================
# Test Case Studio · 构建脚本（区分生产 prod 与测试/开发 dev）
#
# 用法：
#   bash build.sh [prod|dev] [选项]
#
# 模式（默认 prod）：
#   prod, --prod         生产构建（NODE_ENV=production，默认执行类型检查与 npm ci）
#   dev,  --dev          测试/开发构建（加载开发/测试环境配置，跳过耗时的全量重装）
#
# 选项：
#   --clean              构建前清理 .next 目录
#   --install            强制安装依赖（prod 使用 npm ci，dev 使用 npm install）
#   --skip-typecheck     跳过 TypeScript 类型检查（prod 默认开启）
#   --typecheck          强制执行 TypeScript 类型检查（dev 默认跳过）
#   --env-file <path>    指定环境变量文件（覆盖默认 .env.production / .env.development）
#   --start              构建完成后立即启动服务（prod: next start, dev: next dev）
#   --port <N>           配合 --start 指定端口（默认 3000）
#   -h, --help           显示帮助信息
#
# 示例：
#   bash build.sh                         # 生产构建（默认）
#   bash build.sh prod --clean            # 清理缓存后执行生产构建
#   bash build.sh prod --clean --start    # 生产构建并启动服务
#   bash build.sh dev                     # 测试/开发构建
#   bash build.sh dev --typecheck         # 测试/开发构建并执行类型检查
# ============================================================================
set -euo pipefail
cd "$(dirname "$0")"

NODE_MIN="22.19.0"
MODE="prod"
CLEAN=0
FORCE_INSTALL=0
RUN_TYPECHECK=""
ENV_FILE=""
START_AFTER=0
PORT="${PORT:-3000}"

# ---------- 输出 ----------
tty_out() { [ -t 1 ] && [ -z "${NO_COLOR:-}" ]; }
info()  { printf '%s\n' "$*"; }
step()  { if tty_out; then printf '\033[36m▸\033[0m %s\n' "$*"; else printf '▸ %s\n' "$*"; fi; }
ok()    { if tty_out; then printf '\033[32m√\033[0m %s\n' "$*"; else printf '√ %s\n' "$*"; fi; }
warn()  { if tty_out; then printf '\033[33m!\033[0m %s\n' "$*"; else printf '! %s\n' "$*"; fi; }
die()   { if tty_out; then printf '\033[31m× %s\033[0m\n' "$*" >&2; else printf '× %s\n' "$*" >&2; fi; exit 1; }

show_help() {
  sed -n '2,28p' "$0" | sed 's/^# \{0,1\}//'
}

# ---------- 参数解析 ----------
while [ $# -gt 0 ]; do
  case "$1" in
    prod|--prod)
      MODE="prod"
      shift
      ;;
    dev|--dev)
      MODE="dev"
      shift
      ;;
    --clean)
      CLEAN=1
      shift
      ;;
    --install)
      FORCE_INSTALL=1
      shift
      ;;
    --skip-typecheck)
      RUN_TYPECHECK=0
      shift
      ;;
    --typecheck)
      RUN_TYPECHECK=1
      shift
      ;;
    --env-file)
      [ $# -ge 2 ] || die "--env-file 需要指定文件路径"
      ENV_FILE="$2"
      shift 2
      ;;
    --start)
      START_AFTER=1
      shift
      ;;
    --port)
      [ $# -ge 2 ] || die "--port 需要指定端口号"
      PORT="$2"
      shift 2
      ;;
    -h|--help)
      show_help
      exit 0
      ;;
    *)
      die "未知参数：$1（使用 --help 查看用法）"
      ;;
  esac
done

# 默认类型检查策略：prod 开启，dev 关闭
if [ -z "$RUN_TYPECHECK" ]; then
  if [ "$MODE" = "prod" ]; then
    RUN_TYPECHECK=1
  else
    RUN_TYPECHECK=0
  fi
fi

# ---------- Node.js 运行时检查 ----------
node_version_ge() {
  "$1" -e 'const p=s=>s.split(".").map(Number);const a=p(process.argv[1]),b=p(process.argv[2]);
for(let i=0;i<3;i++){if((a[i]||0)<(b[i]||0))process.exit(1);if((a[i]||0)>(b[i]||0))process.exit(0)}' "$2" "$3" 2>/dev/null
}

resolve_node() {
  if command -v node >/dev/null 2>&1; then
    local v
    v="$(node -p 'process.versions.node' 2>/dev/null || true)"
    if [ -n "$v" ] && node_version_ge "$(command -v node)" "$v" "$NODE_MIN"; then
      NODE_BIN="$(command -v node)"
      NPM_BIN="$(command -v npm)"
      return
    fi
  fi

  # 兼容 start.sh 下载的便携运行时 .runtime/node-*/bin
  if [ -d ".runtime" ]; then
    local candidate
    for candidate in .runtime/node-*/bin/node; do
      if [ -x "$candidate" ]; then
        local v
        v="$("$candidate" -p 'process.versions.node' 2>/dev/null || true)"
        if [ -n "$v" ] && node_version_ge "$candidate" "$v" "$NODE_MIN"; then
          NODE_BIN="$candidate"
          NPM_BIN="$(dirname "$candidate")/npm"
          export PATH="$(dirname "$candidate"):$PATH"
          return
        fi
      fi
    done
  fi

  die "需要 Node.js >= ${NODE_MIN}。请先安装 Node.js 或运行 bash start.sh 自动准备运行时。"
}

# ---------- 环境变量加载 ----------
load_env() {
  local selected=""

  if [ -n "$ENV_FILE" ]; then
    [ -f "$ENV_FILE" ] || die "指定的环境文件不存在：$ENV_FILE"
    selected="$ENV_FILE"
  elif [ "$MODE" = "prod" ]; then
    if [ -f ".env.production.local" ]; then
      selected=".env.production.local"
    elif [ -f ".env.production" ]; then
      selected=".env.production"
    elif [ -f ".env" ]; then
      selected=".env"
    fi
  else
    if [ -f ".env.development.local" ]; then
      selected=".env.development.local"
    elif [ -f ".env.development" ]; then
      selected=".env.development"
    elif [ -f ".env.local" ]; then
      selected=".env.local"
    elif [ -f ".env" ]; then
      selected=".env"
    fi
  fi

  if [ -n "$selected" ]; then
    step "加载环境配置：$selected"
    set -a
    # shellcheck disable=SC1090
    source "$selected"
    set +a
  else
    warn "未找到环境配置文件，将使用默认环境变量（可参考 .env.example 创建 .env）"
  fi
}

# ---------- 主流程 ----------
START_TS="$(date +%s)"

resolve_node
ok "Node.js 就绪：$("$NODE_BIN" -v)（模式：${MODE}）"

load_env

# 区分环境变量标识
if [ "$MODE" = "prod" ]; then
  export NODE_ENV="production"
  export NEXT_TELEMETRY_DISABLED="1"
  export APP_ENV="production"
else
  # Next.js build 阶段内部需要 NODE_ENV=production 才能产出优化包；
  # 这里通过 APP_ENV 区分测试/开发环境，避免破坏 Next.js 构建行为。
  export APP_ENV="development"
  export NEXT_TELEMETRY_DISABLED="1"
fi

# 1. 清理构建缓存
if [ "$CLEAN" -eq 1 ]; then
  step "清理 .next 构建目录…"
  rm -rf .next
  ok "已清理 .next"
fi

# 2. 依赖安装
if [ "$FORCE_INSTALL" -eq 1 ] || [ ! -d "node_modules" ]; then
  if [ "$MODE" = "prod" ] && [ -f "package-lock.json" ]; then
    step "生产模式安装依赖（npm ci）…"
    "$NPM_BIN" ci
  else
    step "安装依赖（npm install）…"
    "$NPM_BIN" install
  fi
  ok "依赖就绪"
fi

# 3. 类型检查
if [ "$RUN_TYPECHECK" -eq 1 ]; then
  step "执行 TypeScript 类型检查（npm run typecheck）…"
  "$NPM_BIN" run typecheck
  ok "类型检查通过"
else
  info "跳过 TypeScript 类型检查（使用 --typecheck 可开启）"
fi

# 4. 执行构建
step "开始构建 Next.js 应用（mode=${MODE}, APP_ENV=${APP_ENV}）…"
"$NPM_BIN" run build

if [ ! -f ".next/BUILD_ID" ]; then
  die "构建完成但未找到 .next/BUILD_ID，请检查构建日志。"
fi

BUILD_ID="$(cat .next/BUILD_ID)"
END_TS="$(date +%s)"
ELAPSED="$((END_TS - START_TS))"

ok "构建成功！BUILD_ID=${BUILD_ID}，耗时 ${ELAPSED}s"

# 5. 可选启动
if [ "$START_AFTER" -eq 1 ]; then
  if [ "$MODE" = "prod" ]; then
    step "以生产模式启动服务（端口 ${PORT}）…"
    exec "$NPM_BIN" run start -- -p "$PORT"
  else
    step "以开发测试模式启动服务（端口 ${PORT}）…"
    exec "$NPM_BIN" run dev -- -p "$PORT"
  fi
else
  info ""
  if [ "$MODE" = "prod" ]; then
    info "启动生产服务：npm run start  或  bash start.sh --prod"
  else
    info "启动开发测试服务：npm run dev  或  bash start.sh"
  fi
fi
