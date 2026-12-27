// 数据库 Schema —— 对应 PRD §4.1 核心表设计 + §5 补充表。
// 使用 Node 内置的 node:sqlite (Node >= 22.5)，避免原生依赖编译。

export const SCHEMA_SQL = `
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS projects (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  description TEXT,
  template_id TEXT,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS project_members (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  role TEXT,
  name TEXT NOT NULL,
  sort_order INTEGER DEFAULT 0,
  FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS requirements_docs (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1,
  file_name TEXT,
  file_type TEXT,
  raw_content TEXT,
  parsed_markdown TEXT,
  status TEXT DEFAULT 'uploaded',
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS test_cases (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  doc_id TEXT,
  version INTEGER DEFAULT 1,
  case_json TEXT,
  status TEXT DEFAULT 'draft',
  module TEXT,
  name TEXT,
  priority TEXT,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS knowledge_bases (
  id TEXT PRIMARY KEY,
  project_id TEXT,
  name TEXT NOT NULL,
  description TEXT,
  category TEXT DEFAULT 'local-wiki',
  path TEXT,
  source_path TEXT,
  is_global INTEGER NOT NULL DEFAULT 1,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE SET NULL
);

CREATE TABLE IF NOT EXISTS knowledge_chunks (
  id TEXT PRIMARY KEY,
  project_id TEXT,
  knowledge_base_id TEXT,
  source_type TEXT,
  source_ref TEXT,
  content TEXT,
  metadata_json TEXT,
  embedding TEXT,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP
);

-- 本地 wiki 页面：对齐 WeKnora 的页面行模型。
-- 当前版本只存 wiki_pages；历史版本存 wiki_page_revisions；目录树存 wiki_folders。
CREATE TABLE IF NOT EXISTS wiki_pages (
  id TEXT PRIMARY KEY,
  kb_id TEXT NOT NULL,
  project_id TEXT,
  path TEXT NOT NULL,
  slug TEXT NOT NULL DEFAULT '',
  title TEXT NOT NULL DEFAULT '',
  page_type TEXT NOT NULL DEFAULT 'document',
  status TEXT NOT NULL DEFAULT 'published',
  content TEXT NOT NULL DEFAULT '',
  summary TEXT NOT NULL DEFAULT '',
  aliases_json TEXT NOT NULL DEFAULT '[]',
  parent_slug TEXT NOT NULL DEFAULT '',
  folder_id TEXT NOT NULL DEFAULT '',
  category_path_json TEXT NOT NULL DEFAULT '[]',
  wiki_path TEXT NOT NULL DEFAULT '',
  depth INTEGER NOT NULL DEFAULT 0,
  sort_order INTEGER NOT NULL DEFAULT 0,
  source_refs_json TEXT NOT NULL DEFAULT '[]',
  chunk_refs_json TEXT NOT NULL DEFAULT '[]',
  in_links_json TEXT NOT NULL DEFAULT '[]',
  out_links_json TEXT NOT NULL DEFAULT '[]',
  page_metadata TEXT NOT NULL DEFAULT '{}',
  content_hash TEXT NOT NULL DEFAULT '',
  metadata_json TEXT,
  version INTEGER NOT NULL DEFAULT 1,
  last_edit_source TEXT NOT NULL DEFAULT 'pipeline',
  last_editor_id TEXT NOT NULL DEFAULT '',
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  deleted_at DATETIME,
  UNIQUE(kb_id, path)
);

-- wiki 目录树：parent_id 邻接表 + path 物化路径；页面通过 folder_id 挂载。
CREATE TABLE IF NOT EXISTS wiki_folders (
  id TEXT PRIMARY KEY,
  kb_id TEXT NOT NULL,
  project_id TEXT,
  parent_id TEXT NOT NULL DEFAULT '',
  name TEXT NOT NULL,
  path TEXT NOT NULL DEFAULT '',
  depth INTEGER NOT NULL DEFAULT 0,
  sort_order INTEGER NOT NULL DEFAULT 0,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  deleted_at DATETIME
);

-- 历史版本：当前版本在 wiki_pages，被替换的版本在这里留快照。
CREATE TABLE IF NOT EXISTS wiki_page_revisions (
  id TEXT PRIMARY KEY,
  kb_id TEXT NOT NULL,
  project_id TEXT,
  page_id TEXT NOT NULL,
  slug TEXT NOT NULL,
  version INTEGER NOT NULL,
  title TEXT NOT NULL DEFAULT '',
  page_type TEXT NOT NULL DEFAULT 'document',
  status TEXT NOT NULL DEFAULT 'published',
  content TEXT NOT NULL DEFAULT '',
  summary TEXT NOT NULL DEFAULT '',
  aliases_json TEXT NOT NULL DEFAULT '[]',
  edit_source TEXT NOT NULL DEFAULT 'pipeline',
  editor_id TEXT NOT NULL DEFAULT '',
  edited_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  UNIQUE(page_id, version)
);

-- wiki 页面之间的链接（页面图）：出链/入链用于检索扩展与回溯。
CREATE TABLE IF NOT EXISTS wiki_links (
  id TEXT PRIMARY KEY,
  kb_id TEXT NOT NULL,
  from_path TEXT NOT NULL,
  to_path TEXT NOT NULL,
  kind TEXT NOT NULL,
  anchor TEXT,
  UNIQUE(kb_id, from_path, to_path, kind)
);

-- wiki 图片：记录页面引用/独立图片，caption 由视觉模型批量生成后回写。
CREATE TABLE IF NOT EXISTS wiki_images (
  id TEXT PRIMARY KEY,
  kb_id TEXT NOT NULL,
  project_id TEXT,
  source_ref TEXT NOT NULL,
  url TEXT NOT NULL,
  original_src TEXT,
  alt TEXT,
  caption TEXT,
  caption_model TEXT,
  caption_version TEXT,
  updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  UNIQUE(kb_id, url)
);

-- 知识图谱节点/边：由 wiki 页面按页抽取，重建时整库重算。
CREATE TABLE IF NOT EXISTS kg_nodes (
  id TEXT PRIMARY KEY,
  kb_id TEXT NOT NULL,
  project_id TEXT,
  name TEXT NOT NULL,
  normalized_name TEXT NOT NULL,
  type TEXT,
  description TEXT,
  aliases_json TEXT,
  source_refs_json TEXT,
  anchor_path TEXT,
  anchor_title TEXT,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  UNIQUE(kb_id, normalized_name)
);

CREATE TABLE IF NOT EXISTS kg_edges (
  id TEXT PRIMARY KEY,
  kb_id TEXT NOT NULL,
  project_id TEXT,
  from_id TEXT NOT NULL,
  to_id TEXT NOT NULL,
  relation TEXT NOT NULL,
  evidence TEXT,
  weight REAL DEFAULT 1,
  source_ref TEXT,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  UNIQUE(kb_id, from_id, to_id, relation)
);

-- 抽取缓存：页面内容/Prompt/模型不变时复用，避免重复调用 LLM。
CREATE TABLE IF NOT EXISTS kg_extractions (
  kb_id TEXT NOT NULL,
  source_ref TEXT NOT NULL,
  content_hash TEXT NOT NULL,
  prompt_version TEXT NOT NULL,
  model TEXT,
  result_json TEXT NOT NULL,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (kb_id, source_ref)
);

CREATE VIRTUAL TABLE IF NOT EXISTS knowledge_fts USING fts5(
  chunk_id UNINDEXED,
  content,
  tokenize = 'unicode61'
);

CREATE TABLE IF NOT EXISTS skill_execution_logs (
  id TEXT PRIMARY KEY,
  project_id TEXT,
  skill_name TEXT,
  input_json TEXT,
  output_json TEXT,
  duration_ms INTEGER,
  token_usage INTEGER,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS activity_logs (
  id TEXT PRIMARY KEY,
  project_id TEXT,
  action TEXT NOT NULL,
  detail TEXT,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS stage_snapshots (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  conversation_id TEXT,
  stage TEXT NOT NULL,
  content TEXT,
  data_json TEXT,
  thinking TEXT,
  thinking_seconds INTEGER,
  via TEXT,
  locked INTEGER DEFAULT 0,
  updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
);

-- 生成任务（用例生成下的任务分组）
CREATE TABLE IF NOT EXISTS tasks (
  id TEXT PRIMARY KEY,
  project_id TEXT,
  name TEXT NOT NULL,
  pinned INTEGER DEFAULT 0,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
);

-- 任务下的对话（每个对话是一轮完整生产）；status: active | terminated（用户主动终止，不再推进）
CREATE TABLE IF NOT EXISTS conversations (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL,
  title TEXT NOT NULL,
  status TEXT DEFAULT 'active',
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (task_id) REFERENCES tasks(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS chat_messages (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  conversation_id TEXT,
  role TEXT NOT NULL,
  content TEXT,
  stage TEXT,
  data_json TEXT,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP
);

-- 可选模型（OpenAI 兼容接口；api_key 留空则回退 .env 的 LLM_API_KEY）
CREATE TABLE IF NOT EXISTS models (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  model TEXT NOT NULL,
  base_url TEXT,
  api_key TEXT,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
);

-- 应用级键值设置（如当前激活模型 active_model_id）
CREATE TABLE IF NOT EXISTS app_settings (
  key TEXT PRIMARY KEY,
  value TEXT,
  updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
);

-- 任务流配置：每个工作流阶段的 LLM 模型与绑定技能（全局）
CREATE TABLE IF NOT EXISTS workflow_stage_configs (
  stage TEXT PRIMARY KEY,
  model_id TEXT,
  skills_json TEXT NOT NULL DEFAULT '[]',
  updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
);

-- 知识库问答会话元信息：置顶与重命名标题的持久化。
-- 首条消息落库时建行（INSERT OR IGNORE）；旧数据没有行时列表按消息派生标题、视为未置顶。
CREATE TABLE IF NOT EXISTS kb_conversations (
  id TEXT PRIMARY KEY,
  kb_id TEXT NOT NULL,
  title TEXT,
  pinned INTEGER NOT NULL DEFAULT 0,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
);

-- 知识库级同义词表（借鉴 Knowly 全局词表）：主词 + 别名构成同义组，查询侧扩展召回，不需要重建索引。
CREATE TABLE IF NOT EXISTS kb_lexicon (
  id TEXT PRIMARY KEY,
  kb_id TEXT NOT NULL,
  term TEXT NOT NULL,
  aliases_json TEXT NOT NULL DEFAULT '[]',
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  UNIQUE(kb_id, term)
);
CREATE INDEX IF NOT EXISTS idx_kb_lexicon_kb ON kb_lexicon(kb_id, term);

-- 知识库问答（ai-knowledge-base 技能）的对话消息：按会话持久化，刷新后可恢复。
CREATE TABLE IF NOT EXISTS kb_chat_messages (
  id TEXT PRIMARY KEY,
  kb_id TEXT NOT NULL,
  conversation_id TEXT NOT NULL,
  role TEXT NOT NULL,
  content TEXT,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP
);

-- 知识库写入提案：kb_propose_write 只生成提案，用户确认后才落盘。
CREATE TABLE IF NOT EXISTS kb_write_proposals (
  id TEXT PRIMARY KEY,
  kb_id TEXT NOT NULL,
  conversation_id TEXT NOT NULL,
  path TEXT NOT NULL,
  mode TEXT NOT NULL,
  base_hash TEXT NOT NULL DEFAULT '',
  base_content TEXT,
  content TEXT NOT NULL,
  reason TEXT,
  status TEXT NOT NULL DEFAULT 'pending',
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  applied_at DATETIME
);

`;

/** 索引：需在补列迁移之后创建（旧库新增列前不能建索引）。 */
export const INDEXES_SQL = `
CREATE INDEX IF NOT EXISTS idx_test_cases_project ON test_cases(project_id);
CREATE INDEX IF NOT EXISTS idx_activity_logs_created ON activity_logs(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_chunks_kb ON knowledge_chunks(knowledge_base_id);
CREATE INDEX IF NOT EXISTS idx_chunks_kb_source ON knowledge_chunks(knowledge_base_id, source_ref);
CREATE INDEX IF NOT EXISTS idx_wiki_pages_kb ON wiki_pages(kb_id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_wiki_pages_kb_slug ON wiki_pages(kb_id, slug) WHERE deleted_at IS NULL AND slug <> '';
CREATE INDEX IF NOT EXISTS idx_wiki_pages_type ON wiki_pages(kb_id, page_type);
CREATE INDEX IF NOT EXISTS idx_wiki_pages_status ON wiki_pages(kb_id, status);
CREATE INDEX IF NOT EXISTS idx_wiki_pages_folder ON wiki_pages(kb_id, folder_id);
CREATE INDEX IF NOT EXISTS idx_wiki_pages_wiki_path ON wiki_pages(kb_id, wiki_path);
CREATE INDEX IF NOT EXISTS idx_wiki_pages_deleted ON wiki_pages(kb_id, deleted_at);
CREATE INDEX IF NOT EXISTS idx_wiki_folders_parent ON wiki_folders(kb_id, parent_id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_wiki_folders_name ON wiki_folders(kb_id, parent_id, name) WHERE deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_wiki_revisions_page ON wiki_page_revisions(page_id, version DESC);
CREATE INDEX IF NOT EXISTS idx_wiki_revisions_kb ON wiki_page_revisions(kb_id, slug);
CREATE INDEX IF NOT EXISTS idx_wiki_links_from ON wiki_links(kb_id, from_path);
CREATE INDEX IF NOT EXISTS idx_wiki_links_to ON wiki_links(kb_id, to_path);
CREATE INDEX IF NOT EXISTS idx_wiki_images_kb ON wiki_images(kb_id);
CREATE INDEX IF NOT EXISTS idx_kg_nodes_kb_name ON kg_nodes(kb_id, normalized_name);
CREATE INDEX IF NOT EXISTS idx_kg_edges_kb_from ON kg_edges(kb_id, from_id);
CREATE INDEX IF NOT EXISTS idx_kg_edges_kb_to ON kg_edges(kb_id, to_id);
CREATE INDEX IF NOT EXISTS idx_kg_extractions_kb ON kg_extractions(kb_id);
CREATE INDEX IF NOT EXISTS idx_snapshots_project_stage ON stage_snapshots(project_id, stage);
CREATE INDEX IF NOT EXISTS idx_snapshots_conversation ON stage_snapshots(conversation_id, stage);
CREATE INDEX IF NOT EXISTS idx_messages_conversation ON chat_messages(conversation_id);
CREATE INDEX IF NOT EXISTS idx_conversations_task ON conversations(task_id);
CREATE INDEX IF NOT EXISTS idx_kb_chat_messages_conv ON kb_chat_messages(conversation_id, created_at);
CREATE INDEX IF NOT EXISTS idx_kb_chat_messages_kb ON kb_chat_messages(kb_id, created_at);
CREATE INDEX IF NOT EXISTS idx_kb_conversations_pinned ON kb_conversations(pinned, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_kb_write_proposals_conv ON kb_write_proposals(conversation_id, status);
CREATE INDEX IF NOT EXISTS idx_kb_write_proposals_kb ON kb_write_proposals(kb_id, status);
`;

/** sqlite-vec 虚拟表（向量索引）。仅在扩展加载成功后创建。 */
export function vecSchemaSql(dim: number): string {
  return `CREATE VIRTUAL TABLE IF NOT EXISTS knowledge_vectors USING vec0(
  chunk_id TEXT PRIMARY KEY,
  embedding FLOAT[${dim}]
);`;
}

/** 轻量迁移：为已存在的旧库补齐新增列（SQLite 不支持 ADD COLUMN IF NOT EXISTS）。 */
export function migrationsSql(hasColumn: (table: string, column: string) => boolean): string[] {
  const stmts: string[] = [];
  if (!hasColumn("stage_snapshots", "conversation_id")) {
    stmts.push("ALTER TABLE stage_snapshots ADD COLUMN conversation_id TEXT");
  }
  if (!hasColumn("stage_snapshots", "thinking")) {
    stmts.push("ALTER TABLE stage_snapshots ADD COLUMN thinking TEXT");
  }
  if (!hasColumn("stage_snapshots", "thinking_seconds")) {
    stmts.push("ALTER TABLE stage_snapshots ADD COLUMN thinking_seconds INTEGER");
  }
  if (!hasColumn("chat_messages", "conversation_id")) {
    stmts.push("ALTER TABLE chat_messages ADD COLUMN conversation_id TEXT");
  }
  if (!hasColumn("chat_messages", "data_json")) {
    stmts.push("ALTER TABLE chat_messages ADD COLUMN data_json TEXT");
  }
  if (!hasColumn("tasks", "pinned")) {
    stmts.push("ALTER TABLE tasks ADD COLUMN pinned INTEGER DEFAULT 0");
  }
  if (!hasColumn("conversations", "status")) {
    stmts.push("ALTER TABLE conversations ADD COLUMN status TEXT DEFAULT 'active'");
  }
  // 知识库来源目录：选择本地目录后内容是复制进项目存储区的，原目录仅用于「再次选择时去重」。
  if (!hasColumn("knowledge_bases", "source_path")) {
    stmts.push("ALTER TABLE knowledge_bases ADD COLUMN source_path TEXT");
  }
  // 知识库问答的脚注引用映射（[K编号] → 原文与位置）：随助手消息持久化，刷新 / 恢复会话后仍可核对原文。
  if (!hasColumn("kb_chat_messages", "meta_json")) {
    stmts.push("ALTER TABLE kb_chat_messages ADD COLUMN meta_json TEXT");
  }
  // 图谱节点 → 正文锚点定位（Knowly passage graph 对齐）：实体所在来源页与小节标题。
  if (!hasColumn("kg_nodes", "anchor_path")) {
    stmts.push("ALTER TABLE kg_nodes ADD COLUMN anchor_path TEXT");
  }
  if (!hasColumn("kg_nodes", "anchor_title")) {
    stmts.push("ALTER TABLE kg_nodes ADD COLUMN anchor_title TEXT");
  }
  // 全局模式：与「关联项目」解耦的独立开关。历史数据按原口径回填（未关联项目即全局）。
  if (!hasColumn("knowledge_bases", "is_global")) {
    stmts.push("ALTER TABLE knowledge_bases ADD COLUMN is_global INTEGER NOT NULL DEFAULT 1");
    stmts.push(
      "UPDATE knowledge_bases SET is_global = CASE WHEN project_id IS NULL OR project_id = '' THEN 1 ELSE 0 END",
    );
  }

  // WeKnora 风格 wiki 页面字段：旧库只补列，内容/slug/目录由 ensureWikiBackfill 回填。
  const wikiPageColumns: Array<[string, string]> = [
    ["slug", "TEXT NOT NULL DEFAULT ''"],
    ["page_type", "TEXT NOT NULL DEFAULT 'document'"],
    ["status", "TEXT NOT NULL DEFAULT 'published'"],
    ["content", "TEXT NOT NULL DEFAULT ''"],
    ["summary", "TEXT NOT NULL DEFAULT ''"],
    ["aliases_json", "TEXT NOT NULL DEFAULT '[]'"],
    ["parent_slug", "TEXT NOT NULL DEFAULT ''"],
    ["folder_id", "TEXT NOT NULL DEFAULT ''"],
    ["category_path_json", "TEXT NOT NULL DEFAULT '[]'"],
    ["wiki_path", "TEXT NOT NULL DEFAULT ''"],
    ["depth", "INTEGER NOT NULL DEFAULT 0"],
    ["sort_order", "INTEGER NOT NULL DEFAULT 0"],
    ["source_refs_json", "TEXT NOT NULL DEFAULT '[]'"],
    ["chunk_refs_json", "TEXT NOT NULL DEFAULT '[]'"],
    ["in_links_json", "TEXT NOT NULL DEFAULT '[]'"],
    ["out_links_json", "TEXT NOT NULL DEFAULT '[]'"],
    ["page_metadata", "TEXT NOT NULL DEFAULT '{}'"],
    ["version", "INTEGER NOT NULL DEFAULT 1"],
    ["last_edit_source", "TEXT NOT NULL DEFAULT 'pipeline'"],
    ["last_editor_id", "TEXT NOT NULL DEFAULT ''"],
    ["created_at", "DATETIME"],
    ["deleted_at", "DATETIME"],
  ];
  for (const [column, definition] of wikiPageColumns) {
    if (!hasColumn("wiki_pages", column)) {
      stmts.push(`ALTER TABLE wiki_pages ADD COLUMN ${column} ${definition}`);
    }
  }
  stmts.push(
    "UPDATE wiki_pages SET created_at = COALESCE(created_at, updated_at) WHERE created_at IS NULL",
    "UPDATE wiki_pages SET title = COALESCE(title, '') WHERE title IS NULL",
  );
  return stmts;
}
