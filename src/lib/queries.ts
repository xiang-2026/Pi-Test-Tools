import { all, get, inTransaction, newId, nowIso, run } from "./db";
import { chunkCountForBase } from "./knowledge";
import { knowledgeGraphStats } from "./knowledge-graph";
import { ensureWikiBackfill } from "./knowledge-wiki";
import type {
  ActivityLog,
  CaseStatus,
  ChatMessage,
  KnowledgeBase,
  KnowledgeBaseDetailStats,
  KnowledgeCategory,
  Page,
  Project,
  SortDir,
  ProjectMember,
  SkillExecutionLog,
  StageSnapshot,
  TestCase,
  TestCaseRow,
  WikiImageListItem,
  WikiPageListItem,
  WorkflowStage,
} from "./types";

export type { Page, TestCaseRow, SortDir };

function paginate<T>(items: T[], total: number, page: number, pageSize: number): Page<T> {
  return { items, total, page, pageSize, totalPages: Math.max(1, Math.ceil(total / pageSize)) };
}

// ---------------- 项目 ----------------

export type SortSpec = Array<{ key: string; dir: SortDir }>;

export interface ProjectFilter {
  keyword?: string;
  updatedFrom?: string;
  updatedTo?: string;
  page?: number;
  pageSize?: number;
  sort?: SortSpec;
}

function membersOf(projectId: string): ProjectMember[] {
  return all<{ role: string | null; name: string }>(
    `SELECT role, name FROM project_members WHERE project_id = ? ORDER BY sort_order ASC`,
    [projectId],
  ).map((m) => ({ role: m.role ?? "", name: m.name }));
}

function docNameOf(projectId: string): string | null {
  const row = get<{ file_name: string }>(
    `SELECT file_name FROM requirements_docs WHERE project_id = ? ORDER BY version DESC LIMIT 1`,
    [projectId],
  );
  return row?.file_name ?? null;
}

function caseCountOf(projectId: string): number {
  const row = get<{ c: number }>(`SELECT COUNT(*) AS c FROM test_cases WHERE project_id = ?`, [projectId]);
  return row?.c ?? 0;
}

function kbNamesOf(projectId: string): string[] {
  return all<{ name: string }>(`SELECT name FROM knowledge_bases WHERE project_id = ? ORDER BY created_at ASC`, [projectId]).map(
    (r) => r.name,
  );
}

function rowToProject(r: { id: string; name: string; description: string | null; template_id: string | null; created_at: string; updated_at: string }): Project {
  return {
    id: r.id,
    name: r.name,
    description: r.description,
    template_id: r.template_id,
    members: membersOf(r.id),
    doc_name: docNameOf(r.id),
    kb_names: kbNamesOf(r.id),
    case_count: caseCountOf(r.id),
    created_at: r.created_at,
    updated_at: r.updated_at,
  };
}

export function listProjects(filter: ProjectFilter = {}): Page<Project> {
  const page = filter.page ?? 1;
  const pageSize = filter.pageSize ?? 5;
  const where: string[] = [];
  const params: unknown[] = [];
  if (filter.keyword) {
    where.push(`(name LIKE ? OR description LIKE ?)`);
    params.push(`%${filter.keyword}%`, `%${filter.keyword}%`);
  }
  if (filter.updatedFrom) {
    where.push(`updated_at >= ?`);
    params.push(filter.updatedFrom);
  }
  if (filter.updatedTo) {
    where.push(`updated_at <= ?`);
    params.push(`${filter.updatedTo} 23:59:59`);
  }
  const clause = where.length ? `WHERE ${where.join(" AND ")}` : "";
  const total = get<{ c: number }>(`SELECT COUNT(*) AS c FROM projects ${clause}`, params)?.c ?? 0;
  const rows = all<Parameters<typeof rowToProject>[0]>(
    `SELECT * FROM projects ${clause} ORDER BY ${projectOrderBy(filter)} LIMIT ? OFFSET ?`,
    [...params, pageSize, (page - 1) * pageSize],
  );
  return paginate(rows.map(rowToProject), total, page, pageSize);
}

export function listAllProjects(): Project[] {
  const rows = all<Parameters<typeof rowToProject>[0]>(`SELECT * FROM projects ORDER BY updated_at DESC`);
  return rows.map(rowToProject);
}

export function getProject(id: string): Project | null {
  const row = get<Parameters<typeof rowToProject>[0]>(`SELECT * FROM projects WHERE id = ?`, [id]);
  return row ? rowToProject(row) : null;
}

export interface ProjectInput {
  name: string;
  description?: string;
  template_id?: string;
  members?: ProjectMember[];
  docName?: string;
  docContent?: string;
}

/** 项目 ID：PRD_ + 3 位数字自增（取现有最大序号 +1，旧格式 ID 不参与）。 */
function nextProjectId(): string {
  const rows = all<{ id: string }>(`SELECT id FROM projects`);
  let max = 0;
  for (const r of rows) {
    const m = r.id.match(/^PRD_(\d{3})$/);
    if (m) max = Math.max(max, Number(m[1]));
  }
  return `PRD_${String(max + 1).padStart(3, "0")}`;
}

export function createProject(input: ProjectInput): string {
  const id = nextProjectId();
  const ts = nowIso();
  return inTransaction(() => {
    run(`INSERT INTO projects (id, name, description, template_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)`, [
      id,
      input.name,
      input.description ?? null,
      input.template_id ?? "tpl_default",
      ts,
      ts,
    ]);
    writeMembers(id, input.members ?? []);
    if (input.docName) {
      run(
        `INSERT INTO requirements_docs (id, project_id, version, file_name, file_type, raw_content, parsed_markdown, status) VALUES (?, ?, 1, ?, ?, ?, ?, 'parsed')`,
        [newId("doc"), id, input.docName, fileTypeOf(input.docName), input.docContent ?? "", input.docContent ?? ""],
      );
    }
    addActivity(id, "创建项目", `创建项目「${input.name}」`);
    return id;
  });
}

export function updateProject(id: string, input: ProjectInput): void {
  inTransaction(() => {
    run(`UPDATE projects SET name = ?, description = ?, template_id = ?, updated_at = ? WHERE id = ?`, [
      input.name,
      input.description ?? null,
      input.template_id ?? "tpl_default",
      nowIso(),
      id,
    ]);
    if (input.members) {
      run(`DELETE FROM project_members WHERE project_id = ?`, [id]);
      writeMembers(id, input.members);
    }
    if (input.docName) {
      const version = (get<{ v: number }>(`SELECT MAX(version) AS v FROM requirements_docs WHERE project_id = ?`, [id])?.v ?? 0) + 1;
      run(
        `INSERT INTO requirements_docs (id, project_id, version, file_name, file_type, raw_content, parsed_markdown, status) VALUES (?, ?, ?, ?, ?, ?, ?, 'parsed')`,
        [newId("doc"), id, version, input.docName, fileTypeOf(input.docName), input.docContent ?? "", input.docContent ?? ""],
      );
    }
    addActivity(id, "编辑项目", `编辑项目「${input.name}」`);
  });
}

export function deleteProject(id: string): void {
  run(`DELETE FROM projects WHERE id = ?`, [id]);
}

export function projectDocContent(projectId: string): string {
  const row = get<{ parsed_markdown: string | null }>(
    `SELECT parsed_markdown FROM requirements_docs WHERE project_id = ? ORDER BY version DESC LIMIT 1`,
    [projectId],
  );
  return row?.parsed_markdown ?? "";
}

function writeMembers(projectId: string, members: ProjectMember[]): void {
  members.forEach((m, i) => {
    const name = m.name.trim();
    if (!name) return;
    run(`INSERT INTO project_members (id, project_id, role, name, sort_order) VALUES (?, ?, ?, ?, ?)`, [
      newId("pm"),
      projectId,
      m.role,
      name,
      i,
    ]);
  });
}

function fileTypeOf(name: string): string {
  const dot = name.lastIndexOf(".");
  return dot >= 0 ? name.slice(dot + 1).toLowerCase() : "txt";
}

// ---------------- 知识库 ----------------

export interface KnowledgeFilter {
  keyword?: string;
  updatedFrom?: string;
  updatedTo?: string;
  page?: number;
  pageSize?: number;
}

function rowToKb(r: {
  id: string;
  project_id: string | null;
  name: string;
  description: string | null;
  category: string;
  path: string | null;
  source_path?: string | null;
  is_global?: number | null;
  created_at: string;
  updated_at: string;
}): KnowledgeBase {
  const projectName = r.project_id
    ? get<{ name: string }>(`SELECT name FROM projects WHERE id = ?`, [r.project_id])?.name ?? null
    : null;
  return {
    id: r.id,
    project_id: r.project_id,
    project_name: projectName,
    name: r.name,
    description: r.description,
    category: (r.category as KnowledgeCategory) ?? "local-wiki",
    path: r.path ?? "",
    source_path: r.source_path ?? null,
    // 兼容旧数据：仅在缺列时回退到原口径（未关联项目即全局）。
    is_global: r.is_global == null ? r.project_id == null : r.is_global !== 0,
    chunk_count: chunkCountForBase(r.id),
    created_at: r.created_at,
    updated_at: r.updated_at,
  };
}

export function listKnowledgeBases(filter: KnowledgeFilter = {}): Page<KnowledgeBase> {
  const page = filter.page ?? 1;
  const pageSize = filter.pageSize ?? 5;
  const where: string[] = [];
  const params: unknown[] = [];
  if (filter.keyword) {
    where.push(`(kb.name LIKE ? OR kb.description LIKE ?)`);
    params.push(`%${filter.keyword}%`, `%${filter.keyword}%`);
  }
  if (filter.updatedFrom) {
    where.push(`kb.updated_at >= ?`);
    params.push(filter.updatedFrom);
  }
  if (filter.updatedTo) {
    where.push(`kb.updated_at <= ?`);
    params.push(`${filter.updatedTo} 23:59:59`);
  }
  const clause = where.length ? `WHERE ${where.join(" AND ")}` : "";
  const total = get<{ c: number }>(`SELECT COUNT(*) AS c FROM knowledge_bases kb ${clause}`, params)?.c ?? 0;
  const rows = all<Parameters<typeof rowToKb>[0]>(
    `SELECT kb.* FROM knowledge_bases kb ${clause} ORDER BY kb.updated_at DESC LIMIT ? OFFSET ?`,
    [...params, pageSize, (page - 1) * pageSize],
  );
  return paginate(rows.map(rowToKb), total, page, pageSize);
}

export function getKnowledgeBase(id: string): KnowledgeBase | null {
  const row = get<Parameters<typeof rowToKb>[0]>(`SELECT kb.* FROM knowledge_bases kb WHERE kb.id = ?`, [id]);
  return row ? rowToKb(row) : null;
}

// 旧库回填幂等守卫：进程内每个知识库只回填一次（HMR 重载后重新检查，回填本身幂等）。
const wikiBackfilled = new Set<string>();
function ensureWikiBackfilled(kbId: string): void {
  if (wikiBackfilled.has(kbId)) return;
  wikiBackfilled.add(kbId);
  try {
    ensureWikiBackfill(kbId);
  } catch {
    /* 回填失败不影响读取，保留原始数据 */
  }
}

function parsePageTags(metadata: string | null): string[] {
  if (!metadata) return [];
  try {
    const parsed = JSON.parse(metadata) as unknown;
    const tags = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as { tags?: unknown }).tags : undefined;
    return Array.isArray(tags) ? tags.filter((tag): tag is string => typeof tag === "string" && Boolean(tag)).slice(0, 20) : [];
  } catch {
    return [];
  }
}

interface WikiPageRow {
  path: string;
  slug: string;
  title: string;
  summary: string;
  page_type: string;
  status: string;
  version: number;
  page_metadata: string | null;
  aliases_json: string;
  updated_at: string;
}

function rowToWikiPage(row: WikiPageRow): WikiPageListItem {
  let aliases: string[] = [];
  try {
    const parsed = JSON.parse(row.aliases_json) as unknown;
    if (Array.isArray(parsed)) aliases = parsed.filter((item): item is string => typeof item === "string");
  } catch {
    /* 旧数据 */
  }
  return { ...row, tags: parsePageTags(row.page_metadata), aliases };
}

/** 知识库详情：wiki 页面全量轻量行（Wiki 工作台页面树用，不含正文）。 */
export function listAllWikiPagesForKb(kbId: string): WikiPageListItem[] {
  ensureWikiBackfilled(kbId);
  return all<WikiPageRow>(
    `SELECT path, slug, COALESCE(title, path) AS title, summary, page_type, status, version, page_metadata, aliases_json, updated_at
     FROM wiki_pages WHERE kb_id = ? AND deleted_at IS NULL
     ORDER BY wiki_path ASC, title ASC`,
    [kbId],
  ).map(rowToWikiPage);
}

/** 知识库详情：图片索引与描述。 */
export function listWikiImagesForKb(kbId: string, page = 1, pageSize = 12): Page<WikiImageListItem> {
  const total = get<{ c: number }>(`SELECT COUNT(*) AS c FROM wiki_images WHERE kb_id = ?`, [kbId])?.c ?? 0;
  const rows = all<WikiImageListItem>(
    `SELECT id, url, source_ref, alt, caption, updated_at
     FROM wiki_images WHERE kb_id = ?
     ORDER BY source_ref ASC, url ASC LIMIT ? OFFSET ?`,
    [kbId, pageSize, (page - 1) * pageSize],
  );
  return paginate(rows, total, page, pageSize);
}

/** 知识库详情：全量图片（供按页面目录树分组管理，上限 500 张）。 */
export function listWikiImagesAllForKb(kbId: string): WikiImageListItem[] {
  return all<WikiImageListItem>(
    `SELECT id, url, source_ref, alt, caption, updated_at
     FROM wiki_images WHERE kb_id = ?
     ORDER BY source_ref ASC, url ASC LIMIT 500`,
    [kbId],
  );
}

/** 知识库详情页顶部统计：分块/页面/图片/图谱与分块类型分布。 */
export function knowledgeBaseDetailStats(kbId: string): KnowledgeBaseDetailStats {
  ensureWikiBackfilled(kbId);
  const count = (table: string, column = "kb_id") =>
    get<{ c: number }>(`SELECT COUNT(*) AS c FROM ${table} WHERE ${column} = ?`, [kbId])?.c ?? 0;
  const graph = knowledgeGraphStats(kbId);
  return {
    chunks: count("knowledge_chunks", "knowledge_base_id"),
    pages: get<{ c: number }>(`SELECT COUNT(*) AS c FROM wiki_pages WHERE kb_id = ? AND deleted_at IS NULL`, [kbId])?.c ?? 0,
    links: count("wiki_links"),
    images: count("wiki_images"),
    captionedImages:
      get<{ c: number }>(
        `SELECT COUNT(*) AS c FROM wiki_images WHERE kb_id = ? AND caption IS NOT NULL AND TRIM(caption) <> ''`,
        [kbId],
      )?.c ?? 0,
    nodes: graph.nodes,
    edges: graph.edges,
    extractedSources: graph.extractedPages,
    totalSources: graph.totalPages,
    byType: all<{ type: string; count: number }>(
      `SELECT COALESCE(source_type, 'unknown') AS type, COUNT(*) AS count
       FROM knowledge_chunks WHERE knowledge_base_id = ?
       GROUP BY source_type ORDER BY count DESC`,
      [kbId],
    ),
  };
}

export interface KnowledgeInput {
  project_id: string | null;
  name: string;
  description?: string;
  category: KnowledgeCategory;
  /** 绑定目录：项目内相对路径（data/wiki/<目录名>）优先；历史数据可能是绝对路径。 */
  path: string;
  /** 内容来源目录（选择本地目录时的原始路径），用于「再次选择同一目录」时识别为已创建。 */
  source_path?: string | null;
}

export function createKnowledgeBase(input: KnowledgeInput): string {
  const id = newId("zsk");
  const ts = nowIso();
  run(
    `INSERT INTO knowledge_bases (id, project_id, name, description, category, path, source_path, is_global, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      id,
      input.project_id,
      input.name,
      input.description ?? null,
      input.category,
      input.path,
      input.source_path ?? null,
      // 新建口径：不关联项目默认全局；关联项目默认仅项目可见，可在详情页用开关改。
      input.project_id ? 0 : 1,
      ts,
      ts,
    ],
  );
  addActivity(input.project_id, "新建知识库", `新建知识库「${input.name}」`);
  return id;
}

/** 重命名知识库：仅修改名称，不动路径、关联项目与库内内容。 */
export function renameKnowledgeBase(id: string, name: string): void {
  const next = name.trim().slice(0, 60);
  if (!next) throw new Error("知识库名称不能为空");
  const kb = get<{ project_id: string | null; name: string }>(
    `SELECT project_id, name FROM knowledge_bases WHERE id = ?`,
    [id],
  );
  if (!kb) throw new Error("知识库不存在");
  if (kb.name === next) return;
  run(`UPDATE knowledge_bases SET name = ?, updated_at = ? WHERE id = ?`, [next, nowIso(), id]);
  addActivity(kb.project_id, "重命名知识库", `「${kb.name}」→「${next}」`);
}

// ---------------- 项目 ↔ 知识库关联（项目管理页「关联知识库」列） ----------------

export interface KnowledgeOption {
  id: string;
  name: string;
  project_id: string | null;
  project_name: string | null;
  /** 1 = 全局模式（对所有项目可见）；0 = 仅关联项目可见。 */
  is_global: number;
}

/** 全量知识库选项（供项目侧选择关联），不分页。 */
export function allKnowledgeOptions(): KnowledgeOption[] {
  return all<KnowledgeOption>(
    `SELECT k.id, k.name, k.project_id, k.is_global, p.name AS project_name
     FROM knowledge_bases k LEFT JOIN projects p ON p.id = k.project_id
     ORDER BY k.created_at ASC`,
  );
}

/** 全部知识库的绑定目录与来源目录，供新建时做路径去重。 */
export function listKnowledgeBasePaths(): Array<{ id: string; name: string; path: string | null; source_path: string | null }> {
  return all(`SELECT id, name, path, source_path FROM knowledge_bases`);
}

/** 设置项目关联的知识库：勾选的关联到该项目；原属于该项目的未勾选项取消关联（不影响其它项目的关联）。 */
export function setProjectKnowledgeBases(projectId: string, kbIds: string[]): void {
  inTransaction(() => {
    const selected = new Set(kbIds);
    for (const kb of allKnowledgeOptions()) {
      if (selected.has(kb.id)) {
        run(`UPDATE knowledge_bases SET project_id = ?, updated_at = ? WHERE id = ?`, [projectId, nowIso(), kb.id]);
      } else if (kb.project_id === projectId) {
        run(`UPDATE knowledge_bases SET project_id = NULL, updated_at = ? WHERE id = ?`, [nowIso(), kb.id]);
      }
    }
    const names = all<{ name: string }>(`SELECT name FROM knowledge_bases WHERE project_id = ?`, [projectId]).map((r) => r.name);
    addActivity(projectId, "关联知识库", names.length ? `关联知识库：${names.join("、")}` : "取消关联全部知识库");
  });
}

/** 切换单个知识库的全局模式：与关联项目解耦，只控制是否对所有项目可见。 */
export function setKnowledgeBaseGlobal(kbId: string, isGlobal: boolean): void {
  run(
    `UPDATE knowledge_bases SET is_global = ?, updated_at = ? WHERE id = ?`,
    [isGlobal ? 1 : 0, nowIso(), kbId],
  );
}

// ---------------- 用例 ----------------

export interface CaseFilter {
  projectId?: string;
  keyword?: string;
  updatedFrom?: string;
  updatedTo?: string;
  page?: number;
  pageSize?: number;
  sort?: SortSpec;
}

/** 用例展示 ID：项目ID + 用例序号，如 PRD_001_001、PRD_001_002。
    序号取用例原 id 末尾形如 `_001` / `-001` 的数字，保持既有编号稳定（删除用例不会重排其余编号）。 */
function caseDisplayId(caseId: string, projectId: string): string {
  if (!projectId) return caseId;
  const trailingNumber = /[_-](\d+)$/.exec(caseId);
  return trailingNumber ? `${projectId}_${trailingNumber[1].padStart(3, "0")}` : `${projectId}_${caseId}`;
}

function rowToCase(r: { case_json: string; status: string; project_id: string; updated_at: string; project_name?: string }): TestCaseRow {
  const tc = JSON.parse(r.case_json) as TestCase;
  tc.status = (r.status as CaseStatus) ?? tc.status;
  return {
    ...tc,
    project_id: r.project_id,
    project_name: r.project_name ?? "",
    updated_at: r.updated_at,
    display_id: caseDisplayId(tc.id, r.project_id),
  };
}

/** 用例筛选条件：列表与「导出全部用例」共用，避免两处口径不一致。 */
function caseFilterSql(filter: CaseFilter): { clause: string; params: unknown[] } {
  const where: string[] = [];
  const params: unknown[] = [];
  if (filter.projectId) {
    where.push(`tc.project_id = ?`);
    params.push(filter.projectId);
  }
  if (filter.keyword) {
    where.push(`(tc.name LIKE ? OR tc.case_json LIKE ?)`);
    params.push(`%${filter.keyword}%`, `%${filter.keyword}%`);
  }
  if (filter.updatedFrom) {
    where.push(`tc.updated_at >= ?`);
    params.push(filter.updatedFrom);
  }
  if (filter.updatedTo) {
    where.push(`tc.updated_at <= ?`);
    params.push(`${filter.updatedTo} 23:59:59`);
  }
  return { clause: where.length ? `WHERE ${where.join(" AND ")}` : "", params };
}

/** 当前筛选条件下的全部用例 ID（「导出范围：全部用例」使用）。 */
export function listTestCaseIds(filter: CaseFilter = {}): string[] {
  const { clause, params } = caseFilterSql(filter);
  return all<{ id: string }>(
    `SELECT tc.id FROM test_cases tc ${clause} ORDER BY ${caseOrderBy(filter)}`,
    params,
  ).map((r) => r.id);
}

export function listTestCases(filter: CaseFilter = {}): Page<TestCaseRow> {
  const page = filter.page ?? 1;
  const pageSize = filter.pageSize ?? 5;
  const { clause, params } = caseFilterSql(filter);
  const total = get<{ c: number }>(`SELECT COUNT(*) AS c FROM test_cases tc ${clause}`, params)?.c ?? 0;
  const rows = all<{ case_json: string; status: string; project_id: string; updated_at: string; project_name: string }>(
    `SELECT tc.case_json, tc.status, tc.project_id, tc.updated_at, COALESCE(p.name,'') AS project_name
     FROM test_cases tc LEFT JOIN projects p ON p.id = tc.project_id
     ${clause} ORDER BY ${caseOrderBy(filter)} LIMIT ? OFFSET ?`,
    [...params, pageSize, (page - 1) * pageSize],
  );
  return paginate(rows.map(rowToCase), total, page, pageSize);
}

/** 为指定项目生成下一个可用用例 ID（形如 prj_map_004），供「新增用例」使用。
    序号取该项目现有用例 id 末尾 `_NNN` / `-NNN` 的最大值 +1，保证与展示 ID 规则一致。 */
export function nextTestCaseId(projectId: string): string {
  const rows = all<{ id: string }>(`SELECT id FROM test_cases WHERE project_id = ?`, [projectId]);
  let max = 0;
  for (const r of rows) {
    const m = /[_-](\d+)$/.exec(r.id);
    if (m) max = Math.max(max, Number(m[1]));
  }
  return `${projectId}_${String(max + 1).padStart(3, "0")}`;
}

export function getTestCase(id: string): TestCaseRow | null {
  const row = get<{ case_json: string; status: string; project_id: string; updated_at: string; project_name: string }>(
    `SELECT tc.case_json, tc.status, tc.project_id, tc.updated_at, COALESCE(p.name,'') AS project_name
     FROM test_cases tc LEFT JOIN projects p ON p.id = tc.project_id WHERE tc.id = ?`,
    [id],
  );
  return row ? rowToCase(row) : null;
}

export function saveTestCase(tc: TestCase, projectId: string, docId?: string): void {
  const ts = nowIso();
  const existing = get<{ id: string }>(`SELECT id FROM test_cases WHERE id = ?`, [tc.id]);
  const json = JSON.stringify(tc);
  if (existing) {
    run(
      `UPDATE test_cases SET case_json = ?, status = ?, module = ?, name = ?, priority = ?, version = ?, updated_at = ? WHERE id = ?`,
      [json, tc.status, tc.module, tc.name, tc.priority, tc.version, ts, tc.id],
    );
  } else {
    run(
      `INSERT INTO test_cases (id, project_id, doc_id, version, case_json, status, module, name, priority, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [tc.id, projectId, docId ?? null, tc.version, json, tc.status, tc.module, tc.name, tc.priority, ts, ts],
    );
  }
}

export function deleteTestCase(id: string): void {
  run(`DELETE FROM test_cases WHERE id = ?`, [id]);
}

// ---------------- 首页统计 / 活动日志 ----------------

export interface ProjectStat {
  project_id: string;
  project_name: string;
  case_count: number;
}

export function projectStats(): ProjectStat[] {
  return all<ProjectStat>(
    `SELECT p.id AS project_id, p.name AS project_name, COUNT(tc.id) AS case_count
     FROM projects p LEFT JOIN test_cases tc ON tc.project_id = p.id
     GROUP BY p.id ORDER BY case_count DESC`,
  );
}

export function listActivityLogs(page = 1, pageSize = 5): Page<ActivityLog> {
  const total = get<{ c: number }>(`SELECT COUNT(*) AS c FROM activity_logs`)?.c ?? 0;
  const rows = all<ActivityLog>(
    `SELECT id, project_id, action, detail, created_at FROM activity_logs ORDER BY created_at DESC LIMIT ? OFFSET ?`,
    [pageSize, (page - 1) * pageSize],
  );
  return paginate(rows, total, page, pageSize);
}

export function addActivity(projectId: string | null, action: string, detail: string): void {
  run(`INSERT INTO activity_logs (id, project_id, action, detail, created_at) VALUES (?, ?, ?, ?, ?)`, [
    newId("log"),
    projectId,
    action,
    detail,
    nowIso(),
  ]);
}

export function deleteActivityLog(id: string): void {
  run(`DELETE FROM activity_logs WHERE id = ?`, [id]);
}

// ---------------- 任务 / 对话（用例生成的会话结构） ----------------

export type ConversationStatus = "active" | "terminated";

export interface ConversationRow {
  id: string;
  task_id: string;
  title: string;
  status: ConversationStatus;
  updated_at: string;
}

export interface TaskRow {
  id: string;
  project_id: string | null;
  project_name: string | null;
  name: string;
  pinned: number;
  created_at: string;
  updated_at: string;
  conversations: ConversationRow[];
}

function conversationsOf(taskId: string): ConversationRow[] {
  return all<ConversationRow>(
    `SELECT id, task_id, title, COALESCE(status, 'active') AS status, updated_at FROM conversations WHERE task_id = ? ORDER BY created_at ASC`,
    [taskId],
  );
}

export function listTasks(): TaskRow[] {
  const rows = all<{ id: string; project_id: string | null; project_name: string | null; name: string; pinned: number; created_at: string; updated_at: string }>(
    `SELECT t.id, t.project_id, t.name, COALESCE(t.pinned, 0) AS pinned, t.created_at, t.updated_at, p.name AS project_name
     FROM tasks t LEFT JOIN projects p ON p.id = t.project_id
     ORDER BY COALESCE(t.pinned, 0) DESC, t.updated_at DESC`,
  );
  return rows.map((r) => ({ ...r, conversations: conversationsOf(r.id) }));
}

function countTasks(projectId: string | null): number {
  return get<{ c: number }>(`SELECT COUNT(*) AS c FROM tasks WHERE project_id IS ?`, [projectId])?.c ?? 0;
}

export function createTask(projectId: string | null, name?: string): string {
  const id = newId("task");
  const ts = nowIso();
  // 「任务名称N」格式的默认名在后端去重：多窗口/多标签并发新建时，前端本地列表可能过期导致重名
  let finalName = name?.trim();
  const autoMatch = finalName?.match(/^任务名称(\d+)$/);
  if (!finalName || autoMatch) {
    let n = autoMatch ? Math.max(1, Number(autoMatch[1])) : countTasks(projectId) + 1;
    finalName = `任务名称${n}`;
    while (get<{ x: number }>(`SELECT 1 AS x FROM tasks WHERE name = ?`, [finalName])) {
      n += 1;
      finalName = `任务名称${n}`;
    }
  }
  run(`INSERT INTO tasks (id, project_id, name, created_at, updated_at) VALUES (?, ?, ?, ?, ?)`, [id, projectId, finalName, ts, ts]);
  addActivity(projectId, "新建任务", `新建生产任务「${finalName}」`);
  return id;
}

export function getTask(id: string): TaskRow | null {
  const row = get<Omit<TaskRow, "conversations">>(
    `SELECT t.id, t.project_id, t.name, COALESCE(t.pinned, 0) AS pinned, t.created_at, t.updated_at, p.name AS project_name
     FROM tasks t LEFT JOIN projects p ON p.id = t.project_id WHERE t.id = ?`,
    [id],
  );
  return row ? { ...row, conversations: conversationsOf(id) } : null;
}

/** 更新任务配置（名称 / 关联项目）；对话的项目关联经 JOIN 自动跟随。 */
export function updateTask(id: string, input: { name: string; projectId: string | null }): void {
  const existing = get<{ id: string }>(`SELECT id FROM tasks WHERE id = ?`, [id]);
  if (!existing) throw new Error("任务不存在");
  run(`UPDATE tasks SET name = ?, project_id = ?, updated_at = ? WHERE id = ?`, [input.name, input.projectId, nowIso(), id]);
  addActivity(input.projectId, "编辑任务", `更新任务「${input.name}」配置`);
}

/** 置顶 / 取消置顶任务；置顶任务在列表中排在前面。 */
export function setTaskPinned(id: string, pinned: boolean): void {
  const existing = get<{ id: string; name: string }>(`SELECT id, name FROM tasks WHERE id = ?`, [id]);
  if (!existing) throw new Error("任务不存在");
  run(`UPDATE tasks SET pinned = ? WHERE id = ?`, [pinned ? 1 : 0, id]);
  addActivity(null, pinned ? "置顶任务" : "取消置顶", `${pinned ? "置顶" : "取消置顶"}任务「${existing.name}」`);
}

export function deleteTask(id: string): void {
  inTransaction(() => {
    run(`DELETE FROM stage_snapshots WHERE conversation_id IN (SELECT id FROM conversations WHERE task_id = ?)`, [id]);
    run(`DELETE FROM chat_messages WHERE conversation_id IN (SELECT id FROM conversations WHERE task_id = ?)`, [id]);
    run(`DELETE FROM conversations WHERE task_id = ?`, [id]);
    run(`DELETE FROM tasks WHERE id = ?`, [id]);
  });
}

function countConversations(taskId: string): number {
  return get<{ c: number }>(`SELECT COUNT(*) AS c FROM conversations WHERE task_id = ?`, [taskId])?.c ?? 0;
}

export function createConversation(taskId: string, title?: string): string {
  const id = newId("conv");
  const ts = nowIso();
  const finalTitle = title?.trim() || `对话${countConversations(taskId) + 1}`;
  run(`INSERT INTO conversations (id, task_id, title, created_at, updated_at) VALUES (?, ?, ?, ?, ?)`, [id, taskId, finalTitle, ts, ts]);
  run(`UPDATE tasks SET updated_at = ? WHERE id = ?`, [ts, taskId]);
  return id;
}

/** 重命名对话（右键菜单）。 */
export function renameConversation(id: string, title: string): void {
  const existing = get<{ id: string; task_id: string }>(`SELECT id, task_id FROM conversations WHERE id = ?`, [id]);
  if (!existing) throw new Error("对话不存在");
  run(`UPDATE conversations SET title = ? WHERE id = ?`, [title, id]);
  run(`UPDATE tasks SET updated_at = ? WHERE id = ?`, [nowIso(), existing.task_id]);
  addActivity(null, "重命名对话", `对话重命名为「${title}」`);
}

export function deleteConversation(id: string): void {
  inTransaction(() => {
    run(`DELETE FROM stage_snapshots WHERE conversation_id = ?`, [id]);
    run(`DELETE FROM chat_messages WHERE conversation_id = ?`, [id]);
    run(`DELETE FROM conversations WHERE id = ?`, [id]);
  });
}

export interface ConversationDetail {
  id: string;
  task_id: string;
  title: string;
  status: ConversationStatus;
  task_name: string;
  project_id: string | null;
  project_name: string | null;
}

export function getConversation(id: string): ConversationDetail | undefined {
  return get<ConversationDetail>(
    `SELECT c.id, c.task_id, c.title, COALESCE(c.status, 'active') AS status, t.name AS task_name, t.project_id, p.name AS project_name
     FROM conversations c JOIN tasks t ON t.id = c.task_id LEFT JOIN projects p ON p.id = t.project_id
     WHERE c.id = ?`,
    [id],
  );
}

/** 终止对话：标记为 terminated，工作流不再推进；消息与快照保留以便回看。 */
export function terminateConversation(id: string): void {
  const existing = get<{ id: string; task_id: string }>(`SELECT id, task_id FROM conversations WHERE id = ?`, [id]);
  if (!existing) throw new Error("对话不存在");
  const ts = nowIso();
  run(`UPDATE conversations SET status = 'terminated', updated_at = ? WHERE id = ?`, [ts, id]);
  run(`UPDATE tasks SET updated_at = ? WHERE id = ?`, [ts, existing.task_id]);
}

// ---------------- 任务流配置（每阶段模型 + 绑定技能，全局） ----------------

export interface WorkflowStageConfig {
  stage: string;
  model_id: string | null;
  skills: string[];
}

export function getWorkflowStageConfigs(): WorkflowStageConfig[] {
  return all<{ stage: string; model_id: string | null; skills_json: string }>(
    `SELECT stage, model_id, skills_json FROM workflow_stage_configs`,
  ).map((r) => ({ stage: r.stage, model_id: r.model_id, skills: parseSkills(r.skills_json) }));
}

export function getWorkflowStageConfig(stage: string): WorkflowStageConfig | null {
  const row = get<{ stage: string; model_id: string | null; skills_json: string }>(
    `SELECT stage, model_id, skills_json FROM workflow_stage_configs WHERE stage = ?`,
    [stage],
  );
  return row ? { stage: row.stage, model_id: row.model_id, skills: parseSkills(row.skills_json) } : null;
}

export function saveWorkflowStageConfig(
  stage: string,
  modelId: string | null,
  skillIds: string[],
): void {
  const existing = get<{ x: number }>(
    `SELECT 1 AS x FROM workflow_stage_configs WHERE stage = ?`,
    [stage],
  );
  const json = JSON.stringify(skillIds ?? []);
  if (existing) {
    run(
      `UPDATE workflow_stage_configs SET model_id = ?, skills_json = ?, updated_at = ? WHERE stage = ?`,
      [modelId, json, nowIso(), stage],
    );
  } else {
    run(
      `INSERT INTO workflow_stage_configs (stage, model_id, skills_json, updated_at) VALUES (?, ?, ?, ?)`,
      [stage, modelId, json, nowIso()],
    );
  }
}

function parseSkills(json: string | null): string[] {
  if (!json) return [];
  try {
    const v = JSON.parse(json);
    return Array.isArray(v) ? (v as string[]) : [];
  } catch {
    return [];
  }
}

// ---------------- 会话级快照与消息 ----------------

// 开发态 DB 连接是跨热更新的单例：schema 新增列后，运行中的进程通过这里的幂等
// 自愈补列即可生效，无需重启 dev server（全新/重启后的库由 SCHEMA_SQL + 迁移负责）。
let snapshotColumnsReady = false;
function ensureSnapshotColumns(): void {
  if (snapshotColumnsReady) return;
  snapshotColumnsReady = true;
  for (const stmt of [
    `ALTER TABLE stage_snapshots ADD COLUMN thinking TEXT`,
    `ALTER TABLE stage_snapshots ADD COLUMN thinking_seconds INTEGER`,
    `ALTER TABLE stage_snapshots ADD COLUMN via TEXT`,
  ]) {
    try {
      run(stmt);
    } catch {
      // 列已存在（新库或已迁移）
    }
  }
}

export function getSnapshots(conversationId: string): StageSnapshot[] {
  ensureSnapshotColumns();
  return all<{ stage: string; content: string; data_json: string; thinking: string | null; thinking_seconds: number | null; via: string | null; locked: number; updated_at: string }>(
    `SELECT stage, content, data_json, thinking, thinking_seconds, via, locked, updated_at FROM stage_snapshots WHERE conversation_id = ? ORDER BY updated_at ASC`,
    [conversationId],
  ).map((r) => ({
    stage: r.stage as WorkflowStage,
    content: r.content,
    data: safeParse(r.data_json),
    thinking: r.thinking ?? null,
    thinkingSeconds: r.thinking_seconds ?? null,
    via: r.via ?? null,
    locked: Boolean(r.locked),
    updated_at: r.updated_at,
  }));
}

/**
 * upsert 阶段快照。thinking / thinkingSeconds 传 undefined 表示保留已有内容
 * （编辑/确认等操作不应清空思考记录）；传值（含空串/null）则覆盖，
 * 用于阶段重跑后刷新思考内容与耗时。
 */
export function upsertSnapshot(
  conversationId: string,
  stage: WorkflowStage,
  content: string,
  data: unknown,
  locked = false,
  thinking?: string | null,
  thinkingSeconds?: number | null,
  via?: string | null,
): void {
  ensureSnapshotColumns();
  const existing = get<{ id: string }>(`SELECT id FROM stage_snapshots WHERE conversation_id = ? AND stage = ?`, [conversationId, stage]);
  const json = JSON.stringify(data ?? {});
  if (existing) {
    run(
      `UPDATE stage_snapshots SET content = ?, data_json = ?, locked = ?, thinking = COALESCE(?, thinking), thinking_seconds = COALESCE(?, thinking_seconds), via = ?, updated_at = ? WHERE id = ?`,
      [content, json, locked ? 1 : 0, thinking ?? null, thinkingSeconds ?? null, via ?? null, nowIso(), existing.id],
    );
  } else {
    run(
      `INSERT INTO stage_snapshots (id, project_id, conversation_id, stage, content, data_json, thinking, thinking_seconds, via, locked, updated_at)
       VALUES (?, COALESCE((SELECT t.project_id FROM conversations c JOIN tasks t ON t.id = c.task_id WHERE c.id = ?), ''), ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [newId("snp"), conversationId, conversationId, stage, content, json, thinking ?? "", thinkingSeconds ?? null, via ?? null, locked ? 1 : 0, nowIso()],
    );
  }
}

export function getChatMessages(conversationId: string): ChatMessage[] {
  const rows = all<ChatMessage & { data_json: string | null }>(
    `SELECT id, role, content, stage, data_json, created_at FROM chat_messages WHERE conversation_id = ? ORDER BY created_at ASC, rowid ASC`,
    [conversationId],
  );
  return rows.map((r) => {
    const msg: ChatMessage = { id: r.id, role: r.role, content: r.content ?? "", stage: r.stage, created_at: r.created_at };
    const data = safeParse(r.data_json);
    if (data && typeof data === "object" && !Array.isArray(data)) msg.data = data as Record<string, unknown>;
    return msg;
  });
}

export function addChatMessage(
  conversationId: string,
  role: ChatMessage["role"],
  content: string,
  stage?: WorkflowStage,
  createdAt?: string,
  data?: Record<string, unknown> | null,
): void {
  run(
    `INSERT INTO chat_messages (id, project_id, conversation_id, role, content, stage, data_json, created_at)
     VALUES (?, COALESCE((SELECT t.project_id FROM conversations c JOIN tasks t ON t.id = c.task_id WHERE c.id = ?), ''), ?, ?, ?, ?, ?, ?)`,
    [newId("msg"), conversationId, conversationId, role, content, stage ?? null, data ? JSON.stringify(data) : null, createdAt ?? nowIso()],
  );
  run(`UPDATE conversations SET updated_at = ? WHERE id = ?`, [nowIso(), conversationId]);
}

export function logSkillExecution(log: Omit<SkillExecutionLog, "id" | "created_at">): void {
  run(
    `INSERT INTO skill_execution_logs (id, project_id, skill_name, input_json, output_json, duration_ms, token_usage, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    [newId("sel"), log.project_id, log.skill_name, log.input_json, log.output_json, log.duration_ms, log.token_usage, nowIso()],
  );
}

function safeParse(json: string | null): unknown {
  if (!json) return {};
  try {
    return JSON.parse(json);
  } catch {
    return {};
  }
}

// 排序白名单：仅允许预定义列，避免 SQL 注入。key 与前端表格列 id 一致。
const PROJECT_SORT_COLUMNS: Record<string, string> = {
  id: "id",
  name: "name",
  case_count: "(SELECT COUNT(*) FROM test_cases tcx WHERE tcx.project_id = projects.id)",
  updated: "updated_at",
};

const CASE_SORT_COLUMNS: Record<string, string> = {
  id: "tc.id",
  name: "tc.name",
  module: "tc.module",
  priority: "tc.priority",
  project: "p.name",
  updated: "tc.updated_at",
};

function orderBy(sort: SortSpec | undefined, columns: Record<string, string>, fallback: string): string {
  const parts = (sort ?? [])
    .map((s) => {
      const col = columns[s.key];
      return col ? `${col} ${s.dir === "asc" ? "ASC" : "DESC"}` : null;
    })
    .filter((x): x is string => Boolean(x));
  return parts.length ? parts.join(", ") : fallback;
}

function projectOrderBy(filter: ProjectFilter): string {
  return orderBy(filter.sort, PROJECT_SORT_COLUMNS, "updated_at DESC");
}

function caseOrderBy(filter: CaseFilter): string {
  return orderBy(filter.sort, CASE_SORT_COLUMNS, "tc.updated_at DESC");
}

export interface SummaryCounts {
  projects: number;
  cases: number;
  confirmed: number;
  /** 已接入的知识库总数。 */
  knowledgeBases: number;
  /** 其中已关联项目的知识库数量。 */
  knowledgeBasesLinked: number;
  /** 开启全局模式的知识库数量。 */
  knowledgeBasesGlobal: number;
}

export function summaryCounts(): SummaryCounts {
  return {
    projects: get<{ c: number }>(`SELECT COUNT(*) AS c FROM projects`)?.c ?? 0,
    cases: get<{ c: number }>(`SELECT COUNT(*) AS c FROM test_cases`)?.c ?? 0,
    confirmed: get<{ c: number }>(`SELECT COUNT(*) AS c FROM test_cases WHERE status IN ('confirmed','published')`)?.c ?? 0,
    knowledgeBases: get<{ c: number }>(`SELECT COUNT(*) AS c FROM knowledge_bases`)?.c ?? 0,
    knowledgeBasesLinked:
      get<{ c: number }>(
        `SELECT COUNT(*) AS c FROM knowledge_bases WHERE project_id IS NOT NULL AND project_id <> ''`,
      )?.c ?? 0,
    knowledgeBasesGlobal: get<{ c: number }>(`SELECT COUNT(*) AS c FROM knowledge_bases WHERE is_global = 1`)?.c ?? 0,
  };
}

// ---------------- 模型管理 / 应用设置 ----------------

export interface ModelRow {
  id: string;
  name: string;
  model: string;
  base_url: string | null;
  api_key: string | null;
  created_at: string;
  updated_at: string;
}

export interface ModelInput {
  name: string;
  model: string;
  baseUrl?: string;
  apiKey?: string;
}

export function getSetting(key: string): string | null {
  return get<{ value: string | null }>(`SELECT value FROM app_settings WHERE key = ?`, [key])?.value ?? null;
}

export function setSetting(key: string, value: string): void {
  run(
    `INSERT INTO app_settings (key, value, updated_at) VALUES (?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
    [key, value, nowIso()],
  );
}

// ---------- 界面文案（app_settings） ----------

export const KB_OVERVIEW_DESC_KEY = "kb_overview_desc";
export const KB_OVERVIEW_DESC_DEFAULT = "暂无描述";

/** 知识库概览描述文案：知识库自身未填写描述时展示，可在系统设置中配置。 */
export function getKbOverviewDesc(): string {
  return getSetting(KB_OVERVIEW_DESC_KEY)?.trim() || KB_OVERVIEW_DESC_DEFAULT;
}

export const KB_CHAT_SUGGESTIONS_KEY = "kb_chat_suggestions";
export const KB_CHAT_SUGGESTIONS_DEFAULT = [
  "这个知识库包含哪些内容？",
  "有哪些历史缺陷和根因？",
  "总结这个知识库的测试重点",
];

/** 对话预置提示词：展示在输入框下方，设置中按行配置（最多 10 条），留空恢复默认。 */
export function getKbChatSuggestions(): string[] {
  const raw = getSetting(KB_CHAT_SUGGESTIONS_KEY);
  if (raw === null || !raw.trim()) return KB_CHAT_SUGGESTIONS_DEFAULT;
  const list = raw.split("\n").map((line) => line.trim()).filter(Boolean).slice(0, 10);
  return list.length ? list : KB_CHAT_SUGGESTIONS_DEFAULT;
}

export const PROD_INTRO_KEY = "prod_intro";
export const PROD_INTRO_DEFAULT = `您好，我是Pi Test Tools用例智能助手。我会根据您的需求进行：

- 澄清需求并拆解功能点
- 检索知识库增强上下文
- 生成测试点与测试用例
- 自动评审并等待您确认
- 确认后落库并回流知识库`;

/** 生产页欢迎语：新对话顶部展示的固定话术（Markdown），可在系统设置「用例 Flow 设置」中配置，留空恢复默认。 */
export function getProdIntro(): string {
  return getSetting(PROD_INTRO_KEY)?.trim() || PROD_INTRO_DEFAULT;
}

export function listModels(): ModelRow[] {
  return all<ModelRow>(`SELECT id, name, model, base_url, api_key, created_at, updated_at FROM models ORDER BY created_at ASC`);
}

export function getModel(id: string): ModelRow | null {
  return get<ModelRow>(`SELECT id, name, model, base_url, api_key, created_at, updated_at FROM models WHERE id = ?`, [id]) ?? null;
}

export function createModel(input: ModelInput): string {
  const id = newId("mdl");
  const ts = nowIso();
  run(
    `INSERT INTO models (id, name, model, base_url, api_key, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)`,
    [id, input.name, input.model, input.baseUrl ?? null, input.apiKey ?? null, ts, ts],
  );
  return id;
}

/** 更新模型；apiKey 传 undefined 表示不变，传空串表示清除。 */
export function updateModel(id: string, input: ModelInput): void {
  const existing = getModel(id);
  if (!existing) throw new Error("模型不存在");
  run(
    `UPDATE models SET name = ?, model = ?, base_url = ?, api_key = ?, updated_at = ? WHERE id = ?`,
    [
      input.name,
      input.model,
      input.baseUrl ?? null,
      input.apiKey === undefined ? existing.api_key : input.apiKey || null,
      nowIso(),
      id,
    ],
  );
}

export function deleteModel(id: string): void {
  run(`DELETE FROM models WHERE id = ?`, [id]);
  if (getSetting("active_model_id") === id) {
    // 删除的是当前模型时，回退到剩余的第一个（无则清空，回退 .env 配置）
    const next = get<{ id: string }>(`SELECT id FROM models ORDER BY created_at ASC LIMIT 1`);
    setSetting("active_model_id", next?.id ?? "");
  }
}

export function setActiveModel(id: string): void {
  if (!getModel(id)) throw new Error("模型不存在");
  setSetting("active_model_id", id);
}

/** 当前激活模型；无记录或指向已删除模型时返回 null（调用方回退 .env 配置）。 */
export function getActiveModel(): ModelRow | null {
  const id = getSetting("active_model_id");
  return id ? getModel(id) : null;
}
