"use server";

import { revalidatePath } from "next/cache";
import { all, nowIso } from "@/lib/db";
import {
  addChatMessage,
  addActivity,
  getChatMessages,
  getConversation,
  getProdIntro,
  getSnapshots,
  getWorkflowStageConfigs,
  projectDocContent,
  saveWorkflowStageConfig,
  saveTestCase,
  setSetting,
  terminateConversation,
  upsertSnapshot,
  PROD_INTRO_KEY,
} from "@/lib/queries";
import { renderClarifyContent, renderStageMarkdown } from "@/lib/agent/orchestrator";
import { executeStage } from "@/lib/stage-runner";
import { runQualityGate } from "@/lib/quality-gate";
import { ingestClarifyAnswers, ingestConfirmedCase } from "@/lib/knowledge";
import { getRunningStages, isStageRunning } from "@/lib/running-stages";
import { SKIPPABLE_STAGES, STAGE_LABELS, WORKFLOW_ORDER, type SkippedStageData } from "@/lib/types";
import type { ClarifyStageData, ReviewReport, TestCase, TestCaseStageData, TestPoint, WorkflowStage } from "@/lib/types";

/** 会话状态：消息、各阶段产出快照、需求文本（来自项目 PRD），以及服务端正在生成的阶段。 */
export async function fetchConversationStateAction(conversationId: string) {
  const conversation = getConversation(conversationId);
  const requirementText = conversation?.project_id ? projectDocContent(conversation.project_id) : "";
  return {
    conversation: conversation ?? null,
    snapshots: getSnapshots(conversationId),
    messages: getChatMessages(conversationId),
    requirementText,
    runningStages: getRunningStages(conversationId),
  };
}

export interface RunStageResult {
  stage: WorkflowStage;
  content: string;
  usedLlm: boolean;
  skillName: string;
  durationMs: number;
  via?: string;
}

/** 运行某一阶段并落库快照 + 日志（执行链路见 lib/stage-runner.ts）。 */
export async function runStageAction(conversationId: string, stage: WorkflowStage, userInput?: string): Promise<RunStageResult> {
  const result = await executeStage(conversationId, stage, userInput);
  revalidatePath("/production");
  return {
    stage: result.stage,
    content: result.content,
    usedLlm: result.usedLlm,
    skillName: result.skillName,
    durationMs: result.durationMs,
    via: result.via,
  };
}

/** 用例批量落库的进度。done 达到 total 表示全部处理完成。 */
export interface PersistProgress {
  total: number;
  done: number;
}

/** 分配项目内唯一的落库 ID（项目ID_序号，与展示 ID 规则一致），跳过 DB 中已有和本批已分配的序号。 */
function allocatePersistedId(projectId: string, taken: Record<string, string>): string {
  let max = 0;
  for (const r of all<{ id: string }>(`SELECT id FROM test_cases WHERE project_id = ?`, [projectId])) {
    const m = /[_-](\d+)$/.exec(r.id);
    if (m) max = Math.max(max, Number(m[1]));
  }
  for (const v of Object.values(taken)) {
    const m = /[_-](\d+)$/.exec(v);
    if (m) max = Math.max(max, Number(m[1]));
  }
  return `${projectId}_${String(max + 1).padStart(3, "0")}`;
}

/**
 * 分批落库“生成测试用例”阶段的用例：每次处理 [offset, offset+limit) 区间。
 * mode=draft 落为草稿；mode=confirmed 落为已确认并逐条回流知识库。
 * 前端循环调用直到 done === total，用于按钮上的进度展示。
 *
 * 落库 ID 使用项目内唯一序号（首次落库时分配并记入快照 persistedIds 映射，
 * 重复落库沿用同一映射），避免不同对话生成的 TC-001 等同 ID 相互覆盖。
 */
export async function persistCasesBatchAction(
  conversationId: string,
  mode: "draft" | "confirmed",
  offset: number,
  limit = 10,
): Promise<PersistProgress> {
  const conversation = getConversation(conversationId);
  if (!conversation?.project_id) throw new Error("该对话未关联项目，无法落库用例");
  if (conversation.status === "terminated") throw new Error("该对话已终止，无法落库");
  const snapshot = getSnapshots(conversationId).find((s) => s.stage === "generate-testcase");
  const data = snapshot?.data as TestCaseStageData | undefined;
  const cases = data?.test_cases ?? [];
  // 已确认落库后不允许再次落库（草稿落库后仍可升级为确认落库）
  if (data?.persisted?.mode === "confirmed") throw new Error("用例已确认落库，无需重复操作");
  // 质量门禁（服务端强制）：确认落库前复算一次；草稿落库不阻断，便于先把产出存下来再修。
  if (mode === "confirmed") {
    const snaps = getSnapshots(conversationId);
    const review = snaps.find((s) => s.stage === "testcase-review")?.data as ReviewReport | undefined;
    // 可引用来源全集：与阶段编排同一口径（增强阶段全部命中，不按 RAG_TOP_K 截断），
    // 落库前再算一次，防止绕过门禁把带编造来源的用例落库。
    const ragData = snaps.find((s) => s.stage === "prd-to-rag-enhance")?.data as
      | { retrieved_knowledge?: Array<{ source?: string }> }
      | undefined;
    const allowedSources = [
      ...new Set(
        (ragData?.retrieved_knowledge ?? [])
          .map((k) => String(k?.source ?? "").trim())
          .filter(Boolean),
      ),
    ];
    const gate =
      review?.quality_gate ??
      runQualityGate(
        cases,
        (snaps.find((s) => s.stage === "generate-testpoint")?.data as { test_points?: TestPoint[] } | undefined)?.test_points ?? [],
        (snaps.find((s) => s.stage === "prd-analysis")?.data as { requirements?: Array<{ id: string }> } | undefined)?.requirements,
        undefined,
        allowedSources,
      );
    if (!gate.passed) {
      const blockers = gate.findings.filter((f) => f.severity === "blocker");
      const preview = blockers.slice(0, 3).map((f) => `${f.subject === "-" ? "" : `${f.subject} `}${f.title}`).join("；");
      throw new Error(
        `质量门禁未通过（${blockers.length} 项阻断）：${preview}${blockers.length > 3 ? " 等" : ""}。请按评审建议修复后重新生成用例，或先「落库草稿」。`,
      );
    }
  }
  const idMap: Record<string, string> = { ...(data?.persistedIds ?? {}) };
  const end = Math.min(offset + limit, cases.length);
  for (let i = offset; i < end; i++) {
    const tc = cases[i];
    let id = idMap[tc.id];
    if (!id) {
      id = allocatePersistedId(conversation.project_id, idMap);
      idMap[tc.id] = id;
    }
    if (mode === "draft") {
      saveTestCase({ ...tc, id, status: "draft" }, conversation.project_id);
    } else {
      const confirmed: TestCase = { ...tc, id, status: "confirmed", version: tc.version + 1 };
      saveTestCase(confirmed, conversation.project_id);
      await ingestConfirmedCase(confirmed, conversation.project_id);
    }
  }
  const done = end;
  const finished = done >= cases.length;
  // 每批都把本批分配的 ID 映射合并写回快照（批与批之间串行执行，读到的是上一批写回的结果），
  // 保证中途刷新或失败后，已分配的 ID 不会在后续批次中被重复分配；最后一批同时写入落库状态标记。
  const cur = getSnapshots(conversationId).find((s) => s.stage === "generate-testcase");
  if (cur) {
    const curData = (cur.data ?? {}) as TestCaseStageData;
    const next: TestCaseStageData = {
      ...curData,
      test_cases: cases,
      persistedIds: { ...(curData.persistedIds ?? {}), ...idMap },
    };
    if (finished) next.persisted = { mode, count: cases.length, at: nowIso() };
    upsertSnapshot(conversationId, "generate-testcase", cur.content, next, cur.locked);
  }
  if (finished) {
    addActivity(
      conversation.project_id,
      mode === "draft" ? "落库测试用例" : "人工确认落库",
      mode === "draft" ? `将 ${cases.length} 条草稿用例写入用例管理` : `确认落库 ${cases.length} 条用例并回流知识库`,
    );
  }
  revalidatePath("/test-cases");
  if (mode === "confirmed") revalidatePath("/production");
  return { total: cases.length, done };
}

export async function saveSnapshotContentAction(conversationId: string, stage: WorkflowStage, content: string) {
  const existing = getSnapshots(conversationId).find((s) => s.stage === stage);
  upsertSnapshot(conversationId, stage, content, existing?.data ?? {}, true);
  revalidatePath("/production");
}

/** 保存结构化数据编辑结果，并同步重新生成该阶段的 Markdown 文稿。 */
export async function saveSnapshotDataAction(conversationId: string, stage: WorkflowStage, data: unknown) {
  if (!data || typeof data !== "object") throw new Error("结构化数据必须是 JSON 对象或数组");
  const existing = getSnapshots(conversationId).find((s) => s.stage === stage);
  if (!existing) throw new Error("该阶段尚未生成");
  upsertSnapshot(conversationId, stage, renderStageMarkdown(stage, data), data, true);
  revalidatePath("/production");
}

/** 人工确认某一阶段：锁定当前快照，不修改产出内容。 */
export async function confirmStageAction(conversationId: string, stage: WorkflowStage) {
  const conversation = getConversation(conversationId);
  const snapshot = getSnapshots(conversationId).find((s) => s.stage === stage);
  if (!snapshot) throw new Error("该阶段尚未生成");
  upsertSnapshot(conversationId, stage, snapshot.content, snapshot.data, true);
  addActivity(conversation?.project_id ?? null, "确认阶段", `${STAGE_LABELS[stage]}已确认`);
  revalidatePath("/production");
}

/**
 * 提交需求澄清表单：把逐题回答与补充说明写入澄清快照（同步重渲文稿）并锁定该阶段。
 * answers 与快照中的 questions 按下标对应；空字符串视为未回答。
 */
export async function submitClarifyAnswersAction(conversationId: string, answers: string[], additional: string) {
  const conversation = getConversation(conversationId);
  const snapshot = getSnapshots(conversationId).find((s) => s.stage === "prd-clarify");
  if (!snapshot) throw new Error("需求澄清尚未生成");
  const prev = (snapshot.data ?? {}) as ClarifyStageData;
  const questions = (prev.questions ?? []).map((q, i) => {
    const answer = answers[i]?.trim();
    return answer ? { ...q, answer } : { ...q, answer: undefined };
  });
  const data: ClarifyStageData = { ...prev, questions, additional: additional.trim() || undefined };
  upsertSnapshot(conversationId, "prd-clarify", renderClarifyContent(data), data, true);
  const answered = questions.filter((q) => q.answer).length;
  addActivity(conversation?.project_id ?? null, "确认阶段", `需求澄清已确认（回答 ${answered}/${questions.length} 题）`);
  // 澄清结论回流项目知识库：同项目后续对话检索命中后不再重复提问（同一问题覆盖更新）
  if (conversation?.project_id) {
    const answeredItems = questions
      .filter((q): q is typeof q & { answer: string } => Boolean(q.answer?.trim()))
      .map((q) => ({ question: q.question, answer: q.answer, field: q.field }));
    if (answeredItems.length) {
      try {
        await ingestClarifyAnswers(conversation.project_id, answeredItems);
      } catch (err) {
        console.warn("[clarify-backflow] 澄清结论回流知识库失败（不影响主流程）:", (err as Error).message);
      }
    }
  }
  revalidatePath("/production");
}

/**
 * 跳过某个阶段（仅 SKIPPABLE_STAGES）：不调用模型，直接写入一条锁定的「已跳过」快照，
 * 使流程可以继续推进。仅允许在该阶段尚未生成、且前一阶段已确认时跳过。
 */
export async function skipStageAction(conversationId: string, stage: WorkflowStage) {
  if (!SKIPPABLE_STAGES.has(stage)) throw new Error(`「${STAGE_LABELS[stage]}」不支持跳过`);
  const conversation = getConversation(conversationId);
  if (!conversation) throw new Error("对话不存在");
  if (conversation.status === "terminated") throw new Error("该对话已终止，无法继续");
  if (isStageRunning(conversationId, stage)) throw new Error("该阶段正在生成中，无法跳过");
  const snapshots = getSnapshots(conversationId);
  if (snapshots.some((s) => s.stage === stage)) throw new Error(`「${STAGE_LABELS[stage]}」已生成，请直接确认`);
  const prevStage = WORKFLOW_ORDER[WORKFLOW_ORDER.indexOf(stage) - 1];
  if (prevStage && !snapshots.find((s) => s.stage === prevStage)?.locked) {
    throw new Error(`请先确认「${STAGE_LABELS[prevStage]}」，再跳过${STAGE_LABELS[stage]}`);
  }
  const data: SkippedStageData = { skipped: true };
  const content = `# ${STAGE_LABELS[stage]}\n\n已跳过${STAGE_LABELS[stage]}。用例未经自动评审，请在人工确认时自行把关。`;
  upsertSnapshot(conversationId, stage, content, data, true);
  addActivity(conversation.project_id ?? null, "跳过阶段", `${STAGE_LABELS[stage]}已跳过`);
  revalidatePath("/production");
}

/** 终止对话任务：标记为 terminated，不删除消息与产出；此后不可再推进任何阶段。 */
export async function terminateConversationAction(conversationId: string) {
  const conversation = getConversation(conversationId);
  if (!conversation) throw new Error("对话不存在");
  if (conversation.status === "terminated") return;
  terminateConversation(conversationId);
  addChatMessage(conversationId, "system", "用户已终止本次对话任务。");
  addActivity(conversation.project_id ?? null, "终止对话", `终止对话「${conversation.title}」`);
  revalidatePath("/production");
}

/** 追加一条对话消息（供 API 路由与调试使用）。 */
export async function appendChatAction(conversationId: string, role: "user" | "assistant", content: string, stage?: WorkflowStage) {
  addChatMessage(conversationId, role, content, stage);
  revalidatePath("/production");
}

// ---------------- 任务流配置（每阶段 LLM 模型 + 绑定技能，全局） ----------------

export interface WorkflowStageConfigEntry {
  stage: WorkflowStage;
  modelId: string | null;
  skillIds: string[];
}

/** 读取全部阶段配置。 */
export async function fetchWorkflowStageConfigAction() {
  return getWorkflowStageConfigs();
}

/** 一次保存全部阶段配置（逐阶段 upsert）。 */
export async function saveWorkflowStageConfigAction(entries: WorkflowStageConfigEntry[]): Promise<void> {
  for (const e of entries) {
    if (!e.skillIds?.length) throw new Error(`「${STAGE_LABELS[e.stage]}」至少需要绑定一个 Skill`);
    saveWorkflowStageConfig(e.stage, e.modelId || null, e.skillIds);
  }
  revalidatePath("/production");
}

/** 读取生产页欢迎语（含默认值兜底）。 */
export async function fetchProdIntroAction(): Promise<string> {
  return getProdIntro();
}

/** 保存生产页欢迎语；空值恢复默认。立即生效（下一个新对话使用新文案）。 */
export async function saveProdIntroAction(value: string): Promise<string> {
  setSetting(PROD_INTRO_KEY, value.trim());
  revalidatePath("/production");
  return getProdIntro();
}
