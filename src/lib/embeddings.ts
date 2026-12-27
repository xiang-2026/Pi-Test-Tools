// 文本向量化：配置了远端 Embedding 模型（OpenAI 兼容 /embeddings）时必须走远端，
// 未配置时才降级为本地确定性哈希向量（hashing trick + L2 归一化）。
//
// 设计取舍（2026-11 调整）：
// - 旧实现里「远端维度与 EMBEDDING_DIM 不一致」会静默回退本地哈希。本地哈希的 token 就是
//   词 + 字符 bigram，与 knowledge.ts 的关键词通道（bigram 余弦）本质同源，等于把 RRF 的两路
//   融合退化成同一路投票——检索看起来正常，语义召回其实从未生效。因此改为**显式报错**：
//   维度不匹配是配置错误（模型输出维度 ≠ EMBEDDING_DIM），必须让用户改配置并重建索引，
//   而不是悄悄写入一个不可比的向量空间。
// - 远端调用失败（鉴权 / 网络 / 5xx）同样显式抛出：索引侧宁可同步失败可见，
//   也不要把两种向量混进同一个 vec0 表（混入后 KNN 结果无意义且难以排查）。
// - 同一文本命中进程内缓存，避免重复同步 / 重建索引时反复请求。

export const EMBEDDING_DIM = Number(process.env.EMBEDDING_DIM ?? "256");

export interface EmbeddingConfig {
  baseUrl: string;
  apiKey: string;
  model: string;
  configured: boolean;
}

export function getEmbeddingConfig(): EmbeddingConfig {
  const apiKey = (process.env.EMBEDDING_API_KEY ?? process.env.LLM_API_KEY ?? "").trim();
  return {
    baseUrl: (process.env.EMBEDDING_BASE_URL ?? process.env.LLM_BASE_URL ?? "https://api.openai.com/v1").trim(),
    apiKey,
    model: (process.env.EMBEDDING_MODEL ?? "").trim(),
    configured: apiKey.length > 0 && (process.env.EMBEDDING_MODEL ?? "").trim().length > 0,
  };
}

/** 当前实际生效的向量通道：remote=远端模型，local=未配置模型时的本地哈希兜底。 */
export function embeddingChannel(): "remote" | "local" {
  return getEmbeddingConfig().configured ? "remote" : "local";
}

export type EmbeddingFailureKind = "auth" | "dim_mismatch" | "http" | "network" | "timeout";

/** Embedding 失败：kind 用于区分「改配置」与「重试」两类处置方式。 */
export class EmbeddingError extends Error {
  readonly kind: EmbeddingFailureKind;
  constructor(message: string, kind: EmbeddingFailureKind) {
    super(message);
    this.name = "EmbeddingError";
    this.kind = kind;
  }
}

const EMBEDDING_TIMEOUT_MS = Number(process.env.EMBEDDING_TIMEOUT_MS ?? "") > 0
  ? Number(process.env.EMBEDDING_TIMEOUT_MS)
  : 30_000;

function hash(s: string): number {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

function tokenize(text: string): string[] {
  const lower = text.toLowerCase();
  const words = lower.split(/[^\p{L}\p{N}]+/u).filter((w) => w.length > 0);
  const grams: string[] = [];
  const dense = lower.replace(/\s+/g, "");
  for (let i = 0; i < dense.length - 1; i++) grams.push(dense.slice(i, i + 2));
  return [...words, ...grams];
}

/** 本地确定性向量：同一文本恒等输出，语义近似（字符/词重叠）体现为余弦相似度。 */
export function embedLocal(text: string, dim = EMBEDDING_DIM): number[] {
  const vec = new Array<number>(dim).fill(0);
  for (const token of tokenize(text)) {
    const h = hash(token);
    vec[h % dim] += 1;
    vec[(h >>> 16) % dim] += 0.5;
  }
  let norm = 0;
  for (const x of vec) norm += x * x;
  norm = Math.sqrt(norm) || 1;
  return vec.map((x) => x / norm);
}

/** 维度不匹配时的统一指引：这是配置问题，改配置后必须重建索引，否则新旧向量不可比。 */
export function dimMismatchMessage(actual: number, expected = EMBEDDING_DIM, model = ""): string {
  return [
    `Embedding 模型${model ? `「${model}」` : ""}输出 ${actual} 维向量，与 EMBEDDING_DIM=${expected} 不一致。`,
    `请在 .env 中把 EMBEDDING_DIM 改为 ${actual}（与模型输出维度一致），然后到「知识库」重新同步以重建向量索引；`,
    `或改配一个输出 ${expected} 维的 embedding 模型。两个维度不能混用——混入同一向量表会让相似度排序失去意义。`,
  ].join("");
}

function clipBody(body: string): string {
  const oneLine = body.replace(/\s+/g, " ").trim();
  return oneLine.length > 200 ? `${oneLine.slice(0, 200)}…` : oneLine;
}

/** 零向量：空文本不请求远端（部分服务端拒绝空 input），写入零向量与任何向量空间都可比。 */
function zeroVector(): number[] {
  return new Array<number>(EMBEDDING_DIM).fill(0);
}

/**
 * 远端 /embeddings 请求。input 支持字符串或字符串数组（OpenAI 兼容的批量语义），
 * 返回与输入等长的向量列表；维度校验由调用方按单条 / 批量各自处理。
 */
async function requestEmbeddings(input: string | string[], cfg: EmbeddingConfig): Promise<number[][]> {
  let res: Response;
  try {
    res = await fetch(`${cfg.baseUrl.replace(/\/$/, "")}/embeddings`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${cfg.apiKey}` },
      body: JSON.stringify({ model: cfg.model, input }),
      signal: AbortSignal.timeout(EMBEDDING_TIMEOUT_MS),
    });
  } catch (err) {
    const name = (err as Error)?.name;
    if (name === "TimeoutError" || name === "AbortError") {
      throw new EmbeddingError(
        `Embedding 请求超时（${EMBEDDING_TIMEOUT_MS / 1000} 秒）：${cfg.baseUrl}。请检查网络或换用更快的模型；持续超时可在 .env 调大 EMBEDDING_TIMEOUT_MS。`,
        "timeout",
      );
    }
    throw new EmbeddingError(`Embedding 请求失败：${(err as Error).message}（${cfg.baseUrl}）`, "network");
  }
  if (res.status === 401 || res.status === 403) {
    throw new EmbeddingError(
      `Embedding 鉴权失败（HTTP ${res.status}）：请检查 .env 的 EMBEDDING_API_KEY（未配置时回退 LLM_API_KEY）是否有效、是否有该模型权限。`,
      "auth",
    );
  }
  if (!res.ok) {
    const body = await res.text().catch(() => "");
    throw new EmbeddingError(`Embedding 接口返回 HTTP ${res.status}：${clipBody(body)}（模型 ${cfg.model}）`, "http");
  }
  const json = (await res.json()) as { data?: Array<{ index?: number; embedding?: number[] }> };
  const items = json.data ?? [];
  const expected = typeof input === "string" ? 1 : input.length;
  if (items.length !== expected || items.some((item) => !Array.isArray(item.embedding) || !item.embedding.length)) {
    throw new EmbeddingError(
      `Embedding 接口未返回向量或数量不符（期望 ${expected} 条，实际 ${items.length} 条；模型 ${cfg.model}）：响应格式不符合 OpenAI 兼容规范。`,
      "http",
    );
  }
  // 批量响应按 index 归位：部分服务并行处理会乱序返回，按下标直接取会把向量配给错误的分块。
  const ordered = items.every((item) => typeof item.index === "number")
    ? [...items].sort((a, b) => a.index! - b.index!)
    : items;
  return ordered.map((item) => item.embedding as number[]);
}

function checkDim(vector: number[], model: string): number[] {
  if (vector.length !== EMBEDDING_DIM) {
    throw new EmbeddingError(dimMismatchMessage(vector.length, EMBEDDING_DIM, model), "dim_mismatch");
  }
  return vector;
}

async function embedRemote(text: string, cfg: EmbeddingConfig): Promise<number[]> {
  return checkDim((await requestEmbeddings(text, cfg))[0], cfg.model);
}

/** 已算过的向量（键含模型名与维度：换模型后不复用旧向量）。 */
const vectorCache = new Map<string, number[]>();
const VECTOR_CACHE_LIMIT = 4000;

/** 单次远端请求的文本条数：OpenAI 兼容接口普遍支持数组 input，批量可把重建索引的请求数压低一个量级。 */
const EMBED_BATCH_SIZE = 32;
/** 批量重建时的并发请求数：串行时数百条分块要等几十个来回，4 路并发把一次性重建压到十几秒量级。 */
const EMBED_CONCURRENCY = Math.max(1, Number(process.env.EMBEDDING_CONCURRENCY ?? "4") || 4);

const cacheKey = (cfg: EmbeddingConfig, text: string) => `${cfg.model}\u0000${EMBEDDING_DIM}\u0000${text}`;

function rememberVector(cfg: EmbeddingConfig, text: string, vector: number[]): void {
  // 简单容量控制：满了整体清空（缓存只用于去重请求，命中率下降不影响正确性）。
  if (vectorCache.size >= VECTOR_CACHE_LIMIT) vectorCache.clear();
  vectorCache.set(cacheKey(cfg, text), vector);
}

/**
 * 统一入口：配置了远端就只走远端（失败即抛错），未配置时才用本地哈希。
 * 调用方（知识库同步）应把 EmbeddingError 原样透出——它带有可直接执行的修复指引。
 */
export async function embedText(text: string): Promise<number[]> {
  if (!text.trim()) return zeroVector();
  const cfg = getEmbeddingConfig();
  if (!cfg.configured) return embedLocal(text);

  const key = cacheKey(cfg, text);
  const cached = vectorCache.get(key);
  if (cached) return cached;

  const remote = await embedRemote(text, cfg);
  rememberVector(cfg, text, remote);
  return remote;
}

/**
 * 批量向量化：已缓存的直接命中，同一次调用内的重复文本只请求一次，其余按 EMBED_BATCH_SIZE 一批请求远端，
 * 最多 EMBED_CONCURRENCY 批并发。用于为历史分块补齐向量（切换 Embedding 配置后一次性重建），避免逐条请求拖慢首次检索。
 * 结果始终按输入顺序返回；任一批失败则停止领取新批次、等在途批次结束后抛出该错误——
 * 已完成批次的向量都已进缓存，调用方重试时不会重复请求。
 */
export async function embedTexts(texts: string[]): Promise<number[][]> {
  if (!texts.length) return [];
  const cfg = getEmbeddingConfig();
  if (!cfg.configured) return texts.map((text) => embedLocal(text));

  const out: Array<number[] | undefined> = texts.map((text) => (text.trim() ? vectorCache.get(cacheKey(cfg, text)) : zeroVector()));
  // 重建索引时多个分块内容相同很常见：按文本分组，每组只请求一次，结果写回各个下标
  const groups = new Map<string, number[]>();
  texts.forEach((text, i) => {
    if (out[i] || !text.trim()) return;
    const targets = groups.get(text);
    if (targets) targets.push(i);
    else groups.set(text, [i]);
  });
  const pending = [...groups].map(([text, targets]) => ({ text, targets }));
  const batches: Array<Array<{ text: string; targets: number[] }>> = [];
  for (let i = 0; i < pending.length; i += EMBED_BATCH_SIZE) batches.push(pending.slice(i, i + EMBED_BATCH_SIZE));
  let cursor = 0;
  const failures: unknown[] = [];
  const worker = async (): Promise<void> => {
    while (cursor < batches.length) {
      const batch = batches[cursor++];
      try {
        const vectors = await requestEmbeddings(batch.map((item) => item.text), cfg);
        batch.forEach((item, j) => {
          const vector = checkDim(vectors[j], cfg.model);
          rememberVector(cfg, item.text, vector);
          for (const idx of item.targets) out[idx] = vector;
        });
      } catch (err) {
        if (!failures.length) failures.push(err);
        return;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(EMBED_CONCURRENCY, batches.length) }, worker));
  if (failures.length) throw failures[0];
  return out as number[][];
}
