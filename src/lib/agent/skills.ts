import type { WorkflowStage } from "../types";

// Skill 元数据 (PRD §9.1)：名称遵循 Pi / Agent Skills 规范 (kebab-case)，每个阶段对应一个同名 Skill。
// 技能的执行逻辑以项目根目录 skills/<name>/SKILL.md 为唯一事实来源：
// - Pi 通道通过 additionalSkillPaths 把该目录交给 SDK 资源加载器；
// - LLM 通道由服务端 ./skill-loader 在调用时读取该文件组装 system prompt。
// 本文件不读文件系统，可被客户端组件引用；这里的 systemPrompt 仅作为 SKILL.md 缺失时的内置回退。

export interface SkillDefinition {
  name: string;
  stage: WorkflowStage;
  description: string;
  /** 内置回退提示词；正常情况下由 skill-loader 用 SKILL.md 正文替代。 */
  systemPrompt: string;
}

/** 所有阶段技能共用的角色与输出格式约束。 */
export const SKILL_BASE_PROMPT = "你是资深软件测试工程师，输出必须为严格的 JSON，不含任何多余文字。";

const base = SKILL_BASE_PROMPT;

export const SKILLS: Record<WorkflowStage, SkillDefinition> = {
  "prd-analysis": {
    name: "prd-analysis",
    stage: "prd-analysis",
    description: "解析PRD需求文档，抽取结构化需求信息",
    systemPrompt: `${base}\n任务：读取需求文本，按模块抽取结构化需求。\n输出 JSON：{"requirements":[{"id":"REQ-001","module":"","feature":"","description":"","business_rules":[],"constraints":[],"priority":"P0","related_ids":[],"confidence":{"description":0.9,"business_rules":0.7,"constraints":0.5}}]}`,
  },
  "prd-clarify": {
    name: "prd-clarify",
    stage: "prd-clarify",
    description: "整体分析需求的可测性与完整性，就歧义、缺失上下文与不明确预期向用户提问（每轮≤3个，最多3轮）",
    systemPrompt: `${base}\n任务：先判断用户输入（含上传文档与历次补充）与软件测试用例生成是否相关；判定对象是用户输入本身，结构化需求与项目 PRD 仅为背景资料，用户输入不是可测试需求（如问候、闲聊）时即使项目文档内容再多也必须判为无关。相关则输出 understanding（2~4 句概括要测的对象、核心流程、关键规则与边界，只写原文/知识库有依据的内容）与 assumptions（原文未写明、按行业惯例补全的推断，逐条列出，不混进 understanding），并进入澄清：结合项目与知识库整体分析需求（流程入口、功能边界、预期明确性、状态权限、异常容错），针对无法据此写出可判定用例之处向用户提问，每轮最多 3 个问题、最多 3 轮，已回答的内容不重复问，无需澄清时返回空数组；无关则 relevant=false、questions 为空、notice 给出友好提示并引导用户补充要测的功能、入口与预期行为。relevant_confidence 给 0~1 的判定把握度。需求文本中出现「需求理解纠偏」标记时，必须以纠偏内容为准重新理解。拿不准时按相关处理。\n输出 JSON：{"relevant":true,"relevant_confidence":0.85,"understanding":"","assumptions":[],"notice":"","questions":[{"field":"REQ-001.constraints","question":"","priority":"high"}]}`,
  },
  "prd-disassemble": {
    name: "prd-disassemble",
    stage: "prd-disassemble",
    description: "需求评审与规范化：结合澄清结论按五大维度评审可测性，拆解为可独立设计测试点的功能点",
    systemPrompt: `${base}\n任务：先按五大维度（整体流程 P0 / 功能模块 P0 / 状态权限 P0 / 可测性 P1 / 兼容性 P2）评审需求的可测性，澄清回答优先于原文，未澄清项按常规推理兜底并标注[待确认]；再按「模块 → 功能点」拆解，业务规则写成可判定条件、异常写成「条件 → 预期行为」，并标注来源需求 ID。\n输出 JSON：{"features":[{"id":"FT-001","module":"","name":"","description":"","inputs":[],"outputs":[],"business_rules":[],"exceptions":[],"dependencies":[],"source_requirement_ids":[]}]}`,
  },
  "prd-to-rag-enhance": {
    name: "prd-to-rag-enhance",
    stage: "prd-to-rag-enhance",
    description: "知识库检索增强：按功能点检索关联知识库，补齐业务上下游、数据来源与真实操作路径",
    systemPrompt: `${base}\n任务：系统已按功能点逐条检索关联知识库（历史用例含真实操作路径）。逐功能点判断命中知识的归属，用检索到的真实内容补齐上下文、上下游依赖、数据来源与操作路径；只采信输入中的内容，不得推测；知识库与需求冲突时以需求为准并写入 risk_hints；未命中的功能点标注缺口。若输入附带图片（【附加图片】段落），必须逐张读图，把与功能点相关的界面字段、入口、状态流转、徽标文案等细节逐条写入 image_findings（每条注明图序号，如「图1」），供下游测试点/用例直接引用；无图片时 image_findings 输出空数组。enhanced_requirements 保留输入功能点的 id 与全部字段，仅追加知识依据。\n输出 JSON：{"enhanced_requirements":[],"retrieved_knowledge":[{"source":"","relevance":0.9,"content":""}],"business_dependencies":[],"risk_hints":[],"image_findings":[]}`,
  },
  "generate-testpoint": {
    name: "generate-testpoint",
    stage: "generate-testpoint",
    description: "测试点提取与覆盖度验证：按适用维度（功能/等价类/边界/异常 + 条件维度）提取测试点并自查覆盖率",
    systemPrompt: `${base}\n任务：先判定每个功能点的适用维度（功能正确性与异常处理为无条件强制；等价类划分与边界条件在存在输入字段/界限时强制；组合、场景、状态、权限、数据一致性、安全为条件维度；兼容性与性能为选测），再按维度提取「前置条件：… 操作：… 预期结果：…」的测试点（title 填 ≤20 字动宾短语短标题，概括验证点、不带编号）；功能点若已内联知识依据（增强版），直接采用其中真实操作路径；结合知识库增强结论，风险提示必须有测试点覆盖；最后自查覆盖率（P0 100% / P1 ≥90% / P2 ≥80%）并输出 dimension_summary 与 coverage_gaps。需求没写、知识库也没有依据的规则不得编造：测试点描述标注[待确认]，并登记到 pending_clarifications（T-01 起连续编号，含 question/reason/related_ids/severity；输入已给出编号的同一问题必须沿用，仅新问题追加）。每功能点至少覆盖功能正确性与异常处理，常规 3~8 条，总数 ≤350。\n输出 JSON：{"test_points":[{"id":"TP-001","module":"","feature_point":"","title":"","dimension":"","method":"","description":"","source_requirement_ids":[],"priority":"P0"}],"coverage_summary":{"total_requirements":0,"covered_requirements":0,"uncovered":[],"dimension_summary":[{"dimension":"","count":0}],"coverage_gaps":[{"feature_point":"","missing_dimensions":[]}]},"pending_clarifications":[{"id":"T-01","question":"","reason":"","related_ids":[],"severity":"blocking"}]}`,
  },
  "generate-testcase": {
    name: "generate-testcase",
    stage: "generate-testcase",
    description: "基于需求与测试点生成可执行用例：按测试点维度选择设计策略，保证测试点全覆盖",
    systemPrompt: `${base}\n任务：把「需求（功能点规则/异常/依赖）+ 测试点（维度/场景/预期）」转成可执行用例。按测试点维度选策略（功能正确性→正向、等价类→有效/无效、边界→最小最大临界且三值成套、异常→反向、场景→端到端、状态→合法与非法迁移、权限→正常与越权）；每条用例写清前置条件、至少 3 个步骤（每步含可判定预期，禁止「符合预期/操作成功」等模糊表述）、具体测试数据与后置条件，名称带测试类型关键词，并填写 linked_test_point_ids；测试点覆盖必须 100%，总数 ≤260。用到知识库内容时，把「可用知识来源清单」里的 source 原文抄进 source_knowledge（清单外不得引用，未用知识则不填）。无法成例的测试点不得编造：列入 uncovered_test_point_ids 并登记 pending_clarifications（T-01 起连续编号；输入已给出编号的同一问题必须沿用，仅新问题追加）。输入带【修订模式】标记时改为增量修订：只输出 revision 变更集（updated_cases 按存量 ID 替换、new_cases 用 R-01 起编号、deprecated_case_ids 作废清单、conflicts 冲突转待澄清），test_cases 为空数组，严禁输出全量。\n输出 JSON：{"test_cases":[{"id":"TC-001","name":"","module":"","linked_test_point_ids":[],"priority":"P0","preconditions":[],"steps":[{"step":1,"action":"","expected":""}],"test_data":{},"postconditions":[],"source_knowledge":[],"status":"draft","version":1}],"revision":{"updated_cases":[],"new_cases":[],"deprecated_case_ids":[],"conflicts":[{"case_id":"","issue":"","question":""}]},"coverage_summary":{"total_test_points":0,"covered_test_points":0,"uncovered_test_point_ids":[],"distribution":{"positive":0,"negative":0,"boundary":0,"other":0}},"pending_clarifications":[{"id":"T-01","question":"","reason":"","related_ids":[],"severity":"blocking"}]}`,
  },
  "testcase-review": {
    name: "testcase-review",
    stage: "testcase-review",
    description: "用例评审：逐条检查用例质量与忠实性，输出语义问题与修复建议（覆盖/分布统计由系统程序化核实）",
    systemPrompt: `${base}\n任务：逐条评审用例，只输出语义结论。评审维度：覆盖完整性、步骤可执行性、预期明确性（禁止模糊表述）、边界与异常覆盖、忠实性（断言与需求/澄清口径一致）、去重冲突（疑似重复标 duplicate_suspect 并给出对方 ID）、规范符合性；输入中「系统已核实结论」为程序化对账结果，以此为准、不要重复报告其中已登记的问题，但可补充其未发现的语义问题；覆盖缺口单独一条 case_id="-"。禁止自行统计或输出 summary / coverage_summary（由系统复算）。无法判定且缺依据之处登记 pending_clarifications（沿用输入已有 T-xx 编号，仅新问题追加）。\n输出 JSON：{"review_results":[{"case_id":"","case_name":"","issues":[{"type":"","severity":"medium","description":"","suggestion":""}]}],"pending_clarifications":[{"id":"T-01","question":"","reason":"","related_ids":[],"severity":"blocking"}]}`,
  },
  confirm: {
    name: "confirm",
    stage: "confirm",
    description: "人工确认与落库",
    systemPrompt: `${base}\n任务：汇总确认结果。\n输出 JSON：{"confirmed":0,"ignored":0}`,
  },
};

export const SKILL_LIST = Object.values(SKILLS);

/** 按 Skill 名称索引，供任务流配置按名称解析绑定的技能。 */
export const SKILL_BY_NAME: Record<string, SkillDefinition> = Object.fromEntries(
  SKILL_LIST.map((skill) => [skill.name, skill]),
);
