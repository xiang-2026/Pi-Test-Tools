#!/usr/bin/env node
/**
 * 一键启动编排器 —— 由 start.sh（macOS/Linux）或 start.bat → scripts/start.ps1（Windows）
 * 在确保本机存在 Node.js ≥ 22.19（必要时已自动下载到 .runtime/）后调用；也可在有 Node
 * 的机器上直接执行：node scripts/launch.mjs
 *
 * 职责：环境自检 → 初始化 .env → 安装依赖 → 端口检查 → 启动 Next.js → 就绪探测 → 打开浏览器。
 *
 * 可选参数：
 *   --port <N>   指定端口（默认取 PORT 环境变量，否则 3000）
 *   --prod       生产模式：先 next build 再 next start（默认 dev 模式）
 *   --no-open    就绪后不自动打开浏览器
 *   --reinstall  强制重新安装依赖
 *   -h, --help   查看帮助
 *
 * 支持的环境变量：NPM_REGISTRY（npm 安装镜像）、PORT（默认端口）。
 */
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const NODE_MIN = [22, 19, 0];
const NEXT_BIN = path.join(ROOT, "node_modules", "next", "dist", "bin", "next");

// ---------- 输出工具 ----------
const tty = Boolean(process.stdout.isTTY) && !process.env.NO_COLOR;
const c = {
  dim: (s) => (tty ? `\x1b[2m${s}\x1b[0m` : s),
  bold: (s) => (tty ? `\x1b[1m${s}\x1b[0m` : s),
  green: (s) => (tty ? `\x1b[32m${s}\x1b[0m` : s),
  yellow: (s) => (tty ? `\x1b[33m${s}\x1b[0m` : s),
  cyan: (s) => (tty ? `\x1b[36m${s}\x1b[0m` : s),
  red: (s) => (tty ? `\x1b[31m${s}\x1b[0m` : s),
};
const log = (...a) => console.log(...a);
function die(msg, code = 1) {
  console.error(`\n${c.red("× " + msg)}`);
  process.exit(code);
}

// ---------- 参数 ----------
function parseArgs(argv) {
  const opts = { port: null, prod: false, openBrowser: true, reinstall: false, help: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "-h" || a === "--help") opts.help = true;
    else if (a === "--prod" || a === "--production") opts.prod = true;
    else if (a === "--no-open") opts.openBrowser = false;
    else if (a === "--reinstall") opts.reinstall = true;
    else if (a === "--port") opts.port = Number(argv[++i]);
    else if (a.startsWith("--port=")) opts.port = Number(a.slice(7));
    else die(`未知参数：${a}（使用 --help 查看用法）`);
  }
  if (opts.port != null && (!Number.isInteger(opts.port) || opts.port < 1 || opts.port > 65535)) {
    die(`无效端口：${opts.port}`);
  }
  return opts;
}

function printHelp() {
  log(`${c.bold("Test Case Studio 一键启动")}

用法：node scripts/launch.mjs [选项]（通常由 start.sh / start.bat 调用）

选项：
  --port <N>   指定端口（默认取 PORT 环境变量，否则 3000）
  --prod       生产模式：先构建再启动（默认开发模式）
  --no-open    就绪后不自动打开浏览器
  --reinstall  强制重新安装依赖
  -h, --help   显示本帮助

环境变量：
  NPM_REGISTRY  npm 安装镜像（如 https://registry.npmmirror.com）
  PORT          默认端口（--port 优先）`);
}

// ---------- 环境自检 ----------
function checkNode() {
  const have = process.versions.node.split(".").map(Number);
  for (let i = 0; i < 3; i++) {
    if ((have[i] || 0) < NODE_MIN[i]) {
      die(`当前 Node v${process.versions.node} 低于要求的 v${NODE_MIN.join(".")}。请升级 Node，或用 start.sh / start.bat 启动（会自动下载合适的 Node）。`);
    }
    if ((have[i] || 0) > NODE_MIN[i]) return;
  }
}

function ensureEnvFile() {
  const envPath = path.join(ROOT, ".env");
  if (fs.existsSync(envPath)) return false;
  const example = path.join(ROOT, ".env.example");
  if (!fs.existsSync(example)) return false;
  fs.copyFileSync(example, envPath);
  return true;
}

/** 定位与当前 node 同源的 npm-cli.js，避免 PATH 中混用不同版本的 node/npm。 */
function resolveNpm() {
  const execDir = path.dirname(process.execPath);
  const candidates = [
    path.join(execDir, "node_modules", "npm", "bin", "npm-cli.js"), // Windows 布局：node.exe 同级
    path.join(execDir, "..", "lib", "node_modules", "npm", "bin", "npm-cli.js"), // Unix 系统安装：lib/
    path.join(execDir, "..", "node_modules", "npm", "bin", "npm-cli.js"), // Unix 便携包：解压根目录
  ];
  for (const p of candidates) {
    if (fs.existsSync(p)) return { type: "file", path: p };
  }
  // 回退：PATH 中的 npm（Windows 上为 npm.cmd，需要 shell 解析）。
  const probe = spawnSync(process.platform === "win32" ? "npm" : "npm", ["-v"], {
    encoding: "utf8",
    shell: process.platform === "win32",
  });
  if (probe.status === 0) return { type: "command", path: "npm", shell: process.platform === "win32" };
  return null;
}

function npmVersion(npm) {
  const probe =
    npm.type === "file"
      ? spawnSync(process.execPath, [npm.path, "-v"], { encoding: "utf8" })
      : spawnSync(npm.path, ["-v"], { encoding: "utf8", shell: npm.shell });
  return probe.status === 0 ? probe.stdout.trim() : "(未知)";
}

function runNpm(npm, args) {
  const res =
    npm.type === "file"
      ? spawnSync(process.execPath, [npm.path, ...args], { cwd: ROOT, stdio: "inherit" })
      : spawnSync(npm.path, args, { cwd: ROOT, stdio: "inherit", shell: npm.shell });
  return res.status;
}

function installDeps(npm, force) {
  const hasModules = fs.existsSync(path.join(ROOT, "node_modules"));
  if (hasModules && !force) {
    log(c.green("√") + " 依赖已就绪" + c.dim("（node_modules 存在，跳过安装；如需重装加 --reinstall）"));
    return;
  }
  if (!fs.existsSync(path.join(ROOT, "package.json"))) die("缺少 package.json，请在项目根目录运行。");
  const args = ["install"];
  if (process.env.NPM_REGISTRY) {
    args.push("--registry", process.env.NPM_REGISTRY);
    log(c.dim(`  使用 npm 镜像：${process.env.NPM_REGISTRY}`));
  }
  log(c.cyan("▶") + " 安装依赖（首次可能需要几分钟）…");
  const code = runNpm(npm, args);
  if (code !== 0) {
    die(`依赖安装失败（exit ${code}）。可以尝试：
  1) 配置镜像后重试：NPM_REGISTRY=https://registry.npmmirror.com ./start.sh
  2) 公司网络需要代理时，先为终端设置 HTTPS_PROXY 再运行
  3) 仍失败可删除 node_modules 与 package-lock.json 后重试`);
  }
  log(c.green("√") + " 依赖安装完成");
}

// ---------- 端口 ----------
function canBind(port) {
  return new Promise((resolve) => {
    const s = net.createServer();
    s.once("error", () => resolve(false));
    s.once("listening", () => s.close(() => resolve(true)));
    s.listen(port, "127.0.0.1");
  });
}

async function isHttpUp(port) {
  try {
    const r = await fetch(`http://127.0.0.1:${port}/`, { redirect: "manual", signal: AbortSignal.timeout(2000) });
    return r.status < 500;
  } catch {
    return false;
  }
}

async function ensurePortFree(port) {
  if (await isHttpUp(port)) {
    die(`端口 ${port} 已被占用（有服务正在响应）。换一个端口：--port <N>`);
  }
  if (!(await canBind(port))) {
    die(`端口 ${port} 被占用，无法监听。换一个端口：--port <N>`);
  }
}

// ---------- 启动 ----------
function spawnNext(opts, port) {
  const env = { ...process.env, PORT: String(port) };
  if (opts.prod) {
    log(c.cyan("▶") + " 生产模式：先构建（next build，首次可能需要几分钟）…");
    const build = spawnSync(process.execPath, [NEXT_BIN, "build"], { cwd: ROOT, stdio: "inherit", env });
    if (build.status !== 0) die("构建失败（next build），请检查上方日志。");
    log(c.green("√") + " 构建完成");
  }
  const child = spawn(process.execPath, [NEXT_BIN, opts.prod ? "start" : "dev", "-p", String(port)], {
    cwd: ROOT,
    stdio: "inherit",
    env,
  });
  child.on("error", (err) => die(`启动服务失败：${err.message}`));
  // 终端 Ctrl+C / kill 会同时送达整个进程组；这里兜底转发并跟随子进程退出码退出。
  for (const sig of ["SIGINT", "SIGTERM"]) {
    process.on(sig, () => {
      if (!child.killed) child.kill(sig);
    });
  }
  return child;
}

function openBrowser(url) {
  const [cmd, args] =
    process.platform === "darwin"
      ? ["open", [url]]
      : process.platform === "win32"
        ? ["cmd", ["/c", "start", "", url]]
        : ["xdg-open", [url]];
  try {
    const p = spawn(cmd, args, { detached: true, stdio: "ignore" });
    p.on("error", () => log(c.yellow("!") + ` 无法自动打开浏览器，请手动访问：${url}`));
    p.unref();
  } catch {
    log(c.yellow("!") + ` 请手动访问：${url}`);
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------- 主流程 ----------
const opts = parseArgs(process.argv.slice(2));
if (opts.help) {
  printHelp();
  process.exit(0);
}
checkNode();

log("");
log(c.bold("Test Case Studio · 一键启动"));
log(c.dim(`平台 ${process.platform}/${process.arch} · Node v${process.versions.node}`));

const npm = resolveNpm();
if (!npm) die("未找到 npm。请通过 start.sh / start.bat 启动（自动配置随 Node 附带的 npm）。");
log(c.dim(`npm v${npmVersion(npm)}${npm.type === "file" ? "" : "（PATH）"}`));

if (ensureEnvFile()) {
  log(c.green("√") + " 已从 .env.example 初始化 .env" + c.dim("（可在其中配置 LLM_API_KEY 启用云端模型）"));
}

installDeps(npm, opts.reinstall);

const port = opts.port ?? (process.env.PORT ? Number(process.env.PORT) : 3000);
await ensurePortFree(port);

log(c.cyan("▶") + ` 启动服务（${opts.prod ? "生产" : "开发"}模式，端口 ${port}）…`);
const child = spawnNext(opts, port);

const deadline = Date.now() + (opts.prod ? 120 : 300) * 1000;
let ready = false;
while (Date.now() < deadline) {
  if (child.exitCode !== null) die(`服务提前退出（exit ${child.exitCode}），请检查上方日志。`);
  if (await isHttpUp(port)) {
    ready = true;
    break;
  }
  await sleep(1000);
}
if (!ready) {
  if (!child.killed) child.kill("SIGTERM");
  die(`服务在限时内未就绪（${opts.prod ? 120 : 300}s）。请检查网络/代理设置后重试。`);
}

const url = `http://localhost:${port}`;
log("");
log(c.green("√") + ` 服务已就绪：` + c.bold(c.cyan(url)));
log(c.dim(`  模式 ${opts.prod ? "生产" : "开发"} · 数据 data/test-case-studio.db · 停止服务 Ctrl+C`));
log(c.dim(`  重置数据：npm run db:reset · 重启服务：重新运行本脚本`));
if (opts.openBrowser) openBrowser(url);

// 跟随 Next.js 进程退出（Ctrl+C / 异常退出）。
child.on("exit", (code, signal) => process.exit(code ?? (signal ? 1 : 0)));
