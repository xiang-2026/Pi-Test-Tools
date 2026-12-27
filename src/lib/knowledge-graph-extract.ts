// 知识图谱抽取：调用当前激活模型，从 wiki 页面抽取实体/关系，按内容哈希缓存。
// 批量接口每次处理少量页面，前端循环调用并展示进度；不引入常驻服务或图数据库。

import { createHash } from "node:crypto";
import { all, get, nowIso, run } from "./db";
import { chatComplete, extractJson, getLlmConfig, type LlmConfig, type LlmMessage } from "./agent/provider";
import {
  ENTITY_TYPES,
  KG_PROMPT_VERSION,
  RELATION_TYPES,
  graphPageText,
  graphSourceCount,
  graphSourceList,
  rebuildKnowledgeGraph,
  sanitizeExtraction,
  type GraphExtraction,
} from "./knowledge-graph";

const SYSTEM_PROMPT = [
  "你是业务知识图谱抽取器。输入是一个 wiki 页面的标题与小节正文。",
  "只抽取文中明确出现的实体与关系，不要推测、不要补充外部知识。",
  `实体类型（type 必须取以下之一）：${ENTITY_TYPES.join("、")}。`,
  `关系类型（relation 必须取以下之一）：${RELATION_TYPES.join("、")}。`,
  "输出严格 JSON，格式：",
  '{"entities":[{"name":"实体名","type":"类型","description":"一句话说明","aliases":["别名"],"section":"所在小节标题"}],"relations":[{"from":"实体名","to":"实体名","relation":"关系类型","evidence":"原文短句"}]}',
  "约束：",
  "- entities 最多 20 个，relations 最多 30 条；",
  "- name 使用文中原词，同一实体只出现一次；",
  "- from/to 必须是 entities 中出现过的 name；",
  "- section 是该实体出现位置的小节标题（正文里的「x.y 标题」行或「一、二、三」标题），原样摘抄、不要拼接；不确定时省略；",
  "- evidence 必须是原文中连续的一句话或短语，不超过 80 字；",
  "- 无法确定的关系不要输出。",
].join("\n");

interface CachedExtraction {
  content_hash: string;
  prompt_version: string;
  model: string | null;
  result_json: string;
}

function hashText(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

/** 单页抽取超时：超时记为失败来源（不留缓存），下次同步自动重试。 */
const EXTRACT_TIMEOUT_MS = 120_000;

async function extractGraphForPage(
  kbId: string,
  pagePath: string,
  title: string,
  text: string,
  cfg: LlmConfig,
): Promise<{ cached: boolean; extraction: GraphExtraction }> {
  const hash = hashText(`${KG_PROMPT_VERSION}\n${cfg.model}\n${title}\n${text}`);
  const cached = get<CachedExtraction>(
    `SELECT content_hash, prompt_version, model, result_json FROM kg_extractions WHERE kb_id = ? AND source_ref = ?`,
    [kbId, pagePath],
  );
  if (
    cached &&
    cached.content_hash === hash &&
    cached.prompt_version === KG_PROMPT_VERSION &&
    (cached.model ?? "") === cfg.model
  ) {
    try {
      return { cached: true, extraction: sanitizeExtraction(JSON.parse(cached.result_json)) };
    } catch {
      // 缓存损坏时重新抽取
    }
  }

  const messages: LlmMessage[] = [
    { role: "system", content: SYSTEM_PROMPT },
    { role: "user", content: `页面：${pagePath}\n标题：${title}\n\n${text}` },
  ];
  // 单页抽取超时保护：后台自动构建不能被一个挂起的模型请求无限阻塞。
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error(`抽取超时（${EXTRACT_TIMEOUT_MS / 1000} 秒）`)), EXTRACT_TIMEOUT_MS);
  let result: { text: string; tokenUsage: number };
  try {
    result = await chatComplete(messages, controller.signal, cfg);
  } finally {
    clearTimeout(timer);
  }
  const extraction = sanitizeExtraction(extractJson<unknown>(result.text));
  run(
    `INSERT INTO kg_extractions (kb_id, source_ref, content_hash, prompt_version, model, result_json, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(kb_id, source_ref) DO UPDATE SET
       content_hash = excluded.content_hash,
       prompt_version = excluded.prompt_version,
       model = excluded.model,
       result_json = excluded.result_json,
       created_at = excluded.created_at`,
    [kbId, pagePath, hash, KG_PROMPT_VERSION, cfg.model, JSON.stringify(extraction), nowIso()],
  );
  return { cached: false, extraction };
}

export interface GraphBatchResult {
  /** 是否配置了可用的模型；false 时 UI 提示先配置模型。 */
  configured: boolean;
  total: number;
  done: number;
  /** 本批实际调用模型的页面数。 */
  processed: number;
  /** 本批缓存命中/无正文跳过的页面数。 */
  skipped: number;
  errors: Array<{ page: string; error: string }>;
  finished: boolean;
  nodes: number;
  edges: number;
}

/**
 * 分批抽取图谱：每次处理 offset 起的 limit 个 wiki 页面，全部完成后重建节点/边。
 * 前端循环调用直到 finished；即使部分页面失败，也会用已成功/已缓存的结果重建图谱。
 */
export async function extractGraphBatch(kbId: string, offset: number, limit = 4): Promise<GraphBatchResult> {
  const total = graphSourceCount(kbId);
  const cfg = getLlmConfig();
  if (!cfg.configured) {
    return {
      configured: false,
      total,
      done: Math.min(total, Math.max(0, Math.floor(offset))),
      processed: 0,
      skipped: 0,
      errors: [],
      finished: false,
      nodes: 0,
      edges: 0,
    };
  }

  const safeOffset = Math.max(0, Math.floor(offset));
  const safeLimit = Math.min(10, Math.max(1, Math.floor(limit)));
  const pages = graphSourceList(kbId, safeOffset, safeLimit);

  let processed = 0;
  let skipped = 0;
  const errors: Array<{ page: string; error: string }> = [];
  for (const page of pages) {
    const text = graphPageText(kbId, page.path);
    if (!text.trim()) {
      // 空正文也写一条缓存：否则该来源永远「未抽取」，每次同步都会被误判为新增而重复触发自动构建。
      const title = page.title?.trim() || page.path.split("/").pop() || page.path;
      run(
        `INSERT INTO kg_extractions (kb_id, source_ref, content_hash, prompt_version, model, result_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(kb_id, source_ref) DO UPDATE SET
           content_hash = excluded.content_hash,
           prompt_version = excluded.prompt_version,
           model = excluded.model,
           result_json = excluded.result_json,
           created_at = excluded.created_at`,
        [
          kbId,
          page.path,
          hashText(`${KG_PROMPT_VERSION}\n${cfg.model}\n${title}\n`),
          KG_PROMPT_VERSION,
          cfg.model,
          JSON.stringify({ entities: [], relations: [] }),
          nowIso(),
        ],
      );
      skipped += 1;
      continue;
    }
    try {
      const title = page.title?.trim() || page.path.split("/").pop() || page.path;
      const result = await extractGraphForPage(kbId, page.path, title, text, cfg);
      if (result.cached) skipped += 1;
      else processed += 1;
    } catch (err) {
      errors.push({ page: page.path, error: (err as Error).message || "抽取失败" });
    }
  }

  const done = Math.min(total, safeOffset + pages.length);
  const finished = done >= total;
  let nodes = 0;
  let edges = 0;
  if (finished) {
    const rebuilt = rebuildKnowledgeGraph(kbId);
    nodes = rebuilt.nodes;
    edges = rebuilt.edges;
  }

  return { configured: true, total, done, processed, skipped, errors, finished, nodes, edges };
}

// ---------- 自动构建：目录同步异步触发首次构建 / 新增来源增量更新 ----------
// 构建是依赖模型的长耗时操作，不能阻塞同步请求：同步只负责「挂号」，
// 后台循环自行跑完全部批次（缓存命中的来源不调模型，增量成本低）。
// 同一知识库不重入；未配置模型或已有后台任务时记录跳过原因供 UI 展示。

export type GraphAutoBuildReason = "first" | "new-sources";

export interface GraphBuildStatus {
  running: boolean;
  reason: GraphAutoBuildReason | null;
  done: number;
  total: number;
  startedAt: string | null;
  finishedAt: string | null;
  error: string | null;
  skipped: string | null;
  /** 最近一次后台构建中抽取失败的来源（最多 5 条），失败来源不留缓存，下次同步会自动重试。 */
  errors: Array<{ page: string; error: string }>;
}

const buildStates = new Map<string, GraphBuildStatus>();
const runningBuilds = new Set<string>();

function buildState(kbId: string): GraphBuildStatus {
  let st = buildStates.get(kbId);
  if (!st) {
    st = { running: false, reason: null, done: 0, total: 0, startedAt: null, finishedAt: null, error: null, skipped: null, errors: [] };
    buildStates.set(kbId, st);
  }
  return st;
}

/** 后台构建状态（进程级、瞬时）：供图谱面板轮询展示进度。 */
export function getGraphBuildStatus(kbId: string): GraphBuildStatus {
  return { ...buildState(kbId) };
}

/**
 * 自动构建决策：
 * - 从未构建过（无抽取缓存且无节点）且存在来源 → 首次构建；
 * - 存在没有抽取缓存的来源（目录同步新导入的文件）→ 新增来源增量更新；
 *   内容修改不自动触发（由哈希缓存在下一次构建时刷新），空正文来源也写缓存，避免误判为新增。
 */
export function graphAutoBuildPlan(kbId: string): { needed: boolean; reason: GraphAutoBuildReason | null } {
  const total = graphSourceCount(kbId);
  if (total <= 0) return { needed: false, reason: null };
  const extracted = get<{ c: number }>(`SELECT COUNT(*) AS c FROM kg_extractions WHERE kb_id = ?`, [kbId])?.c ?? 0;
  const nodes = get<{ c: number }>(`SELECT COUNT(*) AS c FROM kg_nodes WHERE kb_id = ?`, [kbId])?.c ?? 0;
  const cached = new Set(
    all<{ source_ref: string }>(`SELECT source_ref FROM kg_extractions WHERE kb_id = ?`, [kbId]).map((r) => r.source_ref),
  );
  const missing = graphSourceList(kbId, 0, 5000).some((s) => !cached.has(s.path));
  if (!missing) return { needed: false, reason: null };
  return { needed: true, reason: extracted === 0 && nodes === 0 ? "first" : "new-sources" };
}

/** 后台跑完全部批次；不 await、不阻塞调用方请求。 */
export function runGraphBuildDetached(kbId: string, reason: GraphAutoBuildReason): void {
  const st = buildState(kbId);
  if (runningBuilds.has(kbId)) {
    st.skipped = "已有后台构建任务进行中，本次触发跳过";
    return;
  }
  if (!getLlmConfig().configured) {
    st.skipped = "未配置模型，图谱自动构建未执行";
    return;
  }
  runningBuilds.add(kbId);
  st.running = true;
  st.reason = reason;
  st.done = 0;
  st.total = graphSourceCount(kbId);
  st.startedAt = nowIso();
  st.finishedAt = null;
  st.error = null;
  st.skipped = null;
  st.errors = [];
  void (async () => {
    try {
      let offset = 0;
      for (let guard = 0; guard < 1000; guard++) {
        const r = await extractGraphBatch(kbId, offset, 4);
        st.done = r.done;
        st.total = r.total;
        if (r.errors.length) st.errors = [...st.errors, ...r.errors].slice(0, 5);
        if (!r.configured || r.finished || r.done <= offset) break;
        offset = r.done;
      }
    } catch (err) {
      st.error = (err as Error).message || "图谱自动构建失败";
    } finally {
      st.running = false;
      st.finishedAt = nowIso();
      runningBuilds.delete(kbId);
    }
  })();
}

/** 目录同步收尾挂钩：按需触发首次构建 / 新增来源更新，立即返回不等待构建完成。
 *  force=true（手动同步）跳过增量判断无条件挂号：全缓存来源秒级跳过后仍会重建节点/边。 */
export function scheduleAutoGraphBuild(
  kbId: string,
  options: { force?: boolean } = {},
): { started: boolean; reason: GraphAutoBuildReason | null; skipped: string | null } {
  const plan = graphAutoBuildPlan(kbId);
  if (!options.force && !plan.needed) return { started: false, reason: null, skipped: null };
  runGraphBuildDetached(kbId, plan.reason ?? "new-sources");
  const st = buildState(kbId);
  return { started: st.running, reason: plan.reason, skipped: st.running ? null : st.skipped };
}
