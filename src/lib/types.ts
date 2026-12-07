// 领域模型定义 —— 与 PRD §9.2 / §9.3 保持一致的 Schema。

export type Priority = "P0" | "P1" | "P2" | "P3";

export type CaseStatus = "draft" | "reviewing" | "confirmed" | "published";

/** 工作流阶段标识 (PRD §5.4) */
export type WorkflowStage =
  | "prd-analysis" // 需求解析
  | "prd-clarify" // 需求澄清
  | "prd-disassemble" // 需求分析/拆解
  | "prd-to-rag-enhance" // 知识库检索
  | "generate-testpoint" // 生成测试点
  | "generate-testcase" // 生成测试用例
  | "testcase-review" // 用例评审
  | "confirm"; // 人工确认

// 对话工作流中展示的阶段顺序。
// 需求解析（prd-analysis）作为内部前置步骤不在对话工作流中展示，由需求澄清阶段触发。
export const WORKFLOW_ORDER: WorkflowStage[] = [
  "prd-clarify",
  "prd-disassemble",
  "prd-to-rag-enhance",
  "generate-testpoint",
  "generate-testcase",
  "testcase-review",
  "confirm",
];

export const STAGE_LABELS: Record<WorkflowStage, string> = {
  "prd-analysis": "需求解析",
  "prd-clarify": "需求澄清",
  "prd-disassemble": "需求分析",
  "prd-to-rag-enhance": "知识库检索",
  "generate-testpoint": "生成测试点",
  "generate-testcase": "生成测试用例",
  "testcase-review": "用例评审",
  confirm: "完成",
};

/** 不产生文档产出的阶段：仅在对话中展示（需求澄清只是提问），右侧文稿面板不展示其内容。 */
export const NON_DOCUMENT_STAGES: ReadonlySet<WorkflowStage> = new Set<WorkflowStage>(["prd-clarify"]);

/** 展示「深度思考」的阶段：除需求澄清外，从需求分析到用例评审（即走 /api/chat 流式的阶段）。 */
export const THINKING_STAGES: ReadonlySet<WorkflowStage> = new Set<WorkflowStage>([
  "prd-clarify",
  "prd-disassemble",
  "prd-to-rag-enhance",
  "generate-testpoint",
  "generate-testcase",
  "testcase-review",
]);

export function stageHasDocument(stage: WorkflowStage): boolean {
  return !NON_DOCUMENT_STAGES.has(stage);
}

/** 文稿面板只提供「文稿」视图的阶段：其结构化数据不对外呈现，隐藏「结构化」切换。 */
export const DOC_ONLY_STAGES: ReadonlySet<WorkflowStage> = new Set<WorkflowStage>([
  "prd-disassemble",
  "prd-to-rag-enhance",
]);

/** 文稿面板是否需要展示「文稿 / 结构化」切换：仅文稿阶段返回 false。 */
export function stageSupportsDataView(stage: WorkflowStage | null): boolean {
  return !stage || !DOC_ONLY_STAGES.has(stage);
}

/** 允许跳过的阶段：跳过后直接标记为已完成（锁定），不调用模型。 */
export const SKIPPABLE_STAGES: ReadonlySet<WorkflowStage> = new Set<WorkflowStage>(["testcase-review"]);

/** 被跳过阶段的快照数据标记。 */
export interface SkippedStageData {
  skipped: true;
}

export function isSkippedStageData(data: unknown): data is SkippedStageData {
  return typeof data === "object" && data !== null && (data as { skipped?: unknown }).skipped === true;
}

/**
 * 待澄清项（T-xx）：需求或知识库都没给依据时，不编造也不丢弃，登记成待澄清项。
 * 对齐 skills-V3.2 的「Q1..Q5 → T-xx 占位 → 待澄清清单 → 评审签字」链路。
 */
export interface ClarificationItem {
  /** T-01 起连续编号。 */
  id: string;
  /** 需要产品/业务方回答的具体问题。 */
  question: string;
  /** 为什么必须澄清（缺这条会导致什么无法判定）。 */
  reason?: string;
  /** 关联的测试点 / 用例 ID。 */
  related_ids?: string[];
  /** blocking：直接导致某测试点无法成例；normal：可先按假设推进。 */
  severity?: "blocking" | "normal";
}

/** 用例落库状态（记录在 generate-testcase 快照的 data.persisted 中，刷新后可恢复）。 */
export interface CasePersistState {
  mode: "draft" | "confirmed";
  count: number;
  at: string;
}

/** generate-testcase 快照的数据结构（含落库相关附加字段）。 */
/** 用例阶段的覆盖统计（可选增量，旧快照缺失时按无值渲染）。 */
export interface TestCaseCoverage {
  total_test_points: number;
  covered_test_points: number;
  uncovered_test_point_ids: string[];
  distribution?: { positive: number; negative: number; boundary: number; other: number };
}

export interface TestCaseStageData {
  test_cases?: TestCase[];
  coverage_summary?: TestCaseCoverage;
  /** 本次生成中无法确定、需业务方澄清的问题（T-xx）。 */
  pending_clarifications?: ClarificationItem[];
  /** 落库时分配的项目内唯一 ID 映射：原始 id → 落库 id。 */
  persistedIds?: Record<string, string>;
  persisted?: CasePersistState;
}

/** 结构化需求 (PRD §5.4.1) */
export interface ParsedRequirement {
  id: string;
  module: string;
  feature: string;
  description: string;
  business_rules: string[];
  constraints: string[];
  priority: Priority;
  related_ids: string[];
  confidence: Record<string, number>;
}

/** 功能点 (PRD §5.4.3) */
export interface Feature {
  id: string;
  module: string;
  name: string;
  description: string;
  inputs: string[];
  outputs: string[];
  business_rules: string[];
  exceptions: string[];
  dependencies: string[];
  source_requirement_ids: string[];
}

/** 澄清问题 (PRD §5.4.2) */
export interface ClarifyQuestion {
  field: string;
  question: string;
  priority: "high" | "medium" | "low";
  /** 用户在澄清表单中填写的回答；确认后写入快照并传递给后续阶段。 */
  answer?: string;
}

/** 需求澄清阶段的快照数据 */
export interface ClarifyStageData {
  questions?: ClarifyQuestion[];
  /** 用户填写的补充说明（整体性的补充，不对应某个具体问题）。 */
  additional?: string;
  /** 需求理解：对用户输入的整体理解摘要（测试视角），展示在澄清卡片顶部。 */
  understanding?: string;
  /**
   * 推断假设：理解中属于「原文未写明、按行业惯例补全」的部分。
   * 与 understanding 分开展示，下游拆解/用例设计必须按待确认处理，避免假设被当成需求事实。
   * 旧快照无此字段时按「无推断」处理。
   */
  assumptions?: string[];
  /** 输入是否与用例生成相关；false 时不给澄清问题，仅展示 notice 提示，等待用户补充后重跑。 */
  relevant?: boolean;
  /** 相关性判定的置信度（0-1）。低于阈值时界面提示用户复查输入；旧快照缺失时按有把握处理。 */
  relevant_confidence?: number;
  /** 输入与用例生成无关时的提示文案（引导用户补充真实需求）。 */
  notice?: string;
}

/**
 * 用户对上一轮「需求理解」的纠偏标记：纠偏内容以 user 消息追加（对话流可追溯），
 * 重跑澄清时由 stage-runner 置顶注入，优先级高于需求原文与历史理解。
 */
export const CLARIFY_CORRECTION_MARK = "【需求理解纠偏】";

/** 测试点 (PRD §9.2) */
export interface TestPoint {
  id: string;
  module: string;
  feature_point: string;
  /** 短标题（≤24 字，概括验证点）：XMind 节点主文案；旧数据缺失时由描述派生。 */
  title?: string;
  dimension: string;
  method: string;
  description: string;
  source_requirement_ids: string[];
  priority: Priority;
}

/** 测试用例 (PRD §9.3) */
export interface TestCaseStep {
  step: number;
  action: string;
  expected: string;
}

export interface TestCase {
  id: string;
  name: string;
  module: string;
  linked_test_point_ids: string[];
  priority: Priority;
  preconditions: string[];
  steps: TestCaseStep[];
  test_data: Record<string, unknown>;
  postconditions: string[];
  status: CaseStatus;
  version: number;
  /**
   * 该用例依据的知识库来源（原样引用 RetrievedKnowledge.source，如 `history_case#PRD_002_121`）。
   * 可选字段：旧快照与手工创建的用例没有此项。质量门禁会校验引用的来源确实来自本次检索集合，
   * 用来区分「真的用了知识」与「模型编了个出处」。
   */
  source_knowledge?: string[];
}

/** 知识库检索命中的图片（来源为 wiki 页面引用的图片或独立图片文件）。 */
export interface RetrievedImage {
  /** 可访问 URL：站内 /api/files/... 或外部 http(s) 地址。 */
  url: string;
  alt?: string;
  /** 原始相对路径（用于回溯图片来自哪个 wiki 文件）。 */
  source?: string;
}

/** 知识库增强检索结果 (PRD §5.4.4) */
export interface RetrievedKnowledge {
  source: string;
  relevance: number;
  content: string;
  /** 该知识与哪些功能点相关（按功能点检索时填充，供编排层与模型判断归属）。 */
  related_feature_ids?: string[];
  /** 来源知识库（名称 · 路径），便于回溯「这条结论出自哪个知识库」。 */
  knowledge_base?: string;
  /** 来源 wiki 页面（相对路径），用于页面链接扩展与引用展示。 */
  page?: string;
  /** 命中内容所属标题路径，如 ["2 登录", "2.1 验证码"]。 */
  heading_path?: string[];
  /** 该分块关联的图片；检索命中时可直接在产出/UI 中展示。 */
  images?: RetrievedImage[];
  /** 首张图片 URL（等价 images[0].url，便于模型/前端快速使用）。 */
  image_url?: string;
  /** 分块类型：wiki / image_caption / image / history_case / kb_import。 */
  kind?: string;
  /** 图谱扩展路径（后续实体图谱阶段使用）。 */
  graph_path?: string;
}

/** 用例评审 (PRD §5.4.7) */
export interface ReviewIssue {
  type: string;
  severity: "high" | "medium" | "low";
  description: string;
  suggestion: string;
}

export interface CaseReview {
  case_id: string;
  case_name: string;
  issues: ReviewIssue[];
}

export interface ReviewSummary {
  total_cases: number;
  passed: number;
  need_fix: number;
}

/** 用例评审的覆盖统计（可选增量，旧快照缺失时按无值渲染）。 */
export interface ReviewCoverage {
  test_point_coverage?: { total: number; covered: number; uncovered_ids: string[]; rate: number };
  requirement_coverage?: { total: number; covered: number; uncovered_ids: string[]; rate: number };
  distribution?: Record<string, { count: number; rate: number; target: number; ok: boolean }>;
  cases_vs_target?: { cases: number; target_min: number; target_ideal: number; ok: boolean };
  conclusion?: string;
}

export interface ReviewReport {
  review_results: CaseReview[];
  summary: ReviewSummary;
  coverage_summary?: ReviewCoverage;
  /** 评审汇总的待澄清项（合并测试点/用例阶段声明的条目）。 */
  pending_clarifications?: ClarificationItem[];
  /** 自动修复记录（每轮修了什么、修完还剩多少问题）。 */
  repair_log?: Array<{
    round: number;
    findingsBefore: { blocker: number; major: number; minor: number };
    addressed: string[];
    outcome: "applied" | "failed" | "unchanged";
    durationMs: number;
    findingsAfter?: { blocker: number; major: number };
  }>;
  /** 程序化质量门禁结果：落库前的硬闸门依据（数字以它为准，不采信模型估算）。 */
  quality_gate?: import("./quality-gate").GateResult;
}

/** 项目负责人条目 (支持多角色, PRD §5.2) */
export interface ProjectMember {
  role: string;
  name: string;
}

export interface Project {
  id: string;
  name: string;
  description: string | null;
  template_id: string | null;
  members: ProjectMember[];
  doc_name: string | null;
  /** 关联的知识库名称列表（knowledge_bases.project_id 反查） */
  kb_names: string[];
  case_count: number;
  created_at: string;
  updated_at: string;
}

export type KnowledgeCategory = "local-wiki" | "online";

export interface KnowledgeBase {
  id: string;
  project_id: string | null;
  project_name: string | null;
  name: string;
  description: string | null;
  category: KnowledgeCategory;
  /** 绑定目录：项目内相对路径（如 data/wiki/<目录名>）优先，历史数据可能是绝对路径。 */
  path: string;
  /** 内容来源目录（选择本地目录时的原始路径）；空表示由系统创建或历史数据。 */
  source_path?: string | null;
  /** 全局模式：开启后所有项目生成用例时均可检索；与关联项目解耦。 */
  is_global: boolean;
  chunk_count: number;
  created_at: string;
  updated_at: string;
}

/** 知识库详情页：分块列表行。 */
export interface KnowledgeChunkRow {
  id: string;
  source_type: string | null;
  source_ref: string | null;
  content: string;
  metadata_json: string | null;
  created_at: string;
}

/** 知识库详情页：wiki 页面列表行（对齐 WeKnora 页面模型）。 */
export interface WikiPageListItem {
  path: string;
  slug: string;
  title: string;
  summary: string;
  page_type: string;
  status: string;
  version: number;
  tags: string[];
  aliases: string[];
  updated_at: string;
}

/** 知识库详情页：页面历史版本。 */
export interface WikiPageRevisionItem {
  id: string;
  page_id: string;
  slug: string;
  version: number;
  title: string;
  page_type: string;
  status: string;
  summary: string;
  aliases_json: string;
  edit_source: string;
  editor_id: string;
  edited_at: string;
  created_at: string;
}

/** 知识库详情页：页面详情（当前版本 + 出入链标题）。 */
export interface WikiPageDetailItem extends WikiPageListItem {
  id: string;
  content: string;
  aliases: string[];
  in_links: string[];
  out_links: string[];
  in_link_titles: Record<string, string>;
  out_link_titles: Record<string, string>;
  /** 正文中解析不到目标的悬空链接（可一键补建页面）。 */
  dangling_links: string[];
  created_at: string;
  /** 原始 frontmatter（key-value），用于 Obsidian 风格属性面板展示。 */
  frontmatter: Record<string, string>;
}

/** 知识库详情页：图片列表行。 */
export interface WikiImageListItem {
  id: string;
  url: string;
  source_ref: string;
  alt: string | null;
  caption: string | null;
  updated_at: string;
}

/** 知识库详情页顶部的统计与分布。 */
export interface KnowledgeBaseDetailStats {
  chunks: number;
  pages: number;
  links: number;
  images: number;
  captionedImages: number;
  nodes: number;
  edges: number;
  extractedSources: number;
  totalSources: number;
  byType: Array<{ type: string; count: number }>;
}

export interface ActivityLog {
  id: string;
  project_id: string | null;
  action: string;
  detail: string;
  created_at: string;
}

export interface SkillExecutionLog {
  id: string;
  project_id: string | null;
  skill_name: string;
  input_json: string;
  output_json: string;
  duration_ms: number;
  token_usage: number;
  created_at: string;
}

/** 生产会话状态：各阶段产出的可编辑快照 */
export interface StageSnapshot {
  stage: WorkflowStage;
  content: string; // Markdown 文本
  data: unknown; // 结构化数据
  /** 深度思考内容（思路大纲或模型推理全文 Markdown），随快照持久化供回看展开。 */
  thinking?: string | null;
  /** 思考用时（秒），随快照持久化供收起态展示。 */
  thinkingSeconds?: number | null;
  /** 实际执行通道（pi:<model> / llm:<model> / local）：local 表示已回退本地规则引擎。 */
  via?: string | null;
  locked: boolean;
  updated_at: string;
}

export interface ChatMessage {
  id: string;
  role: "user" | "assistant" | "system";
  content: string;
  stage?: WorkflowStage;
  /** 附加结构化数据（data_json）：如需求拦截归档消息携带的完整 ClarifyStageData，供对话流还原原始卡片样式。 */
  data?: Record<string, unknown> | null;
  created_at: string;
}

/** 分页结果包装 */
export interface Page<T> {
  items: T[];
  total: number;
  page: number;
  pageSize: number;
  totalPages: number;
}

/** 用例列表行（含所属项目信息） */
export interface TestCaseRow extends TestCase {
  project_id: string;
  project_name: string;
  updated_at: string;
  /** 展示用 ID：项目ID_用例序号（如 PRD_001_001）；无关联项目时回退为原 id。 */
  display_id: string;
}

/** 列表排序方向 */
export type SortDir = "asc" | "desc";
