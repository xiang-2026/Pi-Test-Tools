// LLM 提供方抽象层 (PRD §3.1)：支持本地或云端模型，经 API Key 调用。
// - 模型优先取「模型管理」中激活的模型（DB 覆盖），未设置时回退 .env 配置。
// - 未配置任何 API Key 时回退到内置的本地规则引擎 (MVP1 无增强 fallback)，保证主链路可跑通。
// - 配置 PI_SDK_PATH 后，可在此处替换为 Pi Coding Agent SDK 的 AgentSession 驱动。

import { getActiveModel, getModel } from "../queries";

/** OpenAI 兼容的多模态内容片段：图片以 image_url（URL 或 data:image base64）传入。 */
export type LlmContentPart =
  | { type: "text"; text: string }
  | { type: "image_url"; image_url: { url: string; detail?: "auto" | "low" | "high" } };

export interface LlmMessage {
  role: "system" | "user" | "assistant";
  content: string | LlmContentPart[];
}

export interface ChatOptions {
  /** 默认 true（阶段输出要求 JSON）；图片描述等纯文本场景传 false。 */
  jsonMode?: boolean;
}

export interface LlmConfig {
  provider: string;
  baseUrl: string;
  apiKey: string;
  model: string;
  temperature: number;
  piSdkPath?: string;
  configured: boolean;
  /** 激活模型来自 DB 覆盖时为 true（系统设置展示用）。 */
  fromModelRegistry?: boolean;
}

export function getLlmConfig(): LlmConfig {
  const envKey = process.env.LLM_API_KEY?.trim() ?? "";
  const envBase = process.env.LLM_BASE_URL?.trim() || "https://api.openai.com/v1";
  const provider = process.env.LLM_PROVIDER?.trim() || "openai-compatible";
  const temperature = Number(process.env.LLM_TEMPERATURE ?? "0.2");
  const piSdkPath = process.env.PI_SDK_PATH?.trim() || undefined;

  try {
    const active = getActiveModel();
    if (active) {
      const apiKey = active.api_key?.trim() || envKey;
      return {
        provider,
        baseUrl: active.base_url?.trim() || envBase,
        apiKey,
        model: active.model,
        temperature,
        piSdkPath,
        configured: apiKey.length > 0,
        fromModelRegistry: true,
      };
    }
  } catch {
    // DB 未就绪（如构建期）时回退 .env 配置
  }

  return {
    provider,
    baseUrl: envBase,
    apiKey: envKey,
    model: process.env.LLM_MODEL?.trim() || "gpt-4o-mini",
    temperature,
    piSdkPath,
    configured: envKey.length > 0,
  };
}

/** 按指定模型 id 解析配置；为空或未命中时回退全局激活模型/.env。用于任务流阶段的模型选择。 */
export function getLlmConfigForModel(modelId: string | null | undefined): LlmConfig {
  if (modelId) {
    try {
      const m = getModel(modelId);
      if (m) {
        const envKey = process.env.LLM_API_KEY?.trim() ?? "";
        const envBase = process.env.LLM_BASE_URL?.trim() || "https://api.openai.com/v1";
        const apiKey = m.api_key?.trim() || envKey;
        return {
          provider: process.env.LLM_PROVIDER?.trim() || "openai-compatible",
          baseUrl: m.base_url?.trim() || envBase,
          apiKey,
          model: m.model,
          temperature: Number(process.env.LLM_TEMPERATURE ?? "0.2"),
          piSdkPath: process.env.PI_SDK_PATH?.trim() || undefined,
          configured: apiKey.length > 0,
          fromModelRegistry: true,
        };
      }
    } catch {
      // DB 未就绪时回退全局配置
    }
  }
  return getLlmConfig();
}

export interface LlmResult {
  text: string;
  tokenUsage: number;
  provider: "llm" | "local";
}

// ---------- 失败分类（借鉴 ZCode classifyModelFailure：确定性失败绝不盲目重试） ----------

export type LlmFailureKind =
  | "auth" // 401/403：Key 无效或无权限 —— 快速失败，重试无意义
  | "bad_request" // 400/422：请求参数/消息格式被拒 —— 快速失败
  | "context_overflow" // 上下文超出模型窗口 —— 快速失败（需精简输入）
  | "rate_limited" // 429：可重试，尊重服务端 Retry-After
  | "server" // 5xx / 529 overloaded：可重试
  | "network" // 连接失败 / 流中断：可重试
  | "timeout" // 请求超时 / 流式空闲超时：可重试
  | "empty" // 流式返回为空：可重试一次
  | "unknown";

/** 携带失败分类的调用错误：编排层据此决定快速失败 / 重试 / 退避时长。 */
export class LlmCallError extends Error {
  readonly kind: LlmFailureKind;
  readonly status?: number;
  /** 服务端 Retry-After（毫秒）：429 等场景的权威退避时长。 */
  readonly retryAfterMs?: number;

  constructor(kind: LlmFailureKind, message: string, info: { status?: number; retryAfterMs?: number } = {}) {
    super(message);
    this.name = "LlmCallError";
    this.kind = kind;
    this.status = info.status;
    this.retryAfterMs = info.retryAfterMs;
  }
}

const RETRYABLE_KINDS = new Set<LlmFailureKind>(["rate_limited", "server", "network", "timeout", "empty", "unknown"]);

/** 该失败是否值得重试（鉴权/参数/超窗类确定性失败一律快速失败）。 */
export function isRetryableLlmFailure(err: unknown): boolean {
  if (err instanceof LlmCallError) return RETRYABLE_KINDS.has(err.kind);
  // 未知错误（如 fetch 网络异常）默认可重试
  return true;
}

/** 解析 Retry-After：支持秒数、HTTP 日期与 retry-after-ms 毫秒头（上限 5 分钟）。 */
function parseRetryAfterMs(headers: Headers): number | undefined {
  const ms = headers.get("retry-after-ms");
  if (ms && Number(ms) > 0) return Math.min(Number(ms), 300_000);
  const raw = headers.get("retry-after");
  if (!raw) return undefined;
  const seconds = Number(raw);
  if (Number.isFinite(seconds) && seconds > 0) return Math.min(seconds * 1000, 300_000);
  const date = Date.parse(raw);
  if (Number.isFinite(date)) return Math.min(Math.max(date - Date.now(), 0), 300_000);
  return undefined;
}

/** 按 HTTP 状态与响应体分类（上下文超窗从 4xx 文案识别，单独归类以便给出精简输入指引）。 */
export function classifyLlmHttpError(status: number, body: string, headers?: Headers): LlmCallError {
  const retryAfterMs = headers ? parseRetryAfterMs(headers) : undefined;
  const text = body.slice(0, 300);
  if (status === 401 || status === 403) {
    return new LlmCallError("auth", `模型鉴权失败（${status}）：${text}`, { status });
  }
  if (status === 429) {
    return new LlmCallError("rate_limited", `模型限流（429）：${text}`, { status, retryAfterMs });
  }
  if (status >= 500) {
    return new LlmCallError("server", `模型服务错误（${status}）：${text}`, { status });
  }
  if (/context length|maximum context|上下文|too many tokens|token limit/i.test(body)) {
    return new LlmCallError("context_overflow", `上下文超出模型窗口（${status}）：${text}`, { status });
  }
  return new LlmCallError("bad_request", `模型拒绝了请求（${status}）：${text}`, { status });
}

/** 把任意异常归一为 LlmCallError（网络层 fetch 异常 / 中断等）。 */
export function toLlmCallError(err: unknown): LlmCallError {
  if (err instanceof LlmCallError) return err;
  const message = err instanceof Error ? err.message : String(err);
  const name = err instanceof Error ? err.name : "";
  if (name === "AbortError" || /aborted|超时/i.test(message)) {
    return new LlmCallError("timeout", message);
  }
  if (/fetch failed|ECONNRESET|ECONNREFUSED|ETIMEDOUT|ENOTFOUND|EPIPE|terminated|socket hang up|network|socket|连接/i.test(message)) {
    return new LlmCallError("network", message);
  }
  return new LlmCallError("unknown", message);
}

/** 流式空闲超时默认值：两个数据块之间的最长间隔（超过视为挂死）。 */
export const DEFAULT_STREAM_IDLE_TIMEOUT_MS = Number(process.env.LLM_STREAM_IDLE_TIMEOUT_MS) > 0
  ? Number(process.env.LLM_STREAM_IDLE_TIMEOUT_MS)
  : 120_000;

/** 调用 OpenAI 兼容的 /chat/completions 接口。可传入显式 config 覆盖全局模型。 */
export async function chatComplete(
  messages: LlmMessage[],
  signal?: AbortSignal,
  config?: LlmConfig,
  options?: ChatOptions,
): Promise<LlmResult> {
  const cfg = config ?? getLlmConfig();
  const body: Record<string, unknown> = {
    model: cfg.model,
    temperature: cfg.temperature,
    messages,
  };
  if (options?.jsonMode !== false) body.response_format = { type: "json_object" };
  const res = await fetch(`${cfg.baseUrl.replace(/\/$/, "")}/chat/completions`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${cfg.apiKey}`,
    },
    body: JSON.stringify(body),
    signal,
  }).catch((err) => {
    throw toLlmCallError(err);
  });
  if (!res.ok) {
    const body = await res.text().catch(() => "");
    throw classifyLlmHttpError(res.status, body, res.headers);
  }
  const json = (await res.json()) as {
    choices?: Array<{ message?: { content?: string } }>;
    usage?: { total_tokens?: number };
  };
  const text = json.choices?.[0]?.message?.content ?? "";
  return { text, tokenUsage: json.usage?.total_tokens ?? 0, provider: "llm" };
}

/**
 * 流式调用 OpenAI 兼容 /chat/completions（SSE）：每收到一段增量文本就回调 onDelta；
 * 模型的推理内容（delta.reasoning_content，DeepSeek 等约定）经 onThinking 单独透传。
 * 用于阶段产出与「深度思考」的流式展示。返回拼接后的完整文本。
 *
 * 超时语义（借鉴 ZCode）：不做整体墙钟超时——健康的慢流（长输出）不设总时长上限，
 * 只监测「流空闲」（两个数据块之间的间隔）；idleTimeoutMs 内无任何数据即视为挂死并中断。
 * 外部 signal 仍即时生效（编排层的用户取消等）。
 */
export async function chatCompleteStream(
  messages: LlmMessage[],
  onDelta: ((text: string) => void) | undefined,
  config?: LlmConfig,
  onThinking?: (text: string) => void,
  signal?: AbortSignal,
  idleTimeoutMs?: number,
): Promise<LlmResult> {
  const cfg = config ?? getLlmConfig();
  const idleMs = idleTimeoutMs ?? DEFAULT_STREAM_IDLE_TIMEOUT_MS;
  // 空闲看门狗：每收到一个数据块重置计时；超时则中断流并按 timeout 分类失败
  const controller = new AbortController();
  let idleTimer: ReturnType<typeof setTimeout> | null = null;
  let idleTimedOut = false;
  const armIdleWatchdog = () => {
    if (idleTimer !== null) clearTimeout(idleTimer);
    idleTimer = setTimeout(() => {
      idleTimedOut = true;
      controller.abort(new Error(`流式空闲超时（${Math.round(idleMs / 1000)} 秒无任何数据）`));
    }, idleMs);
  };
  const onExternalAbort = () => controller.abort(signal?.reason);
  signal?.addEventListener("abort", onExternalAbort, { once: true });
  armIdleWatchdog();
  try {
    const res = await fetch(`${cfg.baseUrl.replace(/\/$/, "")}/chat/completions`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${cfg.apiKey}`,
      },
      body: JSON.stringify({
        model: cfg.model,
        temperature: cfg.temperature,
        messages,
        response_format: { type: "json_object" },
        stream: true,
      }),
      signal: controller.signal,
    }).catch((err) => {
      throw idleTimedOut
        ? new LlmCallError("timeout", `流式空闲超时（${Math.round(idleMs / 1000)} 秒无任何数据）`)
        : toLlmCallError(err);
    });
    if (!res.ok || !res.body) {
      const body = await res.text().catch(() => "");
      throw classifyLlmHttpError(res.status, body, res.headers);
    }
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    let text = "";
    let tokenUsage = 0;
    for (;;) {
      const { done, value } = await reader.read().catch((err) => {
        throw idleTimedOut
          ? new LlmCallError("timeout", `流式空闲超时（${Math.round(idleMs / 1000)} 秒无任何数据）`)
          : toLlmCallError(err);
      });
      armIdleWatchdog();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let newlineIdx: number;
      while ((newlineIdx = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, newlineIdx).trim();
        buffer = buffer.slice(newlineIdx + 1);
        if (!line.startsWith("data:")) continue;
        const payload = line.slice(5).trim();
        if (!payload || payload === "[DONE]") continue;
        try {
          const json = JSON.parse(payload) as {
            choices?: Array<{ delta?: { content?: string; reasoning_content?: string } }>;
            usage?: { total_tokens?: number };
          };
          const choice = json.choices?.[0].delta;
          // 推理内容（思考过程）与正文分流：正文进卡片，思考进「深度思考」条。
          if (choice?.reasoning_content) onThinking?.(choice.reasoning_content);
          const delta = choice?.content;
          if (delta) {
            text += delta;
            onDelta?.(delta);
          }
          if (json.usage?.total_tokens) tokenUsage = json.usage.total_tokens;
        } catch {
          // 忽略无法解析的心跳/注释行
        }
      }
    }
    if (!text.trim()) throw new LlmCallError("empty", "LLM 流式返回为空");
    return { text, tokenUsage, provider: "llm" };
  } finally {
    if (idleTimer !== null) clearTimeout(idleTimer);
    signal?.removeEventListener("abort", onExternalAbort);
  }
}

/** 从可能包含代码围栏的文本中安全提取 JSON。 */
export function extractJson<T>(text: string): T {
  const trimmed = text.trim();
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/);
  const candidate = (fenced ? fenced[1] : trimmed).trim();
  const start = candidate.search(/[[{]/);
  const end = Math.max(candidate.lastIndexOf("}"), candidate.lastIndexOf("]"));
  const slice = start >= 0 && end >= 0 ? candidate.slice(start, end + 1) : candidate;
  return JSON.parse(slice) as T;
}
