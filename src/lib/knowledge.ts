import { createHash } from "node:crypto";
import { all, get, getDb, isVecEnabled, newId, nowIso, run } from "./db";
import { buildFeatureQuery } from "./agent/query-builder";
import { embedText } from "./embeddings";
import { graphRetrievedEntries, loadProjectGraph } from "./knowledge-graph";
import { extractImageRefs, extractLinkRefs, inboundLinkSources, outboundLinkTargets, type ParsedImageRef, type ParsedLinkRef } from "./knowledge-wiki";
import type { RetrievedKnowledge, RetrievedImage, TestCase } from "./types";

// 混合检索 (PRD §5.3)：sqlite-vec 向量语义检索 + FTS5/关键词检索，加权融合(RRF)。
// 若 sqlite-vec 不可用，则自动降级为本地向量相似度。

const RRF_K = 60;
const VECTOR_WEIGHT = 1;
const KEYWORD_WEIGHT = 0.5;
/** 单次检索加载的分块上限。wiki + 图片描述分块后 500 条容易截断，先放宽到 2000。 */
const MAX_CHUNKS = 2000;
/** wiki 链接扩展的结果数上限与权重（低于向量/关键词命中，只作为上下文补充）。 */
const WIKI_LINK_WEIGHT = 0.45;
const WIKI_LINK_MAX_ADDITIONS = 8;

interface ChunkRow {
  id: string;
  content: string;
  source_ref: string | null;
  source_type: string | null;
  metadata_json?: string | null;
  knowledge_base_id?: string | null;
  kb_name?: string | null;
  kb_path?: string | null;
}

// ---------- 写入与索引 ----------

export async function addChunk(input: {
  projectId: string | null;
  knowledgeBaseId: string | null;
  sourceType: string;
  sourceRef: string;
  content: string;
  metadata?: Record<string, unknown>;
}): Promise<string> {
  const id = newId("chk");
  const vector = await embedText(input.content);
  run(
    `INSERT INTO knowledge_chunks (id, project_id, knowledge_base_id, source_type, source_ref, content, metadata_json, embedding, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      id,
      input.projectId,
      input.knowledgeBaseId,
      input.sourceType,
      input.sourceRef,
      input.content,
      JSON.stringify(input.metadata ?? {}),
      JSON.stringify(vector),
      nowIso(),
    ],
  );
  try {
    run(`INSERT INTO knowledge_fts (chunk_id, content) VALUES (?, ?)`, [id, input.content]);
  } catch {
    // FTS 同步失败不影响主流程
  }
  upsertVector(id, vector);
  return id;
}

/** 删除某来源（页面/图片描述）下的全部分块及其 FTS/向量索引。 */
export function removeChunksBySource(kbId: string, sourceRef: string): void {
  const ids = all<{ id: string }>(
    `SELECT id FROM knowledge_chunks WHERE knowledge_base_id = ? AND source_ref = ?`,
    [kbId, sourceRef],
  ).map((row) => row.id);
  for (const id of ids) {
    try {
      run(`DELETE FROM knowledge_fts WHERE chunk_id = ?`, [id]);
    } catch {
      /* FTS 可能不存在该行 */
    }
    try {
      run(`DELETE FROM knowledge_vectors WHERE chunk_id = ?`, [id]);
    } catch {
      /* 向量表不可用时忽略 */
    }
    run(`DELETE FROM knowledge_chunks WHERE id = ?`, [id]);
  }
}

/**
 * 删除知识库及其全部派生数据（分块与索引、Wiki 页面/目录/版本/链接/图片、图谱与抽取缓存）。
 * 绑定目录与已落盘的上传副本不在删除范围内。
 */
export function deleteKnowledgeBaseData(kbId: string): void {
  const db = getDb();
  db.exec("BEGIN");
  try {
    run(`DELETE FROM knowledge_fts WHERE chunk_id IN (SELECT id FROM knowledge_chunks WHERE knowledge_base_id = ?)`, [kbId]);
    try {
      run(`DELETE FROM knowledge_vectors WHERE chunk_id IN (SELECT id FROM knowledge_chunks WHERE knowledge_base_id = ?)`, [kbId]);
    } catch {
      /* sqlite-vec 未启用时该表不存在 */
    }
    run(`DELETE FROM knowledge_chunks WHERE knowledge_base_id = ?`, [kbId]);
    run(`DELETE FROM wiki_links WHERE kb_id = ?`, [kbId]);
    run(`DELETE FROM wiki_images WHERE kb_id = ?`, [kbId]);
    run(`DELETE FROM wiki_page_revisions WHERE kb_id = ?`, [kbId]);
    run(`DELETE FROM wiki_pages WHERE kb_id = ?`, [kbId]);
    run(`DELETE FROM wiki_folders WHERE kb_id = ?`, [kbId]);
    run(`DELETE FROM kg_edges WHERE kb_id = ?`, [kbId]);
    run(`DELETE FROM kg_nodes WHERE kb_id = ?`, [kbId]);
    run(`DELETE FROM kg_extractions WHERE kb_id = ?`, [kbId]);
    run(`DELETE FROM knowledge_bases WHERE id = ?`, [kbId]);
    db.exec("COMMIT");
  } catch (err) {
    try {
      db.exec("ROLLBACK");
    } catch {
      /* 事务已结束 */
    }
    throw err;
  }
}

/** 已确认用例回流知识库 (PRD §5.4.8)。 */
export async function ingestConfirmedCase(tc: TestCase, projectId: string): Promise<void> {
  const content = [
    `用例：${tc.name}`,
    `模块：${tc.module}`,
    `优先级：${tc.priority}`,
    `前置条件：${tc.preconditions.join("；")}`,
    `步骤：${tc.steps.map((s) => `${s.step}.${s.action} -> ${s.expected}`).join("；")}`,
  ].join("\n");
  await addChunk({ projectId, knowledgeBaseId: null, sourceType: "history_case", sourceRef: tc.id, content });
}

/** 已澄清结论的条目（供回流与注入两用）。 */
export interface ClarifyKnowledgeItem {
  question: string;
  answer: string;
  field?: string;
}

function clarifySourceRef(question: string): string {
  const normalized = question.replace(/\s+/g, "").toLowerCase();
  return `clarify:${createHash("sha1").update(normalized).digest("hex").slice(0, 12)}`;
}

/**
 * 已回答的澄清结论回流知识库：同项目后续对话在澄清/检索阶段命中后不再重复提问。
 * 同一问题（归一化后一致）重复回答时按 source_ref 覆盖更新，不产生重复分块。
 */
export async function ingestClarifyAnswers(projectId: string, answers: ClarifyKnowledgeItem[]): Promise<void> {
  for (const item of answers) {
    const question = item.question.trim();
    const answer = item.answer.trim();
    if (!question || !answer) continue;
    const sourceRef = clarifySourceRef(question);
    const content = `问：${question}\n答：${answer}`;
    const metadata = { question, answer, field: item.field ?? "" };
    const existing = get<{ id: string }>(
      `SELECT id FROM knowledge_chunks WHERE project_id = ? AND source_type = 'clarify' AND source_ref = ?`,
      [projectId, sourceRef],
    );
    if (existing) {
      const vector = await embedText(content);
      run(
        `UPDATE knowledge_chunks SET content = ?, metadata_json = ?, embedding = ?, created_at = ? WHERE id = ?`,
        [content, JSON.stringify(metadata), JSON.stringify(vector), nowIso(), existing.id],
      );
      try {
        run(`DELETE FROM knowledge_fts WHERE chunk_id = ?`, [existing.id]);
        run(`INSERT INTO knowledge_fts (chunk_id, content) VALUES (?, ?)`, [existing.id, content]);
      } catch {
        // FTS 同步失败不影响主流程
      }
      upsertVector(existing.id, vector);
      continue;
    }
    await addChunk({ projectId, knowledgeBaseId: null, sourceType: "clarify", sourceRef, content, metadata });
  }
}

/** 项目的已澄清结论清单（澄清阶段注入提示词，避免跨对话重复提问）。 */
export function listClarifyAnswers(projectId: string): ClarifyKnowledgeItem[] {
  const rows = all<{ content: string; metadata_json: string | null }>(
    `SELECT content, metadata_json FROM knowledge_chunks
     WHERE project_id = ? AND source_type = 'clarify' AND knowledge_base_id IS NULL
     ORDER BY created_at DESC`,
    [projectId],
  );
  const items: ClarifyKnowledgeItem[] = [];
  for (const row of rows) {
    try {
      const meta = JSON.parse(row.metadata_json ?? "{}") as Partial<ClarifyKnowledgeItem>;
      if (meta.question && meta.answer) {
        items.push({ question: meta.question, answer: meta.answer, field: meta.field || undefined });
        continue;
      }
    } catch {
      /* metadata 损坏时回退解析正文 */
    }
    const m = /^问：(.+)\n答：(.+)$/s.exec(row.content.trim());
    if (m) items.push({ question: m[1], answer: m[2] });
  }
  return items;
}

// ---------- 知识内容导入 ----------

const IMAGE_LINK_RE = /!\[([^\]]*)\]\([^)]*\)/g;
const IMAGE_EMBED_RE = /!\[\[([^\]|#]+)(?:#[^\]|]+)?(?:\|([^\]]+))?\]\]/g;
const WIKI_LINK_RE = /\[\[([^\]|#]+)(?:#([^\]|]+))?(?:\|([^\]]+))?\]\]/g;
const MD_LINK_RE = /(?<!!)\[([^\]]*)\]\(([^)]+)\)/g;
const LONG_URL_RE = /https?:\/\/\S{40,}/g;

/**
 * 清洗 Markdown 噪声：图片/链接不进入正文（图片语义由 image_caption 分块承载），
 * 但保留可读的 alt/锚文本，避免标题下只剩空白；超长 URL 直接移除。
 */
export function normalizeWikiMarkdown(text: string): string {
  return text
    .replace(IMAGE_LINK_RE, (_, alt: string) => (alt.trim() ? `（图片：${alt.trim()}）` : "（图片）"))
    .replace(IMAGE_EMBED_RE, (_, target: string, alt?: string) => `（图片：${(alt || target).trim()}）`)
    .replace(WIKI_LINK_RE, (_, target: string, _anchor?: string, alias?: string) => (alias || target).trim())
    .replace(MD_LINK_RE, "$1")
    .replace(LONG_URL_RE, " ")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/** 带标题路径、图片和链接元数据的 Markdown 分块。 */
export interface MarkdownSectionChunk {
  content: string;
  headingPath: string[];
  images: ParsedImageRef[];
  links: ParsedLinkRef[];
}

/**
 * 按标题层级切分 Markdown，并保留每个小节的图片/链接引用（在清洗前抽取）。
 * 标题下的短段落合并进同一分块（≤ maxLen），超长段落按长度硬切；
 * 同一小节被切成多块时，图片/链接元数据会附加到该小节的每个分块上。
 *
 * 重叠（2026-11 新增）：按行累积溢出时，把上一块尾部约 overlap 字带入下一块，
 * 避免「一条规则横跨两块」时任何一块单独看都不完整（检索只命中其中一块就丢规则）。
 * 三条边界：跨标题不重叠（会把上一节尾巴塞进下一节，语义串味）；长行硬切不重叠
 * （表格/代码重复会更差）；末尾块不重叠。
 */
export function splitMarkdownSections(
  text: string,
  maxLen = 400,
  overlap = Math.round(maxLen * 0.15),
): MarkdownSectionChunk[] {
  // frontmatter 只用于页面标题/元数据，不作为检索正文。
  const withoutFrontmatter = text.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, "");
  const clean = withoutFrontmatter.replace(/\r\n/g, "\n");
  const chunks: MarkdownSectionChunk[] = [];
  let headingPath: string[] = [];
  let sectionRaw: string[] = [];
  let buf = "";
  // 上一块因容量溢出而保留的尾部，作为下一块的前缀（写入后立即清空）。
  let carry = "";
  const overlapSize = Math.max(0, Math.min(Math.round(overlap), Math.floor(maxLen / 2)));

  /** 取尾部重叠片段：优先从标点/换行后断开，避免把半句话带进下一块。 */
  const tailOf = (value: string): string => {
    if (overlapSize <= 0 || value.length <= overlapSize) return "";
    const slice = value.slice(-overlapSize);
    const breakAt = slice.search(/[。；;！？!?\n]/);
    return (breakAt >= 0 && breakAt < slice.length - 1 ? slice.slice(breakAt + 1) : slice).trim();
  };

  const flush = (carryTail: boolean) => {
    if (buf.trim()) {
      const raw = sectionRaw.join("\n");
      chunks.push({
        content: `${headingPath.filter(Boolean).length ? `${headingPath.filter(Boolean).join(" > ")}\n` : ""}${buf.trim()}`,
        headingPath: headingPath.filter(Boolean),
        images: extractImageRefs(raw),
        links: extractLinkRefs(raw),
      });
      carry = carryTail ? tailOf(buf) : "";
    } else {
      carry = "";
    }
    buf = "";
  };

  for (const rawLine of clean.split("\n")) {
    const line = rawLine.trim();
    if (!line) continue;
    if (/^#{1,6}\s/.test(line)) {
      flush(false);
      const level = (line.match(/^#+/) ?? ["#"])[0].length;
      const title = line.replace(/^#+\s*/, "").trim();
      if (title) {
        headingPath = headingPath.slice(0, level - 1);
        headingPath[level - 1] = title;
      }
      sectionRaw = [];
      continue;
    }
    sectionRaw.push(rawLine);
    const normalized = normalizeWikiMarkdown(rawLine);
    if (!normalized) continue;
    if (normalized.length > maxLen) {
      // 超长单行（表格 / 代码 / 长段落）：按长度硬切，不带重叠。
      flush(false);
      for (let i = 0; i < normalized.length; i += maxLen) {
        const piece = normalized.slice(i, i + maxLen).trim();
        if (!piece) continue;
        buf = piece;
        flush(false);
      }
      continue;
    }
    if (buf && buf.length + 2 + normalized.length > maxLen) flush(true);
    // 带上上一块的尾部；若带上后会明显超出上限则放弃（块长优先，避免 400 变 460）。
    const prefix = carry && carry.length + normalized.length <= maxLen ? carry : "";
    carry = "";
    // prefix 只在刚 flush 后出现（此时 buf 为空），因此优先接已有 buf，其次才是重叠前缀。
    const base = buf || prefix;
    buf = base ? `${base}\n\n${normalized}` : normalized;
  }
  flush(false);
  return chunks;
}

/** 仅返回分块正文（导入文本等只需要文本的场景使用）。 */
export function splitMarkdownChunks(text: string, maxLen = 400): string[] {
  return splitMarkdownSections(text, maxLen).map((chunk) => chunk.content);
}

/**
 * 把粘贴 / 上传解析出的文本按段落分块导入指定知识库，返回导入的分块数。
 * 分块的 project_id 取知识库当前绑定的项目；库改绑后由检索侧的绑定 JOIN 兜底。
 */
export async function importKnowledgeText(kbId: string, text: string, sourceRef = "text"): Promise<number> {
  const kb = get<{ project_id: string | null; name: string }>(
    `SELECT project_id, name FROM knowledge_bases WHERE id = ?`,
    [kbId],
  );
  if (!kb) throw new Error("知识库不存在");
  const chunks = splitMarkdownChunks(text);
  for (const chunk of chunks) {
    await addChunk({
      projectId: kb.project_id,
      knowledgeBaseId: kbId,
      sourceType: "kb_import",
      sourceRef: `${kb.name}/${sourceRef}`,
      content: chunk,
    });
  }
  return chunks.length;
}

// ---------- 向量索引 ----------

function upsertVector(chunkId: string, vector: number[]): void {
  if (!isVecEnabled()) return;
  try {
    run(`DELETE FROM knowledge_vectors WHERE chunk_id = ?`, [chunkId]);
    run(`INSERT INTO knowledge_vectors (chunk_id, embedding) VALUES (?, ?)`, [chunkId, JSON.stringify(vector)]);
  } catch (err) {
    console.warn("[sqlite-vec] 写入向量失败:", (err as Error).message);
  }
}

function vectorHits(queryVector: number[], k: number): string[] {
  if (!isVecEnabled()) return [];
  try {
    const rows = all<{ chunk_id: string }>(`SELECT chunk_id FROM knowledge_vectors WHERE embedding MATCH ? AND k = ?`, [
      JSON.stringify(queryVector),
      k,
    ]);
    return rows.map((r) => r.chunk_id);
  } catch (err) {
    console.warn("[sqlite-vec] KNN 查询失败:", (err as Error).message);
    return [];
  }
}

let vectorsReady = false;

/** 为历史分块补齐向量（首次检索时惰性执行一次）。 */
async function ensureVectors(): Promise<void> {
  if (!isVecEnabled() || vectorsReady) return;
  vectorsReady = true;
  const missing = all<{ id: string; content: string | null }>(
    `SELECT c.id AS id, c.content AS content
     FROM knowledge_chunks c
     LEFT JOIN knowledge_vectors v ON v.chunk_id = c.id
     WHERE v.chunk_id IS NULL LIMIT ${MAX_CHUNKS}`,
  );
  for (const row of missing) {
    upsertVector(row.id, await embedText(row.content ?? ""));
  }
}

// ---------- 关键词检索（本地降级同样使用） ----------

function bigrams(text: string): Set<string> {
  const clean = text.replace(/\s+/g, "").toLowerCase();
  const set = new Set<string>();
  for (let i = 0; i < clean.length - 1; i++) set.add(clean.slice(i, i + 2));
  return set;
}

function cosine(a: Set<string>, b: Set<string>): number {
  if (!a.size || !b.size) return 0;
  let inter = 0;
  for (const g of a) if (b.has(g)) inter++;
  return inter / Math.sqrt(a.size * b.size);
}

function keywordHits(query: string, chunks: ChunkRow[], k: number): string[] {
  const q = bigrams(query);
  const trimmed = query.trim();
  return chunks
    .map((c) => {
      const sim = cosine(q, bigrams(c.content ?? ""));
      const boost = trimmed && (c.content ?? "").includes(trimmed) ? 0.3 : 0;
      return { id: c.id, score: sim + boost };
    })
    .filter((x) => x.score > 0.02)
    .sort((a, b) => b.score - a.score)
    .slice(0, k)
    .map((x) => x.id);
}

// ---------- 混合检索入口 ----------

/** 一次加载项目可见分块（含所属知识库的名称与路径），供多查询复用，避免每个查询重复查库。 */
async function loadChunks(projectId: string): Promise<ChunkRow[]> {
  // 可见性：归属知识库的分块按两条独立规则判定——关联到当前项目（项目模式），或开启了全局开关（全局模式）。
  // 二者可共存，取并集；未归属库的分块（如已确认用例回流）按自身 project_id 判定，project_id 为空视为全局。
  return all<ChunkRow>(
    `SELECT c.id, c.content, c.source_ref, c.source_type, c.metadata_json, c.knowledge_base_id,
            b.name AS kb_name, b.path AS kb_path
     FROM knowledge_chunks c
     LEFT JOIN knowledge_bases b ON b.id = c.knowledge_base_id
     WHERE (c.knowledge_base_id IS NULL AND (c.project_id = ? OR c.project_id IS NULL))
        OR (c.knowledge_base_id IS NOT NULL AND (b.project_id = ? OR b.is_global = 1))
     ORDER BY c.created_at DESC
     LIMIT ${MAX_CHUNKS}`,
    [projectId, projectId],
  );
}

/** 在已加载的分块上做一次混合检索（向量 + 关键词，RRF 融合），返回按相关度排序的命中。 */
async function rankWithin(query: string, chunks: ChunkRow[], topK: number): Promise<Array<{ chunk: ChunkRow; relevance: number }>> {
  const byId = new Map(chunks.map((c) => [c.id, c]));
  const k = Math.max(topK * 8, 40);

  const queryVector = await embedText(query);
  const vHits = vectorHits(queryVector, k).filter((id) => byId.has(id));
  const kHits = keywordHits(query, chunks, k);

  // 倒数排名融合（RRF）：对两个有序列表按排名加权求和。
  const scores = new Map<string, number>();
  vHits.forEach((id, i) => scores.set(id, (scores.get(id) ?? 0) + VECTOR_WEIGHT / (RRF_K + i + 1)));
  kHits.forEach((id, i) => scores.set(id, (scores.get(id) ?? 0) + KEYWORD_WEIGHT / (RRF_K + i + 1)));
  if (!scores.size) return [];

  const ranked = [...scores.entries()].sort((a, b) => b[1] - a[1]).slice(0, topK);
  const best = ranked[0][1];
  return ranked.map(([id, score]) => ({
    chunk: byId.get(id)!,
    relevance: Math.round((score / best) * 100) / 100,
  }));
}

function parseChunkMetadata(chunk: ChunkRow): Record<string, unknown> {
  if (!chunk.metadata_json) return {};
  try {
    const parsed = JSON.parse(chunk.metadata_json) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

function chunkPage(chunk: ChunkRow): string | undefined {
  const meta = parseChunkMetadata(chunk);
  return typeof meta.page === "string" && meta.page ? meta.page : undefined;
}

function chunkImages(chunk: ChunkRow): RetrievedImage[] {
  const raw = parseChunkMetadata(chunk).images;
  if (!Array.isArray(raw)) return [];
  const images: RetrievedImage[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const obj = item as Record<string, unknown>;
    const url = typeof obj.url === "string" ? obj.url : "";
    if (!url) continue;
    images.push({
      url,
      ...(typeof obj.alt === "string" && obj.alt ? { alt: obj.alt } : {}),
      ...(typeof obj.source === "string" && obj.source ? { source: obj.source } : {}),
    });
  }
  return images;
}

function toRetrieved(hit: { chunk: ChunkRow; relevance: number }, contentLimit: number, sectionText?: string): RetrievedKnowledge {
  const { chunk, relevance } = hit;
  const kb = chunk.kb_name ? `${chunk.kb_name}${chunk.kb_path ? `（${chunk.kb_path}）` : ""}` : undefined;
  const meta = parseChunkMetadata(chunk);
  const images = chunkImages(chunk);
  const page = chunkPage(chunk);
  const headingPath = Array.isArray(meta.heading_path)
    ? meta.heading_path.filter((h): h is string => typeof h === "string" && Boolean(h))
    : undefined;
  // 整节正文优先于单块正文：单块是 400 字切出来的，横跨两块的规则在单块里看不全。
  const body = sectionText && sectionText.length > (chunk.content ?? "").length ? sectionText : (chunk.content ?? "");
  return {
    source: `${chunk.source_type ?? "知识"}${chunk.source_ref ? "#" + chunk.source_ref : ""}`,
    relevance,
    content: body.slice(0, contentLimit),
    ...(page ? { page } : {}),
    ...(headingPath?.length ? { heading_path: headingPath } : {}),
    ...(images.length ? { images, image_url: images[0].url } : {}),
    ...(chunk.source_type ? { kind: chunk.source_type } : {}),
    ...(kb ? { knowledge_base: kb } : {}),
  };
}

/** 命中后回填整节正文的字符上限与总预算（24 条命中也不能把下游 prompt 撑爆）。 */
const SECTION_FILL_MAX_CHARS = 1200;
const SECTION_FILL_BUDGET = 12000;

function headingPathOf(metadataJson: string | null | undefined): string[] {
  if (!metadataJson) return [];
  try {
    const meta = JSON.parse(metadataJson) as { heading_path?: unknown };
    return Array.isArray(meta?.heading_path)
      ? meta.heading_path.filter((h): h is string => typeof h === "string" && Boolean(h))
      : [];
  } catch {
    return [];
  }
}

function sectionKeyOf(kbId: string, sourceRef: string, headingPath: string[]): string {
  return `${kbId}\u0000${sourceRef}\u0000${headingPath.join(">")}`;
}

/** 去掉分块正文开头的重复标题前缀（同一小节各块都带同一份 heading 路径，拼起来会重复 N 次）。 */
function stripHeadingPrefix(content: string, headingPath: string[]): string {
  const prefix = headingPath.join(" > ");
  if (!prefix) return content;
  return content.startsWith(prefix) ? content.slice(prefix.length).trim() : content;
}

/**
 * 命中块 → 所在小节全文。
 * 分块按 400 字切，一条规则横跨两块时，只回传命中的那块等于只给模型半条规则。
 * 这里按 (库, 来源, 标题路径) 取同节全部分块、按 rowid 顺序拼接，只对「整节比单块更长」的命中生效；
 * 按相关度顺序分配总预算，预算耗尽后不再回填（宁可少给背景，也不让 prompt 失控）。
 * 无 knowledge_base_id / source_ref 的块（如已确认用例回流）不参与：它们本身就是整条内容。
 */
function loadSectionTexts(
  hits: Array<{ chunk: ChunkRow; relevance: number }>,
  maxChars: number,
  budget: number,
): Map<string, string> {
  const targets = hits.filter((h) => h.chunk.knowledge_base_id && h.chunk.source_ref);
  if (!targets.length) return new Map();
  const kbIds = [...new Set(targets.map((h) => h.chunk.knowledge_base_id as string))];
  const refs = [...new Set(targets.map((h) => h.chunk.source_ref as string))];
  const rows = all<{
    id: string;
    content: string | null;
    source_ref: string;
    knowledge_base_id: string;
    metadata_json: string | null;
  }>(
    `SELECT id, content, source_ref, knowledge_base_id, metadata_json FROM knowledge_chunks
     WHERE knowledge_base_id IN (${kbIds.map(() => "?").join(",")})
       AND source_ref IN (${refs.map(() => "?").join(",")})
     ORDER BY rowid ASC`,
    [...kbIds, ...refs],
  );

  const byKey = new Map<string, string[]>();
  for (const row of rows) {
    const heading = headingPathOf(row.metadata_json);
    const key = sectionKeyOf(row.knowledge_base_id, row.source_ref, heading);
    const body = stripHeadingPrefix(row.content ?? "", heading);
    if (!body) continue;
    const list = byKey.get(key);
    if (list) list.push(body);
    else byKey.set(key, [body]);
  }

  /** 拼接同节分块：分块之间带 15% 尾部重叠，直接 join 会出现重复段落，这里按最长公共前后缀剥掉。 */
  const joinParts = (parts: string[]): string => {
    const joined: string[] = [];
    for (const part of parts) {
      const prev = joined[joined.length - 1];
      let cut = 0;
      if (prev) {
        const maxCheck = Math.min(part.length, 160, prev.length);
        for (let n = maxCheck; n >= 12; n--) {
          if (prev.slice(-n) === part.slice(0, n)) {
            cut = n;
            break;
          }
        }
      }
      const rest = part.slice(cut).trim();
      if (rest) joined.push(rest);
    }
    return joined.join("\n\n");
  };

  const out = new Map<string, string>();
  let used = 0;
  for (const hit of hits) {
    const kbId = hit.chunk.knowledge_base_id as string;
    const ref = hit.chunk.source_ref as string;
    if (!kbId || !ref) continue;
    const meta = parseChunkMetadata(hit.chunk);
    const heading = Array.isArray(meta.heading_path)
      ? meta.heading_path.filter((h): h is string => typeof h === "string")
      : [];
    const parts = byKey.get(sectionKeyOf(kbId, ref, heading));
    if (!parts || parts.length < 2) continue;
    const text = joinParts(parts);
    if (!text || text.length <= (hit.chunk.content ?? "").length) continue;
    const clipped = text.slice(0, maxChars);
    if (used + clipped.length > budget) continue;
    used += clipped.length;
    out.set(hit.chunk.id, clipped);
  }
  return out;
}

/**
 * wiki 链接扩展：对已命中的 wiki 页面，取它的出链/入链页面各 1 个摘要分块（页面首个分块），
 * 以较低权重并入结果。纯 SQLite 查询，不调用模型，用于补全「这个功能在哪些页面被提到」。
 */
function expandWikiLinks(
  projectId: string,
  hits: Array<{ chunk: ChunkRow; relevance: number }>,
  topK: number,
): Array<{ chunk: ChunkRow; relevance: number }> {
  if (!hits.length) return hits;
  const seen = new Set(hits.map((hit) => hit.chunk.id));
  // 键为 "kbId\0目标路径"：不同知识库可能有同名页面，必须按库隔离。
  const targetKey = (kbId: string, target: string) => `${kbId}\u0000${target}`;
  const targets = new Set<string>();
  let expandedPages = 0;
  for (const hit of hits) {
    if (expandedPages >= 6) break;
    const kbId = hit.chunk.knowledge_base_id;
    const page = chunkPage(hit.chunk);
    if (!kbId || !page) continue;
    expandedPages += 1;
    for (const target of outboundLinkTargets(kbId, page, 4)) targets.add(targetKey(kbId, target));
    for (const source of inboundLinkSources(kbId, page, 4)) targets.add(targetKey(kbId, source));
  }
  if (!targets.size) return hits;

  const additions: Array<{ chunk: ChunkRow; relevance: number }> = [];
  for (const key of targets) {
    if (additions.length >= WIKI_LINK_MAX_ADDITIONS) break;
    const separator = key.indexOf("\u0000");
    const kbId = key.slice(0, separator);
    const target = key.slice(separator + 1);
    const rows = all<ChunkRow>(
      `SELECT c.id, c.content, c.source_ref, c.source_type, c.metadata_json, c.knowledge_base_id,
              b.name AS kb_name, b.path AS kb_path
       FROM knowledge_chunks c
       LEFT JOIN knowledge_bases b ON b.id = c.knowledge_base_id
       WHERE c.knowledge_base_id = ? AND c.source_ref = ?
         AND (b.project_id = ? OR b.is_global = 1)
       ORDER BY c.rowid ASC LIMIT 1`,
      [kbId, target, projectId],
    );
    const row = rows[0];
    if (!row || seen.has(row.id)) continue;
    seen.add(row.id);
    additions.push({ chunk: row, relevance: WIKI_LINK_WEIGHT });
  }
  if (!additions.length) return hits;
  return [...hits, ...additions].sort((a, b) => b.relevance - a.relevance).slice(0, topK);
}

/** 单条查询的混合检索。contentLimit 控制回传正文长度（历史用例含操作步骤，需要时可放宽）。 */
export async function searchKnowledge(projectId: string, query: string, topK = 5, contentLimit = 160): Promise<RetrievedKnowledge[]> {
  const chunks = await loadChunks(projectId);
  if (!chunks.length) return [];
  await ensureVectors();
  const ranked = expandWikiLinks(projectId, await rankWithin(query, chunks, topK), topK);
  const base = ranked.map((hit) => toRetrieved(hit, contentLimit));
  // 图谱路径作为独立条目附加：不依赖是否命中同一分块，保证上下游依赖能进入 Prompt。
  const graph = loadProjectGraph(projectId);
  if (!graph.nodes.length) return base;
  const graphEntries = graphRetrievedEntries(graph, query, 3);
  return [...base, ...graphEntries];
}

export interface FeatureQuery {
  id: string;
  module?: string;
  name?: string;
  description?: string;
  business_rules?: string[];
}

/**
 * 按功能点检索知识库：为每个功能点单独构造查询（模块 + 名称 + 首条业务规则），
 * 命中结果按分块合并去重，并记录该知识关联到哪些功能点。
 * 用于「知识库检索」阶段——只有逐功能点检索，才能拿到该功能点对应的历史用例操作路径与上下游信息。
 */
export async function searchKnowledgeByFeatures(
  projectId: string,
  features: FeatureQuery[],
  options: { topKPerFeature?: number; contentLimit?: number; maxFeatures?: number; maxResults?: number } = {},
): Promise<RetrievedKnowledge[]> {
  const { topKPerFeature = 2, contentLimit = 400, maxFeatures = 40, maxResults = 24 } = options;
  const chunks = await loadChunks(projectId);
  if (!chunks.length || !features.length) return [];
  await ensureVectors();

  const merged = new Map<string, { chunk: ChunkRow; relevance: number; featureIds: Set<string> }>();
  const seenSource = new Map<string, string>(); // 来源+内容指纹 → chunk id（同一用例重复入库时只留一条）
  for (const f of features.slice(0, maxFeatures)) {
    const query = buildFeatureQuery(f);
    if (!query) continue;
    const ranked = await rankWithin(query, chunks, topKPerFeature);
    for (const { chunk, relevance } of ranked) {
      const fingerprint = `${chunk.source_type ?? ""}#${chunk.source_ref ?? ""}|${(chunk.content ?? "").slice(0, 80)}`;
      const dupId = seenSource.get(fingerprint);
      if (dupId) {
        merged.get(dupId)?.featureIds.add(f.id);
        continue;
      }
      seenSource.set(fingerprint, chunk.id);
      merged.set(chunk.id, { chunk, relevance, featureIds: new Set([f.id]) });
    }
  }

  const ranked = [...merged.values()]
    .sort((a, b) => b.relevance - a.relevance)
    .slice(0, maxResults);
  const expanded = expandWikiLinks(
    projectId,
    ranked.map(({ chunk, relevance }) => ({ chunk, relevance })),
    maxResults,
  );

  // 图片保底通道：功能点检索是按文字相关性排序，界面图/流程图的描述分块容易被全文分块挤出。
  // 命中图片不足时，用整体需求再对图片分块（image_caption / image）单独补检 2 条，
  // 保证「检索阶段视觉增强」在相关需求下稳定有图可看（检索阶段会把这些图片交给模型识别）。
  const IMAGE_FALLBACK_MIN = 2;
  const imageHitCount = expanded.filter(
    (hit) => hit.chunk.source_type === "image_caption" || hit.chunk.source_type === "image" || (hit.chunk.metadata_json ?? "").includes('"images"'),
  ).length;
  if (imageHitCount < IMAGE_FALLBACK_MIN) {
    const imageChunks = chunks.filter(
      (c) => c.source_type === "image_caption" || (c.source_type === "image" && (c.metadata_json ?? "").includes('"images"')),
    );
    if (imageChunks.length) {
      const overallQuery = features
        .slice(0, 6)
        .map((f) => [f.module, f.name].filter(Boolean).join(" "))
        .filter(Boolean)
        .join(" ");
      if (overallQuery) {
        const extraHits = await rankWithin(overallQuery, imageChunks, IMAGE_FALLBACK_MIN - imageHitCount);
        for (const hit of extraHits) {
          if (merged.has(hit.chunk.id)) continue;
          merged.set(hit.chunk.id, { chunk: hit.chunk, relevance: hit.relevance, featureIds: new Set() });
        }
        const reranked = [...merged.values()].sort((a, b) => b.relevance - a.relevance).slice(0, maxResults);
        expanded.length = 0;
        expanded.push(
          ...expandWikiLinks(
            projectId,
            reranked.map(({ chunk, relevance }) => ({ chunk, relevance })),
            maxResults,
          ),
        );
      }
    }
  }

  // 整节回填只对检索阶段（contentLimit ≥ 400）启用：轻量检索（160 字）服务澄清/拆解，
  // prompt 已很紧，放大单条正文没有收益。
  const sectionTexts = contentLimit >= 400
    ? loadSectionTexts(expanded, SECTION_FILL_MAX_CHARS, SECTION_FILL_BUDGET)
    : new Map<string, string>();

  const base = expanded.map(({ chunk, relevance }) => {
    const featureIds = merged.get(chunk.id)?.featureIds;
    return {
      ...toRetrieved(
        { chunk, relevance },
        Math.max(contentLimit, SECTION_FILL_MAX_CHARS),
        sectionTexts.get(chunk.id),
      ),
      ...(featureIds?.size ? { related_feature_ids: [...featureIds] } : {}),
    };
  });

  const graph = loadProjectGraph(projectId);
  if (!graph.nodes.length) return base;
  const graphEntries: RetrievedKnowledge[] = [];
  const seenPaths = new Set<string>();
  for (const feature of features.slice(0, maxFeatures)) {
    if (graphEntries.length >= 6) break;
    const query = [feature.module, feature.name, feature.business_rules?.[0], feature.description?.slice(0, 60)]
      .filter(Boolean)
      .join(" ")
      .trim();
    if (!query) continue;
    for (const entry of graphRetrievedEntries(graph, query, 2)) {
      const key = entry.graph_path ?? entry.content;
      if (seenPaths.has(key)) continue;
      seenPaths.add(key);
      graphEntries.push({ ...entry, related_feature_ids: [feature.id] });
      if (graphEntries.length >= 6) break;
    }
  }
  return [...base, ...graphEntries];
}

export function chunkCountForBase(kbId: string): number {
  const row = all<{ c: number }>(`SELECT COUNT(*) AS c FROM knowledge_chunks WHERE knowledge_base_id = ?`, [kbId]);
  return row[0]?.c ?? 0;
}

/** 项目可用的知识库清单（项目关联 + 全局模式），供检索阶段向模型交代「依据来自哪些知识库」。 */
export function listKnowledgeBasesForProject(projectId: string): Array<{ name: string; path: string; category: string; chunks: number }> {
  return all<{ name: string; path: string | null; category: string | null; chunks: number }>(
    `SELECT b.name, b.path, b.category,
            (SELECT COUNT(*) FROM knowledge_chunks c WHERE c.knowledge_base_id = b.id) AS chunks
     FROM knowledge_bases b
     WHERE b.project_id = ? OR b.is_global = 1
     ORDER BY b.is_global ASC, b.name`,
    [projectId],
  ).map((r) => ({ name: r.name, path: r.path ?? "", category: r.category ?? "", chunks: r.chunks }));
}
