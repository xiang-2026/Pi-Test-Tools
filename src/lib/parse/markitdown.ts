// MarkItDown（https://github.com/microsoft/markitdown，MIT）本地解析引擎：通过 CLI 子进程把文档转为 Markdown。
// 命令解析顺序：MARKITDOWN_BIN 环境变量 → PATH 中的 markitdown → uvx（uv 自动管理 Python ≥ 3.10 与隔离环境）。
// 产出后处理：--keep-data-uris 保留的 base64 图片落盘到 data/uploads 并重写为 /api/files URL，HTML 表格转管道表格。
// 任何失败（未安装 / 超时 / 非零退出）抛 MarkItDownError；瞬时执行失败由 index.ts 自动重试（最多 2 次），
// 重试耗尽后标记 needs_review 进入人工校正（不再回退本地解析）。

import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { accessSync, constants, existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { promisify } from "node:util";
import { ensureUploadsDir, uploadUrl } from "../uploads";
import { extensionOf, normalizeMarkdown, type ParseResult, type ProgressReporter } from "./common";
import { convertHtmlTables, extractDataUriImages } from "./postprocess";
import { MARKITDOWN_INSTALL_HINT } from "./scopes";

const execFileAsync = promisify(execFile);

export class MarkItDownError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MarkItDownError";
  }
}

export type MarkItDownVia = "env" | "path" | "uvx";

export interface MarkItDownCommand {
  cmd: string;
  args: string[];
  via: MarkItDownVia;
  /** 展示用的完整命令行 */
  display: string;
}

export interface MarkItDownStatus {
  available: boolean;
  version: string | null;
  via: MarkItDownVia | null;
  command: string | null;
  error?: string;
  checkedAt: string;
}

// PATH 之外的常见安装位置：dev server 由 IDE 启动时 PATH 可能不含用户目录。
const EXTRA_BIN_DIRS = [join(homedir(), ".local", "bin"), "/opt/homebrew/bin", "/usr/local/bin", "/usr/bin"];

function findExecutable(name: string): string | null {
  const dirs = [...(process.env.PATH ?? "").split(delimiter).filter(Boolean), ...EXTRA_BIN_DIRS];
  for (const dir of dirs) {
    const candidate = join(dir, name);
    try {
      accessSync(candidate, constants.X_OK);
      return candidate;
    } catch {
      // 继续找下一个目录
    }
  }
  return null;
}

/** 按空白切分命令行，支持单/双引号包裹的参数。 */
function splitArgs(line: string): string[] {
  const out: string[] = [];
  const re = /"([^"]*)"|'([^']*)'|(\S+)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(line))) out.push(m[1] ?? m[2] ?? m[3]);
  return out;
}

export function resolveMarkItDownCommand(): MarkItDownCommand | null {
  const env = process.env.MARKITDOWN_BIN?.trim();
  if (env) {
    const [cmd, ...args] = splitArgs(env);
    if (cmd) return { cmd, args, via: "env", display: env };
  }
  const direct = findExecutable("markitdown");
  if (direct) return { cmd: direct, args: [], via: "path", display: direct };
  const uvx = findExecutable("uvx");
  if (uvx) {
    return { cmd: uvx, args: ["--from", "markitdown[all]", "markitdown"], via: "uvx", display: `${uvx} --from markitdown[all] markitdown` };
  }
  return null;
}

function timeoutMs(): number {
  const n = Number(process.env.MARKITDOWN_TIMEOUT_MS);
  return Number.isFinite(n) && n > 0 ? n : 180_000;
}

interface ExecError extends Error {
  code?: string | number;
  killed?: boolean;
  signal?: string;
  stderr?: string;
}

function describeExecError(err: unknown): string {
  const e = err as ExecError;
  if (e.code === "ENOENT") return "未找到 markitdown 可执行文件";
  if (e.killed || e.signal === "SIGTERM") return "MarkItDown 执行超时";
  const stderr = (e.stderr ?? "").trim().split("\n").filter(Boolean).slice(-2).join(" ");
  return stderr ? `MarkItDown 执行失败：${stderr.slice(0, 300)}` : `MarkItDown 执行失败：${e.message}`;
}

/**
 * 执行 markitdown 命令。uvx 默认每次都会联网刷新索引，网络慢时会长时间阻塞；
 * 因此先带 --offline 用本地缓存环境运行，仅在缓存不可用（首次 / 过期）时再联网重试。超时不重试。
 */
async function runCli(command: MarkItDownCommand, tail: string[], timeout: number, maxBuffer?: number): Promise<{ stdout: string }> {
  const opts = { timeout, maxBuffer, env: process.env };
  if (command.via === "uvx") {
    try {
      return await execFileAsync(command.cmd, ["--offline", ...command.args, ...tail], opts);
    } catch (err) {
      const e = err as ExecError;
      if (e.killed || e.signal === "SIGTERM") throw err;
    }
  }
  return execFileAsync(command.cmd, [...command.args, ...tail], opts);
}

// 检测结果缓存 60 秒：uvx 冷启动约 1 秒，避免设置页与解析链路反复拉起子进程。
let statusCache: { at: number; value: MarkItDownStatus } | null = null;

/** 仅读取缓存中的检测结果（不拉起子进程）；无缓存或已过期返回 null。供设置页秒开、再异步检测。 */
export function peekMarkItDownStatus(): MarkItDownStatus | null {
  if (statusCache && Date.now() - statusCache.at < 60_000) return statusCache.value;
  return null;
}

export async function detectMarkItDown(force = false): Promise<MarkItDownStatus> {
  if (!force && statusCache && Date.now() - statusCache.at < 60_000) return statusCache.value;
  const checkedAt = new Date().toISOString();
  const command = resolveMarkItDownCommand();
  let value: MarkItDownStatus;
  if (!command) {
    value = { available: false, version: null, via: null, command: null, error: "未找到 markitdown 或 uvx 可执行文件", checkedAt };
  } else {
    try {
      const { stdout } = await runCli(command, ["--version"], 120_000);
      const version = stdout.match(/(\d+\.\d+\.\d+)/)?.[1] ?? (stdout.trim() || null);
      value = { available: true, version, via: command.via, command: command.display, checkedAt };
    } catch (err) {
      value = { available: false, version: null, via: command.via, command: command.display, error: describeExecError(err), checkedAt };
    }
  }
  statusCache = { at: Date.now(), value };
  return value;
}

export async function parseWithMarkItDown(name: string, bytes: Uint8Array, onProgress?: ProgressReporter): Promise<ParseResult> {
  const command = resolveMarkItDownCommand();
  if (!command) throw new MarkItDownError(`未找到 markitdown 可执行文件，请安装：${MARKITDOWN_INSTALL_HINT}`);

  const ext = extensionOf(name).replace(/[^a-z0-9]/g, "").slice(0, 10) || "bin";
  const work = await mkdtemp(join(tmpdir(), "tcs-markitdown-"));
  try {
    // 用带扩展名的临时文件让 MarkItDown 自动识别格式；输出写文件而非 stdout，避免大文档的管道缓冲问题。
    const input = join(work, `input.${ext}`);
    const output = join(work, "out.md");
    await writeFile(input, bytes);
    onProgress?.({
      phase: "MarkItDown 转换中",
      detail: command.via === "uvx" ? "通过 uv 隔离环境运行（优先本地缓存）" : "本机命令行转换",
    });
    try {
      await runCli(command, [input, "--keep-data-uris", "-o", output], timeoutMs(), 16 * 1024 * 1024);
    } catch (err) {
      throw new MarkItDownError(describeExecError(err));
    }
    let markdown = existsSync(output) ? await readFile(output, "utf8") : "";
    const warnings: string[] = [];
    let imageCount = 0;
    onProgress?.({ phase: "整理图片与表格" });

    if (/data:image\//i.test(markdown)) {
      const docId = randomUUID();
      const dir = ensureUploadsDir("markitdown", docId, "images");
      const extracted = await extractDataUriImages(markdown, dir, (file) => uploadUrl("markitdown", docId, "images", file));
      markdown = extracted.text;
      imageCount = extracted.count;
    }
    const tables = convertHtmlTables(markdown);
    markdown = normalizeMarkdown(tables.text);
    if (tables.lossy) warnings.push(`有 ${tables.lossy} 个表格含合并单元格，已按单元格展平，请核对`);
    if (!markdown) warnings.push("MarkItDown 未提取到文本（扫描件 / 纯图片需 OCR，可切换为 MinerU 解析）");

    return {
      markdown,
      fileType: extensionOf(name),
      status: markdown ? "parsed" : "needs_review",
      warnings,
      engine: "markitdown",
      imageCount,
    };
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}
