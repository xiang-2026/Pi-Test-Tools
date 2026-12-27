import { createHash } from "node:crypto";
import { all, get, getDb, isVecEnabled, newId, nowIso, run } from "./db";
import { buildFeatureQuery } from "./agent/query-builder";
import { embedText, embedTexts, embeddingChannel } from "./embeddings";
import { graphRetrievedEntries, loadKbGraph, loadProjectGraph } from "./knowledge-graph";
import { extractImageRefs, extractLinkRefs, inboundLinkSources, outboundLinkTargets, type ParsedImageRef, type ParsedLinkRef } from "./knowledge-wiki";
import { listKbLexiconGroups } from "./kb/lexicon";
import type { RetrievedKnowledge, RetrievedImage, TestCase } from "./types";

// 混合检索 (PRD §5.3)：sqlite-vec 向量语义检索 + FTS5/关键词检索，加权融合(RRF)。
// 若 sqlite-vec 不可用，则自动降级为本地向量相似度。

const RRF_K = 60;
const VECTOR_WEIGHT = 1;
/** 远端语义模型下的关键词路权重：向量是独立的语义信号，保持向量主导。 */
const KEYWORD_WEIGHT_REMOTE = 0.5;
/** KNN 按候选集放大 k 后的封顶：堆排序开销与 k 成正比，大库里不让它失控。 */
const MAX_KNN_K = 4000;
/** 单次检索加载的分块上限。wiki + 图片描述分块后 500 条容易截断，先放宽到 2000。 */
const MAX_CHUNKS = 2000;
/** wiki 链接扩展的结果数上限与权重（低于向量/关键词命中，只作为上下文补充）。 */
const WIKI_LINK_WEIGHT = 0.45;
const WIKI_LINK_MAX_ADDITIONS = 8;
/** 知识库问答追加的双链扩展条数：主命中已给足上下文，扩展只做补充。 */
const KB_LINK_ADDITIONS = 4;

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
    // 纯 HTML 注释行（平台生成标记 <!-- generated-by: … -->）是元数据不是正文，不单独成分块
    if (/^<!--.*-->$/.test(line)) continue;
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

/**
 * 全库向量 KNN。候选集（单个知识库 / 单项目可见范围）只占全库一部分时按比例放大 k：
 * 否则近邻名额被库外分块占去，候选集内靠后的分块进不了向量路。
 */
function vectorHits(queryVector: number[], k: number, scopeSize?: number): string[] {
  if (!isVecEnabled()) return [];
  try {
    let limit = k;
    if (scopeSize && scopeSize > 0) {
      const total = get<{ n: number }>("SELECT COUNT(*) AS n FROM knowledge_vectors")?.n ?? 0;
      if (total > scopeSize) limit = Math.min(MAX_KNN_K, Math.max(k, Math.ceil((k * total) / scopeSize)));
    }
    const rows = all<{ chunk_id: string }>(`SELECT chunk_id FROM knowledge_vectors WHERE embedding MATCH ? AND k = ?`, [
      JSON.stringify(queryVector),
      limit,
    ]);
    return rows.map((r) => r.chunk_id);
  } catch (err) {
    console.warn("[sqlite-vec] KNN 查询失败:", (err as Error).message);
    return [];
  }
}

let vectorsReady = false;

/**
 * 为历史分块补齐向量（首次检索时惰性执行一次）。
 * 切换 Embedding 配置后由 db 层的来源签名守卫清空旧向量，这里按新配置批量重建；
 * 重建失败不标记完成，下一次检索重试，错误原样抛给调用方（EmbeddingError 带修复指引）。
 */
async function ensureVectors(): Promise<void> {
  if (!isVecEnabled() || vectorsReady) return;
  vectorsReady = true;
  const missing = all<{ id: string; content: string | null }>(
    `SELECT c.id AS id, c.content AS content
     FROM knowledge_chunks c
     LEFT JOIN knowledge_vectors v ON v.chunk_id = c.id
     WHERE v.chunk_id IS NULL LIMIT ${MAX_CHUNKS}`,
  );
  if (!missing.length) return;
  try {
    const vectors = await embedTexts(missing.map((row) => row.content ?? ""));
    missing.forEach((row, i) => upsertVector(row.id, vectors[i]));
  } catch (err) {
    vectorsReady = false;
    throw err;
  }
}

// ---------- 关键词检索（本地降级同样使用） ----------
// 打分口径：BM25 式词频 × IDF 的字符 bigram 求和，再乘锚点与字段加权（借鉴 Knowly 的「证据门控加成」）：
// - 词频饱和、不做长度归一：规则表格里反复出现的主题词稳定得分，17 个字的「八、来源」存根不再压过讲满规则的分块；
// - IDF 封顶：查询里跨词边界的稀有字符对（「目的」「的支」）不会压过真正的主题词；
// - 锚点：业务编号 / 引号短语 / 页面标题与别名命中越多加分越高，但不做硬过滤
//   （问「PRD-002 的退票规则」时，只讲退票的分块仍应被召回）；别名落在小节路径 / 页面标题里整页提前；
// - 字段加权：小节标题 / 页面标题命中 ×1.2，来源路径命中 ×1.1。
// 写入端与查询端共用同一分词函数（bigramCounts / bigrams），否则会静默漏召回。
// RRF 只取两路的排名，不依赖分值绝对量纲，因此这里无需归一化。

/** 词项内字符 bigram：先按空白 / 标点 / 符号切词再取 bigram，避免跨词边界的噪声（「登录 入口」不产生「录入」）。 */
function bigrams(text: string): Set<string> {
  const set = new Set<string>();
  for (const term of text.toLowerCase().split(/[\s\p{P}\p{S}]+/u)) {
    for (let i = 0; i < term.length - 1; i++) set.add(term.slice(i, i + 2));
  }
  return set;
}

/**
 * 技术标识锚点：业务编号（PRD-002 / TC_013 / PRD_002_121 / REQ051 / v2.3.1）与带分隔符的表名 / 字段名
 * （card_id、payment_orders.status）。前后不能紧贴标识字符，中文相邻视为边界。
 */
const ANCHOR_ID_RE = /(?<![a-z0-9])(?:[a-z][a-z0-9]*(?:[-_.][a-z0-9]+)+|[a-z]{2,}\d{2,})(?![-_.]?[a-z0-9])/gi;
/** 引号短语（中英文引号）：用户刻意框住的原文措辞。 */
const ANCHOR_QUOTE_RE = /"([^"\n]{2,40})"|“([^”\n]{2,40})”|「([^」\n]{2,40})」|『([^』\n]{2,40})』/g;

interface QueryAnchors {
  /** 技术标识：从 bigram 查询里剔除——其字符 bigram（00 / 02 / pr）在语料里极稀有、IDF 很高，会误抬任意含数字的分块。 */
  ids: string[];
  /** 引号短语与页面别名：措辞本身有意义，保留在 bigram 查询里。 */
  phrases: string[];
  aliases: string[];
  /** 门控锚点：缺失时压低分值（编号与引号短语是用户点名的对象）。别名只奖励不门控——它的作用是扩展同义写法。 */
  hard: string[];
  all: string[];
}

function extractAnchors(query: string, aliases: string[]): QueryAnchors {
  const lower = query.toLowerCase();
  const ids = new Set<string>();
  for (const m of lower.matchAll(ANCHOR_ID_RE)) ids.add(m[0]);
  const phrases = new Set<string>();
  for (const m of lower.matchAll(ANCHOR_QUOTE_RE)) {
    const phrase = (m[1] ?? m[2] ?? m[3] ?? m[4] ?? "").trim();
    if (phrase) phrases.add(phrase);
  }
  // 页面别名（frontmatter aliases）即同义组：查询里出现别名时，写法不同的同义页面也应被锚定
  const aliasHits = aliases.filter((alias) => alias.length >= 2 && lower.includes(alias));
  const hard = [...ids, ...phrases];
  return { ids: [...ids], phrases: [...phrases], aliases: aliasHits, hard, all: [...hard, ...aliasHits] };
}

interface KeywordEntry {
  id: string;
  /** 分块正文的字符 bigram → 出现次数。 */
  counts: Map<string, number>;
  /** 正文 + 小节路径 + 来源路径 + 页面标题的小写拼接，供整句 / 锚点精确命中判断。 */
  haystack: string;
  /** 小节路径 + 页面标题（小写），用于锚点命中字段加权。 */
  heading: string;
  /** 小节路径与页面标题的 bigram，用于字段加权。 */
  headingGrams: Set<string>;
  /** 来源存根小节（「八、来源」等只列来源文件的小节）：任何查询都不该由它占前排。 */
  stub: boolean;
  sourceRef: string;
}

/** 关键词索引：按分块列表记忆化——同一批分块多次查询（按功能点逐个检索 40 次）不重算 bigram 与 IDF。 */
interface KeywordIndex {
  entries: KeywordEntry[];
  idf: Map<string, number>;
  /** 本批分块所属页面的别名（frontmatter aliases）与页面标题（小写）：查询点名某个页面时作为锚点。 */
  aliases: string[];
}

const keywordIndexCache = new WeakMap<ChunkRow[], KeywordIndex>();

/**
 * 关键词路打分参数（BM25 式）：Σ idf × tf·(k1+1)/(tf+k1)。词频饱和让规则表格里反复出现的主题词
 * 稳定得分，又不会靠堆词刷满。不做长度归一：分块本身按固定长度切，而规则表格的信息密度远高于
 * 概述段落，按长度归一会让 17 个字的「八、来源」存根压过 5 块讲满规则的「二、业务规则」。
 */
const KEYWORD_K1 = 1.5;
/** 锚点命中的计分权重：与词频同一尺度，按饱和词频计，查询只含锚点时也能排出先后。 */
const ANCHOR_WEIGHT = 0.8;
/** 锚点出现在小节路径 / 页面标题里：用户问的就是这个模块或小节，整页整体提前。 */
const HEADING_ANCHOR_BOOST = 2;
/** 「八、来源」等来源存根小节的打分折扣：只列来源文件名，对任何查询都不是答案。 */
const SOURCE_STUB_PENALTY = 0.35;

/** 词频统计：按词切分后统计字符 bigram 的出现次数（重叠计数）。 */
function bigramCounts(text: string): Map<string, number> {
  const counts = new Map<string, number>();
  for (const term of text.toLowerCase().split(/[\s\p{P}\p{S}]+/u)) {
    for (let i = 0; i < term.length - 1; i++) {
      const gram = term.slice(i, i + 2);
      counts.set(gram, (counts.get(gram) ?? 0) + 1);
    }
  }
  return counts;
}

const saturated = (tf: number) => (tf * (KEYWORD_K1 + 1)) / (tf + KEYWORD_K1);
const countOccurrences = (text: string, needle: string) => text.split(needle).length - 1;

function keywordIndex(chunks: ChunkRow[]): KeywordIndex {
  const cached = keywordIndexCache.get(chunks);
  if (cached) return cached;

  const kbIds = [...new Set(chunks.map((c) => c.knowledge_base_id).filter((id): id is string => Boolean(id)))];
  const titleByKey = new Map<string, string>();
  const aliases = new Set<string>();
  if (kbIds.length) {
    const pages = all<{ kb_id: string; path: string; title: string; aliases_json: string | null }>(
      `SELECT kb_id, path, title, aliases_json FROM wiki_pages
       WHERE kb_id IN (${kbIds.map(() => "?").join(",")}) AND deleted_at IS NULL`,
      kbIds,
    );
    for (const page of pages) {
      titleByKey.set(`${page.kb_id}\u0000${page.path}`, page.title ?? "");
      // 页面标题本身就是最可靠的实体名：查询点名某个页面（「登录功能逻辑」里的「登录」）时作为锚点
      const title = (page.title ?? "").trim().toLowerCase();
      if (title.length >= 2) aliases.add(title);
      try {
        const list = JSON.parse(page.aliases_json ?? "[]") as unknown;
        if (Array.isArray(list)) {
          for (const alias of list) if (typeof alias === "string" && alias.trim()) aliases.add(alias.trim().toLowerCase());
        }
      } catch {
        /* 损坏的 aliases 忽略 */
      }
    }
  }

  const df = new Map<string, number>();
  const entries = chunks.map((chunk) => {
    const counts = bigramCounts(chunk.content ?? "");
    for (const g of counts.keys()) df.set(g, (df.get(g) ?? 0) + 1);
    const headingParts = headingPathOf(chunk.metadata_json);
    const heading = headingParts.join(" > ");
    const stub = (headingParts[headingParts.length - 1] ?? "").startsWith("八、");
    const title = chunk.knowledge_base_id && chunk.source_ref
      ? titleByKey.get(`${chunk.knowledge_base_id}\u0000${chunk.source_ref}`) ?? ""
      : "";
    const sourceRef = (chunk.source_ref ?? "").toLowerCase();
    const headingLower = `${heading} ${title}`.toLowerCase();
    return {
      id: chunk.id,
      counts,
      haystack: `${(chunk.content ?? "").toLowerCase()}\n${headingLower}\n${sourceRef}`,
      heading: headingLower,
      headingGrams: bigrams(`${heading} ${title}`),
      stub,
      sourceRef,
    };
  });
  const n = Math.max(entries.length, 1);
  // 稀有 bigram 的 IDF 封顶（按出现在 n/16 个分块计）：查询里跨词边界的字符对（「项目的支付」里的
  // 「目的」「的支」）在语料中往往只出现一两次，不封顶会压过真正的主题词
  const idfCap = Math.log(1 + n / 16);
  const idf = new Map<string, number>();
  for (const [g, count] of df) idf.set(g, Math.min(Math.log(1 + n / count), idfCap));
  const index = { entries, idf, aliases: [...aliases] };
  keywordIndexCache.set(chunks, index);
  return index;
}

function keywordHits(query: string, index: KeywordIndex, k: number): string[] {
  const trimmed = query.trim();
  if (!trimmed) return [];
  const anchors = extractAnchors(trimmed, index.aliases);
  // bigram 查询剔除技术标识锚点：信号完全由锚点加成承载，避免「prd_002_112」的数字 bigram 误抬任意含数字的分块
  let bigramText = trimmed.toLowerCase();
  for (const id of anchors.ids) bigramText = bigramText.split(id).join(" ");
  const q = [...bigrams(bigramText)];
  // 查询 bigram 在语料里全部不存在、又没有锚点：关键词路无信号
  if (!q.length && !anchors.all.length) return [];
  const phrase = trimmed.toLowerCase();

  return index.entries
    .map((entry) => {
      // BM25 式加权词频：主题词在规则表格里反复出现时稳定得分，边缘词只出现一次时贡献有限
      let base = 0;
      for (const g of q) {
        const tf = entry.counts.get(g);
        if (tf) base += (index.idf.get(g) ?? 0) * saturated(tf);
      }
      // 锚点（编号 / 引号短语 / 页面标题与别名）同样按饱和词频计分
      let anchorHit = 0;
      let anchorScore = 0;
      for (const a of anchors.all) {
        if (!entry.haystack.includes(a)) continue;
        anchorHit += 1;
        anchorScore += ANCHOR_WEIGHT * saturated(countOccurrences(entry.haystack, a));
      }
      if (!base && !anchorHit) return null;
      let score = base + (anchors.all.length ? anchorScore / anchors.all.length : 0);
      // 整句精确出现：最强的关键词证据
      if (entry.haystack.includes(phrase)) score *= 1.5;
      // 门控锚点全部缺失：显著压低（不排除——问「PRD-002 的退票规则」时，只讲退票的分块仍应被召回，只是排在后面）
      if (anchors.hard.length && !anchors.hard.some((a) => entry.haystack.includes(a))) score *= 0.5;
      // 字段加权：小节标题 / 页面标题命中提升；命中的锚点就在标题路径里则整页提前；来源路径命中整句或锚点小幅提升
      if (q.some((g) => entry.headingGrams.has(g))) score *= 1.2;
      if (anchors.all.some((a) => entry.heading.includes(a))) score *= HEADING_ANCHOR_BOOST;
      if (entry.sourceRef && (entry.sourceRef.includes(phrase) || anchors.all.some((a) => entry.sourceRef.includes(a)))) score *= 1.1;
      if (entry.stub) score *= SOURCE_STUB_PENALTY;
      return { id: entry.id, score };
    })
    .filter((x): x is { id: string; score: number } => x !== null && x.score > 0.05)
    .sort((a, b) => b.score - a.score)
    .slice(0, k)
    .map((x) => x.id);
}

/** 图片类分块：视觉描述分块，或携带图片元数据的独立图片分块。 */
function isImageChunk(chunk: ChunkRow): boolean {
  return chunk.source_type === "image_caption" || (chunk.source_type === "image" && (chunk.metadata_json ?? "").includes('"images"'));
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
  if (topK <= 0) return [];
  // 零信号查询（空 / 纯符号 / 单字符）：关键词路与向量路都只会产出噪声（本地哈希向量会给
  // 任何非空查询排出全库「近邻」），直接返回空，不进入融合。
  if (!/[a-z0-9\u4e00-\u9fff]{2,}/i.test(query.trim())) return [];
  const byId = new Map(chunks.map((c) => [c.id, c]));
  const k = Math.max(topK * 8, 40);

  const queryVector = await embedText(query);
  const vHits = vectorHits(queryVector, k, chunks.length).filter((id) => byId.has(id));
  const kHits = keywordHits(query, keywordIndex(chunks), k);

  // 倒数排名融合（RRF）：对两个有序列表按排名加权求和。
  // 本地哈希兜底的向量只是无 IDF 的词面信号，噪声大：与关键词路等权（RRF 标准口径），
  // 否则关键词路命中、向量路靠后的分块会被只占向量路的泛化分块挤出前排。
  const keywordWeight = embeddingChannel() === "remote" ? KEYWORD_WEIGHT_REMOTE : VECTOR_WEIGHT;
  const scores = new Map<string, number>();
  vHits.forEach((id, i) => scores.set(id, (scores.get(id) ?? 0) + VECTOR_WEIGHT / (RRF_K + i + 1)));
  kHits.forEach((id, i) => scores.set(id, (scores.get(id) ?? 0) + keywordWeight / (RRF_K + i + 1)));
  if (!scores.size) return [];

  const ranked = [...scores.entries()].sort((a, b) => b[1] - a[1]).slice(0, topK);
  if (!ranked.length) return [];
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
/** 回填窗口在命中块自身之前保留的前文长度：约等于相邻分块的重叠尾巴，让跨块的规则读起来不断头。 */
const SECTION_LEAD_CHARS = 160;
/** 问答片段只有几百字，命中块前文只留一小段点明语境，其余篇幅给匹配到的内容。 */
const KB_SNIPPET_LEAD_CHARS = 60;

/** 命中块所在小节的回填文本：以命中块为锚点截取的窗口。 */
interface SectionText {
  text: string;
  /** 命中块自身正文在 text 中的起始下标。 */
  hitAt: number;
}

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
 * 窗口以命中块为锚点截取（而非从小节开头）：长小节里命中块靠后时，从开头截会把匹配到的内容整段截掉。
 * 无 knowledge_base_id / source_ref 的块（如已确认用例回流）不参与：它们本身就是整条内容。
 */
function loadSectionTexts(
  hits: Array<{ chunk: ChunkRow; relevance: number }>,
  maxChars: number,
  budget: number,
): Map<string, SectionText> {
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

  const byKey = new Map<string, Array<{ id: string; body: string }>>();
  for (const row of rows) {
    const heading = headingPathOf(row.metadata_json);
    const key = sectionKeyOf(row.knowledge_base_id, row.source_ref, heading);
    const body = stripHeadingPrefix(row.content ?? "", heading);
    if (!body) continue;
    const part = { id: row.id, body };
    const list = byKey.get(key);
    if (list) list.push(part);
    else byKey.set(key, [part]);
  }

  /**
   * 拼接同节分块：分块之间带 15% 尾部重叠，直接 join 会出现重复段落，这里按最长公共前后缀剥掉。
   * 同时记录每块在拼接结果中的起始下标（被重叠完全吸收、未输出的块为 -1），供调用方定位命中块。
   */
  const joinParts = (parts: string[]): { text: string; offsets: number[] } => {
    const joined: string[] = [];
    const offsets: number[] = [];
    let length = 0;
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
      offsets.push(rest ? length : -1);
      if (rest) {
        joined.push(rest);
        length += rest.length + 2; // 分隔符 "\n\n"
      }
    }
    return { text: joined.join("\n\n"), offsets };
  };

  const out = new Map<string, SectionText>();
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
    const { text, offsets } = joinParts(parts.map((part) => part.body));
    if (!text || text.length <= (hit.chunk.content ?? "").length) continue;
    const partIndex = parts.findIndex((part) => part.id === hit.chunk.id);
    let hitOffset = -1;
    for (let i = partIndex; i >= 0 && hitOffset < 0; i--) hitOffset = offsets[i]; // 自身被重叠吸收时退到前一块
    if (hitOffset < 0) hitOffset = 0;
    const start = Math.max(0, hitOffset - SECTION_LEAD_CHARS);
    const clipped = text.slice(start, start + maxChars);
    if (used + clipped.length > budget) continue;
    used += clipped.length;
    out.set(hit.chunk.id, { text: clipped, hitAt: hitOffset - start });
  }
  return out;
}

/**
 * 收集 wiki 链接扩展条目：对已命中的 wiki 页面，取它的出链/入链页面各 1 个摘要分块（页面首个实质分块），
 * 以较低固定权重返回，纯 SQLite 查询，不调用模型，用于补全「这个功能在哪些页面被提到」。
 */
function wikiLinkAdditions(
  hits: Array<{ chunk: ChunkRow; relevance: number }>,
  /**
   * 项目作用域的可见性过滤（关联项目 ∪ 全局模式）。单库检索不传：
   * 目标键已携带 kbId、只认该库，不需要再按项目过滤。
   */
  projectId?: string,
): Array<{ chunk: ChunkRow; relevance: number }> {
  if (!hits.length) return [];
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
  if (!targets.size) return [];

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
         ${projectId ? "AND (b.project_id = ? OR b.is_global = 1)" : ""}
       ORDER BY CASE WHEN c.content LIKE '<!--%' THEN 1 ELSE 0 END, c.rowid ASC LIMIT 1`,
      projectId ? [kbId, target, projectId] : [kbId, target],
    );
    const row = rows[0];
    if (!row || seen.has(row.id)) continue;
    seen.add(row.id);
    additions.push({ chunk: row, relevance: WIKI_LINK_WEIGHT });
  }
  return additions;
}

/**
 * wiki 链接扩展（生产工作流口径）：扩展条目与主命中一起按相关度排序并截断到 topK，
 * 只保留高相关背景，控制注入下游 prompt 的体量。
 */
function expandWikiLinks(
  hits: Array<{ chunk: ChunkRow; relevance: number }>,
  topK: number,
  projectId?: string,
): Array<{ chunk: ChunkRow; relevance: number }> {
  const additions = wikiLinkAdditions(hits, projectId);
  if (!additions.length) return hits;
  return [...hits, ...additions].sort((a, b) => b.relevance - a.relevance).slice(0, topK);
}

/** 单条查询的混合检索。contentLimit 控制回传正文长度（历史用例含操作步骤，需要时可放宽）。 */
export async function searchKnowledge(projectId: string, query: string, topK = 5, contentLimit = 160): Promise<RetrievedKnowledge[]> {
  const chunks = await loadChunks(projectId);
  if (!chunks.length) return [];
  await ensureVectors();
  const ranked = expandWikiLinks(await rankWithin(query, chunks, topK), topK, projectId);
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
    ranked.map(({ chunk, relevance }) => ({ chunk, relevance })),
    maxResults,
    projectId,
  );

  // 图片保底通道：功能点检索是按文字相关性排序，界面图/流程图的描述分块容易被全文分块挤出。
  // 命中图片不足时，用整体需求再对图片分块（image_caption / image）单独补检 2 条，
  // 保证「检索阶段视觉增强」在相关需求下稳定有图可看（检索阶段会把这些图片交给模型识别）。
  const IMAGE_FALLBACK_MIN = 2;
  const imageHitCount = expanded.filter((hit) => isImageChunk(hit.chunk)).length;
  if (imageHitCount < IMAGE_FALLBACK_MIN) {
    const imageChunks = chunks.filter(isImageChunk);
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
            reranked.map(({ chunk, relevance }) => ({ chunk, relevance })),
            maxResults,
            projectId,
          ),
        );
      }
    }
  }

  // 整节回填只对检索阶段（contentLimit ≥ 400）启用：轻量检索（160 字）服务澄清/拆解，
  // prompt 已很紧，放大单条正文没有收益。
  const sectionTexts = contentLimit >= 400
    ? loadSectionTexts(expanded, SECTION_FILL_MAX_CHARS, SECTION_FILL_BUDGET)
    : new Map<string, SectionText>();

  const base = expanded.map(({ chunk, relevance }) => {
    const featureIds = merged.get(chunk.id)?.featureIds;
    return {
      ...toRetrieved(
        { chunk, relevance },
        Math.max(contentLimit, SECTION_FILL_MAX_CHARS),
        sectionTexts.get(chunk.id)?.text,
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

// ---------- 知识库问答（单库作用域） ----------

/**
 * 单个知识库可见的分块：库内全部分块 +（库关联项目时）该项目下无归属的历史用例 / 澄清结论。
 * 知识库问答 Agent 只服务一个库，不走项目可见性；但历史用例对测试知识库是高价值内容，一并纳入。
 */
function loadKbChunks(kbId: string): ChunkRow[] {
  return all<ChunkRow>(
    `SELECT c.id, c.content, c.source_ref, c.source_type, c.metadata_json, c.knowledge_base_id,
            b.name AS kb_name, b.path AS kb_path
     FROM knowledge_chunks c
     LEFT JOIN knowledge_bases b ON b.id = c.knowledge_base_id
     WHERE c.knowledge_base_id = ?
        OR (c.knowledge_base_id IS NULL AND c.project_id = (SELECT project_id FROM knowledge_bases WHERE id = ?))
     ORDER BY c.created_at DESC
     LIMIT ${MAX_CHUNKS}`,
    [kbId, kbId],
  );
}

/** 知识库问答的检索单条命中（kb_search 工具的返回体）。 */
export interface KbSearchHit {
  /** 条目编号 K1…Kn，供模型在回答里作为来源标记引用。 */
  key: string;
  /** 分块类型：wiki / image_caption / image / history_case / clarify / graph。 */
  kind: string;
  /** 页面路径（wiki / 图片描述）或来源编号（历史用例 / 澄清结论）。 */
  path: string;
  /** 页面标题（有 wiki 页面记录时）。 */
  title?: string;
  headingPath: string[];
  relevance: number;
  /** 片段正文：wiki 分块按小节回填，受 snippetLimit 截断。 */
  text: string;
  images?: RetrievedImage[];
  graphPath?: string;
}

/** 页面标题索引：path → title，供命中条目回显可读标题。 */
function kbPageTitles(kbId: string): Map<string, string> {
  const pages = all<{ path: string; title: string }>(
    `SELECT path, title FROM wiki_pages WHERE kb_id = ? AND deleted_at IS NULL`,
    [kbId],
  );
  return new Map(pages.map((page) => [page.path, page.title]));
}

function headingPathOfChunk(chunk: ChunkRow): string[] {
  const meta = parseChunkMetadata(chunk);
  return Array.isArray(meta.heading_path)
    ? meta.heading_path.filter((h): h is string => typeof h === "string" && Boolean(h))
    : [];
}

/**
 * 按小节去重（命中已按相关度降序）：同一页同一小节的分块只保留排名最高的那块。
 * `seen` 由调用方持有，可跨多次调用延续（主命中去重后，双链扩展不再补回同小节的分块）。
 */
function dedupeBySection(
  hits: { chunk: ChunkRow; relevance: number }[],
  seen: Set<string>,
): { chunk: ChunkRow; relevance: number }[] {
  return hits.filter((hit) => {
    const key = `${hit.chunk.knowledge_base_id ?? ""}\u0000${hit.chunk.source_ref ?? ""}\u0000${headingPathOfChunk(hit.chunk).join(">")}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/** 页面聚焦补全的单次替换名额上限：缺口再大也说明问题并非单页聚焦，保留全局多样性。 */
const MAX_FOCUS_FILL = 3;

/**
 * 页面聚焦补全（KB 问答）：「介绍一下X / X的流程」这类问题的答案基本落在一个页面上，
 * 该页其余小节大概率仍在答案范围内，但常被其它页面的模板小节（四、字段与约束 / 七、待确认等，
 * 靠本地哈希向量的词面噪声）或原型图切图占掉前排名额。只动 topK 内的名额分配：
 * 换掉相关度最弱的非聚焦命中，换入聚焦页的缺失小节，最后按相关度重排保证序列单调。
 */
function completeFocusPage(
  ranked: Array<{ chunk: ChunkRow; relevance: number }>,
  pool: Array<{ chunk: ChunkRow; relevance: number }>,
  query: string,
): Array<{ chunk: ChunkRow; relevance: number }> {
  if (ranked.length < 5) return ranked;
  const pageKey = (c: ChunkRow) => `${c.knowledge_base_id ?? ""}\u0000${c.source_ref ?? ""}`;
  const isWiki = (c: ChunkRow) => c.source_type === "wiki";
  const isStubSection = (c: ChunkRow) => (headingPathOfChunk(c)[headingPathOfChunk(c).length - 1] ?? "").startsWith("八、");
  // 查询的判别性 bigram：CJK 词对里在候选池中出现很少的那些（短语内核「业务流程」的「务流」、
  // 专名「据库」），比高频模板词（「业务」「功能」）更能代表查询主题。
  const grams = [...bigrams(query.trim())].filter((g) => /^[\u4e00-\u9fff]{2}$/.test(g));
  const rareDfCap = Math.max(3, Math.ceil(pool.length / 16));
  const rare: string[] = [];
  if (grams.length) {
    const df = new Map<string, number>();
    for (const h of pool) {
      const text = (h.chunk.content ?? "").toLowerCase();
      for (const g of grams) if (text.includes(g)) df.set(g, (df.get(g) ?? 0) + 1);
    }
    for (const g of grams) {
      const n = df.get(g) ?? 0;
      if (n > 0 && n <= rareDfCap) rare.push(g);
    }
  }
  // 聚焦页选择，两条规则从强到弱：
  // 1) 排名最高的「页首小节」（一、模块概述 / 以「概述」结尾）所在页占 ≥2 个前排小节，
  //    且该页首小节正文包含 ≥1 个判别性 bigram（页面名与问法零重叠时，「业务流程」→《需求 操作 总》也适用；
  //    深截断处其它页的页首小节会借着模板小节抱团凑数，主题判定把它们挡住）；
  // 2) 否则首条命中所在页占 ≥3 个前排小节——页内共识兜底。
  const counts = new Map<string, number>();
  for (const h of ranked) {
    if (!isWiki(h.chunk)) continue;
    const k = pageKey(h.chunk);
    counts.set(k, (counts.get(k) ?? 0) + 1);
  }
  let focus = "";
  let bestScore = 0;
  for (const h of ranked) {
    if (!isWiki(h.chunk)) continue;
    const parts = headingPathOfChunk(h.chunk);
    const head = parts[parts.length - 1] ?? "";
    if (parts.length < 2 || !(head.startsWith("一、") || head.includes("概述"))) continue;
    const k = pageKey(h.chunk);
    if ((counts.get(k) ?? 0) < 2) continue;
    if (!rare.length) break;
    const text = (h.chunk.content ?? "").toLowerCase();
    const score = rare.reduce((acc, g) => acc + (text.includes(g) ? 1 : 0), 0);
    if (score > bestScore) {
      bestScore = score;
      focus = k;
    }
  }
  if (!focus) {
    const topPage = isWiki(ranked[0].chunk) ? pageKey(ranked[0].chunk) : "";
    if (topPage && (counts.get(topPage) ?? 0) >= 3) focus = topPage;
  }
  if (!focus) return ranked;
  const taken = new Set(ranked.map((h) => h.chunk.id));
  // 来源存根与摘要块不作为补全材料：它们永远排在真实小节之后
  const rest = pool.filter(
    (h) => isWiki(h.chunk) && pageKey(h.chunk) === focus && !taken.has(h.chunk.id)
      && !isStubSection(h.chunk) && !(h.chunk.content ?? "").trimStart().startsWith("<!--"),
  );
  if (!rest.length) return ranked;
  const fill = rest.slice(0, MAX_FOCUS_FILL);
  // 换掉相关度最弱的非聚焦命中（数量 = 补全数，不足则少换）；聚焦页自己的小节永不外换
  const removable = ranked
    .filter((h) => pageKey(h.chunk) !== focus)
    .sort((a, b) => a.relevance - b.relevance)
    .slice(0, fill.length);
  if (!removable.length) return ranked;
  const drop = new Set(removable.map((h) => h.chunk.id));
  const out = ranked.filter((h) => !drop.has(h.chunk.id));
  out.push(...fill);
  out.sort((a, b) => b.relevance - a.relevance);
  return out;
}

function toKbSearchHit(
  hit: { chunk: ChunkRow; relevance: number },
  sectionTexts: Map<string, SectionText>,
  titles: Map<string, string>,
  snippetLimit: number,
): KbSearchHit {
  const { chunk, relevance } = hit;
  const headingPath = headingPathOfChunk(chunk);
  const meta = parseChunkMetadata(chunk);
  const page = typeof meta.page === "string" && meta.page ? meta.page : (chunk.source_ref ?? "");
  const kind = chunk.source_type ?? "wiki";
  const section = sectionTexts.get(chunk.id);
  // 整节正文优先于单块正文（单块 400 字切出来的，横跨两块的规则在单块里看不全）；
  // 片段以命中块为锚点截取：长小节里命中块靠后时，从小节开头截会把匹配到的内容截掉
  let body = chunk.content ?? "";
  if (section && section.text.length > body.length) {
    const from = Math.max(0, section.hitAt - KB_SNIPPET_LEAD_CHARS);
    body = `${from > 0 ? "…" : ""}${section.text.slice(from)}`;
  }
  const images = chunkImages(chunk);
  return {
    key: "",
    kind,
    path: kind === "image_caption" || kind === "image" ? page : (chunk.source_ref ?? ""),
    ...(titles.has(page) ? { title: titles.get(page) } : {}),
    headingPath,
    relevance,
    // wiki 分块正文开头带「A > B > C」标题行，回显时去掉，标题已在 headingPath 里
    text: stripHeadingPrefix(body, headingPath).slice(0, snippetLimit),
    ...(images.length ? { images } : {}),
  };
}

/**
 * 查询侧同义扩展（借鉴 Knowly 词表：查询写法 ↔ 库内写法）：查询里出现同义组的任一写法时，
 * 把组内其余写法并入查询词，关键词路与锚点自然命中库内写法。只做加法、不改动原查询词序。
 */
function expandQueryWithSynonyms(query: string, groups: string[][]): string {
  const lower = query.toLowerCase();
  const extra: string[] = [];
  for (const group of groups) {
    if (!group.some((v) => lower.includes(v))) continue;
    for (const variant of group) {
      if (!lower.includes(variant) && !extra.includes(variant)) extra.push(variant);
    }
  }
  return extra.length ? `${query} ${extra.join(" ")}` : query;
}

/** 同义映射注释（「查询写法 = 库内写法」）：喂给模型，让它知道问法与库内措辞的对应关系。 */
function synonymNotes(query: string, groups: string[][], hits: KbSearchHit[]): string[] {
  const lower = query.toLowerCase();
  const corpus = hits
    .map((h) => `${h.text}\n${h.headingPath.join(" ")}\n${h.title ?? ""}`)
    .join("\n")
    .toLowerCase();
  const notes: string[] = [];
  for (const group of groups) {
    const queryVariant = group.find((v) => lower.includes(v));
    if (!queryVariant) continue;
    const docVariant = group.find((v) => v !== queryVariant && corpus.includes(v));
    if (docVariant) notes.push(`${queryVariant} = ${docVariant}`);
  }
  return notes;
}

/**
 * 单库混合检索（知识库问答 Agent 的 kb_search 走这里）：向量 + IDF 关键词 RRF → 双链扩展 → 整节回填 → 图谱 1 跳。
 * 返回 indexed=false 表示该库尚无分块（未同步），调用方回退到 vault 文件扫描。
 */
export async function searchKnowledgeBase(
  kbId: string,
  query: string,
  options: { topK?: number; snippetLimit?: number } = {},
): Promise<{ hits: KbSearchHit[]; indexed: boolean; synonyms?: string[] }> {
  const { topK = 12, snippetLimit = 360 } = options;
  const chunks = loadKbChunks(kbId);
  if (!chunks.length) return { hits: [], indexed: false };
  await ensureVectors();
  // 同义组扩展（查询侧加法，不影响原词序与向量路的主语义）：「业务流程」→ 并入「需求 操作 总」等库内写法
  const synonymGroups = listKbLexiconGroups(kbId);
  const searchQuery = synonymGroups.length ? expandQueryWithSynonyms(query, synonymGroups) : query;
  // 按小节去重：同一小节的多个分块经整节回填后正文相同，只留排名最高的那块，把名额让给别的小节。
  // 先多取 8 倍候选再截断：大章节会占掉很多前排名额，且页面聚焦补全需要从池深处捞聚焦页的缺失小节。
  // 截断后再做页面聚焦补全（completeFocusPage），聚焦页缺失小节换掉相关度最弱的非聚焦命中。
  const seenSections = new Set<string>();
  const pool = dedupeBySection(await rankWithin(searchQuery, chunks, topK * 8), seenSections);
  const ranked = completeFocusPage(pool.slice(0, topK), pool, query);
  // 双链扩展追加在主命中之后而不参与排序：主命中相关度按最优归一，靠后的本页小节常低于扩展条目的
  // 固定权重 0.45，一起排序会把「支付失败怎么处理」的本页异常小节挤给别的页面的概述。
  // 双链扩展只填主命中没用满的名额：返回条数不超过 topK（图谱条目另计），
  // 挤压过的主命中比「他页概述」更值得占名额，也不让返回条数随命中密度意外膨胀。
  const expanded = [
    ...ranked,
    ...dedupeBySection(wikiLinkAdditions(ranked), seenSections)
      .slice(0, Math.min(KB_LINK_ADDITIONS, Math.max(0, topK - ranked.length))),
  ];
  const sectionTexts = loadSectionTexts(expanded, SECTION_FILL_MAX_CHARS, SECTION_FILL_BUDGET);
  const titles = kbPageTitles(kbId);
  const hits = expanded.map((hit) => toKbSearchHit(hit, sectionTexts, titles, snippetLimit));

  const graph = loadKbGraph(kbId);
  if (graph.nodes.length) {
    for (const entry of graphRetrievedEntries(graph, query, 3)) {
      hits.push({
        key: "",
        kind: "graph",
        path: entry.page ?? "",
        headingPath: [],
        relevance: entry.relevance,
        text: entry.content,
        ...(entry.graph_path ? { graphPath: entry.graph_path } : {}),
      });
    }
  }
  const synonyms = synonymGroups.length ? synonymNotes(query, synonymGroups, hits) : [];
  return {
    hits: hits.map((hit, i) => ({ ...hit, key: `K${i + 1}` })),
    indexed: true,
    ...(synonyms.length ? { synonyms } : {}),
  };
}

/** 图片检索命中：描述分块经混合排序后的可嵌入结果。 */
export interface KbImageHit {
  url: string;
  alt?: string;
  caption?: string;
  /** 来源页面路径。 */
  page: string;
  relevance: number;
}

/** 对库内图片类分块（视觉描述 / 独立图片）做混合排序：描述是自然语言，bigram 比子串匹配稳得多。 */
export async function searchKbImages(kbId: string, query: string, limit = 8): Promise<KbImageHit[]> {
  const chunks = loadKbChunks(kbId).filter(isImageChunk);
  if (!chunks.length) return [];
  await ensureVectors();
  const ranked = await rankWithin(query, chunks, limit);
  return ranked.flatMap(({ chunk, relevance }) => {
    const image = chunkImages(chunk)[0];
    if (!image) return [];
    const meta = parseChunkMetadata(chunk);
    const raw = Array.isArray(meta.images) ? (meta.images[0] as Record<string, unknown> | undefined) : undefined;
    const caption = typeof raw?.caption === "string" && raw.caption ? raw.caption : undefined;
    return [{
      url: image.url,
      ...(image.alt ? { alt: image.alt } : {}),
      ...(caption ? { caption } : {}),
      page: typeof meta.page === "string" ? meta.page : (chunk.source_ref ?? ""),
      relevance,
    }];
  });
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
