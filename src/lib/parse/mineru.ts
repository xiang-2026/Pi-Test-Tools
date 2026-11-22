// MinerU 精准解析 API 客户端（https://mineru.net/apiManage/docs，v4）。
// 流程：申请上传链接 → PUT 文件 → 轮询批次结果 → 下载结果 zip（full.md + images/）→ 后处理。
// 后处理把图片落盘到 data/uploads 并重写为 /api/files 可访问 URL，把 HTML 表格转为 Markdown 管道表格，
// 使解析结果既能在页面渲染器中保留格式与图片，也便于后续阶段的模型读取。
// 仅依赖内置 fetch / zlib，不引入第三方包；未配置 token 或调用失败时由 index.ts 回退本地解析栈。

import { randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { getSetting } from "../queries";
import { ensureUploadsDir, uploadUrl } from "../uploads";
import { extensionOf, normalizeMarkdown, type ParseResult, type ProgressReporter } from "./common";
import { convertHtmlTables, rewriteImageRefs } from "./postprocess";
import { readZip, type ZipEntry } from "./zip";

export class MinerUError extends Error {
  constructor(message: string, readonly detail?: string) {
    super(message);
    this.name = "MinerUError";
  }
}

/** app_settings 中保存 Token 的键（设置页「文档解析」写入；留空则回退 .env）。 */
export const MINERU_TOKEN_SETTING_KEY = "mineru_api_token";

export type MinerUTokenSource = "settings" | "env" | "none";

/** 解析模式：precise = 精准解析 API（需 Token）；agent = Agent 轻量解析 API（无需 Token，IP 限频）；none = 不可用。 */
export type MinerUMode = "precise" | "agent" | "none";

export interface MinerUConfig {
  /** 是否配置了 Token（决定能否使用精准解析） */
  configured: boolean;
  /** Token 来源：设置页 / .env / 未配置 */
  tokenSource: MinerUTokenSource;
  /** 无 Token 时是否允许走 Agent 轻量解析（MINERU_ALLOW_AGENT，默认开启） */
  agentAllowed: boolean;
  /** 实际将使用的模式 */
  mode: MinerUMode;
  baseUrl: string;
  token: string;
  /** pipeline（默认）/ vlm（官方推荐）/ MinerU-HTML（仅精准解析） */
  modelVersion: string;
  language: string;
  isOcr: boolean;
  enableTable: boolean;
  enableFormula: boolean;
  /** 轮询间隔与整体等待上限 */
  pollIntervalMs: number;
  timeoutMs: number;
  /** 单次 HTTP 请求（上传 / 下载）的超时 */
  transferTimeoutMs: number;
}

/** 精准解析 API 支持的输入格式（HTML 仅 MinerU-HTML 模型支持，且文本类已直读，不在此列）。 */
export const MINERU_EXT: ReadonlySet<string> = new Set([
  "pdf",
  "doc",
  "docx",
  "ppt",
  "pptx",
  "xls",
  "xlsx",
  "png",
  "jpg",
  "jpeg",
  "jp2",
  "webp",
  "gif",
  "bmp",
]);

/** Agent 轻量解析 API 支持的输入格式（不含旧版 Office 二进制格式与 HTML）。 */
export const MINERU_AGENT_EXT: ReadonlySet<string> = new Set(["pdf", "docx", "pptx", "xlsx", "png", "jpg", "jpeg", "jp2", "webp", "gif", "bmp"]);

/** Agent 轻量解析的硬性限制（官方：≤10MB、≤20 页、单文件）。 */
export const MINERU_AGENT_MAX_BYTES = 10 * 1024 * 1024;
export const MINERU_AGENT_MAX_PAGES = 20;

function envBool(value: string | undefined, fallback: boolean): boolean {
  const v = value?.trim().toLowerCase();
  if (!v) return fallback;
  return v === "1" || v === "true" || v === "on" || v === "yes";
}

function envInt(value: string | undefined, fallback: number): number {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

/** 读取设置页保存的 Token；DB 未就绪（如构建期）时视为未设置。 */
function settingsToken(): string {
  try {
    return getSetting(MINERU_TOKEN_SETTING_KEY)?.trim() ?? "";
  } catch {
    return "";
  }
}

export function getMinerUConfig(): MinerUConfig {
  // Token 优先取设置页保存值，其次 .env（与模型 API Key 的取值顺序一致）。
  const fromSettings = settingsToken();
  const fromEnv = process.env.MINERU_API_TOKEN?.trim() ?? "";
  const token = fromSettings || fromEnv;
  const tokenSource: MinerUTokenSource = fromSettings ? "settings" : fromEnv ? "env" : "none";
  const agentAllowed = envBool(process.env.MINERU_ALLOW_AGENT, true);
  const mode: MinerUMode = token ? "precise" : agentAllowed ? "agent" : "none";
  return {
    configured: token.length > 0,
    tokenSource,
    agentAllowed,
    mode,
    baseUrl: (process.env.MINERU_BASE_URL?.trim() || "https://mineru.net").replace(/\/$/, ""),
    token,
    modelVersion: process.env.MINERU_MODEL_VERSION?.trim() || "vlm",
    language: process.env.MINERU_LANGUAGE?.trim() || "ch",
    isOcr: envBool(process.env.MINERU_IS_OCR, false),
    enableTable: envBool(process.env.MINERU_ENABLE_TABLE, true),
    enableFormula: envBool(process.env.MINERU_ENABLE_FORMULA, true),
    pollIntervalMs: envInt(process.env.MINERU_POLL_INTERVAL_MS, 3000),
    timeoutMs: envInt(process.env.MINERU_TIMEOUT_MS, 300_000),
    transferTimeoutMs: envInt(process.env.MINERU_TRANSFER_TIMEOUT_MS, 120_000),
  };
}

// ---------- HTTP ----------

interface ApiEnvelope<T> {
  code: number;
  msg?: string;
  trace_id?: string;
  data?: T;
}

async function callApi<T>(cfg: MinerUConfig, method: "GET" | "POST", path: string, body?: unknown, auth = true): Promise<T> {
  const headers: Record<string, string> = { "Content-Type": "application/json", Accept: "*/*" };
  // Agent 轻量解析 API 明确要求不带 Authorization 头
  if (auth) headers.Authorization = `Bearer ${cfg.token}`;
  const res = await fetch(`${cfg.baseUrl}${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(30_000),
  });
  const text = await res.text();
  if (res.status === 429) throw new MinerUError("MinerU 请求过于频繁（HTTP 429，IP 限频），请稍后重试", text.slice(0, 300));
  if (!res.ok) throw new MinerUError(`MinerU 请求失败 (HTTP ${res.status})`, text.slice(0, 300));
  let json: ApiEnvelope<T>;
  try {
    json = JSON.parse(text) as ApiEnvelope<T>;
  } catch {
    throw new MinerUError("MinerU 返回了非 JSON 响应", text.slice(0, 300));
  }
  if (json.code !== 0) throw new MinerUError(`MinerU 返回错误 ${json.code}：${json.msg ?? ""}`.trim(), json.trace_id);
  if (json.data === undefined) throw new MinerUError("MinerU 响应缺少 data 字段");
  return json.data;
}

interface ApplyUploadData {
  batch_id: string;
  file_urls: string[];
}

export interface MinerUVerifyResult {
  ok: boolean;
  message: string;
  latencyMs: number;
}

/**
 * 校验 Token：查询一个不存在的批次 ID，不消耗解析额度。
 * 鉴权失败返回 A0202（Token 错误）/ A0211（Token 过期）或 HTTP 401/403；
 * 鉴权通过则返回 -60012（任务不存在）或 code 0。
 */
export async function verifyMinerUToken(token: string, baseUrl: string = getMinerUConfig().baseUrl): Promise<MinerUVerifyResult> {
  const start = Date.now();
  const probe = `probe-${randomUUID()}`;
  let res: Response;
  try {
    res = await fetch(`${baseUrl.replace(/\/$/, "")}/api/v4/extract-results/batch/${probe}`, {
      headers: { Authorization: `Bearer ${token}`, Accept: "*/*" },
      signal: AbortSignal.timeout(15_000),
    });
  } catch (err) {
    return { ok: false, message: `无法连接 MinerU：${(err as Error).message}`, latencyMs: Date.now() - start };
  }
  const latencyMs = Date.now() - start;
  const text = await res.text();
  if (res.status === 401 || res.status === 403) return { ok: false, message: `Token 无效或无权限 (HTTP ${res.status})`, latencyMs };
  let json: ApiEnvelope<unknown> | null = null;
  try {
    json = JSON.parse(text) as ApiEnvelope<unknown>;
  } catch {
    return { ok: false, message: `MinerU 返回非 JSON 响应 (HTTP ${res.status})`, latencyMs };
  }
  const code = String(json.code);
  if (code === "A0202" || code === "A0211") return { ok: false, message: `Token 无效：${json.msg ?? code}`, latencyMs };
  if (code === "0" || code === "-60012") return { ok: true, message: "Token 有效", latencyMs };
  return { ok: false, message: `MinerU 返回 ${code}：${json.msg ?? ""}`.trim(), latencyMs };
}

interface ExtractResultItem {
  file_name: string;
  data_id?: string;
  state: "waiting-file" | "pending" | "running" | "converting" | "done" | "failed" | string;
  full_zip_url?: string;
  err_msg?: string;
  extract_progress?: { extracted_pages?: number; total_pages?: number };
}

interface BatchResultData {
  batch_id: string;
  extract_result: ExtractResultItem[];
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

const STATE_LABELS: Record<string, string> = {
  "waiting-file": "等待文件",
  uploading: "上传中",
  pending: "排队中",
  running: "解析中",
  converting: "转换格式中",
};
const stateLabel = (state: string) => STATE_LABELS[state] ?? state;
const formatSize = (bytes: number) => (bytes >= 1024 * 1024 ? `${(bytes / 1024 / 1024).toFixed(1)} MB` : `${Math.max(1, Math.round(bytes / 1024))} KB`);

async function waitForResult(cfg: MinerUConfig, batchId: string, dataId: string, fileName: string, onProgress?: ProgressReporter): Promise<ExtractResultItem> {
  const deadline = Date.now() + cfg.timeoutMs;
  for (;;) {
    const data = await callApi<BatchResultData>(cfg, "GET", `/api/v4/extract-results/batch/${encodeURIComponent(batchId)}`);
    const list = data.extract_result ?? [];
    const item = list.find((r) => r.data_id === dataId) ?? list.find((r) => r.file_name === fileName) ?? list[0];
    if (item) {
      onProgress?.({
        phase: "MinerU 云端解析中",
        detail: stateLabel(item.state),
        done: item.extract_progress?.extracted_pages,
        total: item.extract_progress?.total_pages,
      });
      if (item.state === "done") {
        if (!item.full_zip_url) throw new MinerUError("MinerU 任务已完成但未返回结果包地址");
        return item;
      }
      if (item.state === "failed") throw new MinerUError(`MinerU 解析失败：${item.err_msg ?? "未知原因"}`);
    }
    if (Date.now() >= deadline) {
      throw new MinerUError(`MinerU 解析超时（超过 ${Math.round(cfg.timeoutMs / 1000)} 秒，当前状态 ${item?.state ?? "unknown"}）`);
    }
    await sleep(cfg.pollIntervalMs);
  }
}

// ---------- 主流程 ----------

/** 按配置自动选择模式：有 Token 走精准解析，否则走 Agent 轻量解析；两者都不可用时抛错由调用方回退。 */
export async function parseWithMinerU(name: string, bytes: Uint8Array, cfg: MinerUConfig = getMinerUConfig(), onProgress?: ProgressReporter): Promise<ParseResult> {
  if (cfg.mode === "precise") return parseWithMinerUPrecise(name, bytes, cfg, onProgress);
  if (cfg.mode === "agent") return parseWithMinerUAgent(name, bytes, cfg, onProgress);
  throw new MinerUError("未配置 MinerU Token，且已禁用 Agent 轻量解析（MINERU_ALLOW_AGENT=false）");
}

/** 精准解析 API（需 Token）：申请上传链接 → PUT → 轮询批次 → 下载 zip。 */
async function parseWithMinerUPrecise(name: string, bytes: Uint8Array, cfg: MinerUConfig, onProgress?: ProgressReporter): Promise<ParseResult> {
  const dataId = randomUUID();

  onProgress?.({ phase: "申请 MinerU 上传链接", detail: `精准解析 · 模型 ${cfg.modelVersion}` });
  const apply = await callApi<ApplyUploadData>(cfg, "POST", "/api/v4/file-urls/batch", {
    files: [{ name, is_ocr: cfg.isOcr, data_id: dataId }],
    enable_formula: cfg.enableFormula,
    enable_table: cfg.enableTable,
    language: cfg.language,
    model_version: cfg.modelVersion,
  });
  const uploadTarget = apply.file_urls?.[0];
  if (!apply.batch_id || !uploadTarget) throw new MinerUError("MinerU 未返回上传链接");

  // 预签名上传：按官方说明不设置 Content-Type。
  onProgress?.({ phase: "上传文件到 MinerU", detail: formatSize(bytes.byteLength) });
  const put = await fetch(uploadTarget, { method: "PUT", body: Buffer.from(bytes), signal: AbortSignal.timeout(cfg.transferTimeoutMs) });
  if (!put.ok) throw new MinerUError(`上传文件到 MinerU 失败 (HTTP ${put.status})`);

  onProgress?.({ phase: "MinerU 云端解析中", detail: "已提交，等待开始" });
  const result = await waitForResult(cfg, apply.batch_id, dataId, name, onProgress);
  onProgress?.({ phase: "下载解析结果包" });
  const entries = readZip(await downloadResultZip(result.full_zip_url!, cfg));
  onProgress?.({ phase: "整理图片与表格" });
  return buildResult(name, entries, dataId);
}

// ---------- 结果包下载加固（借鉴 Cherry Studio MarkdownResultStore） ----------

/** 结果包大小上限：防止异常响应把内存打爆；官方单文档结果包远小于该值。 */
const RESULT_ZIP_MAX_BYTES = 500 * 1024 * 1024;

/**
 * 下载解析结果 zip：强制 HTTPS、校验 Content-Type（zip / 二进制流）、
 * 以 content-length 与实际字节数双重限制大小，超限或异常直接抛错由调用方回退。
 */
async function downloadResultZip(url: string, cfg: MinerUConfig): Promise<Uint8Array> {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new MinerUError("MinerU 结果包地址无效");
  }
  if (parsed.protocol !== "https:") throw new MinerUError("MinerU 结果包地址必须是 HTTPS");
  const res = await fetch(url, { signal: AbortSignal.timeout(cfg.transferTimeoutMs) });
  if (!res.ok) throw new MinerUError(`下载 MinerU 结果包失败 (HTTP ${res.status})`);
  const contentType = (res.headers.get("content-type") ?? "").toLowerCase();
  // 官方 CDN 返回 application/zip；网关可能给 octet-stream。出现 text/html 通常是错误页
  if (contentType && !/zip|octet-stream|application\/x-zip|binary/.test(contentType)) {
    throw new MinerUError(`MinerU 结果包 Content-Type 异常：${contentType}`);
  }
  const declared = Number(res.headers.get("content-length") ?? 0);
  if (Number.isFinite(declared) && declared > RESULT_ZIP_MAX_BYTES) {
    throw new MinerUError(`MinerU 结果包 ${formatSize(declared)} 超过 ${formatSize(RESULT_ZIP_MAX_BYTES)} 上限`);
  }
  const bytes = new Uint8Array(await res.arrayBuffer());
  if (bytes.byteLength > RESULT_ZIP_MAX_BYTES) {
    throw new MinerUError(`MinerU 结果包 ${formatSize(bytes.byteLength)} 超过 ${formatSize(RESULT_ZIP_MAX_BYTES)} 上限`);
  }
  return bytes;
}

// ---------- Agent 轻量解析（无需 Token） ----------

interface AgentSubmitData {
  task_id: string;
  file_url: string;
}

interface AgentTaskData {
  task_id: string;
  state: "waiting-file" | "uploading" | "pending" | "running" | "done" | "failed" | string;
  markdown_url?: string;
  err_msg?: string;
  err_code?: number;
}

const AGENT_ERROR_HINTS: Record<number, string> = {
  [-30001]: "文件超过轻量解析 10MB 限制",
  [-30002]: "轻量解析不支持该文件类型",
  [-30003]: `文件页数超过轻量解析 ${MINERU_AGENT_MAX_PAGES} 页限制`,
  [-30004]: "请求参数错误",
};

/**
 * Agent 轻量解析 API：提交文件名取得签名上传地址 → PUT → 轮询任务 → 下载 CDN 上的 full.md。
 * 限制：≤10MB、≤20 页、单文件、仅 Markdown。超限 / 不支持的格式直接抛错，交由调用方回退。
 */
async function parseWithMinerUAgent(name: string, bytes: Uint8Array, cfg: MinerUConfig, onProgress?: ProgressReporter): Promise<ParseResult> {
  const ext = extensionOf(name);
  if (!MINERU_AGENT_EXT.has(ext)) throw new MinerUError(`轻量解析不支持 .${ext || "未知"} 格式（配置 Token 可使用精准解析）`);
  if (bytes.byteLength > MINERU_AGENT_MAX_BYTES) {
    throw new MinerUError(`文件 ${(bytes.byteLength / 1024 / 1024).toFixed(1)}MB 超过轻量解析 10MB 限制（配置 Token 可使用精准解析）`);
  }

  onProgress?.({ phase: "提交 MinerU 轻量解析任务", detail: "无 Token · ≤10MB / ≤20 页" });
  const submit = await callApi<AgentSubmitData>(
    cfg,
    "POST",
    "/api/v1/agent/parse/file",
    { file_name: name, language: cfg.language, enable_table: cfg.enableTable, is_ocr: cfg.isOcr, enable_formula: cfg.enableFormula },
    false,
  );
  if (!submit.task_id || !submit.file_url) throw new MinerUError("MinerU 轻量解析未返回上传链接");

  onProgress?.({ phase: "上传文件到 MinerU", detail: formatSize(bytes.byteLength) });
  const put = await fetch(submit.file_url, { method: "PUT", body: Buffer.from(bytes), signal: AbortSignal.timeout(cfg.transferTimeoutMs) });
  if (!put.ok) throw new MinerUError(`上传文件到 MinerU 失败 (HTTP ${put.status})`);

  onProgress?.({ phase: "MinerU 轻量解析中", detail: "已提交，等待开始" });
  const deadline = Date.now() + cfg.timeoutMs;
  let task: AgentTaskData;
  for (;;) {
    task = await callApi<AgentTaskData>(cfg, "GET", `/api/v1/agent/parse/${encodeURIComponent(submit.task_id)}`, undefined, false);
    onProgress?.({ phase: "MinerU 轻量解析中", detail: stateLabel(task.state) });
    if (task.state === "done") break;
    if (task.state === "failed") {
      const hint = task.err_code !== undefined ? AGENT_ERROR_HINTS[task.err_code] : undefined;
      throw new MinerUError(`MinerU 轻量解析失败：${hint ?? task.err_msg ?? "未知原因"}`);
    }
    if (Date.now() >= deadline) {
      throw new MinerUError(`MinerU 轻量解析超时（超过 ${Math.round(cfg.timeoutMs / 1000)} 秒，当前状态 ${task.state}）`);
    }
    await sleep(cfg.pollIntervalMs);
  }
  if (!task.markdown_url) throw new MinerUError("MinerU 轻量解析完成但未返回 Markdown 地址");

  onProgress?.({ phase: "下载解析结果" });
  const mdRes = await fetch(task.markdown_url, { signal: AbortSignal.timeout(cfg.transferTimeoutMs) });
  if (!mdRes.ok) throw new MinerUError(`下载 MinerU 解析结果失败 (HTTP ${mdRes.status})`);
  const markdown = await mdRes.text();
  onProgress?.({ phase: "整理图片与表格" });
  return buildAgentResult(name, markdown, task.markdown_url);
}

/**
 * 轻量模式只返回 full.md；图片以 images/<file> 相对路径引用。CDN 上的图片目录通常不对外开放（403），
 * 因此先尽力下载落盘，拿不到的替换为占位文本，避免页面出现坏图。
 */
async function buildAgentResult(name: string, raw: string, markdownUrl: string): Promise<ParseResult> {
  const warnings: string[] = [];
  const docId = randomUUID();
  const refs = Array.from(new Set(Array.from(raw.matchAll(/(?:!\[[^\]]*\]\(|<img\b[^>]*\bsrc=["'])\s*(?:\.\/)?images\/([^)\s"']+)/gi), (m) => m[1])));
  const saved = new Map<string, string>();
  await Promise.all(
    refs.slice(0, 100).map(async (ref) => {
      const file = basename(safeDecode(ref));
      try {
        const res = await fetch(new URL(`images/${ref}`, markdownUrl), { signal: AbortSignal.timeout(10_000) });
        if (!res.ok) return;
        // 仅在确实拿到图片时才创建目录，避免留下空目录
        const dir = ensureUploadsDir("mineru", docId, "images");
        await writeFile(join(dir, file), Buffer.from(await res.arrayBuffer()));
        saved.set(file, uploadUrl("mineru", docId, "images", file));
      } catch {
        // 视为不可获取
      }
    }),
  );
  const placeholder = (alt: string) => `*[图片${alt ? `：${alt}` : ""}（MinerU 轻量解析不提供图片内容，配置 Token 使用精准解析可保留）]*`;
  let markdown = raw
    .replace(/!\[([^\]]*)\]\(\s*(?:\.\/)?images\/([^)\s]+)\s*\)/g, (_m, alt: string, ref: string) => {
      const url = saved.get(basename(safeDecode(ref)));
      return url ? `![${alt}](${url})` : placeholder(alt);
    })
    .replace(/<img\b[^>]*\bsrc=["'](?:\.\/)?images\/([^"']+)["'][^>]*>/gi, (_m, ref: string) => {
      const url = saved.get(basename(safeDecode(ref)));
      return url ? `![](${url})` : placeholder("");
    });
  const missing = refs.length - saved.size;
  if (missing > 0) warnings.push(`轻量解析不提供图片内容，${missing} 张图片已替换为占位文本（配置 Token 使用精准解析可保留图片）`);

  const tables = convertHtmlTables(markdown);
  markdown = normalizeMarkdown(tables.text);
  if (tables.lossy) warnings.push(`有 ${tables.lossy} 个表格含合并单元格，已按单元格展平，请核对`);

  return {
    markdown,
    fileType: extensionOf(name),
    status: markdown ? "parsed" : "needs_review",
    warnings,
    engine: "mineru",
    imageCount: saved.size,
  };
}

function safeDecode(s: string): string {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

// ---------- 结果后处理 ----------

const IMAGE_FILE = /\.(png|jpe?g|jp2|gif|webp|bmp)$/i;

async function buildResult(name: string, entries: ZipEntry[], dataId: string): Promise<ParseResult> {
  const mdEntry = entries.find((e) => basename(e.name) === "full.md") ?? entries.find((e) => e.name.toLowerCase().endsWith(".md"));
  if (!mdEntry) throw new MinerUError("MinerU 结果包中未找到 Markdown 文件");
  let markdown = new TextDecoder("utf-8").decode(mdEntry.data);
  const warnings: string[] = [];

  const images = entries.filter((e) => IMAGE_FILE.test(e.name));
  if (images.length) {
    const dir = ensureUploadsDir("mineru", dataId, "images");
    for (const img of images) await writeFile(join(dir, basename(img.name)), img.data);
    markdown = rewriteImageRefs(markdown, (file) => uploadUrl("mineru", dataId, "images", file));
  }

  const tables = convertHtmlTables(markdown);
  markdown = normalizeMarkdown(tables.text);
  if (tables.lossy) warnings.push(`有 ${tables.lossy} 个表格含合并单元格，已按单元格展平，请核对`);

  return {
    markdown,
    fileType: extensionOf(name),
    status: markdown ? "parsed" : "needs_review",
    warnings,
    engine: "mineru",
    imageCount: images.length,
  };
}
