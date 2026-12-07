// 阶段执行核心：Server Action（runStageAction）与 /api/chat SSE 路由共用的执行链路。
// 包含并发防护、隐藏前置（需求解析）、上下文组装、快照与日志落库。

import {
  addChatMessage,
  addActivity,
  getChatMessages,
  getConversation,
  getSnapshots,
  getWorkflowStageConfig,
  logSkillExecution,
  projectDocContent,
  upsertSnapshot,
} from "./queries";
import { buildClarifyRecap, buildStageThinking, dedupeClarifications, renderStageMarkdown, runStage, type LlmRetryInfo, type StageContext, type StageRunConfig } from "./agent/orchestrator";
import { selectRelatedCases, type CaseRevisionContext, type CaseRevisionLog } from "./case-revision";
import { buildRagQuery } from "./agent/query-builder";
import { listClarifyAnswers, listKnowledgeBasesForProject, searchKnowledge, searchKnowledgeByFeatures } from "./knowledge";
import { nowIso } from "./db";
import { isStageRunning, markStageRunning, unmarkStageRunning } from "./running-stages";
import type { ClarificationItem, ClarifyStageData, Feature, ParsedRequirement, RetrievedKnowledge, ReviewReport, TestCase, TestPoint, WorkflowStage } from "./types";
import { CLARIFY_CORRECTION_MARK } from "./types";

/** 接收知识库增强结论的阶段（检索之后的三个阶段）。 */
const RAG_CONSUMER_STAGES: WorkflowStage[] = ["generate-testpoint", "generate-testcase", "testcase-review"];

/** 注入下游阶段的原始命中条数上限：核心内容已内联进增强版功能点，原始列表只保留高相关背景。 */
const RAG_TOP_K = 8;

/**
 * 组装阶段上下文。
 * 知识检索的唯一入口是「知识库检索」阶段（按功能点逐个检索）；检索之后的阶段直接使用
 * 「增强版功能点」（enhanced_requirements，知识依据已内联）与 ragEnhance 结论（命中按相关性
 * 截取前 RAG_TOP_K 条），不再实时重检索，避免同源知识三份拷贝与未确认旧知识打架；
 * 澄清/拆解等检索前的阶段沿用单条轻量查询。未增强 / 旧快照缺失时回退原始功能点与轻量检索。
 */
async function contextFromSnapshots(
  conversationId: string,
  requirementText: string,
  userInput?: string,
  stage?: WorkflowStage,
): Promise<StageContext> {
  const conversation = getConversation(conversationId);
  const projectId = conversation?.project_id ?? "";
  const snapshots = getSnapshots(conversationId);
  // 已澄清结论（项目级，跨对话）：澄清阶段注入（不重复问），下游三阶段也注入（作为设计口径；
  // 防止「增强阶段先跑、澄清回答后提交」时新口径断流——详见 buildUserPrompt 的优先级说明）。
  const needClarifyHistory =
    stage === "prd-clarify" || (stage !== undefined && RAG_CONSUMER_STAGES.includes(stage));
  const clarifyHistory = needClarifyHistory && projectId
    ? listClarifyAnswers(projectId).slice(0, 30)
    : undefined;
  const dataOf = (st: WorkflowStage) => snapshots.find((s) => s.stage === st)?.data as Record<string, unknown> | undefined;
  const features = dataOf("prd-disassemble")?.features as Feature[] | undefined;
  // 增强版功能点：只喂给检索之后的阶段；检索阶段自身必须用原始版（重跑检索时不能吃到自己的旧产出）。
  // 检索词构造也继续用原始版（增强版描述里追加的知识文本会稀释 bigram 检索信号）。
  const enhancedFeatures = (
    stage && RAG_CONSUMER_STAGES.includes(stage)
      ? (dataOf("prd-to-rag-enhance")?.enhanced_requirements as Feature[] | undefined)
      : undefined
  );
  const effectiveFeatures = enhancedFeatures?.length ? enhancedFeatures : features;

  // 知识库增强结论只回传给「检索之后」的阶段，避免检索阶段重跑时读到自己的旧结论。
  const ragData = stage && RAG_CONSUMER_STAGES.includes(stage) ? dataOf("prd-to-rag-enhance") : undefined;
  // 检索阶段是否有可用产出（决定下游阶段还需不需要兜底检索）。
  const ragReady = Boolean(
    ragData && Array.isArray(ragData.retrieved_knowledge) && (ragData.retrieved_knowledge as RetrievedKnowledge[]).length,
  );

  let knowledge: RetrievedKnowledge[] = [];
  let retrievalNote: string | undefined;
  if (!projectId) {
    // 未关联项目的任务没有检索范围：明确告知模型，避免产出「知识库为空」这类误导性结论。
    retrievalNote = "该任务未关联项目，无法确定可用知识库，因此本次未执行知识库检索；结论仅基于需求文本与澄清记录。";
  } else if (stage === "prd-to-rag-enhance" && features?.length) {
    // 检索阶段自身：按功能点逐个检索，才能取到该功能点对应的历史用例操作路径与上下游信息。
    knowledge = await searchKnowledgeByFeatures(projectId, features);
  } else if (stage && RAG_CONSUMER_STAGES.includes(stage) && ragReady) {
    // 检索之后的阶段不再实时重检索：与增强结论同库同源（三份拷贝），且未确认的旧知识
    // 可能与已确认的风险提示冲突；知识统一来自「增强版功能点 + ragEnhance 结论」。
  } else {
    // 检索之前的阶段（澄清/拆解）与无增强结论的下游：沿用单条轻量检索（开销更小）。
    // 检索词按「模块名 + 功能点 + 接口 + 业务关键词 + 维度提示」构造（见 agent/query-builder）：
    // 短需求保留原文，长文档压缩为主题标题，避免 slice(0,200) 只截到标题与套话。
    const { query } = buildRagQuery({ requirementText, features });
    knowledge = await searchKnowledge(projectId, query || requirementText.slice(0, 200), 5);
  }

  const testPoints = dataOf("generate-testpoint")?.test_points as TestPoint[] | undefined;
  const allPrevCases = dataOf("generate-testcase")?.test_cases as TestCase[] | undefined;
  // 用例阶段的旧例注入策略：
  // - 评审阶段：始终注入全量（评审对象就是全量用例）；
  // - 用例阶段【空输入】重跑：视为全新生成（不回喂旧例，杜绝无请求也付全量运费与滚雪球）；
  // - 用例阶段【带修改请求】：组装增量修订上下文（相关子集 + 全量索引），不再整份注入。
  let testCases = allPrevCases;
  let revision: CaseRevisionContext | undefined;
  if (stage === "generate-testcase" && allPrevCases?.length) {
    const request = (userInput ?? "").trim();
    // 召回不到相关旧例时同样按全新生成处理（拿错子集做增量比重新生成更危险）
    const related = request ? selectRelatedCases(request, allPrevCases, testPoints ?? []) : null;
    if (related) {
      revision = {
        request,
        relatedCases: related,
        caseIndex: allPrevCases.map((c) => ({ id: c.id, name: c.name ?? "" })),
        allCases: allPrevCases,
      };
    }
    testCases = undefined;
  }

  // 用例阶段的输入瘦身：需求 / 功能点只保留被测试点引用的条目。
  // 评审阶段保留全量（门禁的需求覆盖核对需要完整分母）；测试点阶段还没有测试点可用，不过滤。
  let ctxRequirements = dataOf("prd-analysis")?.requirements as ParsedRequirement[] | undefined;
  let ctxFeatures = effectiveFeatures;
  if (stage === "generate-testcase" && testPoints?.length) {
    const refReqIds = new Set(testPoints.flatMap((p) => p.source_requirement_ids ?? []));
    const filteredReqs = ctxRequirements?.filter((r) => refReqIds.has(r.id));
    if (filteredReqs?.length) ctxRequirements = filteredReqs;
    const featureNames = new Set(testPoints.map((p) => (p.feature_point ?? "").trim()).filter(Boolean));
    const filteredFeatures = ctxFeatures?.filter((f) => featureNames.has((f.name ?? "").trim()));
    if (filteredFeatures?.length) ctxFeatures = filteredFeatures;
  }

  return {
    projectId,
    requirementText,
    requirements: ctxRequirements,
    // 下游拿到的是增强版功能点（知识依据已内联），与 ragEnhance 散装结论配合使用
    features: ctxFeatures,
    // 原始版功能点：评审分片投影与修复轮瘦身基底用，避免把内联知识重复带给模型
    rawFeatures: features,
    testPoints,
    testCases,
    revision,
    knowledge,
    knowledgeBases: stage === "prd-to-rag-enhance" && projectId ? listKnowledgeBasesForProject(projectId) : undefined,
    clarifications: buildClarifyRecap(dataOf("prd-clarify") as ClarifyStageData | undefined),
    clarifyHistory,
    retrievalNote,
    // 先合并去重再交给下游：三个阶段各自从 T-01 编号，直接拼给模型会让它看到重复编号。
    pendingClarifications: dedupeClarifications([
      ...(((dataOf("generate-testpoint") as { pending_clarifications?: ClarificationItem[] } | undefined)
        ?.pending_clarifications) ?? []),
      ...(((dataOf("generate-testcase") as { pending_clarifications?: ClarificationItem[] } | undefined)
        ?.pending_clarifications) ?? []),
    ]),
    ragEnhance: ragData
      ? {
          // 原始命中与增强版功能点内联的知识同源：按相关性取前 RAG_TOP_K 条作补充背景，
          // 避免整份命中列表与内联知识重复放大 prompt。
          retrieved_knowledge: ((ragData.retrieved_knowledge as RetrievedKnowledge[] | undefined) ?? [])
            .slice()
            .sort((a, b) => (b.relevance ?? 0) - (a.relevance ?? 0))
            .slice(0, RAG_TOP_K),
          business_dependencies: (ragData.business_dependencies as string[] | undefined) ?? [],
          risk_hints: (ragData.risk_hints as string[] | undefined) ?? [],
          // 视觉增强读到的界面/流程细节：buildUserPrompt 已有渲染分支，漏传会让图片识别成果白跑。
          image_findings: (ragData.image_findings as string[] | undefined) ?? [],
        }
      : undefined,
    // 可引用来源全集：用未截断的命中列表，避免「功能点里内联了知识、但来源不在前 8 条」时被门禁误判为编造。
    // 未关联项目时保持 undefined（无可核对集合），空数组表示确实检索过但零命中。
    knowledgeSourceIndex: projectId
      ? [
          ...new Set(
            [
              ...knowledge.map((k) => k.source),
              ...((ragData?.retrieved_knowledge as RetrievedKnowledge[] | undefined) ?? []).map((k) => k.source),
            ]
              .map((s) => String(s ?? "").trim())
              .filter(Boolean),
          ),
        ]
      : undefined,
    // 上一版评审结论（重跑时存在）：压缩注入，模型把注意力花在新缺口上，不重复报告旧问题。
    previousReview: stage === "testcase-review"
      ? summarizePreviousReview(dataOf("testcase-review") as ReviewReport | undefined)
      : undefined,
    userInput,
  };
}

/** 读取任务在某一阶段的「任务流配置」，转换为编排层使用的 StageRunConfig。 */
function stageRunConfigFor(stage: WorkflowStage): StageRunConfig | undefined {
  const cfg = getWorkflowStageConfig(stage);
  if (!cfg) return undefined;
  return { modelId: cfg.model_id, skillIds: cfg.skills };
}

export interface StageRunOutcome {
  stage: WorkflowStage;
  content: string;
  usedLlm: boolean;
  skillName: string;
  durationMs: number;
  via?: string;
  streamed: boolean;
}

/**
 * 执行某个阶段并落库快照 + 日志（含并发防护与隐藏前置需求解析）。
 * onDelta 用于流式透传模型增量输出（仅最后一个技能的产出）；
 * onThinking 用于流式下发「深度思考」思路大纲（阶段执行前一次性分片推送）。
 */
export async function executeStage(
  conversationId: string,
  stage: WorkflowStage,
  userInput?: string,
  onDelta?: (text: string) => void,
  onThinking?: (text: string) => void,
  onRetry?: (attempt: number, maxAttempts: number, kind?: string, info?: LlmRetryInfo) => void,
  onCallStart?: () => void,
  /** 已流出内容后中断：本轮半截输出作废，调用方需清空已渲染内容（对齐 ZCode TailDiscarded）。 */
  onDiscard?: (info: { attempt: number; kind?: string; discardedChars: number }) => void,
): Promise<StageRunOutcome> {
  const conversation = getConversation(conversationId);
  if (!conversation) throw new Error("对话不存在");
  if (conversation.status === "terminated") throw new Error("该对话已终止，无法继续生成");
  // 同一阶段不允许并发执行（如刷新页面后重复触发）。
  if (isStageRunning(conversationId, stage)) throw new Error("该阶段正在生成中，请稍候");
  markStageRunning(conversationId, stage);
  try {
    const projectDoc = conversation.project_id ? projectDocContent(conversation.project_id) : "";
    // 需求澄清的需求文本按「全部用户消息」聚合：重跑澄清时，最初的需求与上传文件
    // （首条消息内含「## 上传文件：」附件全文）与历次补充都作为上下文交给模型。
    // 用例评审阶段以项目 PRD 为需求原文（判断用例忠实性），用户输入只作补充说明——
    // 否则重跑评审时的只言片语会顶掉 PRD，且同一句话在 prompt 里出现两次。
    // 其余阶段保持「本次输入优先，其次项目 PRD」的原有语义。
    let requirementText: string =
      stage === "testcase-review"
        ? projectDoc || userInput?.trim() || ""
        : userInput?.trim() || projectDoc;
    if (stage === "prd-clarify") {
      const userTexts = getChatMessages(conversationId)
        .filter((m) => m.role === "user" && m.content.trim())
        .map((m) => m.content.trim());
      if (userTexts.length) {
        // 用户对「需求理解」的显式纠偏单独置顶：它是本轮最可信的输入，
        // 与需求原文/历史理解冲突时必须优先，因此不能混在历次补充中间。
        const corrections = userTexts
          .filter((t) => t.startsWith(CLARIFY_CORRECTION_MARK))
          .map((t) => t.slice(CLARIFY_CORRECTION_MARK.length).trim())
          .filter(Boolean);
        const rest = userTexts.filter((t) => !t.startsWith(CLARIFY_CORRECTION_MARK));
        const history = rest.join("\n\n---\n\n");
        requirementText = corrections.length
          ? [
              `${CLARIFY_CORRECTION_MARK}（优先级最高：与下述需求描述或历史需求理解冲突时，一律以纠偏内容为准）`,
              corrections.join("\n"),
              "",
              "---",
              "",
              "【需求原文与历次补充】",
              history || "(无)",
            ].join("\n")
          : history || requirementText;
      }
    }

    // 需求解析不作为对话工作流中的展示阶段：首次进入需求澄清前，先在内部完成解析并落快照。
    // 透传 thinking/retry/心跳钩子（不透传 onDelta——解析 JSON 不应混入澄清卡片的正文流），
    // 避免隐藏前置耗时长时外层调用长时间零反馈（实测曾静默 255 秒）。
    if (stage === "prd-clarify" && !getSnapshots(conversationId).some((s) => s.stage === "prd-analysis")) {
      await executeStage(conversationId, "prd-analysis", userInput, undefined, onThinking, onRetry, onCallStart, onDiscard);
    }

    const ctx = await contextFromSnapshots(conversationId, requirementText, userInput, stage);
    ctx.stageConfig = stageRunConfigFor(stage);
    // 深度思考：优先透传模型真实推理增量（reasoning_content / thinking_delta），
    // 并在服务端累积完整内容与用时；模型未输出推理时回退到本地思路大纲（分片推送）。
    // 最终内容与耗时随快照持久化，供阶段完成后展开回看 / 收起态展示用时。
    const fallbackThinking = buildStageThinking(stage, ctx);
    let reasoning = "";
    let firstThinkAt = 0;
    let lastThinkAt = 0;
    const thinkingHook =
      onThinking
        ? (text: string) => {
            if (!text) return;
            if (!firstThinkAt) firstThinkAt = Date.now();
            lastThinkAt = Date.now();
            reasoning += text;
            onThinking(text);
          }
        : undefined;
    const result = await runStage(stage, ctx, { onDelta, onThinking: thinkingHook, onRetry, onCallStart, onDiscard });
    let thinking = reasoning.trim();
    if (!thinking) {
      thinking = fallbackThinking;
      if (thinking && onThinking) {
        firstThinkAt = Date.now();
        lastThinkAt = firstThinkAt;
        for (const chunk of thinking.match(/[\s\S]{1,16}/g) ?? []) {
          onThinking(chunk);
          lastThinkAt = Date.now();
          await new Promise((r) => setTimeout(r, 10));
        }
      }
    }
    const thinkingSeconds = firstThinkAt ? Math.max(1, Math.round((lastThinkAt - firstThinkAt) / 1000)) : null;
    // 评审阶段自动修复了用例：回写用例阶段快照，让「生成测试用例」卡片同步展示修复后的版本。
    if (result.patchedCases?.length) applyRepairedCases(conversationId, result.patchedCases, result.revisionLogs);
    upsertSnapshot(conversationId, stage, result.content, result.data, false, thinking, thinkingSeconds, result.via);
    // 需求澄清判定为「需求理解拦截」时立即写入对话流：重跑覆盖快照后记录仍留在对话框内。
    if (stage === "prd-clarify") recordInterceptedClarify(conversationId, (result.data ?? {}) as ClarifyStageData);
    logSkillExecution({
      project_id: conversation.project_id ?? null,
      skill_name: result.skillName,
      input_json: JSON.stringify({ requirementText: requirementText.slice(0, 500) }),
      output_json: result.content.slice(0, 2000),
      duration_ms: result.durationMs,
      token_usage: result.tokenUsage,
    });
    addActivity(conversation.project_id ?? null, "执行 Skill", `${result.skillName}（${result.usedLlm ? "LLM" : "本地引擎"}）`);
    return {
      stage,
      content: result.content,
      usedLlm: result.usedLlm,
      skillName: result.skillName,
      durationMs: result.durationMs,
      via: result.via,
      streamed: Boolean(result.streamed),
    };
  } finally {
    unmarkStageRunning(conversationId, stage);
  }
}

/**
 * 需求澄清产出「需求理解拦截」时立即归档：拦截判定写入对话流（assistant 消息，
 * stage=prd-clarify），重跑覆盖快照后记录仍留在对话框内。
 * 每轮执行完成时最多归档一次（仅 relevant=false 的本轮产出），不会重复。
 * 消息同时携带完整 ClarifyStageData（data_json），对话流可还原原始需求澄清卡片样式。
 */
function recordInterceptedClarify(conversationId: string, data: ClarifyStageData): void {
  if (data?.relevant !== false) return;
  const lines: string[] = [];
  const understanding = data.understanding?.trim();
  if (understanding) lines.push(understanding, "");
  lines.push(data.notice?.trim() || "当前输入看起来不是一个可测试的软件需求，请在对话框补充要测的功能或规则后重试。");
  addChatMessage(conversationId, "assistant", lines.join("\n"), "prd-clarify", undefined, data as unknown as Record<string, unknown>);
}

/**
 * 把评审阶段自动修复后的用例写回用例阶段快照。
 * 只替换 test_cases 并重渲 Markdown，保留落库映射（persistedIds）与锁定状态：
 * 修复发生在评审阶段，落库 ID 映射仍按原始用例 ID 对应，因此不重排。
 */
function applyRepairedCases(conversationId: string, cases: TestCase[], revisionLogs?: CaseRevisionLog[]): void {
  const snapshot = getSnapshots(conversationId).find((s) => s.stage === "generate-testcase");
  if (!snapshot) return;
  const prev = (snapshot.data ?? {}) as Record<string, unknown>;
  // 已落库则不改写，避免与已写入用例管理的记录不一致。
  if (prev.persisted) return;
  const next = {
    ...prev,
    test_cases: cases,
    auto_repaired_at: nowIso(),
    // 修复变更集合并日志（updated/added/deprecated/越界忽略）追加持久化，与人工增量修订共用同一日志通道。
    ...(revisionLogs?.length
      ? { revision_log: [...((prev.revision_log as CaseRevisionLog[] | undefined) ?? []), ...revisionLogs] }
      : {}),
  };
  upsertSnapshot(
    conversationId,
    "generate-testcase",
    renderStageMarkdown("generate-testcase", next),
    next,
    snapshot.locked,
  );
}

/** 上一版评审结论压缩：每条 issue 一行（ID/severity/标题），重跑评审时注入避免重复报告。 */
function summarizePreviousReview(prev: ReviewReport | undefined): string | undefined {
  const results = prev?.review_results ?? [];
  const issues = results.flatMap((r) =>
    (r.issues ?? []).map((i) => `- ${r.case_id === "-" ? "覆盖缺口" : r.case_id}【${i.severity}】${i.description.slice(0, 80)}`),
  );
  if (!issues.length) return undefined;
  const lines = issues.slice(0, 60).join("\n");
  return [
    "上一版评审结论（本次是重跑；其中「已确认修复」的问题不要重复报告，你仍可补充其未发现的语义问题）：",
    lines,
    ...(issues.length > 60 ? [`…另有 ${issues.length - 60} 条同类记录，处理原则相同。`] : []),
  ].join("\n");
}

/** 追加用户消息（保持各执行入口的消息记录行为一致）。 */
export function recordUserMessage(conversationId: string, message: string, stage?: WorkflowStage): void {  if (!message.trim()) return;
  addChatMessage(conversationId, "user", message, stage);
}
