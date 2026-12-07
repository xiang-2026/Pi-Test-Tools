import type {
  CaseReview,
  ClarificationItem,
  ReviewCoverage,
  TestCaseCoverage,
  ClarifyQuestion,
  ClarifyStageData,
  Feature,
  ParsedRequirement,
  RetrievedKnowledge,
  ReviewReport,
  TestCase,
  TestPoint,
  WorkflowStage,
} from "../types";
import { CLARIFY_CORRECTION_MARK, THINKING_STAGES } from "../types";
import { itemText } from "../stream-preview";
import {
  REVIEW_CONCURRENCY,
  REVIEW_SHARD_CASE_BUDGET,
  REVIEW_SINGLE_MAX,
  capText,
  estimateTokens,
} from "./token-budget";
import {
  chatComplete,
  chatCompleteStream,
  DEFAULT_STREAM_IDLE_TIMEOUT_MS,
  extractJson,
  getLlmConfig,
  getLlmConfigForModel,
  isRetryableLlmFailure,
  toLlmCallError,
  LlmCallError,
  type LlmContentPart,
} from "./provider";
import { piEnabled, runPiSkill } from "./pi-provider";
import { createStageKbSearchTool, STAGE_KB_SEARCH_TOOL } from "./kb-search-tool";
import { SKILLS, SKILL_BY_NAME, type SkillDefinition } from "./skills";
import { skillSystemPrompt } from "./skill-loader";
import { DISTRIBUTION_TARGET, caseCountTarget, renderGateMarkdown, runQualityGate } from "../quality-gate";
import { repairTestCases, repairableFindings, type RepairOutcome } from "./repair";
import { collectKnowledgeImages, toModelImageUrl } from "./vision";
import { parsePointDescription, pointTitle } from "../testpoint-format";
import { newId, nowIso } from "../db";
import {
  mergeCaseRevision,
  recomputeCoverage,
  type CaseRevisionContext,
  type CaseRevisionLog,
  type CaseRevisionOutput,
} from "../case-revision";
import {
  localClarify,
  localDisassemble,
  localParseRequirements,
  localRelevance,
  localReview,
  localTestCases,
  localTestPoints,
} from "./local-engine";

/** 测试点阶段的覆盖统计。后两个字段为可选增量，旧快照缺失时按无值渲染。 */
export interface CoverageSummary {
  total_requirements: number;
  covered_requirements: number;
  uncovered: string[];
  dimension_summary?: Array<{ dimension: string; count: number }>;
  coverage_gaps?: Array<{ feature_point: string; missing_dimensions: string[] }>;
}

const EMPTY_COVERAGE: CoverageSummary = { total_requirements: 0, covered_requirements: 0, uncovered: [] };

export interface StageContext {
  projectId: string;
  requirementText: string;
  requirements?: ParsedRequirement[];
  features?: Feature[];
  /** 原始版功能点（未经知识增强）：评审分片投影用，避免把内联知识重复带给模型。 */
  rawFeatures?: Feature[];
  testPoints?: TestPoint[];
  testCases?: TestCase[];
  knowledge?: RetrievedKnowledge[];
  /** 项目关联的知识库清单（名称 / 路径 / 分块数），供检索阶段交代依据来源。 */
  knowledgeBases?: Array<{ name: string; path: string; category: string; chunks: number }>;
  /** 知识库检索阶段整理的增强结论（供测试点 / 用例 / 评审阶段遵循）。 */
  ragEnhance?: {
    retrieved_knowledge?: RetrievedKnowledge[];
    business_dependencies?: string[];
    risk_hints?: string[];
    /** 检索阶段从附带图片中读到的界面/流程细节（注明图序号），供测试点/用例直接引用。 */
    image_findings?: string[];
  };
  userInput?: string;
  /** 用例阶段增量修订上下文（带修改请求重跑且召回到相关旧例时存在；此时不整份注入旧例）。 */
  revision?: CaseRevisionContext;
  /** 需求澄清问答记录（问题 + 用户回答 + 补充说明），供澄清之后的阶段参考。 */
  clarifications?: string;
  /** 项目级已澄清结论（跨对话回流，仅澄清阶段注入，避免重复提问）。 */
  clarifyHistory?: Array<{ question: string; answer: string; field?: string }>;
  /** 任务流配置：该阶段绑定的模型与技能（可选）。 */
  stageConfig?: StageRunConfig;
  /** 上游阶段登记的待澄清项（测试点/用例阶段产出），评审阶段用于区分「已声明缺口」与「静默丢弃」。 */
  pendingClarifications?: ClarificationItem[];
  /** 检索未执行的原因（未关联项目 / 项目无可用知识库）：让模型如实说明，而不是谎称「知识库为空」。 */
  retrievalNote?: string;
  /**
   * 本次可引用的知识来源全集（增强阶段的全部命中，不受下游 RAG_TOP_K 截断影响）。
   * 用例阶段据此填写 source_knowledge，门禁据此核对引用是否真实存在。
   * undefined 表示本次没有可核对的检索集合（未关联项目 / 未执行检索），门禁跳过来源校验。
   */
  knowledgeSourceIndex?: string[];
  /** 评审分片信息（分片模式下由 runTestcaseReview 注入，buildUserPrompt 据此走分片契约）。 */
  shardInfo?: {
    shardIndex: number;
    shardCount: number;
    /** 全量用例名称索引（id + name，一行一条），供跨片重复比对。 */
    nameIndex: string;
    /** 门禁前置产出的「已核实结论」文本（覆盖/分布/格式事实）。 */
    gateFacts: string;
    /** 原始版功能点投影（评审判断忠实性用，不含增强知识）。 */
    featureDigest: string;
    /** 结构化需求投影文本。 */
    requirementDigest: string;
  };
  /** 上一版评审结论（重跑时由 stage-runner 从旧快照压入）：避免重复报告用户已看过/已处理的问题。 */
  previousReview?: string;
}

export interface StageRunConfig {
  modelId?: string | null;
  skillIds?: string[];
}

/** 重试事件的溯源信息（对齐 ZCode：失败请求和新发起的恢复请求必须能对应上）。 */
export interface LlmRetryInfo {
  /** 本轮失败请求的标识。 */
  requestId: string;
  /** 上一次失败请求的标识：用于确认「旧请求超时后确实发出了新请求」。 */
  recoveredFromRequestId?: string;
  /** 本轮是否因已输出内容而丢弃重开。 */
  discarded: boolean;
}

/** 阶段执行钩子：onDelta 透传模型正文增量，onThinking 透传模型推理（思考）增量。 */
export interface StageHooks {
  onDelta?: (text: string) => void;
  onThinking?: (text: string) => void;
  /** 模型调用失败后的自动重试信号（attempt 从 1 开始；kind 为失败分类）。 */
  onRetry?: (attempt: number, maxAttempts: number, kind?: string, info?: LlmRetryInfo) => void;
  /** 每次实际发起模型调用时触发（心跳信号：区分「调用中」与「挂死」）。 */
  onCallStart?: () => void;
  /**
   * 已流出内容后中断：本轮半截输出作废，调用方需清空已渲染内容（对齐 ZCode TailDiscarded）。
   * 与「保留 + 分隔标注」不同，丢弃能保证最终消息不出现前后两段拼接。
   */
  onDiscard?: (info: { attempt: number; kind?: string; discardedChars: number }) => void;
}

export interface StageResult {
  stage: WorkflowStage;
  content: string;
  data: unknown;
  tokenUsage: number;
  durationMs: number;
  usedLlm: boolean;
  skillName: string;
  /** 实际执行通道：pi / llm / local（用于可观测性）。 */
  via?: string;
  /** 本次执行是否已通过 onDelta 流式输出过内容（调用方据此避免重复推送全文）。 */
  streamed?: boolean;
  /** 评审阶段自动修复后的用例（存在时由调用方回写用例阶段快照）。 */
  patchedCases?: TestCase[];
  /** 自动修复记录（轮次、修掉的问题、耗时）。 */
  repairLog?: RepairLogEntry[];
  /** 自动修复的变更集合并日志（updated/added/deprecated），供用例快照持久化追溯。 */
  revisionLogs?: CaseRevisionLog[];
}

/** 一轮自动修复的记录，随评审快照持久化并在 UI 展示。 */
export interface RepairLogEntry {
  round: number;
  /** 修复前的问题数与分类。 */
  findingsBefore: { blocker: number; major: number; minor: number };
  /** 本轮实际提交给模型修复的问题标题。 */
  addressed: string[];
  /** 修复后的结果（成功拿到全量用例 / 失败原因）。 */
  outcome: "applied" | "failed" | "unchanged";
  durationMs: number;
  /** 修复后仍阻断/必改的数量。 */
  findingsAfter?: { blocker: number; major: number };
}

/**
 * 解析阶段要执行的技能：严格使用任务流配置的技能列表（按配置顺序、去重），
 * 最后一个技能的输出作为该阶段结果；仅当未配置或配置项全部无效时，回退到该阶段的官方技能。
 */
function resolveStageSkills(stage: WorkflowStage, skillIds?: string[]): SkillDefinition[] {
  const skills: SkillDefinition[] = [];
  const seen = new Set<string>();
  for (const id of skillIds ?? []) {
    const skill = SKILL_BY_NAME[id];
    if (!skill || seen.has(skill.name)) continue;
    seen.add(skill.name);
    skills.push(skill);
  }
  return skills.length ? skills : [SKILLS[stage]];
}

const ANALYSIS_TEXT_LIMIT = 8000;

// LLM 通道重试策略（借鉴 ZCode retry-policy / classifyModelFailure / stream-idle-timeout）：
// - 失败分类驱动：鉴权/参数/上下文超窗等确定性失败快速失败，绝不重试（错误 Key 不该空转 3×300s）；
//   仅限流/服务错误/网络/超时/空响应可重试
// - 退避：指数（基数×2^(n-1)，封顶 60s）+ 半幅抖动；429 时优先尊重服务端 Retry-After
// - 超时语义：流式请求只监测「空闲」（provider 空闲看门狗，随重试次数 +30s 递增），不设整体墙钟——
//   健康慢流不被误杀；非流式请求保留整体超时 LLM_ATTEMPT_TIMEOUT_MS
// 重试耗尽不再静默降级本地模板——显式失败并把选择权交给用户；未配置模型时才走本地规则引擎。
// 重试次数上限（不含首次）：默认 5 次，即最多 6 次尝试，界面展示「重新连接中 x/5」。
// LLM_MAX_ATTEMPTS 保留为总尝试次数的覆盖项，兼容旧配置（设置后以它为准）。
const LLM_MAX_RETRIES = Number(process.env.LLM_MAX_RETRIES) > 0 ? Number(process.env.LLM_MAX_RETRIES) : 5;
const LLM_MAX_ATTEMPTS = Number(process.env.LLM_MAX_ATTEMPTS) > 0
  ? Number(process.env.LLM_MAX_ATTEMPTS)
  : LLM_MAX_RETRIES + 1;
const LLM_ATTEMPT_TIMEOUT_MS = Number(process.env.LLM_ATTEMPT_TIMEOUT_MS) > 0
  ? Number(process.env.LLM_ATTEMPT_TIMEOUT_MS)
  : 300_000;
const LLM_RETRY_BASE_DELAY_MS = 3_000;
const LLM_RETRY_MAX_DELAY_MS = 60_000;
/** 流式空闲阈值随重试次数递增：防同一段服务端静默窗口反复打断（ZCode 同款策略）。 */
const LLM_IDLE_RETRY_INCREMENT_MS = 30_000;

/** 分类失败 → 用户可读的失败原因与针对性指引（确定性失败不携带「已重试」字样）。 */
function llmFailureGuidance(err: LlmCallError, retried: boolean): string {
  const suffix = "可点击「生成」重新发起；此前各阶段产出不受影响。";
  switch (err.kind) {
    case "auth":
      return `模型鉴权失败：请检查「系统设置 → 模型」中的 API Key 是否有效、是否有该模型权限，修正后重试。${err.message}`;
    case "bad_request":
      return `模型拒绝了请求（不重试）：${err.message}。常见原因：所选模型不支持当前参数或消息格式，可尝试更换模型。`;
    case "context_overflow":
      return `上下文超出模型窗口（不重试）：请精简输入后重试（如减少测试点数量、缩短需求文档）。${err.message}`;
    default:
      return `模型调用失败${retried ? `（已重试 ${Math.max(LLM_MAX_ATTEMPTS - 1, 1)} 次）` : ""}：${err.message}。${suffix}${err.kind === "rate_limited" ? "当前被限流，建议稍后再试。" : "持续失败请检查网络或模型服务状态。"}`;
  }
}

function formatSkillOutput(skill: SkillDefinition, text: string): string {
  const trimmed = text.trim();
  const body = trimmed.length > ANALYSIS_TEXT_LIMIT
    ? `${trimmed.slice(0, ANALYSIS_TEXT_LIMIT)}\n（输出过长，已截断）`
    : trimmed;
  return `### 技能 ${skill.name}\n${body}`;
}

/**
 * 视觉增强：附加给最后一条 user 消息的图片（data URL / 外链）与提示词补充。
 * 仅需要看图的阶段（知识库检索增强）使用；无图或全部加载失败时为空数组，纯文本调用。
 */
interface VisionPayload {
  images: string[];
}

async function withLlm<T>(
  stage: WorkflowStage,
  ctx: StageContext,
  fallback: () => { data: T; content: string },
  hooks?: StageHooks,
  vision?: VisionPayload,
): Promise<StageResult> {
  const start = Date.now();
  const skills = resolveStageSkills(stage, ctx.stageConfig?.skillIds);
  const skillChain = skills.map((skill) => skill.name).join(" → ");
  const executed: string[] = [];
  // 仅最后一个技能的输出对用户可见，流式只透传它；前序技能（链式分析）整体返回。
  const last = skills.length - 1;
  let streamed = false;
  const onDelta = hooks?.onDelta
    ? (text: string) => {
        streamed = true;
        hooks.onDelta?.(text);
      }
    : undefined;
  const onThinking = hooks?.onThinking;

  // 生成用例阶段：给 Pi 通道一个受限的知识库检索工具（最多 3 次、只读），
  // 让模型能回头查证注入摘要里没有的入口/字段/状态细节。工具会话只开放这一个工具，
  // 生成阶段不应具备读写文件的能力。LLM / 本地引擎无工具调用能力，仍走一次性注入。
  const kbSearch = stage === "generate-testcase" && ctx.projectId
    ? createStageKbSearchTool({ projectId: ctx.projectId })
    : null;

  // 1) 优先走 Pi Coding Agent SDK 原生 Skill 调用（PI_AGENT=on 时启用）。
  if (piEnabled()) {
    try {
      const priorAnalyses: string[] = [];
      for (let i = 0; i < skills.length; i++) {
        const skill = skills[i];
        const { text, model } = await runPiSkill(
          skill.name,
          buildUserPrompt(stage, ctx, priorAnalyses),
          i === last ? onDelta : undefined,
          i === last ? onThinking : undefined,
          // 只对最后一个技能开放工具：前序技能是链式分析，不应各自检索一遍。
          i === last && kbSearch
            ? { customTools: [kbSearch.tool], tools: [STAGE_KB_SEARCH_TOOL] }
            : undefined,
        );
        executed.push(skill.name);
        if (i === last) {
          // 工具查到的来源就地并入可引用索引：模型见过的来源必须被门禁认可，否则会被误判为编造。
          if (kbSearch?.usedSources.length) {
            ctx.knowledgeSourceIndex = [
              ...new Set([...(ctx.knowledgeSourceIndex ?? []), ...kbSearch.usedSources]),
            ];
          }
          const data = extractJson<T>(text);
          return {
            stage,
            content: renderStageMarkdown(stage, data),
            data,
            tokenUsage: 0,
            durationMs: Date.now() - start,
            usedLlm: true,
            skillName: executed.join(" → "),
            via: model ? `pi:${model}` : "pi",
            streamed,
          };
        }
        priorAnalyses.push(formatSkillOutput(skill, text));
      }
    } catch (err) {
      console.warn(`[${skillChain}] Pi Agent 执行失败，降级到下一通道:`, (err as Error).message);
      executed.length = 0;
      streamed = false;
    }
  }

  const cfg = ctx.stageConfig?.modelId ? getLlmConfigForModel(ctx.stageConfig.modelId) : getLlmConfig();
  if (cfg.configured) {
    // 单次技能调用：失败分类驱动重试。已流出内容后中断时，本轮半截输出作废并通知调用方清空
    // （对齐 ZCode：TailDiscarded + 从安全锚点重开），重试内容整段重新推送，避免前后两段拼接。
    // 本项目没有工具提交点，锚点等价于本轮请求起点，因此统一按「整轮重开」处理。
    const callLlmWithRetry = async (
      messages: Parameters<typeof chatComplete>[0],
      isLast: boolean,
    ) => {
      let lastFailure: LlmCallError | null = null;
      let previousRequestId: string | undefined;
      for (let attempt = 1; attempt <= LLM_MAX_ATTEMPTS; attempt++) {
        const requestId = newId("llmreq");
        // 非流式请求保留整体超时；流式只靠 provider 的空闲看门狗（阈值随重试递增）
        let timer: ReturnType<typeof setTimeout> | null = null;
        const controller = new AbortController();
        if (!isLast) {
          timer = setTimeout(
            () => controller.abort(new Error(`模型调用超时（${LLM_ATTEMPT_TIMEOUT_MS / 1000} 秒）`)),
            LLM_ATTEMPT_TIMEOUT_MS,
          );
        }
        let attemptVisible = false; // 本轮是否已向客户端流出任何可见内容（思考也算）
        let attemptChars = 0;
        const attemptOnDelta = onDelta
          ? (text: string) => {
              attemptVisible = true;
              attemptChars += text.length;
              onDelta(text);
            }
          : undefined;
        const attemptOnThinking = onThinking
          ? (text: string) => {
              attemptVisible = true;
              attemptChars += text.length;
              onThinking(text);
            }
          : undefined;
        hooks?.onCallStart?.();
        try {
          return isLast
            ? await chatCompleteStream(
                messages,
                attemptOnDelta,
                cfg,
                attemptOnThinking,
                controller.signal,
                DEFAULT_STREAM_IDLE_TIMEOUT_MS + (attempt - 1) * LLM_IDLE_RETRY_INCREMENT_MS,
              )
            : await chatComplete(messages, controller.signal, cfg);
        } catch (err) {
          const failure = toLlmCallError(err);
          lastFailure = failure;
          // 确定性失败（鉴权/参数/超窗）快速失败：重试只会空转
          if (!isRetryableLlmFailure(failure)) throw failure;
          if (attempt >= LLM_MAX_ATTEMPTS) break;
          // 已流出内容：作废本轮半截输出（调用方清空已渲染内容），下一轮整段重新推送。
          if (attemptVisible) {
            hooks?.onDiscard?.({ attempt, kind: failure.kind, discardedChars: attemptChars });
          }
          hooks?.onRetry?.(attempt, LLM_MAX_ATTEMPTS, failure.kind, {
            requestId,
            ...(previousRequestId ? { recoveredFromRequestId: previousRequestId } : {}),
            discarded: attemptVisible,
          });
          previousRequestId = requestId;
          // 退避：服务端 Retry-After 优先，否则指数退避 + 半幅抖动
          const base = failure.retryAfterMs && failure.retryAfterMs > 0
            ? failure.retryAfterMs
            : Math.min(LLM_RETRY_BASE_DELAY_MS * 2 ** (attempt - 1), LLM_RETRY_MAX_DELAY_MS);
          await new Promise((r) => setTimeout(r, Math.round(base * (0.5 + Math.random() * 0.5))));
        } finally {
          if (timer !== null) clearTimeout(timer);
        }
      }
      throw lastFailure ?? new LlmCallError("unknown", "模型调用失败：重试次数已用尽");
    };
    try {
      const priorAnalyses: string[] = [];
      let tokenUsage = 0;
      for (let i = 0; i < skills.length; i++) {
        const skill = skills[i];
        // system prompt 来自该技能的 SKILL.md（执行指令 + 输出 Schema），约束模型按技能逻辑执行。
        const userText = buildUserPrompt(stage, ctx, priorAnalyses);
        // 视觉增强（最后一条消息）：把图片以 image_url 片段附在文本之后，模型可读取界面/流程图细节。
        const lastWithVision: LlmContentPart[] | undefined =
          i === last && vision?.images.length
            ? [
                { type: "text", text: `${userText}\n\n【附加图片】以下为知识库检索命中的界面图/流程图（按相关度排序，序号即输出中的图1/图2…）。请逐张读图，把与功能点相关的界面字段、入口、状态流转、徽标文案等细节逐条写入 image_findings（每条以「图N」开头），下游测试点/用例将直接引用这些发现；图片与文字冲突时以需求原文为准。` },
                ...vision.images.map((url) => ({ type: "image_url" as const, image_url: { url, detail: "low" as const } })),
              ]
            : undefined;
        const messages = [
          { role: "system" as const, content: skillSystemPrompt(skill) },
          { role: "user" as const, content: lastWithVision ?? userText },
        ];
        const res = await callLlmWithRetry(messages, i === last);
        tokenUsage += res.tokenUsage;
        executed.push(skill.name);
        if (i === last) {
          const data = extractJson<T>(res.text);
          return {
            stage,
            content: renderStageMarkdown(stage, data),
            data,
            tokenUsage,
            durationMs: Date.now() - start,
            usedLlm: true,
            skillName: executed.join(" → "),
            via: `llm:${cfg.model}`,
            streamed,
          };
        }
        priorAnalyses.push(formatSkillOutput(skill, res.text));
      }
    } catch (err) {
      // 容错策略（不再降级本地模板）：按失败分类给出针对性指引——确定性失败（鉴权/参数/超窗）
      // 不提「已重试」；可重试类耗尽后提示用户重新发起。上一版快照保持不变。
      const failure = toLlmCallError(err);
      console.warn(`[${skillChain}] LLM 调用失败（${failure.kind}${failure.status ? ` ${failure.status}` : ""}）:`, failure.message);
      throw new Error(llmFailureGuidance(failure, isRetryableLlmFailure(failure)));
    }
  }
  const { data, content } = fallback();
  return {
    stage,
    content,
    data,
    tokenUsage: 0,
    durationMs: Date.now() - start,
    usedLlm: false,
    skillName: executed.length ? executed.join(" → ") : skillChain,
    via: "local",
    streamed,
  };
}

function buildUserPrompt(stage: WorkflowStage, ctx: StageContext, analyses: string[] = []): string {
  // 评审分片契约：投影片头 + 本片用例 + 本片引用的测试点，通用块（PRD 全文/增强功能点/原始命中）不注入。
  if (stage === "testcase-review" && ctx.shardInfo) return buildReviewShardPrompt(ctx);
  const parts: string[] = [];
  parts.push(`需求文本：\n${ctx.requirementText || "(空)"}`);
  if (stage === "prd-clarify") {
    // 相关性判定必须针对用户输入本身：结构化需求可能来自项目 PRD（用户输入无意义时
    // 隐藏前置解析会转向解析项目文档），若不声明判定对象，模型会拿 PRD 顶替「你好」
    // 这类无关输入做需求理解，导致拦截判定失效。
    parts.push(
      `【判定对象】相关性判断与需求理解的对象是上面的「需求文本」（用户在对话中的输入本身）；「结构化需求」仅是项目 PRD 的解析背景，供理解业务时参考。若需求文本本身不是可测试的需求描述（如问候、闲聊、无关问题），即使项目 PRD 或结构化需求里已有大量内容，也必须输出 relevant=false，不能拿项目背景顶替用户输入。`,
    );
    // 用户显式纠偏：按纠偏内容重新理解，且不得重复询问纠偏已澄清的点。
    if (ctx.requirementText.includes(CLARIFY_CORRECTION_MARK)) {
      parts.push(
        `【理解纠偏】「需求文本」中包含用户对上一轮需求理解的纠偏说明（标记「${CLARIFY_CORRECTION_MARK}」）。本次必须以纠偏内容为准重新理解：判定对象仍是用户真实要测的需求，understanding 要体现修正后的理解，且不得再询问纠偏已澄清的点；纠偏与历史理解冲突时一律以纠偏为准。`,
      );
    }
  }
  if (ctx.requirements?.length) parts.push(`结构化需求：\n${JSON.stringify(ctx.requirements)}`);
  if (ctx.features?.length) parts.push(`功能点：\n${JSON.stringify(ctx.features)}`);
  if (ctx.testPoints?.length) parts.push(`测试点：\n${JSON.stringify(ctx.testPoints)}`);
  if (ctx.testCases?.length) parts.push(`测试用例：\n${JSON.stringify(ctx.testCases)}`);
  if (ctx.revision) {
    parts.push(
      `存量用例（与修改请求相关的子集；updated / deprecated 只允许点名其中的 ID）：\n${JSON.stringify(ctx.revision.relatedCases)}`,
    );
    parts.push(
      `全部存量用例索引（未出现在上面子集里的用例一律保持原样，禁止输出、禁止改动）：\n${ctx.revision.caseIndex.map((c) => `- ${c.id} ${c.name}`).join("\n")}`,
    );
    parts.push(
      `【修订模式】本次为增量修订，不是全新生成：只输出 revision 变更集（updated_cases / new_cases / deprecated_case_ids / conflicts），test_cases 输出空数组；新增用例用 R-01 起临时编号；修改请求与存量用例冲突时写入 conflicts 并转待澄清，不要静默改。`,
    );
  }
  if (ctx.knowledgeBases?.length) {
    // 知识库路径反映检索范围（含项目级与共享知识库）；分块数只统计挂在该知识库下的内容，
    // 项目级历史用例未挂知识库，因此不能据分块数判断是否有命中。
    parts.push(
      `项目关联知识库（检索范围）：\n${ctx.knowledgeBases
        .map((k) => `- ${k.name}｜${k.category || "unknown"}｜路径：${k.path || "(未设置)"}`)
        .join("\n")}${ctx.knowledge?.length ? "" : "\n（本次检索未命中任何知识）"}`,
    );
  }
  if (ctx.knowledge?.length) parts.push(`知识库检索结果：\n${JSON.stringify(ctx.knowledge)}`);
  else if (ctx.retrievalNote) parts.push(`知识库检索说明：${ctx.retrievalNote}`);
  else if (ctx.knowledgeBases) parts.push("知识库检索结果：本次未命中任何相关知识。");
  if (ctx.ragEnhance) {
    const rag = ctx.ragEnhance;
    const lines: string[] = [];
    if (rag.retrieved_knowledge?.length) lines.push(`相关知识：\n${JSON.stringify(rag.retrieved_knowledge)}`);
    if (rag.business_dependencies?.length) lines.push(`业务上下游依赖：\n${rag.business_dependencies.map((d) => `- ${itemText(d)}`).join("\n")}`);
    if (rag.risk_hints?.length) lines.push(`风险提示：\n${rag.risk_hints.map((r) => `- ${itemText(r)}`).join("\n")}`);
    if (rag.image_findings?.length) {
      lines.push(
        `图片发现（检索阶段读取界面图/流程图得到的真实界面细节，设计测试点与用例时必须覆盖相关细节）：\n${rag.image_findings.map((f) => `- ${itemText(f)}`).join("\n")}`,
      );
    }
    if (lines.length) {
      parts.push(`知识库增强结论（上一阶段结合关联知识库整理，设计测试点与用例时必须遵循；其中给出的真实操作路径应优先于推测）：\n${lines.join("\n\n")}`);
    }
  }
  // 用例阶段：给出可引用的来源全集，并明确「只能逐字照抄」，供 source_knowledge 填写与门禁核对。
  if (stage === "generate-testcase" && ctx.knowledgeSourceIndex) {
    parts.push(
      ctx.knowledgeSourceIndex.length
        ? `可用知识来源清单（source_knowledge 只能逐字引用下列值，不得改写、拼接或自造；未使用知识库的用例不填该字段）：\n${ctx.knowledgeSourceIndex.map((s) => `- ${s}`).join("\n")}`
        : "可用知识来源清单：本次知识库检索零命中。因此所有用例都不要填写 source_knowledge（填任何来源都会被判定为编造）。",
    );
  }
  if (ctx.clarifications) parts.push(`需求澄清问答记录（用户对低置信度字段的回答，优先于原需求文本中的歧义描述）：\n${ctx.clarifications}`);
  if (ctx.clarifyHistory?.length) {
    // 澄清阶段：结论用于「不重复提问」；下游阶段：结论作为设计口径，且与会话内澄清/需求冲突时以会话内为准
    const header =
      stage === "prd-clarify"
        ? "本项目已澄清结论（历史会话中用户已回答的项目级问题；与本次需求冲突时以本次澄清为准，**同一问题不要重复询问**）："
        : "项目级已澄清结论（历史会话中用户已回答的项目级口径，设计测试点与用例时按此口径；**与会话内澄清记录或需求文本冲突时，一律以会话内最新澄清为准**）：";
    parts.push(`${header}\n${ctx.clarifyHistory.map((c) => `- 问：${c.question}　答：${c.answer}`).join("\n")}`);
  }
  if (ctx.pendingClarifications?.length) {
    parts.push(
      `上游已登记的待澄清项（**同一问题必须沿用下列编号，不要重复登记**；仅新发现的问题追加编号）：\n${ctx.pendingClarifications
        .map((c) => `- ${c.id}${c.related_ids?.length ? `（关联：${c.related_ids.join("、")}）` : ""} ${c.question}`)
        .join("\n")}`,
    );
  }
  if (ctx.userInput) parts.push(`用户补充说明/修改请求：\n${ctx.userInput}`);
  if (stage === "testcase-review" && ctx.previousReview) parts.push(ctx.previousReview);
  if (analyses.length) parts.push(`前置技能分析结果（按执行顺序）：\n${analyses.join("\n\n")}`);
  parts.push(`当前阶段：${stage}`);
  return parts.join("\n\n");
}

/**
 * 生成阶段执行前的「深度思考」思路大纲（Markdown 列表）。
 * 基于当前上下文（各阶段输入与知识检索命中）如实描述执行思路，三条执行通道
 * （Pi / LLM / 本地引擎）共用；随快照持久化，供阶段卡片上方的思考条展开回看。
 * 仅 THINKING_STAGES 中的阶段产出内容（需求澄清与内部需求解析不展示）。
 */
export function buildStageThinking(stage: WorkflowStage, ctx: StageContext): string {
  if (!THINKING_STAGES.has(stage)) return "";
  const reqCount = ctx.requirements?.length ?? 0;
  const featureCount = ctx.features?.length ?? 0;
  const pointCount = ctx.testPoints?.length ?? 0;
  const caseCount = ctx.testCases?.length ?? 0;
  const kbCount = ctx.knowledge?.length ?? 0;
  const lines: string[] = [];
  switch (stage) {
    case "prd-clarify":
      lines.push(
        ctx.requirementText ? "已读取需求原文（含上传文档解析结果），先判断这份需求能不能写出可执行、可判定的用例。" : "暂无需求原文，需要先向用户确认本次要测什么。",
        reqCount
          ? `上游需求解析已提取 ${reqCount} 条结构化需求，逐条核对描述、业务规则与约束的置信度，置信度低的字段列为待澄清。`
          : "上游需求解析未产出结构化需求，改为按原文逐句识别歧义、缺失上下文与不可判定的预期。",
        ctx.knowledge?.length
          ? `结合 ${ctx.knowledge.length} 条知识库命中判断哪些信息其实已有依据，避免把已有答案的问题再问一遍。`
          : "本次无知识库依据，凡需求未写明的规则都按待澄清处理。",
        "按影响面排序，只保留最关键的 3 个问题，每题给出可被业务方直接回答的具体选项或示例。",
      );
      break;
    case "prd-disassemble":
      lines.push(
        `已读取${reqCount ? ` ${reqCount} 条` : " "}结构化需求${ctx.clarifications ? "，并结合需求澄清问答记录" : ""}，澄清结论优先于原文中的歧义描述。`,
        "逐条需求提取输入 / 输出 / 业务规则与异常场景，标注外部依赖。",
        "保持功能点与来源需求 ID 的关联，便于后续覆盖分析与回溯。",
      );
      break;
    case "prd-to-rag-enhance":
      lines.push(
        "从功能点中提取关键业务词，组装知识库检索 Query。",
        `执行混合检索（向量语义 + 关键词，RRF 融合排序），命中 ${kbCount} 条相关知识。`,
        kbCount ? "结合检索到的历史知识与业务规则，推导业务依赖与风险提示。" : "知识库暂无相关内容，进入无增强 fallback，并在产出中标注。",
      );
      break;
    case "generate-testpoint":
      lines.push(
        `输入为 ${featureCount} 个功能点。`,
        "综合等价类划分、边界值分析、场景法等方法设计测试点，覆盖正常流程、边界与异常场景。",
        "按影响面标注 P0-P3 优先级，并统计需求覆盖缺口。",
      );
      break;
    case "generate-testcase":
      lines.push(
        `输入为 ${pointCount} 个测试点。`,
        "将测试点转化为可执行用例：前置条件 → 操作步骤（准备 / 执行 / 校验）→ 预期结果。",
        "关联来源测试点 ID，补充测试数据与后置条件，统一编号与优先级。",
      );
      break;
    case "testcase-review":
      lines.push(
        `待评审用例 ${caseCount} 条，逐条检查用例质量。`,
        "评审维度：覆盖完整性、步骤可执行性、预期明确性、边界与异常覆盖、去重冲突、规范符合性。",
        "问题按 high / medium / low 严重程度给出修复建议，并汇总通过 / 需修复数。",
      );
      break;
    default:
      return "";
  }
  return lines.map((l) => `- ${l}`).join("\n");
}

// ---------- 各阶段执行 ----------

export async function runPrdAnalysis(ctx: StageContext, hooks?: StageHooks): Promise<StageResult> {
  return withLlm<{ requirements: ParsedRequirement[] }>("prd-analysis", ctx, () => {
    const requirements = localParseRequirements(ctx.requirementText);
    return {
      data: { requirements },
      content: markdownRequirements(requirements),
    };
  }, hooks);
}

export async function runPrdClarify(ctx: StageContext, hooks?: StageHooks): Promise<StageResult> {
  return withLlm<ClarifyStageData>("prd-clarify", ctx, () => {
    // 降级通道同样要做相关性判定：否则未配置模型时闲聊输入会被当成需求，机械产出澄清问题。
    const relevance = localRelevance(ctx.requirementText);
    if (!relevance.relevant) {
      const notice =
        "这条信息看起来不是一个可测试的软件需求。请补充要测试的功能：它是什么、从哪里进入、正常和异常时分别应该怎样表现。";
      return {
        data: { relevant: false, questions: [], notice, relevant_confidence: relevance.confidence },
        content: markdownQuestions([], undefined, { relevant: false, notice }),
      };
    }
    const questions = localClarify(ctx.requirements ?? []);
    // 理解摘取需求原文首句作为占位；本地引擎无法区分原文与推断，把低置信字段列为「推断假设」。
    const firstLine = splitSectionsFirstLine(ctx.requirementText);
    const understanding = firstLine ? `已读取需求：${firstLine.slice(0, 120)}${firstLine.length > 120 ? "…" : ""}` : undefined;
    const assumptions = localAssumptions(ctx.requirements ?? []);
    return {
      data: { questions, relevant: true, understanding, assumptions, relevant_confidence: relevance.confidence },
      content: markdownQuestions(questions, undefined, { understanding, assumptions, relevant: true }),
    };
  }, hooks);
}

/** 需求原文首句（跳过标题行），用于本地引擎的占位理解。 */
function splitSectionsFirstLine(text: string): string {
  return text.split("\n").map((l) => l.trim()).find((l) => l && !l.startsWith("#")) ?? "";
}

const CLARIFY_FIELD_LABEL: Record<string, string> = {
  description: "功能描述",
  business_rules: "业务规则",
  constraints: "约束条件",
};

/** 把低置信字段整理为「推断假设」，让下游知道哪些结论没有原文依据（最多 8 条，避免淹没理解正文）。 */
function localAssumptions(requirements: ParsedRequirement[]): string[] {
  const out: string[] = [];
  for (const r of requirements) {
    for (const [field, conf] of Object.entries(r.confidence ?? {})) {
      if (conf >= 0.8) continue;
      out.push(`${r.id}「${r.feature}」的${CLARIFY_FIELD_LABEL[field] ?? field}原文未写明，按行业惯例推断，需确认`);
      if (out.length >= 8) return out;
    }
  }
  return out;
}

export async function runPrdDisassemble(ctx: StageContext, hooks?: StageHooks): Promise<StageResult> {
  return withLlm<{ features: Feature[] }>("prd-disassemble", ctx, () => {
    const features = localDisassemble(ctx.requirements ?? localParseRequirements(ctx.requirementText));
    return { data: { features }, content: markdownFeatures(features) };
  }, hooks);
}

export async function runRagEnhance(ctx: StageContext, hooks?: StageHooks): Promise<StageResult> {
  // 视觉增强：把检索命中的图片（按相关度取前 N 张）交给模型识别，补充界面/流程细节。
  // 加载失败自动降级纯文本（与原有行为一致），不阻断阶段流程。
  const picked = collectKnowledgeImages(ctx.knowledge ?? []);
  const visionImages = (await Promise.all(picked.map((img) => toModelImageUrl(img.url)))).filter(
    (url): url is string => Boolean(url),
  );
  return withLlm<{
    enhanced_requirements: Feature[];
    retrieved_knowledge: RetrievedKnowledge[];
    business_dependencies: string[];
    risk_hints: string[];
    image_findings?: string[];
  }>("prd-to-rag-enhance", ctx, () => {
    const knowledge = ctx.knowledge ?? [];
    const data = {
      enhanced_requirements: ctx.features ?? [],
      retrieved_knowledge: knowledge,
      business_dependencies: ["用户服务", "通知服务"],
      risk_hints: knowledge.length ? ["注意历史缺陷中的边界场景"] : ["知识库为空，建议先导入历史用例以提升质量 (MVP1 无增强)"],
      image_findings: [],
    };
    return { data, content: markdownEnhance(data) };
  }, hooks, visionImages.length ? { images: visionImages } : undefined);
}

export async function runGenerateTestPoint(ctx: StageContext, hooks?: StageHooks): Promise<StageResult> {
  return withLlm<{ test_points: TestPoint[]; coverage_summary: CoverageSummary }>(
    "generate-testpoint",
    ctx,
    () => {
      const features = ctx.features ?? [];
      const r = localTestPoints(features);
      return { data: r, content: markdownTestPoints(r.test_points, r.coverage_summary) };
    },
    hooks,
  );
}

/** generate-testcase 阶段的产出数据（全新生成与增量修订共用，修订时 test_cases 为空、revision 有值）。 */
interface TestCaseStageData {
  test_cases?: TestCase[];
  coverage_summary?: TestCaseCoverage;
  revision?: CaseRevisionOutput;
  pending_clarifications?: ClarificationItem[];
}

/** 生成后自查关注的格式类问题代码：模型带清单重试一次即可修复的（本地校验零成本）。 */
const SELF_CHECK_FORMAT_CODES = new Set([
  "steps_too_few",
  "empty_expected",
  "vague_expected",
  "vague_action",
  "invalid_link",
  "duplicate_case_id",
  "duplicate_case",
]);

export async function runGenerateTestCase(ctx: StageContext, hooks?: StageHooks): Promise<StageResult> {
  let result = await withLlm<TestCaseStageData>(
    "generate-testcase",
    ctx,
    () => {
      const cases = localTestCases(ctx.testPoints ?? []);
      return { data: { test_cases: cases }, content: markdownCases(cases) };
    },
    hooks,
  );
  // 生成后立即程序化自查（V3.2 step6_validator 思路）：本地门禁查格式类硬伤，
  // 有则带问题清单立即重试一次，避免拖到评审阶段才发现再走更长的修复轮。
  // 仅 LLM 通道 + 全新生成（非增量修订）时执行；重试不再透传 onDelta（前端已展示首轮产出，
  // 重复推送会造成内容翻倍），完成后以最终内容整体替换。
  if (result.usedLlm) {
    const first = (result.data ?? {}) as TestCaseStageData;
    if (!first.revision && first.test_cases?.length) {
      const findingsOf = (cases: TestCase[]) =>
        runQualityGate(cases, ctx.testPoints ?? [], undefined, undefined, ctx.knowledgeSourceIndex).findings.filter(
          (f) => SELF_CHECK_FORMAT_CODES.has(f.code) && f.severity !== "minor",
        );
      const findings = findingsOf(first.test_cases);
      if (findings.length) {
        hooks?.onRetry?.(1, 2);
        const fixCtx: StageContext = {
          ...ctx,
          userInput: [
            (ctx.userInput ?? "").trim(),
            "## 生成自查问题清单（本地程序化校验发现，本次输出必须逐条修复后重新输出完整 test_cases）",
            ...findings.slice(0, 30).map((f) => `- [${f.code}] ${f.subject}：${f.title}。${f.suggestion}`),
          ]
            .filter(Boolean)
            .join("\n"),
        };
        const retryHooks: StageHooks | undefined = hooks ? { onThinking: hooks.onThinking } : undefined;
        // 自查重试是优化项：失败不推翻已成功的首轮产出（本轮策略下 withLlm 失败会抛错，需兜住）
        let retryCases: TestCase[] | undefined;
        try {
          const retry = await withLlm<TestCaseStageData>("generate-testcase", fixCtx, () => {
            const cases = localTestCases(ctx.testPoints ?? []);
            return { data: { test_cases: cases }, content: markdownCases(cases) };
          }, retryHooks);
          retryCases = retry.usedLlm ? ((retry.data ?? {}) as TestCaseStageData).test_cases : undefined;
        } catch (retryErr) {
          console.warn("[generate-testcase] 自查修复重试失败，保留首轮结果:", (retryErr as Error).message);
        }
        if (retryCases?.length && findingsOf(retryCases).length < findings.length) {
          const retryData = { ...(first as Record<string, unknown>), test_cases: retryCases } as TestCaseStageData;
          result = { ...result, data: retryData, content: renderStageMarkdown("generate-testcase", retryData) };
        }
      }
    }
  }
  // 增量修订：把模型变更集合并回全量存量（updated 按存量 ID 替换并递增版本、new 以 R- 临时编号追加、
  // 废弃移出列表但记入日志、冲突转待澄清），覆盖摘要按测试点全集重算后整体重渲染文稿。
  const stageData = (result.data ?? {}) as TestCaseStageData;
  const rev = stageData.revision;
  if (rev && ctx.revision) {
    const merged = mergeCaseRevision(
      ctx.revision.allCases,
      rev,
      stageData.pending_clarifications ?? [],
      ctx.revision.request,
      new Set(ctx.revision.relatedCases.map((c) => c.id)),
      nowIso(),
    );
    const { revision: _dropped, ...rest } = stageData;
    const data = {
      ...rest,
      test_cases: merged.cases,
      revision_log: merged.log,
      pending_clarifications: merged.pending,
      coverage_summary: recomputeCoverage(merged.cases, ctx.testPoints ?? []),
    };
    return { ...result, data, content: renderStageMarkdown("generate-testcase", data) };
  }
  return result;
}

export async function runTestcaseReview(ctx: StageContext, hooks?: StageHooks): Promise<StageResult> {
  const cases = ctx.testCases ?? [];
  const points = ctx.testPoints ?? [];
  // 门禁前置：全局对账先由确定性规则算完，作为「已核实结论」注入评审 prompt（单请求与分片共用）。
  const gate = runQualityGate(cases, points, ctx.requirements, ctx.pendingClarifications, ctx.knowledgeSourceIndex);
  const result = await runReviewModel(ctx, hooks, gate);
  // 门禁/评审不达标时先自动完善（最多 MAX_REPAIR_ROUNDS 轮），仍不达标再交给人工。
  const { patchedCases, repairLog, revisionLogs, ctx: repairedCtx } = await autoRepairCases(ctx, hooks);
  const attached = attachQualityGate(result, repairedCtx, repairLog);
  if (patchedCases) return { ...attached, patchedCases, revisionLogs };
  return attached;
}

/** 分片评审的模型输出契约：只交语义结论，summary / coverage 由本地装配。 */
interface ShardReviewOut {
  review_results: CaseReview[];
  pending_clarifications?: ClarificationItem[];
}

/**
 * 评审模型调用：门禁前置 + 投影片头 + 本地装配（SKILL.md 分片契约对单请求同样生效）。
 * 用例 JSON 不超过 REVIEW_SINGLE_MAX 时单请求直评（单片）；超过则按预算分片并发评审。
 */
async function runReviewModel(
  ctx: StageContext,
  hooks: StageHooks | undefined,
  gate: ReturnType<typeof runQualityGate>,
): Promise<StageResult> {
  const cases = ctx.testCases ?? [];
  const tokens = estimateTokens(JSON.stringify(cases));
  const shards = tokens <= REVIEW_SINGLE_MAX ? [cases] : splitCasesByBudget(cases, REVIEW_SHARD_CASE_BUDGET);
  const shared = {
    nameIndex: capText(cases.map((c) => `- ${c.id} ${c.name}`).join("\n"), 2_000),
    gateFacts: formatGateFacts(gate),
    requirementDigest: capText(projectRequirementDigest(ctx.requirements), 3_000),
    featureDigest: capText(projectFeatureDigest(ctx.rawFeatures ?? ctx.features), 1_500),
  };
  if (shards.length === 1) {
    const shardCtx = buildReviewShardContext(ctx, cases, 1, 1, shared);
    const r = await withLlm<ShardReviewOut>("testcase-review", shardCtx, () => toShardOut(localReview(cases, shardCtx.testPoints ?? ctx.testPoints ?? [])), hooks);
    return assembleReviewReport([r as StageResult & { data: ShardReviewOut }], cases, gate, "testcase-review");
  }
  hooks?.onThinking?.(`\n用例较多，分 ${shards.length} 片评审（每片只带必要上下文，避免单次请求超限）。`);
  const results: Array<StageResult & { data: ShardReviewOut }> = [];
  let done = 0;
  for (let i = 0; i < shards.length; i += REVIEW_CONCURRENCY) {
    const batch = shards.slice(i, i + REVIEW_CONCURRENCY);
    const settled = await Promise.all(
      batch.map((shard, j) => {
        const shardCtx = buildReviewShardContext(ctx, shard, i + j + 1, shards.length, shared);
        return withLlm<ShardReviewOut>(
          "testcase-review",
          shardCtx,
          () => toShardOut(localReview(shard, shardCtx.testPoints ?? [])),
          // 分片输出是 JSON 而非正文：不透传 onDelta（并发片增量会交错，最终报告整体渲染走模拟流式），
          // 思考增量与重试/心跳信号保留。单片路径保留完整 hooks（含正文流式）。
          hooks ? { onThinking: hooks.onThinking, onRetry: hooks.onRetry, onCallStart: hooks.onCallStart } : undefined,
        ) as Promise<StageResult & { data: ShardReviewOut }>;
      }),
    );
    results.push(...settled);
    done += batch.length;
    hooks?.onThinking?.(`\n评审分片 ${done}/${shards.length} 完成。`);
  }
  return assembleReviewReport(results, cases, gate, `testcase-review × ${shards.length} 片`);
}

/** localReview 全量报告 → 分片契约（本地引擎兜底与 LLM 输出同构）。 */
function toShardOut(report: ReviewReport): { data: ShardReviewOut; content: string } {
  return {
    data: { review_results: report.review_results ?? [], pending_clarifications: report.pending_clarifications },
    content: "",
  };
}

/** 组装分片评审上下文：本片用例 + 引用测试点 + 瘦身增强结论 + 分片元信息。 */
function buildReviewShardContext(
  ctx: StageContext,
  shard: TestCase[],
  shardIndex: number,
  shardCount: number,
  shared: { nameIndex: string; gateFacts: string; requirementDigest: string; featureDigest: string },
): StageContext {
  const points = ctx.testPoints ?? [];
  const referencedIds = new Set(shard.flatMap((c) => c.linked_test_point_ids ?? []));
  const referenced = points.filter((p) => referencedIds.has(p.id));
  // 测试点投影：评审只核对断言与口径，砍掉 title 等可选冗余字段，控制片头体量。
  const projectPoints = (list: TestPoint[]): TestPoint[] =>
    list.map((p) => ({ ...p, title: undefined }));
  const effectivePoints = referenced.length ? referenced : points.slice(0, 20);
  return {
    ...ctx,
    testCases: shard,
    testPoints: projectPoints(effectivePoints),
    ragEnhance: ctx.ragEnhance
      ? {
          business_dependencies: ctx.ragEnhance.business_dependencies,
          risk_hints: ctx.ragEnhance.risk_hints,
          image_findings: ctx.ragEnhance.image_findings,
        }
      : undefined,
    shardInfo: { shardIndex, shardCount, ...shared },
  };
}

/** 合并装配：语义结论按片序拼接；覆盖缺口记录由门禁 findings 合成；summary 本地计数。 */
function assembleReviewReport(
  results: Array<StageResult & { data: ShardReviewOut }>,
  cases: TestCase[],
  gate: ReturnType<typeof runQualityGate>,
  skillName: string,
): StageResult {
  const reviewResults: CaseReview[] = [];
  const pending: ClarificationItem[] = [];
  for (const r of results) {
    reviewResults.push(...(r.data.review_results ?? []));
    pending.push(...(r.data.pending_clarifications ?? []));
  }
  const coverageFindings = gate.findings.filter((f) =>
    f.code === "uncovered_test_point" || f.code === "uncovered_test_point_declared" || f.code === "uncovered_requirement",
  );
  if (coverageFindings.length) {
    reviewResults.push({
      case_id: "-",
      case_name: "覆盖缺口",
      issues: coverageFindings.map((f) => ({
        type: "coverage_gap",
        severity: f.severity === "blocker" ? "high" : f.severity === "major" ? "medium" : "low",
        description: `${f.subject === "-" ? "" : `${f.subject} `}${f.title}：${f.detail}`,
        suggestion: f.suggestion,
      })),
    });
  }
  const needFix = reviewResults.filter((r) => r.issues?.length && r.case_id !== "-").length;
  const report: ReviewReport = {
    review_results: reviewResults,
    summary: { total_cases: cases.length, passed: cases.length - needFix, need_fix: needFix },
    ...(pending.length ? { pending_clarifications: dedupeClarifications(pending) } : {}),
  };
  const via = results.find((r) => r.via)?.via;
  return {
    stage: "testcase-review",
    content: markdownReview(report),
    data: report,
    tokenUsage: results.reduce((sum, r) => sum + r.tokenUsage, 0),
    durationMs: results.reduce((sum, r) => sum + r.durationMs, 0),
    usedLlm: results.some((r) => r.usedLlm),
    skillName,
    via,
    streamed: results.some((r) => r.streamed),
  };
}

/** 按预算贪心切片：单片累计 token 达 REVIEW_SHARD_CASE_BUDGET 即封片，超预算的单条自成一片。 */
function splitCasesByBudget(cases: TestCase[], budgetTokens: number): TestCase[][] {
  const shards: TestCase[][] = [];
  let current: TestCase[] = [];
  let used = 0;
  for (const tc of cases) {
    const size = estimateTokens(JSON.stringify(tc));
    if (current.length && used + size > budgetTokens) {
      shards.push(current);
      current = [];
      used = 0;
    }
    current.push(tc);
    used += size;
  }
  if (current.length) shards.push(current);
  return shards;
}

/** 门禁前置：把确定性结论压成几行事实，模型据此跳过全局对账、也不再重复报告已登记问题。 */
function formatGateFacts(gate: ReturnType<typeof runQualityGate>): string {
  const s = gate.stats;
  const dist = (Object.keys(s.distribution) as Array<keyof typeof s.distribution>)
    .filter((k) => s.distribution[k] > 0)
    .map((k) => `${k} ${s.distribution[k]}（${Math.round((s.distributionRates[k] ?? 0) * 100)}%）`)
    .join("、");
  const lines = [
    `测试点覆盖：${s.coveredTestPoints}/${s.totalTestPoints}${s.uncoveredTestPointIds.length ? `（未覆盖：${s.uncoveredTestPointIds.join("、")}）` : ""}`,
    s.requirementCoverage
      ? `需求覆盖：${s.requirementCoverage.covered}/${s.requirementCoverage.total}${s.requirementCoverage.uncoveredIds.length ? `（未覆盖：${s.requirementCoverage.uncoveredIds.join("、")}）` : ""}`
      : "需求覆盖：（无结构化需求可对账）",
    `用例总数：${s.totalCases}；类型分布：${dist || "（空）"}`,
  ];
  const registered = gate.findings
    .filter((f) => f.severity !== "minor" && f.subject !== "-")
    .slice(0, 15)
    .map((f) => `${f.subject}：${f.title}`);
  if (registered.length) {
    lines.push(`系统已登记的问题（无需重复报告；但你仍可补充其未发现的语义问题）：\n${registered.map((l) => `- ${l}`).join("\n")}`);
  }
  return lines.join("\n");
}

/** 结构化需求投影：只保留评审判断忠实性所需的字段，砍掉 confidence 等元数据。 */
export function projectRequirementDigest(requirements?: ParsedRequirement[]): string {
  if (!requirements?.length) return "";
  return requirements
    .map((r) => {
      const rules = (r.business_rules ?? []).map(itemText);
      const parts = [
        `- ${r.id}「${r.feature}」${itemText(r.description ?? "")}`,
        rules.length ? `规则：${rules.join("；")}` : "",
        (r.constraints ?? []).length ? `约束：${(r.constraints ?? []).map(itemText).join("；")}` : "",
      ].filter(Boolean);
      return parts.join("｜");
    })
    .join("\n");
}

/** 原始版功能点投影（不含增强知识）：评审对照需求口径用，描述截断防膨胀。 */
export function projectFeatureDigest(features?: Feature[]): string {
  if (!features?.length) return "";
  return features
    .map((f) => {
      const rules = (f.business_rules ?? []).map(itemText).slice(0, 4);
      return `- ${f.id}「${f.module ?? ""} / ${f.name}」${itemText(f.description ?? "").slice(0, 120)}${rules.length ? `｜规则：${rules.join("；")}` : ""}`;
    })
    .join("\n");
}

/** 分片评审 prompt：片头共享上下文 + 本片用例 + 本片引用的测试点。 */
function buildReviewShardPrompt(ctx: StageContext): string {
  const info = ctx.shardInfo!;
  const parts: string[] = [];
  parts.push(
    `【分片评审】全量共 ${info.shardCount} 片，本次为第 ${info.shardIndex} 片：你只看到部分用例。` +
      `覆盖度/分布等全局数字已由系统程序化核实（见下方「系统已核实结论」），禁止自行统计或输出 summary / coverage_summary。`,
  );
  if (info.requirementDigest) parts.push(`需求（结构化投影）：\n${info.requirementDigest}`);
  if (info.featureDigest) parts.push(`功能点（原始拆解投影）：\n${info.featureDigest}`);
  if (ctx.ragEnhance) {
    const rag = ctx.ragEnhance;
    const lines = [
      ...(rag.business_dependencies ?? []).map((d) => `- ${itemText(d)}`),
      ...(rag.risk_hints ?? []).map((r) => `- ${itemText(r)}`),
    ];
    if (lines.length) parts.push(`业务上下游与风险提示：\n${lines.join("\n")}`);
    if (rag.image_findings?.length) {
      parts.push(`图片发现（检索阶段读图结论）：\n${rag.image_findings.map((f) => `- ${itemText(f)}`).join("\n")}`);
    }
  }
  if (ctx.clarifications) parts.push(`需求澄清问答记录：\n${ctx.clarifications}`);
  if (ctx.clarifyHistory?.length) {
    // 分片头部只带最相关的 10 条历史口径：片头每片重复，全量 30 条会随片数放大。
    parts.push(
      `项目级已澄清结论（节选，与会话内澄清记录或需求冲突时，一律以会话内最新澄清为准）：\n${ctx.clarifyHistory.slice(0, 10).map((c) => `- 问：${c.question}　答：${c.answer}`).join("\n")}`,
    );
  }
  if (ctx.pendingClarifications?.length) {
    parts.push(
      `上游已登记的待澄清项（**同一问题必须沿用下列编号，不要重复登记**；仅新发现的问题追加编号）：\n${ctx.pendingClarifications.map((c) => `- ${c.id}${c.related_ids?.length ? `（关联：${c.related_ids.join("、")}）` : ""} ${c.question}`).join("\n")}`,
    );
  }
  parts.push(`系统已核实结论（程序化对账，以此为准）：\n${info.gateFacts}`);
  parts.push(`全量用例名称索引（跨片重复比对用；与本片用例疑似实质重复的，标 duplicate_suspect 并在描述中给出对方 ID）：\n${info.nameIndex}`);
  if (ctx.testPoints?.length) parts.push(`本片用例引用的测试点：\n${JSON.stringify(ctx.testPoints)}`);
  parts.push(`本片待评审测试用例（共 ${ctx.testCases?.length ?? 0} 条，逐条评审）：\n${JSON.stringify(ctx.testCases)}`);
  if (ctx.userInput) parts.push(`用户补充说明/修改请求：\n${ctx.userInput}`);
  if (ctx.previousReview) parts.push(ctx.previousReview);
  parts.push(`当前阶段：testcase-review`);
  return parts.join("\n\n");
}


/**
 * 修复轮瘦身基底：投影版需求 + 原始功能点 + 测试点全集 + 澄清口径。
 * 不含用例全文（repair 指令另行携带）、PRD 原文与增强知识（与用例 JSON 高度同源）。
 */
export function buildRepairBasePrompt(ctx: StageContext): string {
  const parts: string[] = [];
  const requirementDigest = capText(projectRequirementDigest(ctx.requirements), 3_000);
  if (requirementDigest) parts.push(`需求（结构化投影）：\n${requirementDigest}`);
  const featureDigest = capText(projectFeatureDigest(ctx.rawFeatures ?? ctx.features), 3_000);
  if (featureDigest) parts.push(`功能点（原始拆解投影）：\n${featureDigest}`);
  if (ctx.testPoints?.length) parts.push(`测试点：\n${JSON.stringify(ctx.testPoints)}`);
  if (ctx.ragEnhance) {
    const rag = ctx.ragEnhance;
    const lines = [
      ...(rag.business_dependencies ?? []).map((d) => `- ${itemText(d)}`),
      ...(rag.risk_hints ?? []).map((r) => `- ${itemText(r)}`),
      ...(rag.image_findings ?? []).map((f) => `- ${itemText(f)}`),
    ];
    if (lines.length) parts.push(`知识库增强结论（业务上下游 / 风险 / 图片发现）：\n${lines.join("\n")}`);
  }
  if (ctx.clarifications) parts.push(`需求澄清问答记录：\n${ctx.clarifications}`);
  if (ctx.clarifyHistory?.length) {
    parts.push(
      `项目级已澄清结论（与会话内澄清记录或需求冲突时，一律以会话内最新澄清为准）：\n${ctx.clarifyHistory.map((c) => `- 问：${c.question}　答：${c.answer}`).join("\n")}`,
    );
  }
  if (ctx.pendingClarifications?.length) {
    parts.push(
      `上游已登记的待澄清项（沿用下列编号，不要重复登记；仅新发现的问题追加编号）：\n${ctx.pendingClarifications.map((c) => `- ${c.id}${c.related_ids?.length ? `（关联：${c.related_ids.join("、")}）` : ""} ${c.question}`).join("\n")}`,
    );
  }
  if (ctx.userInput) parts.push(`用户补充说明/修改请求：\n${ctx.userInput}`);
  parts.push(`当前阶段：generate-testcase（自动修复）`);
  return parts.join("\n\n");
}

/** 自动修复轮次上限：两轮后仍不达标即停止，避免无限重试烧 token。 */
const MAX_REPAIR_ROUNDS = 2;

/**
 * 自动修复循环：复算门禁 → 若有可修复问题则回喂生成技能 → 再复算。
 * 只在确实存在「可修复问题」（阻断 / 边界不成套 / 类型分布）时触发；无模型配置时直接跳过。
 */
async function autoRepairCases(
  ctx: StageContext,
  hooks?: StageHooks,
): Promise<{ patchedCases?: TestCase[]; repairLog: RepairLogEntry[]; revisionLogs: CaseRevisionLog[]; ctx: StageContext }> {
  let cases = ctx.testCases ?? [];
  const testPoints = ctx.testPoints ?? [];
  if (!cases.length || !testPoints.length) return { repairLog: [], revisionLogs: [], ctx };
  let current: StageContext = ctx;
  const repairLog: RepairLogEntry[] = [];
  const revisionLogs: CaseRevisionLog[] = [];
  let patched = false;

  for (let round = 1; round <= MAX_REPAIR_ROUNDS; round++) {
    const gate = runQualityGate(cases, testPoints, ctx.requirements, ctx.pendingClarifications, ctx.knowledgeSourceIndex);
    const targets = repairableFindings(gate);
    if (!targets.length) break;

    // 修复不产生正文流，经「深度思考」通道提示进度，避免用户以为是卡住。
    hooks?.onThinking?.(`\n质量门禁未通过（阻断 ${gate.blockerCount} / 必改 ${gate.majorCount}），开始第 ${round} 轮自动修复。`);
    const started = Date.now();
    const outcome: RepairOutcome = await repairTestCases({
      // 瘦身基底：投影版需求/功能点 + 测试点，不含用例全文（repair 指令自带）与 PRD/增强知识，
      // 消除此前 basePrompt 与指令各注入一份全量用例的双写。
      basePrompt: buildRepairBasePrompt(current),
      cases,
      findings: targets,
      testPoints,
      modelId: ctx.stageConfig?.modelId,
      projectId: ctx.projectId || null,
      round,
    });
    if (!outcome.cases) {
      repairLog.push({
        round,
        findingsBefore: { blocker: gate.blockerCount, major: gate.majorCount, minor: gate.minorCount },
        addressed: targets.map((f) => f.title),
        outcome: "failed",
        durationMs: Date.now() - started,
      });
      break;
    }
    const before = JSON.stringify(cases);
    cases = outcome.cases;
    const changed = JSON.stringify(cases) !== before;
    const nextGate = runQualityGate(cases, testPoints, ctx.requirements, ctx.pendingClarifications, ctx.knowledgeSourceIndex);
    repairLog.push({
      round,
      findingsBefore: { blocker: gate.blockerCount, major: gate.majorCount, minor: gate.minorCount },
      addressed: targets.map((f) => f.title),
      outcome: changed ? "applied" : "unchanged",
      durationMs: Date.now() - started,
      findingsAfter: { blocker: nextGate.blockerCount, major: nextGate.majorCount },
    });
    patched = patched || changed;
    if (outcome.revisionLog) revisionLogs.push(outcome.revisionLog);
    // 修复产出的用例作为后续评审的输入（并回写快照），待澄清项一并带回下一轮。
    current = {
      ...current,
      testCases: cases,
      pendingClarifications: outcome.clarifications.length ? outcome.clarifications : current.pendingClarifications,
    };
    if (!changed || nextGate.blockerCount === 0) break;
  }
  return { patchedCases: patched ? cases : undefined, repairLog, revisionLogs, ctx: current };
}

/**
 * 评审产出后追加程序化质量门禁：模型的覆盖/分布数字可能算错，这里用确定性规则复算并覆盖，
 * 同时把门禁结论渲染进评审文稿，供 UI 与落库闸门共同使用。
 */
function attachQualityGate(result: StageResult, ctx: StageContext, repairLog: RepairLogEntry[] = []): StageResult {
  const testCases = ctx.testCases ?? [];
  const testPoints = ctx.testPoints ?? [];
  // 待澄清项可能来自测试点阶段（generated test_points 的声明），也可能由评审阶段补充；按 ID 合并去重。
  const declaredClarifications = [
    ...(ctx.pendingClarifications ?? []),
    ...(Array.isArray((result.data as ReviewReport | undefined)?.pending_clarifications)
      ? ((result.data as ReviewReport).pending_clarifications as ClarificationItem[])
      : []),
  ];
  const clarifications = dedupeClarifications(declaredClarifications);
  const gate = runQualityGate(testCases, testPoints, ctx.requirements, clarifications, ctx.knowledgeSourceIndex);
  const report = (result.data ?? {}) as ReviewReport;
  // 覆盖统计改由门禁复算，避免模型估算数字与逐条对账不一致。
  const coverage: ReviewCoverage = {
    ...(report.coverage_summary ?? {}),
    test_point_coverage: {
      total: gate.stats.totalTestPoints,
      covered: gate.stats.coveredTestPoints,
      uncovered_ids: gate.stats.uncoveredTestPointIds,
      rate: gate.stats.testPointRate,
    },
    distribution: Object.fromEntries(
      (Object.keys(gate.stats.distribution) as Array<keyof typeof gate.stats.distribution>).map((key) => {
        const count = gate.stats.distribution[key];
        const rate = gate.stats.distributionRates[key] ?? 0;
        const target = DISTRIBUTION_TARGET[key] ?? 0;
        return [key, { count, rate, target, ok: rate + 1e-9 >= target }];
      }),
    ),
    cases_vs_target: (() => {
      const target = caseCountTarget(gate.stats.totalTestPoints);
      return {
        cases: gate.stats.totalCases,
        target_min: target.min,
        target_ideal: target.ideal,
        ok: gate.stats.totalCases >= target.min,
      };
    })(),
    ...(gate.stats.requirementCoverage
      ? {
          requirement_coverage: {
            total: gate.stats.requirementCoverage.total,
            covered: gate.stats.requirementCoverage.covered,
            uncovered_ids: gate.stats.requirementCoverage.uncoveredIds,
            rate: gate.stats.requirementCoverage.total
              ? gate.stats.requirementCoverage.covered / gate.stats.requirementCoverage.total
              : 1,
          },
        }
      : {}),
    conclusion: gate.passed
      ? `程序化校验通过（阻断 ${gate.blockerCount} / 必改 ${gate.majorCount} / 优化 ${gate.minorCount}）`
      : `程序化校验未通过：${gate.blockerCount} 项阻断，需修复后才能落库`,
  };
  const merged: ReviewReport = {
    ...report,
    coverage_summary: coverage,
    quality_gate: gate,
    ...(clarifications.length ? { pending_clarifications: clarifications } : {}),
    ...(repairLog.length ? { repair_log: repairLog } : {}),
  };
  const repairSection = renderRepairLog(repairLog, gate);
  const applied = repairLog.filter((r) => r.outcome === "applied").length;
  // 修复后的正文上方标明口径：上面的问题清单来自修复前，下面的门禁数字是修复后复算的。
  const repairBanner = applied
    ? `> 本轮评审发现的问题已由系统自动修复 ${applied} 轮。\n> 上文「评审报告」记录的是**修复前**发现的问题；下方「质量门禁」的覆盖与分布是**修复后**的复算结果。\n\n`
    : "";
  return {
    ...result,
    data: merged,
    content: `${repairBanner}${result.content}

${renderGateMarkdown(gate)}${repairSection ? `\n\n${repairSection}` : ""}`,
  };
}

/** 渲染自动修复记录：让用户看到系统自己改了什么、还剩什么需要人回答。 */
function renderRepairLog(log: RepairLogEntry[], gate: ReturnType<typeof runQualityGate>): string {
  if (!log.length) return "";
  const lines = ["## 自动修复记录", ""];
  for (const entry of log) {
    const label =
      entry.outcome === "applied"
        ? "已修复"
        : entry.outcome === "unchanged"
          ? "模型未产生改动"
          : "修复失败（沿用原用例）";
    lines.push(
      `- 第 ${entry.round} 轮：${label}（${Math.round(entry.durationMs / 1000)}s）· 修复前 阻断 ${entry.findingsBefore.blocker} / 必改 ${entry.findingsBefore.major}` +
        (entry.findingsAfter ? ` → 修复后 阻断 ${entry.findingsAfter.blocker} / 必改 ${entry.findingsAfter.major}` : ""),
    );
    for (const item of entry.addressed.slice(0, 8)) lines.push(`  - ${item}`);
    if (entry.addressed.length > 8) lines.push(`  - …共 ${entry.addressed.length} 项`);
  }
  lines.push("");
  if (!gate.passed) {
    lines.push(
      "### 需要人工补充",
      "",
      "自动修复后仍有阻断项，且这些多属业务口径缺失（知识库与需求都没有明确答案）。请补充下列信息，或在对话框发送修改说明后重跑本阶段：",
      "",
    );
  }
  return lines.join("\n");
}

/** 问题文本的字符 bigram 集合：用于判断两处声明是否是同一个待澄清问题。 */
function questionBigrams(text: string): Set<string> {
  const clean = (text ?? "").replace(/[\s\p{P}\p{S}]/gu, "").toLowerCase();
  const set = new Set<string>();
  for (let i = 0; i < clean.length - 1; i++) set.add(clean.slice(i, i + 2));
  return set;
}

function jaccard(a: Set<string>, b: Set<string>): number {
  if (!a.size || !b.size) return 0;
  let inter = 0;
  for (const g of a) if (b.has(g)) inter++;
  return inter / (a.size + b.size - inter);
}

/**
 * 合并多处来源的待澄清项。
 * 三个阶段会各自从 T-01 开始编号，同一问题也会被重复描述（措辞不同），
 * 因此按「问题文本 bigram 相似度 + 关联 ID 交叠」合并，最后统一重编号。
 */
export function dedupeClarifications(items: ClarificationItem[]): ClarificationItem[] {
  const groups: Array<{ item: ClarificationItem; grams: Set<string> }> = [];
  for (const raw of items) {
    const question = (raw.question ?? "").trim();
    if (!question) continue;
    const grams = questionBigrams(question);
    const related = new Set(raw.related_ids ?? []);
    const match = groups.find((g) => {
      const sim = jaccard(grams, g.grams);
      if (sim >= 0.5) return true;
      const shared = (g.item.related_ids ?? []).some((id) => related.has(id));
      // 实测同一问题的不同措辞 bigram Jaccard 在 0.19~0.30 之间，共享关联 ID 时放宽到 0.15。
      return shared && sim >= 0.15;
    });
    if (!match) {
      groups.push({ item: { ...raw, question }, grams });
      continue;
    }
    // 同一问题被多处声明：合并关联 ID（保留较长的问题描述作为正文），severity 取更严格者
    const merged = match.item;
    const allRelated = new Set([...(merged.related_ids ?? []), ...related]);
    match.item = {
      ...merged,
      question: question.length > merged.question.length ? question : merged.question,
      reason: merged.reason ?? raw.reason,
      related_ids: allRelated.size ? [...allRelated] : undefined,
      severity: merged.severity === "blocking" || raw.severity === "blocking" ? "blocking" : merged.severity,
    };
  }
  // 全局重编号：合并后消除三个阶段各自从 T-01 起的编号冲突。
  return groups.map((g, i) => ({ ...g.item, id: `T-${String(i + 1).padStart(2, "0")}` }));
}



export const STAGE_RUNNERS: Record<WorkflowStage, (ctx: StageContext, hooks?: StageHooks) => Promise<StageResult>> = {
  "prd-analysis": runPrdAnalysis,
  "prd-clarify": runPrdClarify,
  "prd-disassemble": runPrdDisassemble,
  "prd-to-rag-enhance": runRagEnhance,
  "generate-testpoint": runGenerateTestPoint,
  "generate-testcase": runGenerateTestCase,
  "testcase-review": runTestcaseReview,
  confirm: async (ctx) => ({
    stage: "confirm",
    content: "# 人工确认\n\n请在右侧面板勾选用例并执行「批量确认」完成落库。",
    data: { confirmed: 0, ignored: 0 },
    tokenUsage: 0,
    durationMs: 0,
    usedLlm: false,
    skillName: "confirm",
  }),
};

export function runStage(stage: WorkflowStage, ctx: StageContext, hooks?: StageHooks): Promise<StageResult> {
  return STAGE_RUNNERS[stage](ctx, hooks);
}

// ---------- Markdown 渲染 ----------

export function renderStageMarkdown(stage: WorkflowStage, data: unknown): string {
  try {
    switch (stage) {
      case "prd-analysis":
        return markdownRequirements((data as { requirements: ParsedRequirement[] }).requirements ?? []);
      case "prd-clarify":
        return renderClarifyContent((data ?? {}) as ClarifyStageData);
      case "prd-disassemble":
        return markdownFeatures((data as { features: Feature[] }).features ?? []);
      case "prd-to-rag-enhance":
        return markdownEnhance(
          data as { retrieved_knowledge: RetrievedKnowledge[]; risk_hints: string[]; business_dependencies: string[] },
        );
      case "generate-testpoint": {
        const d = data as { test_points: TestPoint[]; coverage_summary: CoverageSummary };
        return markdownTestPoints(d.test_points ?? [], d.coverage_summary ?? EMPTY_COVERAGE);
      }
      case "generate-testcase": {
        const d = data as { test_cases: TestCase[]; coverage_summary?: TestCaseCoverage; revision_log?: CaseRevisionLog };
        return markdownCases(d.test_cases ?? [], d.coverage_summary, d.revision_log);
      }
      case "testcase-review":
        return markdownReview(data as ReviewReport);
      default:
        return "```json\n" + JSON.stringify(data, null, 2) + "\n```";
    }
  } catch {
    return "# 阶段产出\n\n```json\n" + JSON.stringify(data, null, 2) + "\n```";
  }
}


function markdownRequirements(reqs: ParsedRequirement[]): string {
  const lines = ["# 需求解析结果", "", `共解析出 ${reqs.length} 条结构化需求。`, ""];
  for (const r of reqs) {
    lines.push(`## ${r.id} · ${r.module} / ${r.feature}`);
    lines.push(`- 描述：${r.description}`);
    lines.push(`- 优先级：${r.priority}`);
    if (r.business_rules.length) lines.push(`- 业务规则：${r.business_rules.join("；")}`);
    if (r.constraints.length) lines.push(`- 约束条件：${r.constraints.join("；")}`);
    const low = Object.entries(r.confidence).filter(([, c]) => c < 0.8).map(([k]) => k);
    if (low.length) lines.push(`- 待澄清字段：${low.join("、")}`);
    lines.push("");
  }
  return lines.join("\n");
}

function markdownQuestions(
  qs: ClarifyQuestion[],
  additional?: string,
  meta?: { understanding?: string; assumptions?: string[]; relevant?: boolean; notice?: string },
): string {
  const lines: string[] = [];
  const understanding = meta?.understanding?.trim();
  if (understanding) lines.push("## 需求理解", "", understanding, "");
  // 推断假设单列：与理解正文分开，读者能一眼区分「原文说的」与「系统补的」。
  const assumptions = (meta?.assumptions ?? []).map((a) => String(a).trim()).filter(Boolean);
  if (assumptions.length) {
    lines.push("### 推断假设（原文未写明，按行业惯例补全，需确认）", "");
    for (const a of assumptions) lines.push(`- ${a}`);
    lines.push("");
  }
  if (meta?.relevant === false) {
    lines.push("# 需求澄清", "", meta.notice?.trim() || "当前输入与测试用例生成无关，请补充要测试的需求后重试。", "");
    return lines.join("\n");
  }
  lines.push("# 需求澄清问题", "", qs.length ? `本轮共 ${qs.length} 个问题：` : "当前无需澄清，字段置信度均已达标。", "");
  qs.forEach((q, i) => {
    lines.push(`${i + 1}. 【${q.priority}】${q.question}  _(${q.field})_`);
    const answer = q.answer?.trim();
    if (answer) lines.push(`   回答：${answer}`);
  });
  const extra = additional?.trim();
  if (extra) {
    if (lines[lines.length - 1] !== "") lines.push("");
    lines.push("## 补充说明", "", extra);
  }
  return lines.join("\n");
}

/** 需求澄清阶段的文稿渲染（含需求理解、用户回答与补充说明），供表单确认时同步快照内容。 */
export function renderClarifyContent(data: ClarifyStageData): string {
  return markdownQuestions(data.questions ?? [], data.additional, {
    understanding: data.understanding,
    assumptions: data.assumptions,
    relevant: data.relevant,
    notice: data.notice,
  });
}

/**
 * 把澄清问答整理成纯文本记录，注入本阶段（重跑时用于避免重复提问）与后续阶段的 prompt。
 * 已回答与未回答的问题都保留：未回答的标注「（未回答）」，让模型知道哪些点已经问过、
 * 哪些仍未澄清，从而在下一轮只补充新的问题。完全没有问题和补充说明时返回 undefined。
 */
export function buildClarifyRecap(data: ClarifyStageData | undefined): string | undefined {
  if (!data) return undefined;
  const lines: string[] = [];
  const understanding = data.understanding?.trim();
  if (understanding) lines.push(`需求理解：${understanding}`);
  const assumptions = (data.assumptions ?? []).map((a) => String(a).trim()).filter(Boolean);
  if (assumptions.length) {
    // 推断假设必须显式传给下游：拆解阶段据此标 [待确认]，用例阶段据此避免把假设写成预期结果。
    lines.push(`推断假设（原文未明确、由系统按惯例补全，落位与用例设计时一律标 [待确认]，不得当作需求事实）：\n${assumptions
      .map((a) => `- ${a}`)
      .join("\n")}`);
  }
  if (data.relevant === false) {
    lines.push(`相关性判定：上次输入与用例生成无关，已向用户提示。${data.notice?.trim() ? `提示内容：${data.notice.trim()}` : ""}`);
  }
  for (const q of data.questions ?? []) {
    const answer = q.answer?.trim();
    lines.push(`问（${q.field}）【${q.priority}】：${q.question}`, answer ? `答：${answer}` : "答：（用户未回答）");
  }
  const extra = data.additional?.trim();
  if (extra) lines.push(`补充说明：${extra}`);
  return lines.length ? lines.join("\n") : undefined;
}

function markdownFeatures(features: Feature[]): string {
  const lines = ["# 需求拆解（功能点）", "", `共 ${features.length} 个功能点。`, ""];
  for (const f of features) {
    lines.push(`## ${f.id} · ${f.module} / ${f.name}`);
    lines.push(`- 描述：${f.description}`);
    lines.push(`- 输入：${f.inputs.join("、")}`);
    lines.push(`- 输出：${f.outputs.join("、")}`);
    lines.push(`- 业务规则：${f.business_rules.join("；")}`);
    lines.push(`- 异常场景：${f.exceptions.join("；")}`);
    lines.push(`- 来源需求：${f.source_requirement_ids.join("、")}`);
    lines.push("");
  }
  return lines.join("\n");
}

function markdownEnhance(data: {
  retrieved_knowledge: RetrievedKnowledge[];
  risk_hints: string[];
  business_dependencies: string[];
  image_findings?: string[];
}): string {
  const lines = ["# 知识库检索与需求增强", ""];
  lines.push("## 检索到的知识");
  if (data.retrieved_knowledge.length) {
    for (const k of data.retrieved_knowledge) {
      const location = k.page
        ? `（页面：${k.page}${k.heading_path?.length ? ` · ${k.heading_path.join(" > ")}` : ""}）`
        : "";
      lines.push(`- 【${k.source}】相关度 ${k.relevance}${location}：${k.content}`);
      const images = k.images ?? (k.image_url ? [{ url: k.image_url }] : []);
      for (const image of images) lines.push(`  ![${image.alt ?? "知识图片"}](${image.url})`);
    }
  } else {
    lines.push("- 知识库为空或未匹配，进入 MVP1 无增强 fallback。");
  }
  // 模型偶尔把字符串数组项返回成对象，统一转成可读文本
  lines.push("", "## 风险提示");
  for (const r of data.risk_hints ?? []) lines.push(`- ${itemText(r)}`);
  lines.push("", "## 业务依赖");
  for (const d of data.business_dependencies ?? []) lines.push(`- ${itemText(d)}`);
  if (data.image_findings?.length) {
    lines.push("", "## 图片发现（界面图/流程图读取）");
    for (const f of data.image_findings) lines.push(`- ${itemText(f)}`);
  }
  return lines.join("\n");
}

function markdownTestPoints(points: TestPoint[], summary: CoverageSummary): string {
  // 按模块分组：模块为一级标题、测试点为二级标题（不使用汇总表格，便于阅读与目录导航）。
  const modules = new Map<string, TestPoint[]>();
  const prios = new Map<string, number>();
  for (const p of points) {
    const mod = p.module?.trim() || "未分类";
    const list = modules.get(mod);
    if (list) list.push(p);
    else modules.set(mod, [p]);
    if (p.priority) prios.set(p.priority, (prios.get(p.priority) ?? 0) + 1);
  }

  const lines: string[] = [];
  // 文稿开头先给信息汇总：数量、覆盖范围、优先级与维度分布，便于快速把握整体。
  lines.push("## 信息汇总", "");
  lines.push(`- 测试点数量：${points.length} 个（模块 ${modules.size} 个）`);
  if (summary.total_requirements > 0) {
    lines.push(`- 覆盖范围：需求 ${summary.covered_requirements}/${summary.total_requirements} 条已覆盖`);
    if (summary.uncovered.length) lines.push(`- 未覆盖需求：${summary.uncovered.join("、")}`);
  }
  if (prios.size) {
    const order = ["P0", "P1", "P2", "P3"];
    const dist = [...prios.entries()].sort((a, b) => order.indexOf(a[0]) - order.indexOf(b[0]));
    lines.push(`- 优先级分布：${dist.map(([k, v]) => `${k} ${v}`).join(" ｜ ")}`);
  }
  if (summary.dimension_summary?.length) {
    lines.push(`- 维度分布：${summary.dimension_summary.map((d) => `${d.dimension} ${d.count}`).join(" ｜ ")}`);
  }
  lines.push("");

  for (const [mod, list] of modules) {
    lines.push(`# ${mod}`, "");
    for (const p of list) {
      const feature = (p.feature_point ?? "").replace(/\s*\n\s*/g, " ").trim();
      const suffix = feature ? ` · ${feature}` : "";
      // 标题优先展示（缺失时由描述派生），与 XMind 视图的节点主文案一致
      const title = pointTitle(p);
      lines.push(`## ${p.id} ${title}${suffix}${p.priority ? ` [${p.priority}]` : ""}`);
      const dimension = (p.dimension ?? "").replace(/\s*\n\s*/g, " ").trim();
      const method = (p.method ?? "").replace(/\s*\n\s*/g, " ").trim();
      // 三段式描述按标签分行，与 XMind 子节点一一对应；无标签时整行展示
      const seg = parsePointDescription(p.description ?? "");
      if (dimension) lines.push(`- 维度：${dimension}`);
      if (method) lines.push(`- 方法：${method}`);
      if (seg.unlabeled) lines.push(`- 描述：${seg.unlabeled}`);
      if (seg.precondition) lines.push(`- 前置条件：${seg.precondition}`);
      if (seg.steps) lines.push(`- 操作步骤：${seg.steps}`);
      if (seg.expected) lines.push(`- 预期结果：${seg.expected}`);
      if (seg.pending) lines.push(`- ⚠ 待确认：${seg.pending}`);
      lines.push("");
    }
  }
  if (summary.coverage_gaps?.length) {
    lines.push("## 维度覆盖缺口", "");
    for (const g of summary.coverage_gaps.slice(0, 20)) lines.push(`- ${g.feature_point}：缺 ${g.missing_dimensions.join("、")}`);
  }
  return lines.join("\n");
}

function markdownCases(cases: TestCase[], coverage?: TestCaseCoverage, revisionLog?: CaseRevisionLog): string {
  const lines = ["# 测试用例", "", `共 ${cases.length} 条用例。`, ""];
  if (coverage) {
    const dist = coverage.distribution;
    lines.push(
      `测试点覆盖：${coverage.covered_test_points}/${coverage.total_test_points}` +
        (coverage.uncovered_test_point_ids.length ? `（未覆盖：${coverage.uncovered_test_point_ids.slice(0, 20).join("、")}）` : ""),
    );
    if (dist) lines.push(`用例类型分布：正向 ${dist.positive} ｜ 反向 ${dist.negative} ｜ 边界 ${dist.boundary} ｜ 其他 ${dist.other}`);
    lines.push("");
  }
  // 增量修订留痕：本轮改了什么、废弃了什么、冲突转了哪些待澄清（对齐 AICodeRAG 的同步元数据表）
  if (revisionLog) {
    lines.push("## 本轮修订（增量）", "");
    lines.push(`- 修改请求：${revisionLog.request}`);
    if (revisionLog.updated.length) lines.push(`- 更新 ${revisionLog.updated.length} 条（版本递增）：${revisionLog.updated.join("、")}`);
    if (revisionLog.added.length) lines.push(`- 新增 ${revisionLog.added.length} 条（R- 临时编号，确认后并入主编号）：${revisionLog.added.join("、")}`);
    if (revisionLog.deprecated.length) lines.push(`- 废弃 ${revisionLog.deprecated.length} 条（留痕可追溯）：${revisionLog.deprecated.map((d) => `${d.id} ${d.name}`).join("；")}`);
    if (revisionLog.conflicts.length) lines.push(`- 冲突转待澄清 ${revisionLog.conflicts.length} 项：${revisionLog.conflicts.map((c) => c.question).join("；")}`);
    if (revisionLog.ignored_out_of_scope.length) lines.push(`- 忽略越界改动：${revisionLog.ignored_out_of_scope.join("、")}（不在召回子集内，按协议保持原样）`);
    lines.push("");
  }
  for (const c of cases) {
    lines.push(`## ${c.id} · ${c.name}  [${c.priority}]`);
    lines.push(`- 模块：${c.module}`);
    lines.push(`- 关联测试点：${c.linked_test_point_ids.join("、")}`);
    lines.push(`- 前置条件：${c.preconditions.join("；")}`);
    lines.push("", "| 步骤 | 操作 | 预期结果 |");
    lines.push("| --- | --- | --- |");
    for (const s of c.steps) lines.push(`| ${s.step} | ${s.action} | ${s.expected} |`);
    lines.push("");
  }
  return lines.join("\n");
}

function markdownReview(report: ReviewReport): string {
  // 分片契约下模型不产出 summary（本地装配前 withLlm 也会用分片数据走到这里），缺省按 0 渲染。
  const s = report.summary ?? { total_cases: 0, passed: 0, need_fix: 0 };
  const lines = ["# 用例评审报告", "", `总数 ${s.total_cases} · 通过 ${s.passed} · 需修复 ${s.need_fix}`, ""];
  const cov = report.coverage_summary;
  if (cov) {
    if (cov.test_point_coverage) lines.push(`- 测试点覆盖：${cov.test_point_coverage.covered}/${cov.test_point_coverage.total}${cov.test_point_coverage.uncovered_ids.length ? `（未覆盖：${cov.test_point_coverage.uncovered_ids.slice(0, 20).join("、")}）` : ""}`);
    if (cov.requirement_coverage) lines.push(`- 需求覆盖：${cov.requirement_coverage.covered}/${cov.requirement_coverage.total}`);
    if (cov.distribution) {
      const LABELS: Record<string, string> = { positive: "正向", negative: "反向", boundary: "边界", status: "状态", permission: "权限", combination: "组合", scenario: "场景", security: "安全", compatibility: "兼容性", performance: "性能", data: "数据一致性", other: "其他" };
      const dist = Object.entries(cov.distribution).map(([k, v]) => `${LABELS[k] ?? k} ${v.count}（${Math.round(v.rate * 100)}%，目标 ≥${Math.round(v.target * 100)}%${v.ok ? " ✓" : " ✗"}）`);
      lines.push(`- 用例类型分布：${dist.join("｜")}`);
    }
    if (cov.cases_vs_target) lines.push(`- 用例数：${cov.cases_vs_target.cases}（目标 ${cov.cases_vs_target.target_min}~${cov.cases_vs_target.target_ideal}）`);
    if (cov.conclusion) lines.push(`- 结论：${cov.conclusion}`);
    lines.push("");
  }
  for (const r of report.review_results) {
    if (!r.issues.length) continue;
    lines.push(`## ${r.case_id} · ${r.case_name}`);
    for (const i of r.issues) lines.push(`- 【${i.severity}】${i.description} → 建议：${i.suggestion}`);
    lines.push("");
  }
  return lines.join("\n");
}

export type { CaseReview };
