// 文本向量化：优先使用远端 Embedding 模型（OpenAI 兼容 /embeddings），
// 未配置或维度不匹配时回退到本地确定性哈希向量（hashing trick + L2 归一化）。
// 两者都产出同一维度 EMBEDDING_DIM 的向量，保证与 vec0 虚拟表结构一致。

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

async function embedRemote(text: string): Promise<number[] | null> {
  const cfg = getEmbeddingConfig();
  if (!cfg.configured) return null;
  try {
    const res = await fetch(`${cfg.baseUrl.replace(/\/$/, "")}/embeddings`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${cfg.apiKey}` },
      body: JSON.stringify({ model: cfg.model, input: text }),
    });
    if (!res.ok) return null;
    const json = (await res.json()) as { data?: Array<{ embedding?: number[] }> };
    return json.data?.[0]?.embedding ?? null;
  } catch {
    return null;
  }
}

/** 统一入口：远端优先，不可用或维度不符时回退本地。 */
export async function embedText(text: string): Promise<number[]> {
  const remote = await embedRemote(text);
  if (remote && remote.length === EMBEDDING_DIM) return remote;
  if (remote) {
    console.warn(`[embeddings] 远端维度 ${remote.length} 与 EMBEDDING_DIM=${EMBEDDING_DIM} 不一致，回退本地向量`);
  }
  return embedLocal(text);
}

