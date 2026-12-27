// 知识图谱：SQLite 存储、实体匹配、1 跳路径展开与检索条目生成。
// 该模块不依赖 LLM（抽取在 knowledge-graph-extract.ts），避免 knowledge.ts ↔ provider ↔ queries 的循环依赖。

import { all, get, getDb, newId, nowIso, run } from "./db";
import type { RetrievedKnowledge } from "./types";

export const KG_PROMPT_VERSION = "v2"; // v2：实体增加 section 字段（所在小节标题），用于图谱 → 正文锚点定位
export const MAX_GRAPH_PAGE_CHARS = 6000;
export const MAX_GRAPH_ENTITIES = 20;
export const MAX_GRAPH_RELATIONS = 30;

export const ENTITY_TYPES = [
  "模块",
  "功能",
  "页面",
  "角色",
  "状态",
  "接口",
  "数据实体",
  "业务规则",
  "异常",
  "外部系统",
  "其他",
] as const;

export const RELATION_TYPES = ["属于", "依赖", "调用", "包含", "触发", "前置", "导致", "校验", "展示", "关联"] as const;

export interface RawGraphEntity {
  name: string;
  type: string;
  description?: string;
  aliases?: string[];
  /** 实体所在小节标题（如「四、字段与约束」）：图谱节点 → 正文锚点定位。 */
  section?: string;
}

export interface RawGraphRelation {
  from: string;
  to: string;
  relation: string;
  evidence?: string;
}

export interface GraphExtraction {
  entities: RawGraphEntity[];
  relations: RawGraphRelation[];
}

export interface GraphNodeRow {
  id: string;
  kb_id: string;
  project_id: string | null;
  name: string;
  normalized_name: string;
  type: string | null;
  description: string | null;
  aliases_json: string | null;
  source_refs_json: string | null;
  kb_name?: string | null;
}

export interface GraphEdgeRow {
  id: string;
  kb_id: string;
  project_id: string | null;
  from_id: string;
  to_id: string;
  relation: string;
  evidence: string | null;
  weight: number;
  source_ref: string | null;
}

export interface ProjectGraph {
  nodes: GraphNodeRow[];
  edges: GraphEdgeRow[];
  nodeById: Map<string, GraphNodeRow>;
  edgesByNode: Map<string, GraphEdgeRow[]>;
  kbNames: Map<string, string>;
}

export interface GraphPath {
  id: string;
  /** 可读路径，如「登录 --依赖--> 验证码」。 */
  text: string;
  /** 路径 + 依据 + 来源，直接放入 RetrievedKnowledge.content。 */
  content: string;
  sourceRef: string | null;
  kbId: string;
  kbName?: string;
  score: number;
  evidence?: string;
}

export interface GraphStats {
  nodes: number;
  edges: number;
  extractedPages: number;
  totalPages: number;
}

export interface GraphViewNode {
  id: string;
  name: string;
  type: string;
  /** 一句话描述（悬停 HUD 展示，超长截断）。 */
  description?: string | null;
  /** 标签跳转目标：该实体第一个真实存在的 wiki 页面路径（无 wiki 来源时为 null） */
  wikiPath: string | null;
  /** 正文锚点小节标题：仅当锚点页与 wikiPath 同页时返回，点击标签定位到该小节。 */
  anchorTitle?: string | null;
}

export interface GraphViewEdge {
  id: string;
  from: string;
  to: string;
  relation: string;
  /** 原文短句证据（选中节点时在 HUD 展示，可核对）。 */
  evidence?: string | null;
}

export interface GraphViewData {
  nodes: GraphViewNode[];
  edges: GraphViewEdge[];
  truncated: boolean;
  totalNodes: number;
  totalEdges: number;
}

/** 实体名归一化：全半角统一、去空格/标点/符号，便于不同页面的同名实体合并。 */
export function normalizeEntityName(value: string): string {
  return value.normalize("NFKC").toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, "");
}

function parseJsonArray(value: string | null | undefined): string[] {
  if (!value) return [];
  try {
    const parsed = JSON.parse(value) as unknown;
    return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === "string" && Boolean(item.trim())) : [];
  } catch {
    return [];
  }
}

function nodeAliases(node: GraphNodeRow): string[] {
  return parseJsonArray(node.aliases_json);
}

function nodeSources(node: GraphNodeRow): string[] {
  return parseJsonArray(node.source_refs_json);
}

function bigrams(text: string): Set<string> {
  const set = new Set<string>();
  for (let i = 0; i < text.length - 1; i++) set.add(text.slice(i, i + 2));
  return set;
}

function cosine(a: Set<string>, b: Set<string>): number {
  if (!a.size || !b.size) return 0;
  let intersection = 0;
  for (const gram of a) if (b.has(gram)) intersection += 1;
  return intersection / Math.sqrt(a.size * b.size);
}

/** 校验模型输出：实体去重、关系必须引用已出现实体、自环丢弃、条数受限。 */
export function sanitizeExtraction(raw: unknown): GraphExtraction {
  const root = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  const entitiesRaw = Array.isArray(root.entities) ? root.entities : [];
  const byNormalized = new Map<string, RawGraphEntity>();

  for (const item of entitiesRaw) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const obj = item as Record<string, unknown>;
    const name = typeof obj.name === "string" ? obj.name.trim() : "";
    const normalized = normalizeEntityName(name);
    if (!normalized || byNormalized.has(normalized)) continue;
    const type = typeof obj.type === "string" && obj.type.trim() ? obj.type.trim().slice(0, 20) : "其他";
    const description = typeof obj.description === "string" ? obj.description.trim().slice(0, 200) : "";
    const aliases = Array.isArray(obj.aliases)
      ? obj.aliases
          .filter((alias): alias is string => typeof alias === "string" && Boolean(alias.trim()))
          .map((alias) => alias.trim().slice(0, 50))
          .slice(0, 10)
      : [];
    const section = typeof obj.section === "string" && obj.section.trim() ? obj.section.trim().slice(0, 60) : "";
    byNormalized.set(normalized, {
      name: name.slice(0, 80),
      type,
      ...(description ? { description } : {}),
      ...(aliases.length ? { aliases } : {}),
      ...(section ? { section } : {}),
    });
    if (byNormalized.size >= MAX_GRAPH_ENTITIES) break;
  }

  const relationsRaw = Array.isArray(root.relations) ? root.relations : [];
  const relations: RawGraphRelation[] = [];
  const seen = new Set<string>();
  for (const item of relationsRaw) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const obj = item as Record<string, unknown>;
    const from = typeof obj.from === "string" ? obj.from.trim() : "";
    const to = typeof obj.to === "string" ? obj.to.trim() : "";
    const relation = typeof obj.relation === "string" ? obj.relation.trim().slice(0, 30) : "";
    if (!from || !to || !relation) continue;
    const fromNorm = normalizeEntityName(from);
    const toNorm = normalizeEntityName(to);
    const fromEntity = byNormalized.get(fromNorm);
    const toEntity = byNormalized.get(toNorm);
    if (!fromEntity || !toEntity || fromNorm === toNorm) continue;
    const evidence = typeof obj.evidence === "string" ? obj.evidence.trim().slice(0, 120) : "";
    const key = `${fromNorm}\u0000${toNorm}\u0000${relation}`;
    if (seen.has(key)) continue;
    seen.add(key);
    relations.push({
      from: fromEntity.name,
      to: toEntity.name,
      relation,
      ...(evidence ? { evidence } : {}),
    });
    if (relations.length >= MAX_GRAPH_RELATIONS) break;
  }

  return { entities: [...byNormalized.values()], relations };
}

/**
 * 图谱抽取来源：优先用 wiki_pages；同时兼容早期只有 knowledge_chunks、没有 wiki_pages 的库，
 * 以及通过知识内容导入（kb_import）和已确认用例（history_case）进入的文本。
 */
export function graphSourceCount(kbId: string): number {
  return (
    get<{ c: number }>(
      `SELECT COUNT(*) AS c FROM (
         SELECT path FROM wiki_pages
         WHERE kb_id = ? AND deleted_at IS NULL
           AND path NOT IN ('CLAUDE.md', 'AGENTS.md', 'README.md')
         UNION
         SELECT source_ref FROM knowledge_chunks
         WHERE knowledge_base_id = ? AND source_ref IS NOT NULL
           AND source_type IN ('wiki', 'kb_import', 'history_case')
           AND source_ref NOT IN ('CLAUDE.md', 'AGENTS.md', 'README.md')
       )`,
      [kbId, kbId],
    )?.c ?? 0
  );
}

export function graphSourceList(kbId: string, offset: number, limit: number): Array<{ path: string; title: string | null }> {
  // 按 path 去重：wiki 分支带标题、分块分支标题为 NULL，两列 UNION 不会去重，同一来源会出现两次；
  // 两份标题不同导致抽取哈希永不匹配（缓存死循环），且重复项挤占批次名额使靠后的来源永远排不到。
  return all<{ path: string; title: string | null }>(
     `SELECT path, MAX(title) AS title FROM (
       SELECT path, title FROM wiki_pages
       WHERE kb_id = ? AND deleted_at IS NULL
         AND path NOT IN ('CLAUDE.md', 'AGENTS.md', 'README.md')
       UNION ALL
       SELECT source_ref AS path, NULL AS title FROM knowledge_chunks
       WHERE knowledge_base_id = ? AND source_ref IS NOT NULL
         AND source_type IN ('wiki', 'kb_import', 'history_case')
         AND source_ref NOT IN ('CLAUDE.md', 'AGENTS.md', 'README.md')
     )
     GROUP BY path
     ORDER BY path ASC LIMIT ? OFFSET ?`,
    [kbId, kbId, limit, offset],
  );
}

/** 一个图谱来源的正文：该 source_ref 的全部分块 + 其图片描述，截断到 6000 字。 */
export function graphPageText(kbId: string, sourceRef: string): string {
  const escapedSource = sourceRef.replace(/[\\%_]/g, (char) => `\\${char}`);
  const rows = all<{ content: string }>(
    `SELECT content FROM knowledge_chunks
     WHERE knowledge_base_id = ?
       AND (
         source_ref = ?
         OR (source_type = 'image_caption' AND source_ref LIKE ? ESCAPE '\\')
       )
     ORDER BY rowid ASC`,
    [kbId, sourceRef, `${escapedSource}#image:%`],
  );
  return rows.map((row) => row.content).join("\n\n").slice(0, MAX_GRAPH_PAGE_CHARS);
}

/** 由 kg_extractions 重建某知识库的节点/边（不调用 LLM）。 */
export function rebuildKnowledgeGraph(kbId: string): { nodes: number; edges: number } {
  const kb = get<{ project_id: string | null }>(`SELECT project_id FROM knowledge_bases WHERE id = ?`, [kbId]);
  if (!kb) return { nodes: 0, edges: 0 };

  interface NodeDraft {
    name: string;
    normalized: string;
    types: Set<string>;
    descriptions: Set<string>;
    aliases: Set<string>;
    sourceRefs: Set<string>;
    /** 锚点：实体首次出现的小节（来源页 + 小节标题），点击节点定位正文用。 */
    anchorFrom: string | null;
    anchorTitle: string | null;
    /** 锚点是否来自实体同名页（同名页的锚点与跳转目标一致，优先级更高）。 */
    anchorOwn: boolean;
  }
  interface EdgeDraft {
    from: string;
    to: string;
    relation: string;
    evidence: string;
    sources: Set<string>;
    weight: number;
  }

  const nodeDrafts = new Map<string, NodeDraft>();
  const edgeDrafts = new Map<string, EdgeDraft>();
  const rows = all<{ source_ref: string; result_json: string }>(
    `SELECT source_ref, result_json FROM kg_extractions WHERE kb_id = ?`,
    [kbId],
  );

  for (const row of rows) {
    let extraction: GraphExtraction;
    try {
      extraction = sanitizeExtraction(JSON.parse(row.result_json));
    } catch {
      continue;
    }
    for (const entity of extraction.entities) {
      const normalized = normalizeEntityName(entity.name);
      if (!normalized) continue;
      let draft = nodeDrafts.get(normalized);
      if (!draft) {
        draft = {
          name: entity.name,
          normalized,
          types: new Set(),
          descriptions: new Set(),
          aliases: new Set(),
          sourceRefs: new Set(),
          anchorFrom: null,
          anchorTitle: null,
          anchorOwn: false,
        };
        nodeDrafts.set(normalized, draft);
      }
      if (entity.type) draft.types.add(entity.type);
      if (entity.description?.trim()) draft.descriptions.add(entity.description.trim());
      for (const alias of entity.aliases ?? []) if (alias.trim()) draft.aliases.add(alias.trim());
      // 锚点优先取实体同名页的小节（与跳转目标同页才有效）；否则记首次出现的，跨页合并后由同页校验兜底
      if (entity.section?.trim()) {
        const sec = entity.section.trim();
        const ownPage = row.source_ref.includes(entity.name) || row.source_ref.replace(/\.md$/i, "").endsWith(normalized);
        if (!draft.anchorTitle || (ownPage && !draft.anchorOwn)) {
          draft.anchorFrom = row.source_ref;
          draft.anchorTitle = sec;
          draft.anchorOwn = ownPage;
        }
      }
      draft.sourceRefs.add(row.source_ref);
    }
    for (const relation of extraction.relations) {
      const fromNorm = normalizeEntityName(relation.from);
      const toNorm = normalizeEntityName(relation.to);
      if (!nodeDrafts.has(fromNorm) || !nodeDrafts.has(toNorm)) continue;
      const key = `${fromNorm}\u0000${toNorm}\u0000${relation.relation}`;
      let draft = edgeDrafts.get(key);
      if (!draft) {
        draft = {
          from: fromNorm,
          to: toNorm,
          relation: relation.relation,
          evidence: relation.evidence ?? "",
          sources: new Set(),
          weight: 0,
        };
        edgeDrafts.set(key, draft);
      }
      if (!draft.evidence && relation.evidence) draft.evidence = relation.evidence;
      draft.sources.add(row.source_ref);
      draft.weight += 1;
    }
  }

  const db = getDb();
  const idByName = new Map<string, string>();
  db.exec("BEGIN");
  try {
    run(`DELETE FROM kg_edges WHERE kb_id = ?`, [kbId]);
    run(`DELETE FROM kg_nodes WHERE kb_id = ?`, [kbId]);
    const ts = nowIso();
    for (const [normalized, draft] of nodeDrafts) {
      const id = newId("kgn");
      idByName.set(normalized, id);
      const type = [...draft.types][0] ?? "其他";
      const description = [...draft.descriptions].slice(0, 2).join("；").slice(0, 400) || null;
      const aliases = [...draft.aliases].slice(0, 10);
      const sourceRefs = [...draft.sourceRefs].slice(0, 20);
      run(
        `INSERT INTO kg_nodes (id, kb_id, project_id, name, normalized_name, type, description, aliases_json, source_refs_json, anchor_path, anchor_title, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [id, kbId, kb.project_id, draft.name, normalized, type, description, JSON.stringify(aliases), JSON.stringify(sourceRefs), draft.anchorFrom, draft.anchorTitle, ts],
      );
    }
    for (const draft of edgeDrafts.values()) {
      const fromId = idByName.get(draft.from);
      const toId = idByName.get(draft.to);
      if (!fromId || !toId) continue;
      const sources = [...draft.sources];
      run(
        `INSERT OR IGNORE INTO kg_edges (id, kb_id, project_id, from_id, to_id, relation, evidence, weight, source_ref, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          newId("kge"),
          kbId,
          kb.project_id,
          fromId,
          toId,
          draft.relation,
          draft.evidence || null,
          draft.weight,
          sources[0] ?? null,
          ts,
        ],
      );
    }
    db.exec("COMMIT");
  } catch (err) {
    try {
      db.exec("ROLLBACK");
    } catch {
      /* 事务已结束 */
    }
    throw err;
  }

  return { nodes: nodeDrafts.size, edges: edgeDrafts.size };
}

export function knowledgeGraphStats(kbId: string): GraphStats {
  return {
    nodes: get<{ c: number }>(`SELECT COUNT(*) AS c FROM kg_nodes WHERE kb_id = ?`, [kbId])?.c ?? 0,
    edges: get<{ c: number }>(`SELECT COUNT(*) AS c FROM kg_edges WHERE kb_id = ?`, [kbId])?.c ?? 0,
    extractedPages: get<{ c: number }>(`SELECT COUNT(*) AS c FROM kg_extractions WHERE kb_id = ?`, [kbId])?.c ?? 0,
    totalPages: graphSourceCount(kbId),
  };
}

/** 供 UI 渲染的子图：最多 maxNodes 个节点、maxEdges 条边，按度数/权重优先。 */
export function graphViewData(kbId: string, maxNodes = 30, maxEdges = 60): GraphViewData {
  const wikiPaths = new Set(
    all<{ path: string }>(`SELECT path FROM wiki_pages WHERE kb_id = ? AND deleted_at IS NULL`, [kbId]).map(
      (row) => row.path,
    ),
  );
  const nodes: GraphViewNode[] = all<{
    id: string;
    name: string;
    type: string | null;
    description: string | null;
    source_refs_json: string | null;
    anchor_path: string | null;
    anchor_title: string | null;
  }>(
    // 截断按关系数（度）降序取 Top——与函数注释一致；按字母序截断会把枢纽节点随机砍掉
    `SELECT n.id, n.name, n.type, n.description, n.source_refs_json, n.anchor_path, n.anchor_title,
            (SELECT COUNT(*) FROM kg_edges e
             WHERE e.kb_id = n.kb_id AND (e.from_id = n.id OR e.to_id = n.id)) AS deg
     FROM kg_nodes n WHERE n.kb_id = ?
     ORDER BY deg DESC, name ASC LIMIT ?`,
    [kbId, maxNodes],
  ).map((node) => {
    // 实体可能来自 wiki / 知识导入 / 历史用例，只取第一个真实存在的 wiki 页面
    const wikiPath = parseJsonArray(node.source_refs_json).find((ref) => wikiPaths.has(ref)) ?? null;
    return {
      id: node.id,
      name: node.name,
      type: node.type ?? "其他",
      ...(node.description ? { description: node.description.slice(0, 80) } : {}),
      wikiPath,
      // 锚点只在它与跳转目标同页时有效（跨页合并的实体首现小节可能属于别的页面）
      ...(wikiPath && node.anchor_path === wikiPath && node.anchor_title ? { anchorTitle: node.anchor_title } : {}),
    };
  });
  const nodeIds = new Set(nodes.map((node) => node.id));

  const edgeRows = all<{ id: string; from_id: string; to_id: string; relation: string; evidence: string | null }>(
    `SELECT id, from_id, to_id, relation, evidence FROM kg_edges
     WHERE kb_id = ? ORDER BY weight DESC, id ASC LIMIT ?`,
    [kbId, maxEdges * 3],
  );
  const edges = edgeRows
    .filter((edge) => nodeIds.has(edge.from_id) && nodeIds.has(edge.to_id))
    .slice(0, maxEdges)
    .map((edge) => ({
      id: edge.id,
      from: edge.from_id,
      to: edge.to_id,
      relation: edge.relation,
      ...(edge.evidence ? { evidence: edge.evidence } : {}),
    }));

  const stats = knowledgeGraphStats(kbId);
  return {
    nodes,
    edges,
    truncated: stats.nodes > nodes.length || stats.edges > edges.length,
    totalNodes: stats.nodes,
    totalEdges: stats.edges,
  };
}

/** 把节点/边行装配成按节点索引的图（节点 → 邻接边），供实体匹配与 1 跳展开使用。 */
function assembleGraph(nodes: GraphNodeRow[], edges: GraphEdgeRow[]): ProjectGraph {
  const nodeById = new Map(nodes.map((node) => [node.id, node]));
  const edgesByNode = new Map<string, GraphEdgeRow[]>();
  const kbNames = new Map<string, string>();
  for (const node of nodes) {
    if (node.kb_name) kbNames.set(node.kb_id, node.kb_name);
  }
  for (const edge of edges) {
    for (const nodeId of [edge.from_id, edge.to_id]) {
      const list = edgesByNode.get(nodeId);
      if (list) list.push(edge);
      else edgesByNode.set(nodeId, [edge]);
    }
  }
  return { nodes, edges, nodeById, edgesByNode, kbNames };
}

/** 加载项目可见的图谱（关联到该项目的知识库 + 开启全局模式的知识库）。 */
export function loadProjectGraph(projectId: string): ProjectGraph {
  const nodes = all<GraphNodeRow>(
    `SELECT n.id, n.kb_id, n.project_id, n.name, n.normalized_name, n.type, n.description,
            n.aliases_json, n.source_refs_json, b.name AS kb_name
     FROM kg_nodes n
     JOIN knowledge_bases b ON b.id = n.kb_id
     WHERE b.project_id = ? OR b.is_global = 1`,
    [projectId],
  );
  const edges = all<GraphEdgeRow>(
    `SELECT e.id, e.kb_id, e.project_id, e.from_id, e.to_id, e.relation, e.evidence, e.weight, e.source_ref
     FROM kg_edges e
     JOIN knowledge_bases b ON b.id = e.kb_id
     WHERE b.project_id = ? OR b.is_global = 1`,
    [projectId],
  );
  return assembleGraph(nodes, edges);
}

/** 加载单个知识库的图谱（知识库问答 Agent 只服务一个库，按 kb_id 取而不走项目可见性）。 */
export function loadKbGraph(kbId: string): ProjectGraph {
  const nodes = all<GraphNodeRow>(
    `SELECT n.id, n.kb_id, n.project_id, n.name, n.normalized_name, n.type, n.description,
            n.aliases_json, n.source_refs_json, b.name AS kb_name
     FROM kg_nodes n
     JOIN knowledge_bases b ON b.id = n.kb_id
     WHERE n.kb_id = ?`,
    [kbId],
  );
  const edges = all<GraphEdgeRow>(
    `SELECT e.id, e.kb_id, e.project_id, e.from_id, e.to_id, e.relation, e.evidence, e.weight, e.source_ref
     FROM kg_edges e
     WHERE e.kb_id = ?`,
    [kbId],
  );
  return assembleGraph(nodes, edges);
}

function matchSeeds(graph: ProjectGraph, query: string, limit: number): Array<{ node: GraphNodeRow; score: number }> {
  const normalizedQuery = normalizeEntityName(query);
  if (!normalizedQuery) return [];
  const queryBigrams = bigrams(normalizedQuery);
  const seeds: Array<{ node: GraphNodeRow; score: number }> = [];
  for (const node of graph.nodes) {
    const name = node.normalized_name;
    let score = 0;
    if (name.length >= 2 && normalizedQuery.includes(name)) {
      score = 1;
    } else if (nodeAliases(node).some((alias) => {
      const normalizedAlias = normalizeEntityName(alias);
      return normalizedAlias.length >= 2 && normalizedQuery.includes(normalizedAlias);
    })) {
      score = 0.95;
    } else {
      const similarity = cosine(queryBigrams, bigrams(name));
      if (similarity >= 0.4) score = 0.4 + similarity * 0.4;
    }
    if (score > 0) seeds.push({ node, score });
  }
  return seeds.sort((a, b) => b.score - a.score).slice(0, limit);
}

/**
 * 从查询文本匹配实体，沿边展开 1 跳，返回可读路径。
 * 只使用图谱中已有的实体/关系，不调用模型，也不补充外部知识。
 */
function graphPathsForQuery(graph: ProjectGraph, query: string, limit = 4): GraphPath[] {
  if (!graph.nodes.length || !graph.edges.length) return [];
  const seeds = matchSeeds(graph, query, 3);
  if (!seeds.length) return [];

  const paths: GraphPath[] = [];
  const seenEdges = new Set<string>();
  for (const seed of seeds) {
    const edges = graph.edgesByNode.get(seed.node.id) ?? [];
    for (const edge of edges) {
      if (seenEdges.has(edge.id)) continue;
      const outgoing = edge.from_id === seed.node.id;
      const neighbor = graph.nodeById.get(outgoing ? edge.to_id : edge.from_id);
      if (!neighbor) continue;
      seenEdges.add(edge.id);
      const text = outgoing
        ? `${seed.node.name} --${edge.relation}--> ${neighbor.name}`
        : `${neighbor.name} --${edge.relation}--> ${seed.node.name}`;
      const sourceRefs = [
        ...nodeSources(seed.node),
        ...nodeSources(neighbor),
        ...(edge.source_ref ? [edge.source_ref] : []),
      ];
      const sourceRef = sourceRefs[0] ?? null;
      const evidence = edge.evidence?.trim() || undefined;
      const kbName = graph.kbNames.get(edge.kb_id);
      const score = Math.min(0.85, 0.45 + seed.score * 0.3 + Math.min(0.1, (edge.weight ?? 1) * 0.02));
      const content = [
        text,
        evidence ? `依据：${evidence}` : undefined,
        sourceRef ? `来源：${sourceRef}` : undefined,
      ]
        .filter(Boolean)
        .join("\n");
      paths.push({
        id: edge.id,
        text,
        content,
        sourceRef,
        kbId: edge.kb_id,
        ...(kbName ? { kbName } : {}),
        score,
        ...(evidence ? { evidence } : {}),
      });
      if (paths.length >= limit * 2) break;
    }
    if (paths.length >= limit * 2) break;
  }

  const unique = new Map<string, GraphPath>();
  for (const path of paths) if (!unique.has(path.text)) unique.set(path.text, path);
  return [...unique.values()].sort((a, b) => b.score - a.score).slice(0, limit);
}

/** 把图谱路径转成 RetrievedKnowledge 条目（kind=graph），供阶段 Prompt 与 UI 使用。 */
export function graphRetrievedEntries(graph: ProjectGraph, query: string, limit = 4): RetrievedKnowledge[] {
  return graphPathsForQuery(graph, query, limit).map((path) => ({
    source: `graph#${path.id}`,
    relevance: path.score,
    content: path.content,
    graph_path: path.text,
    kind: "graph",
    ...(path.sourceRef ? { page: path.sourceRef } : {}),
    ...(path.kbName ? { knowledge_base: path.kbName } : {}),
  }));
}
