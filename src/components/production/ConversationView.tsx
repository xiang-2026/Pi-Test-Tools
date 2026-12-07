"use client";

import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import Markdown from "@/components/Markdown";
import NavIcon from "@/components/layout/NavIcon";
import Modal from "@/components/ui/Modal";
import ModelPicker from "@/components/ui/ModelPicker";
import PermissionModeSwitch, { usePermissionMode } from "@/components/ui/PermissionModeSwitch";
import { useToast } from "@/components/ui/Toast";
import {
  appendChatAction,
  confirmStageAction,
  fetchConversationStateAction,
  persistCasesBatchAction,
  runStageAction,
  saveSnapshotContentAction,
  saveSnapshotDataAction,
  skipStageAction,
  submitClarifyAnswersAction,
  terminateConversationAction,
} from "@/actions/workflow";
import { fetchModelsAction, setActiveModelAction, type ClientModel } from "@/actions/models";
import {
  CLARIFY_CORRECTION_MARK,
  SKIPPABLE_STAGES,
  STAGE_LABELS,
  THINKING_STAGES,
  WORKFLOW_ORDER,
  isSkippedStageData,
  type ChatMessage,
  type ClarifyStageData,
  type StageSnapshot,
  type TestCaseStageData,
  type WorkflowStage,
} from "@/lib/types";
import type { ConversationDetail } from "@/lib/queries";
import { ART_PANEL_CLOSE_EVENT, ART_PANEL_OPEN_EVENT } from "@/lib/ui-signals";
import type { ClarificationItem, ReviewReport } from "@/lib/types";
import { renderStreamPreview } from "@/lib/stream-preview";
import { PENDING_MESSAGE_KEY } from "./WelcomeView";
import ArtifactPanel, { type PanelMode } from "./ArtifactPanel";
import StageCard, { type StageCardState } from "./StageCard";
import StageTimeline, { type StageFlowItem } from "./StageTimeline";
import UserBubble from "./UserBubble";

const VISIBLE_STAGES = WORKFLOW_ORDER.filter((s) => s !== "confirm");
// 走流式输出的阶段（需求澄清为表单卡片，走整体返回路径）
const STREAMING_STAGES: WorkflowStage[] = [
  "prd-disassemble",
  "prd-to-rag-enhance",
  "generate-testpoint",
  "generate-testcase",
  "testcase-review",
];
const PANEL_MIN = 320;
/** 文稿面板最大宽度：可用宽度的 75%，至少 640、至多 1200。 */
function panelMaxWidth(): number {
  if (typeof window === "undefined") return 640;
  const shell = document.querySelector(".production-shell")?.clientWidth ?? window.innerWidth;
  return Math.min(1200, Math.max(640, Math.round(shell * 0.75)));
}
const PANEL_DEFAULT = 480;
const LS_WIDTH = "tcs.prodPanelWidth.v3";
/** 输入框自动增高上限，与 .prod-composer-input 的 max-height 一致。 */
const COMPOSER_MAX_HEIGHT = 180;
/** 输入字数上限。 */
const COMPOSER_MAX_LENGTH = 500;

// 欢迎语由系统设置「用例 Flow 设置」配置（app_settings.prod_intro），默认值见 queries.ts 的 PROD_INTRO_DEFAULT。

interface ReviewSummary {
  total_cases?: number;
  passed?: number;
  need_fix?: number;
}

type ThreadItem =
  | { kind: "msg"; msg: ChatMessage }
  | { kind: "notice"; msg: ChatMessage }
  | { kind: "stage"; stage: WorkflowStage }
  | { kind: "final" }
  | { kind: "terminated" };

/**
 * 归档的「需求理解拦截」轮次：还原需求澄清阶段的原始卡片样式（需求拦截徽标 +
 * 需求理解 + 拦截提示），只读、不可操作。每轮拦截归档一条，有几次保留几次。
 * 旧版归档消息没有 data_json，回退为琥珀气泡样式。
 */
function ArchivedClarifyCard({ msg }: { msg: ChatMessage }) {
  const data = (msg.data ?? {}) as ClarifyStageData;
  const understanding = data.understanding?.trim();
  const notice = data.notice?.trim() || "当前输入与测试用例生成无关，请在下方对话框补充要测试的需求。";
  return (
    <section className="prod-stage-card" aria-label={`${STAGE_LABELS["prd-clarify"]}阶段卡片`}>
      <header className="prod-stage-head">
        <span className="prod-stage-icon state-current">1</span>
        <div className="prod-stage-head-main">
          <span className="prod-stage-title">{STAGE_LABELS["prd-clarify"]}</span>
          <span className="prod-stage-kicker">阶段 1</span>
        </div>
        <span className="prod-stage-status state-intercept">需求拦截</span>
      </header>
      <div className="prod-stage-body">
        <div className="prod-clarify-form is-readonly">
          {understanding && (
            <div className="prod-clarify-item">
              <div className="prod-clarify-q">
                <span className="prod-clarify-no">需求理解</span>
              </div>
              <div className="prod-clarify-understanding">{understanding}</div>
            </div>
          )}
          <div className="prod-clarify-notice">
            <NavIcon name="alert" size={14} />
            <span>{notice}</span>
          </div>
        </div>
      </div>
    </section>
  );
}

function isClarifyArchiveMsg(msg: ChatMessage): boolean {
  return Boolean(msg.data && (msg.data as { relevant?: unknown }).relevant === false);
}

/** 欢迎语流式展示：按固定速率逐字吐出 Markdown 源，完成后停在全文并触发 onDone。 */
function StreamingMarkdown({ source, cps = 45, onDone }: { source: string; cps?: number; onDone?: () => void }) {
  const [n, setN] = useState(0);
  const doneRef = useRef(false);
  useEffect(() => {
    const timer = setInterval(() => {
      setN((v) => {
        if (v >= source.length) {
          clearInterval(timer);
          return v;
        }
        return v + 1;
      });
    }, 1000 / cps);
    return () => clearInterval(timer);
  }, [source, cps]);
  useEffect(() => {
    if (n >= source.length && !doneRef.current) {
      doneRef.current = true;
      onDone?.();
    }
  }, [n, source.length, onDone]);
  return <Markdown source={source.slice(0, n)} />;
}

function casesOf(snapshot?: StageSnapshot): number {
  const data = snapshot?.data as { test_cases?: unknown[] } | undefined;
  return data?.test_cases?.length ?? 0;
}

function reviewOf(snapshot?: StageSnapshot): ReviewSummary | undefined {
  const data = snapshot?.data as { summary?: ReviewSummary } | undefined;
  return data?.summary;
}

export default function ConversationView({ conversationId, intro }: { conversationId: string; intro: string }) {
  const toast = useToast();
  const [conversation, setConversation] = useState<ConversationDetail | null>(null);
  const [snapshots, setSnapshots] = useState<StageSnapshot[]>([]);
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [input, setInput] = useState("");
  // 中文输入法组合态：组合期间的 Enter 是确认候选词，不能触发发送
  const [composerComposing, setComposerComposing] = useState(false);
  const [models, setModels] = useState<ClientModel[]>([]);
  const [busy, setBusy] = useState(false);
  const [runningStage, setRunningStage] = useState<WorkflowStage | null>(null);
  // 最近一次生成失败且尚未成功重跑的阶段：在对应阶段卡片处展示失败原因 + 「重新生成」按钮
  const [failedStage, setFailedStage] = useState<WorkflowStage | null>(null);
  const [failedMessage, setFailedMessage] = useState("");
  const [selectedStage, setSelectedStage] = useState<WorkflowStage>("prd-clarify");
  const [editing, setEditing] = useState(false);
  const [editMode, setEditMode] = useState<PanelMode>("doc");
  const [draft, setDraft] = useState("");
  const [draftData, setDraftData] = useState<unknown>(null);
  const [panelMode, setPanelMode] = useState<PanelMode>("doc");
  const [panelCollapsed, setPanelCollapsed] = useState(true);
  // 右侧文稿面板开合广播：侧边栏据此在「查看阶段详情」时让出横向空间。
  // 只在值真正变化时广播：挂载时（含 React StrictMode 的双次执行）不广播，
  // 否则 close 事件会把「进入会话页」触发的收起立刻抵消。
  const lastPanelCollapsed = useRef<boolean | undefined>(undefined);
  useEffect(() => {
    const prev = lastPanelCollapsed.current;
    lastPanelCollapsed.current = panelCollapsed;
    if (prev === undefined || prev === panelCollapsed) return;
    window.dispatchEvent(new Event(panelCollapsed ? ART_PANEL_CLOSE_EVENT : ART_PANEL_OPEN_EVENT));
  }, [panelCollapsed]);
  const [panelWidth, setPanelWidth] = useState(PANEL_DEFAULT);
  const [panelReady, setPanelReady] = useState(false);
  const [modifyStage, setModifyStage] = useState<WorkflowStage | null>(null);
  const [stopRequested, setStopRequested] = useState(false);
  // 需求澄清表单：逐题回答（与 questions 下标对应）+ 补充说明
  const [clarifyAnswers, setClarifyAnswers] = useState<string[]>([]);
  const [clarifyAdditional, setClarifyAdditional] = useState("");
  // 澄清表单「取消」的二次确认弹窗：取消会终止整个对话任务，需用户确认。
  const [terminateConfirmOpen, setTerminateConfirmOpen] = useState(false);
  // 澄清表单「确认」时存在未回答问题：弹窗提示，可选择继续填写或确认进入下一阶段。
  const [clarifyConfirmOpen, setClarifyConfirmOpen] = useState(false);
  // 阶段卡片折叠：仅记录用户手动切换；未设置时按状态取默认（已确认收起，其余展开）
  const [stageCollapsedOverrides, setStageCollapsedOverrides] = useState<Partial<Record<WorkflowStage, boolean>>>({});
  // 服务端正在生成的阶段（刷新页面后据此恢复「生成中」显示）
  const [serverRunningStages, setServerRunningStages] = useState<WorkflowStage[]>([]);
  // 用例批量落库进度（null = 未在落库）
  const [persistProgress, setPersistProgress] = useState<{ mode: "draft" | "confirmed"; total: number; done: number } | null>(null);
  // 流式生成中的增量文本（仅在 runningStage 对应阶段展示）
  const [streamText, setStreamText] = useState("");
  // LLM 自动重试提示（SSE retry 事件）：展示在生成状态行，完成后清除。
  const [retryNote, setRetryNote] = useState("");
  // 「深度思考」流式文本：SSE thinking 事件逐片累积，随阶段卡片上方的思考条展示
  const [thinkingText, setThinkingText] = useState("");
  // 思考是否已结束（收到首个正文增量即结束）：标签定格耗时、思考条收起、卡片开始流式生成
  const [thinkingEnded, setThinkingEnded] = useState(false);

  const stopRef = useRef(false);
  // SSE 流式阶段的 AbortController：离开页面（组件卸载）时中断读取，避免卸载后继续 setState。
  const stageAbortRef = useRef<AbortController | null>(null);
  useEffect(() => () => stageAbortRef.current?.abort(), []);
  // 执行权限（对齐 ZCode）：变更前确认=逐阶段人工确认；完全访问=自动确认推进并在门禁通过后自动落库。
  const [permission, setPermissionRaw] = usePermissionMode("production", conversationId);
  // 自动推进只作用于本次页面会话中新生成的阶段（或用户主动切到完全访问时的当前阶段），
  // 避免打开历史对话时被沿用的模式静默确认/落库。
  const autoArmedRef = useRef<Set<WorkflowStage>>(new Set());
  const autoConfirmedRef = useRef<Set<string>>(new Set());
  const autoPersistArmedRef = useRef(false);
  const autoPersistDoneRef = useRef(false);
  // 欢迎页首条消息：useState 惰性初始化读 sessionStorage（只读不写）。
  // 注意两点：① 组件按 key={conversationId} 重挂载，且 state 在 StrictMode 双挂载间保留，
  // 若改在 effect 里读，第二次 setup 时 sessionStorage 已被第一次消费，会丢消息；
  // ② StrictMode 会双调初始化函数，这里不能有 removeItem 之类的副作用（删除放到下方 effect）。
  const [pendingMsg] = useState<string | null>(() => {
    if (typeof window === "undefined") return null;
    return sessionStorage.getItem(PENDING_MESSAGE_KEY);
  });
  // 欢迎语流式展示：仅「从欢迎页发送进入」的新对话为 true，历史对话直接静态渲染
  const [streamIntro] = useState(!!pendingMsg);
  // 欢迎语是否输出完：流式期间隐藏阶段卡片，输出完才触发需求澄清。
  // 无流式（历史对话）时初始即 true。ref 供 pending 流程的异步闭包等待。
  const [introDone, setIntroDone] = useState(!pendingMsg);
  const introDoneRef = useRef(!pendingMsg);
  // 话术输出完后先展示过渡文案，1.5s 后展示需求澄清阶段并隐藏过渡文案
  const [introHint, setIntroHint] = useState(false);
  const handleIntroDone = useCallback(() => {
    setIntroHint(true);
    setTimeout(() => {
      introDoneRef.current = true;
      setIntroDone(true);
      setIntroHint(false);
    }, 1500);
  }, []);
  // 流程去重（appended/triggered 标记在 StrictMode 双挂载间保留），
  // 保证 append 与阶段触发各只执行一次；不用 cleanup 取消（会误杀进行中的流程）。
  const pendingFlagsRef = useRef({ appended: false, triggered: false });
  // 首次载入时把选中阶段定位到当前待确认阶段（而不是固定的需求澄清）；
  // 之后的刷新保留用户手动选择，不打断浏览。
  const initialSelectedRef = useRef(false);
  const snapshotsRef = useRef<StageSnapshot[]>([]);
  const conversationRef = useRef<ConversationDetail | null>(null);
  const threadRef = useRef<HTMLDivElement>(null);
  const composerRef = useRef<HTMLTextAreaElement>(null);
  const resizingRef = useRef<{ startX: number; startWidth: number } | null>(null);

  const refresh = useCallback(async () => {
    const res = await fetchConversationStateAction(conversationId);
    // 同步写入 ref：runStage 在 await refresh() 之后立即读取，不能依赖尚未提交的 state。
    snapshotsRef.current = res.snapshots;
    conversationRef.current = res.conversation;
    setServerRunningStages((res.runningStages ?? []) as WorkflowStage[]);
    setConversation(res.conversation);
    setSnapshots(res.snapshots);
    setMessages(res.messages);
    const stageSet = new Set(res.snapshots.map((s) => s.stage));
    // 注意：不能在 setState updater 里改 ref——StrictMode 下 updater 会被调用两次，
    // 第一次的副作用会让第二次返回错误结果。flag 在 updater 外读取并置位。
    const isInitialLoad = !initialSelectedRef.current;
    initialSelectedRef.current = true;
    setSelectedStage((prev) => {
      if (isInitialLoad) {
        // 首次载入：优先选中当前待确认阶段（最后一个未锁定快照），否则落到最新一个已有快照的阶段
        const gate = [...VISIBLE_STAGES].reverse().find((s) => {
          const snap = res.snapshots.find((x) => x.stage === s);
          return snap && !snap.locked;
        });
        if (gate) return gate;
        const latest = [...VISIBLE_STAGES].reverse().find((s) => stageSet.has(s));
        return latest ?? prev;
      }
      if (stageSet.has(prev)) return prev;
      const latest = [...VISIBLE_STAGES].reverse().find((s) => stageSet.has(s));
      return latest ?? prev;
    });
    return res;
  }, [conversationId]);

  useEffect(() => {
    initialSelectedRef.current = false;
    setSelectedStage("prd-clarify");
    setEditing(false);
    setEditMode("doc");
    setDraftData(null);
    setPanelMode("doc");
    setModifyStage(null);
    setStopRequested(false);
    setPanelCollapsed(true);
    setStageCollapsedOverrides({});
    setServerRunningStages([]);
    setTerminateConfirmOpen(false);
    setClarifyConfirmOpen(false);
    setThinkingEnded(false);
    stopRef.current = false;
    void refresh();
  }, [conversationId, refresh]);

  // 服务端有阶段在生成时（如刷新页面后恢复），定时拉取最新状态直到生成完成。
  const serverRunning = serverRunningStages.length > 0;
  useEffect(() => {
    if (!serverRunning) return;
    const timer = setInterval(() => void refresh(), 2000);
    return () => clearInterval(timer);
  }, [serverRunning, refresh]);

  // 面板宽度本地记忆；无保存值时延迟到「首次展开」那一刻按当前内容区 50% 对半分栏——
  // 侧边栏展开或收起状态均可正确对半（内容区宽度随侧边栏自适应）。
  // 默认（未拖拽调整）模式下通过 ResizeObserver 持续保持 50%：面板打开会触发侧边栏
  // 自动收起（focus 设计），内容区宽度在过渡期间变化，需跟随校正才能稳定对半。
  // 只有用户拖拽调整才写入 localStorage 并退出默认模式；自动默认值不落库。
  const defaultModeRef = useRef(true);
  const defaultWidthPendingRef = useRef(true);
  useEffect(() => {
    const saved = Number(localStorage.getItem(LS_WIDTH));
    if (saved >= PANEL_MIN && saved <= panelMaxWidth()) {
      setPanelWidth(saved);
      defaultWidthPendingRef.current = false;
      defaultModeRef.current = false;
    }
    setPanelReady(true);
  }, []);
  const applyDefaultWidth = useCallback(() => {
    const shellWidth = document.querySelector<HTMLElement>(".production-shell")?.clientWidth ?? window.innerWidth;
    setPanelWidth(Math.round(Math.min(panelMaxWidth(), Math.max(PANEL_MIN, shellWidth * 0.5))));
  }, []);
  useEffect(() => {
    if (!panelReady || panelCollapsed || !defaultWidthPendingRef.current) return;
    defaultWidthPendingRef.current = false;
    // 延后两帧测量：等待侧边栏过渡启动，随后由 ResizeObserver 持续校正到稳定值
    let raf2 = 0;
    const raf1 = requestAnimationFrame(() => {
      raf2 = requestAnimationFrame(applyDefaultWidth);
    });
    return () => {
      cancelAnimationFrame(raf1);
      cancelAnimationFrame(raf2);
    };
  }, [panelCollapsed, panelReady, applyDefaultWidth]);
  useEffect(() => {
    if (!panelReady || panelCollapsed || !defaultModeRef.current) return;
    const shell = document.querySelector<HTMLElement>(".production-shell");
    if (!shell || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => {
      if (!defaultModeRef.current) {
        observer.disconnect();
        return;
      }
      applyDefaultWidth();
    });
    observer.observe(shell);
    return () => observer.disconnect();
  }, [panelCollapsed, panelReady, applyDefaultWidth]);
  useEffect(() => {
    if (panelReady && !defaultModeRef.current) localStorage.setItem(LS_WIDTH, String(Math.round(panelWidth)));
  }, [panelWidth, panelReady]);

  // 模型列表（与初始对话页保持一致）
  useEffect(() => {
    fetchModelsAction().then(setModels).catch(() => setModels([]));
  }, []);

  // 系统设置里切换/增删模型后同步下拉列表
  useEffect(() => {
    const handler = () => fetchModelsAction().then(setModels).catch(() => {});
    window.addEventListener("tcs:models-changed", handler);
    return () => window.removeEventListener("tcs:models-changed", handler);
  }, []);


  // 输入框随内容自动增高：先归零再按内容高度设置，清空后回到单行高度（min-height 兜底）。
  useEffect(() => {
    const el = composerRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, COMPOSER_MAX_HEIGHT)}px`;
  }, [input]);

  const snapshotMap = useMemo(() => new Map(snapshots.map((s) => [s.stage, s])), [snapshots]);
  // 卡片折叠的默认值：已确认收起；深度思考进行中（正文尚未开始）的阶段也收起，
  // 待思考结束（首个正文增量到达）再展开开始流式生成。其余展开。
  const defaultStageCollapsed = (stage: WorkflowStage, cardState: StageCardState) =>
    cardState === "confirmed" ||
    (cardState === "running" && runningStage === stage && THINKING_STAGES.has(stage) && !thinkingEnded);
  // 卡片折叠的最终值：用户手动切换优先
  const isStageCollapsed = (stage: WorkflowStage, cardState: StageCardState) =>
    stageCollapsedOverrides[stage] ?? defaultStageCollapsed(stage, cardState);
  const currentGate = useMemo(() => {
    const unlocked = VISIBLE_STAGES.filter((s) => {
      const snap = snapshotMap.get(s);
      return snap && !snap.locked;
    });
    return unlocked.length ? unlocked[unlocked.length - 1] : null;
  }, [snapshotMap]);
  // 「补充/修改」仅在目标仍是当前待确认阶段时有效；确认/流程推进后自动失效，避免横幅残留误导消息去向。
  const activeModifyStage = modifyStage && modifyStage === currentGate ? modifyStage : null;
  const nextStage = useMemo(() => VISIBLE_STAGES.find((s) => !snapshotMap.has(s)) ?? null, [snapshotMap]);
  const allDone = useMemo(() => VISIBLE_STAGES.every((s) => snapshotMap.get(s)?.locked), [snapshotMap]);
  const terminated = conversation?.status === "terminated";
  const selectedSnapshot = snapshotMap.get(selectedStage);
  const testCaseSnapshot = snapshotMap.get("generate-testcase");
  // 落库状态来自服务端快照，刷新后依然有效：draft=已落草稿，confirmed=已确认落库
  const persistState = (testCaseSnapshot?.data as TestCaseStageData | undefined)?.persisted ?? null;
  const draftPersisted = persistState?.mode === "draft";
  const casesConfirmed = persistState?.mode === "confirmed";
  const reviewSummary = reviewOf(snapshotMap.get("testcase-review"));
  const reviewSkipped = isSkippedStageData(snapshotMap.get("testcase-review")?.data);
  // 质量门禁：评审阶段产出后由程序复算（覆盖度/格式/分布），存在阻断项时禁止确认落库。
  const gate = useMemo(() => {
    const data = snapshotMap.get("testcase-review")?.data as ReviewReport | undefined;
    return data?.quality_gate ?? null;
  }, [snapshotMap]);
  const gateBlockers = gate?.findings.filter((f) => f.severity === "blocker") ?? [];
  // 待澄清清单：评审产出（已合并上游声明）；评审未跑时回退到用例阶段声明。
  const pendingClarifications = useMemo(() => {
    const review = snapshotMap.get("testcase-review")?.data as ReviewReport | undefined;
    if (review?.pending_clarifications?.length) return review.pending_clarifications;
    const cases = testCaseSnapshot?.data as { pending_clarifications?: ClarificationItem[] } | undefined;
    return cases?.pending_clarifications ?? [];
  }, [snapshotMap, testCaseSnapshot]);
  const casesCount = casesOf(testCaseSnapshot);

  const clarifyQuestions = useMemo(() => {
    const data = (snapshotMap.get("prd-clarify")?.data ?? {}) as ClarifyStageData;
    return Array.isArray(data.questions) ? data.questions : [];
  }, [snapshotMap]);

  // 未回答的澄清问题数：回答按下标对应问题，空白视为未回答。
  const unansweredClarifyCount = clarifyQuestions.filter((_, i) => !(clarifyAnswers[i] ?? "").trim()).length;

  // 澄清快照变化（首次生成 / 重跑 / 确认）时，用快照中已有的回答初始化表单。
  useEffect(() => {
    const data = (snapshotMap.get("prd-clarify")?.data ?? {}) as ClarifyStageData;
    const qs = Array.isArray(data.questions) ? data.questions : [];
    setClarifyAnswers(qs.map((q) => q.answer ?? ""));
    setClarifyAdditional(data.additional ?? "");
  }, [snapshotMap]);

  // 跳过可跳过的阶段（如用例评审）：服务端写入锁定的「已跳过」快照，流程继续推进。
  const skipStage = async (stage: WorkflowStage) => {
    if (busy || terminated) return;
    setBusy(true);
    try {
      await skipStageAction(conversationId, stage);
      await refresh();
      toast(`已跳过${STAGE_LABELS[stage]}`, "info");
    } catch (err) {
      toast((err as Error).message || "跳过失败", "error");
    } finally {
      setBusy(false);
    }
  };

  // 澄清表单「取消」= 直接终止本次对话任务：标记 terminated，后续不再推进，页面进入只读。
  const terminate = async () => {
    if (busy || terminated) return;
    setBusy(true);
    try {
      await terminateConversationAction(conversationId);
      stopRef.current = true;
      setStopRequested(false);
      setModifyStage(null);
      setInput("");
      await refresh();
      window.dispatchEvent(new Event("tcs:tasks-changed"));
      toast("已终止本次对话任务", "info");
    } catch (err) {
      toast((err as Error).message || "终止失败", "error");
    } finally {
      setBusy(false);
    }
  };

  // 已生成的阶段全部展示；下一阶段的「待生成」卡片仅在前序阶段全部确认（无待确认阶段）后出现，
  // 避免用户绕过确认直接开始下一阶段。正在生成中的阶段始终展示。对话已终止时不再出现待生成卡片。
  const visibleStages = useMemo(() => {
    const list: WorkflowStage[] = [];
    for (const stage of VISIBLE_STAGES) {
      const snap = snapshotMap.get(stage);
      if (snap) {
        list.push(stage);
        continue;
      }
      if (!terminated && (stage === runningStage || serverRunningStages.includes(stage) || stage === failedStage || (stage === nextStage && !currentGate))) list.push(stage);
      break;
    }
    return list;
  }, [snapshotMap, nextStage, runningStage, currentGate, terminated, serverRunningStages, failedStage]);

  const firstUserMessage = useMemo(() => messages.find((m) => m.role === "user") ?? null, [messages]);

  /** 阶段卡片状态（与线程内 StageCard 的判定同源）：running / pending / current / confirmed。 */
  const stageStateOf = useCallback(
    (stage: WorkflowStage): StageCardState =>
      runningStage === stage || serverRunningStages.includes(stage)
        ? "running"
        : !snapshotMap.get(stage)
          ? "pending"
          : currentGate === stage
            ? "current"
            : "confirmed",
    [runningStage, serverRunningStages, snapshotMap, currentGate],
  );

  /** 左侧阶段流转图的数据（Lucian #370）：仅包含当前已展示的阶段。 */
  const timelineItems = useMemo(
    () =>
      visibleStages.map((stage) => {
        const snapshot = snapshotMap.get(stage);
        const state = stageStateOf(stage);
        const skipped = isSkippedStageData(snapshot?.data);
        const status =
          terminated && state === "current"
            ? "未确认"
            : skipped && state === "confirmed"
              ? "已跳过"
              : state === "running"
                ? "生成中"
                : state === "current"
                  ? "请确认"
                  : state === "pending"
                    ? "待生成"
                    : "已确认";
        const tone: StageFlowItem["tone"] =
          state === "confirmed" && !skipped ? "done" : state === "running" ? "running" : "other";
        return { stage, label: STAGE_LABELS[stage], status, tone };
      }),
    [visibleStages, snapshotMap, stageStateOf, terminated],
  );

  // 当前澄清快照仍是拦截态时，卡片内已展示同一份拦截提示——仅隐藏「最新一条」拦截归档
  // （它对应卡片正在展示的这轮）；更早轮次的归档卡片始终显示，保证历次拦截记录完整保留。
  const clarifyIrrelevantNow = useMemo(() => {
    const data = snapshotMap.get("prd-clarify")?.data as { relevant?: boolean } | undefined;
    return data?.relevant === false;
  }, [snapshotMap]);
  // 新一轮澄清正在生成（需求理解中）时，实时卡片不再展示上一轮拦截内容，
  // 此时归档记录必须全部可见——历史对话不受新一轮生成的影响。
  const clarifyRunning =
    runningStage === "prd-clarify" || serverRunningStages.includes("prd-clarify");
  const lastClarifyNoticeId = useMemo(() => {
    for (let i = messages.length - 1; i >= 0; i--) {
      const m = messages[i];
      if (m.role === "assistant" && m.stage === "prd-clarify") return m.id;
    }
    return null;
  }, [messages]);

  const threadItems = useMemo(() => {
    const items: ThreadItem[] = [];
    const placed = new Set<string>();
    for (const m of messages) {
      if (m.role === "user" && !m.stage && m.id !== firstUserMessage?.id) {
        items.push({ kind: "msg", msg: m });
        placed.add(m.id);
      }
    }
    for (const stage of visibleStages) {
      for (const m of messages) {
        // 拦截归档消息（assistant + prd-clarify，stage-runner 在拦截产出时写入）：
        // 以原始需求澄清卡片样式按时间序混排；仅当卡片正在展示同一轮拦截（阶段不在生成中）
        // 时隐藏最新一条，历史轮次的归档卡片始终保留（有几次拦截保留几张卡片）。
        // 阶段生成中（需求理解中）实时卡片不展示拦截内容，归档记录全部可见，
        // 历史对话不受新一轮生成的影响。
        const isLatestNotice = m.id === lastClarifyNoticeId;
        const hiddenNotice =
          m.role === "assistant" &&
          m.stage === "prd-clarify" &&
          isLatestNotice &&
          clarifyIrrelevantNow &&
          !clarifyRunning;
        if (m.role === "assistant" && m.stage === "prd-clarify" && stage === "prd-clarify" && !hiddenNotice) {
          items.push({ kind: "notice", msg: m });
          placed.add(m.id);
        }
        if (m.role === "user" && m.stage === stage && !placed.has(m.id) && m.id !== firstUserMessage?.id) {
          items.push({ kind: "msg", msg: m });
          placed.add(m.id);
        }
      }
      items.push({ kind: "stage", stage });
    }
    for (const m of messages) {
      if (m.role === "user" && !placed.has(m.id) && m.id !== firstUserMessage?.id) items.push({ kind: "msg", msg: m });
    }
    if (terminated) items.push({ kind: "terminated" });
    else if (allDone) items.push({ kind: "final" });
    return items;
  }, [messages, visibleStages, allDone, firstUserMessage, terminated, clarifyIrrelevantNow, clarifyRunning, lastClarifyNoticeId]);

  // 欢迎语流式输出期间只展示消息气泡，阶段卡片/终态等输出完再出现
  const visibleThreadItems = useMemo(
    () => (introDone ? threadItems : threadItems.filter((item) => item.kind === "msg")),
    [threadItems, introDone],
  );

  useEffect(() => {
    const el = threadRef.current;
    if (el) el.scrollTo({ top: el.scrollHeight, behavior: "smooth" });
  }, [threadItems, runningStage, allDone, streamText, thinkingText]);

  useEffect(() => {
    setDraft(selectedSnapshot?.content ?? "");
    setEditing(false);
  }, [selectedStage, selectedSnapshot?.content]);

  // 补充/修改目标已失效（阶段被确认或流程推进）时，清掉残留的修改状态。
  useEffect(() => {
    if (modifyStage && modifyStage !== currentGate) setModifyStage(null);
  }, [modifyStage, currentGate]);

  const runStage = useCallback(
    async (target: WorkflowStage, userInput?: string) => {
      if (target === "confirm") return;
      if (conversationRef.current?.status === "terminated") {
        toast("该对话已终止，无法继续生成", "info");
        return;
      }
      // 门控：前一阶段必须已确认（锁定）才能进行本阶段；重跑当前待确认阶段不受影响。
      const idx = VISIBLE_STAGES.indexOf(target);
      if (idx > 0) {
        const prevStage = VISIBLE_STAGES[idx - 1];
        const prev = snapshotsRef.current.find((s) => s.stage === prevStage);
        if (!prev?.locked) {
          toast(`请先确认「${STAGE_LABELS[prevStage]}」，再进行${STAGE_LABELS[target]}`, "info");
          return;
        }
      }
      // 该阶段即将变为活跃状态：清除用户的手动折叠记录，保证卡片展开可见。
      setStageCollapsedOverrides((prev) => {
        if (!(target in prev)) return prev;
        const next = { ...prev };
        delete next[target];
        return next;
      });
      setBusy(true);
      setRunningStage(target);
      setSelectedStage(target);
      setEditing(false);
      // 新一轮生成开始：清掉上一轮的失败标记（成功后不再显示失败卡）
      setFailedStage(null);
      setFailedMessage("");
      // 重跑澄清（重新生成 / 理解纠偏）前显式清空表单态：新快照的 effect 重置之外再兜底，
      // 防止上一轮的输入残留让徽标误显示「已补充」。
      if (target === "prd-clarify") {
        setClarifyAnswers([]);
        setClarifyAdditional("");
      }
      try {
        if (!STREAMING_STAGES.includes(target)) {
          // 需求澄清（表单卡片）与隐藏前置：沿用整体返回的 Server Action。
          const res = await runStageAction(conversationId, target, userInput);
          await refresh();
          const channel = res.via?.startsWith("pi") ? "Pi Agent" : res.usedLlm ? "LLM" : "本地引擎";
          toast(`${STAGE_LABELS[target]}完成（${channel}）`, "success");
        } else {
          // 其余阶段走 SSE 流式：模型增量实时渲染到卡片，thinking 事件驱动「深度思考」条。
          stageAbortRef.current?.abort();
          stageAbortRef.current = new AbortController();
          setStreamText("");
          setThinkingText("");
          setThinkingEnded(false);
          setRetryNote("");
          const res = await fetch("/api/chat", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ conversationId, message: userInput ?? "", stage: target }),
            signal: stageAbortRef.current.signal,
          }).catch((err: unknown) => {
            // 组件卸载触发的 abort 不是生成失败：静默结束（后续 setState 已由卸载清理接管）
            if ((err as Error)?.name === "AbortError") throw new Error("__aborted__");
            throw err;
          });
          if (!res.ok || !res.body) throw new Error(`执行请求失败 (${res.status})`);
          const reader = res.body.getReader();
          const decoder = new TextDecoder();
          let buffer = "";
          let done: { via?: string; usedLlm?: boolean } | null = null;
          for (;;) {
            const { done: finished, value } = await reader.read();
            if (finished) break;
            buffer += decoder.decode(value, { stream: true });
            let sep: number;
            while ((sep = buffer.indexOf("\n\n")) >= 0) {
              const frame = buffer.slice(0, sep);
              buffer = buffer.slice(sep + 2);
              let event = "message";
              let data = "";
              for (const line of frame.split("\n")) {
                if (line.startsWith("event:")) event = line.slice(6).trim();
                else if (line.startsWith("data:")) data += line.slice(5).trim();
              }
              if (!data) continue;
              // 单帧解析失败只跳过该帧，不把整个阶段误判为生成失败（丢弃已流出的内容）
              let payload: {
                text?: string;
                message?: string;
                via?: string;
                usedLlm?: boolean;
                attempt?: number;
                maxAttempts?: number;
                reason?: string;
                discarded?: boolean;
                discardedChars?: number;
                requestId?: string;
                recoveredFromRequestId?: string;
              };
              try {
                payload = JSON.parse(data) as typeof payload;
              } catch {
                continue;
              }
              if (event === "thinking") {
                // 首个思考增量 = 连接真正恢复（借鉴 ZCode：请求发出≠恢复，内容到达才算）→ 清重试标签
                setRetryNote("");
                setThinkingText((prev) => prev + (payload.text ?? ""));
              }
              else if (event === "calling") {
                // 心跳：模型调用已发起。若正处于重连等待态则**不覆盖**（请求发出不代表恢复，
                // 立即改写会让「重新连接中 x/y」闪退；等首个内容到达时由 thinking/delta 清除）
                setRetryNote((prev) => (prev.startsWith("重新连接中") ? prev : "正在调用模型…"));
              }
              else if (event === "reset") {
                // 对齐 ZCode TailDiscarded：已输出的半截内容作废，清空后由重试整段重新推送，
                // 避免失败轮的思考/正文与重试内容拼成一段。
                setStreamText("");
                setThinkingText("");
                setThinkingEnded(false);
                setRetryNote(payload.message ?? "连接中断，正在重新连接");
              }
              else if (event === "retry") {
                const p2 = payload;
                const reason = p2.reason ? ` · ${p2.reason}` : "";
                // 展示口径为「重试次数」：maxAttempts 含首次，需减 1（对齐 ZCode 不把 10 次写成 1/11）。
                const maxRetries = Math.max((p2.maxAttempts ?? 1) - 1, p2.attempt ?? 1);
                setRetryNote(`重新连接中 ${p2.attempt ?? 1}/${maxRetries}${reason}`);
              }
              else if (event === "delta") {
                // 首个正文增量即思考结束：定格耗时、收起思考条，卡片开始流式生成。
                setRetryNote("");
                setThinkingEnded(true);
                setStreamText((prev) => prev + (payload.text ?? ""));
              }
              else if (event === "done") done = payload;
              else if (event === "error") throw new Error(payload.message || "生成失败");
            }
          }
          await refresh();
          const channel = done?.via?.startsWith("pi") ? "Pi Agent" : done?.usedLlm ? "LLM" : "本地引擎";
          toast(`${STAGE_LABELS[target]}完成（${channel}）`, "success");
        }
        // 本次会话内成功生成：完全访问模式下允许自动确认该阶段、并在流程结束后自动落库。
        autoArmedRef.current.add(target);
        autoPersistArmedRef.current = true;
      } catch (err) {
        // 组件卸载触发的中断不是失败：不再提示、不标记失败卡（fetch 与 read 两处都可能以 AbortError 冒泡）
        if ((err as Error).name === "AbortError" || (err as Error).message === "__aborted__") return;
        const message = (err as Error).message || "执行失败";
        toast(message, "error");
        // 在对应阶段卡片处留下失败原因与「重新生成」入口（此前只有一闪而过的 toast）
        setFailedStage(target);
        setFailedMessage(message);
        await refresh().catch(() => {});
      } finally {
        setStreamText("");
        setThinkingText("");
        setThinkingEnded(false);
        setRetryNote("");
        setBusy(false);
        setRunningStage(null);
      }
    },
    [conversationId, refresh, toast],
  );

  // 需求理解纠偏：纠偏内容以带标记的 user 消息落库（对话流可追溯、重跑后仍保留），
  // 随后不带输入重跑澄清——stage-runner 会把带标记的消息置顶注入，优先级高于需求原文。
  const correctUnderstanding = useCallback(
    async (text: string) => {
      const correction = text.trim();
      if (!correction || busy || terminated) return;
      try {
        await appendChatAction(conversationId, "user", `${CLARIFY_CORRECTION_MARK}${correction}`, "prd-clarify");
        await refresh();
        await runStage("prd-clarify");
      } catch (err) {
        toast((err as Error).message || "提交纠偏失败", "error");
      }
    },
    [busy, conversationId, refresh, runStage, terminated, toast],
  );

  const confirmStage = useCallback(
    async (target: WorkflowStage) => {
      if (busy || target !== currentGate) return;
      // 澄清判定输入与用例生成无关时不允许确认：等用户补充需求后重跑本阶段。
      if (target === "prd-clarify") {
        const data = (snapshotMap.get("prd-clarify")?.data ?? {}) as ClarifyStageData;
        if (data.relevant === false) {
          toast("当前输入与用例生成无关，请在对话框补充需求后再试", "info");
          return;
        }
      }
      setBusy(true);
      try {
        // 需求澄清以表单方式确认：先把回答写入快照再锁定；其他阶段仅锁定。
        if (target === "prd-clarify") {
          await submitClarifyAnswersAction(conversationId, clarifyAnswers, clarifyAdditional);
        } else {
          await confirmStageAction(conversationId, target);
        }
        await refresh();
        toast(`${STAGE_LABELS[target]}已确认`, "success");
        const idx = VISIBLE_STAGES.indexOf(target);
        const next = VISIBLE_STAGES[idx + 1];
        if (next && !stopRef.current) {
          await runStage(next);
        } else if (stopRef.current) {
          setStopRequested(true);
        }
      } catch (err) {
        toast((err as Error).message || "确认失败", "error");
      } finally {
        setBusy(false);
      }
    },
    [busy, conversationId, currentGate, refresh, runStage, toast, clarifyAnswers, clarifyAdditional, snapshotMap],
  );

  // 从欢迎页带过来的首条消息
  useEffect(() => {
    if (!pendingMsg) return;
    sessionStorage.removeItem(PENDING_MESSAGE_KEY);
    const flags = pendingFlagsRef.current;
    void (async () => {
      // appended 在首个 await 前置位：StrictMode 第二次挂载会看到 true，不会重复 append
      if (!flags.appended) {
        flags.appended = true;
        await appendChatAction(conversationId, "user", pendingMsg, "prd-clarify");
        await refresh();
      }
      // 等待欢迎语流式输出完再触发需求澄清（历史对话 introDoneRef 初始为 true，直接通过）。
      // 30s 封顶兜底：组件中途卸载导致 onDone 不再触发时，异步循环不会无限空转。
      for (let waited = 0; !introDoneRef.current && waited < 30000; waited += 100) {
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      // triggered 去重：两次挂载的异步闭包共享同一 ref，后到者直接退出
      if (flags.triggered) return;
      flags.triggered = true;
      await runStage("prd-clarify", pendingMsg);
    })();
  }, [conversationId, pendingMsg, refresh, runStage]);

  const selectStage = (stage: WorkflowStage) => {
    // 点击卡片仅选中：不自动展开右侧文稿面板；需要查看时走「完整产出」按钮或面板的展开按钮。
    setSelectedStage(stage);
    setEditing(false);
    setPanelMode("doc");
  };

  const modify = (stage: WorkflowStage) => {
    selectStage(stage);
    setModifyStage(stage);
    setInput("");
    composerRef.current?.focus();
    toast(`请输入对「${STAGE_LABELS[stage]}」的补充/修改说明`, "info");
  };

  const send = async () => {
    const text = input.trim();
    if (!text || busy || serverRunning || terminated) return;
    const target = activeModifyStage ?? selectedStage ?? nextStage ?? "prd-clarify";
    setInput("");
    setModifyStage(null);
    stopRef.current = false;
    setStopRequested(false);
    try {
      if (STREAMING_STAGES.includes(target)) {
        // 流式路径：用户消息由 /api/chat 服务端记录，避免重复。
        await runStage(target, text);
      } else {
        await appendChatAction(conversationId, "user", text, target);
        await refresh();
        await runStage(target, text);
      }
    } catch (err) {
      toast((err as Error).message || "发送失败", "error");
    }
  };

  const switchModel = async (id: string) => {
    try {
      await setActiveModelAction(id);
      setModels(await fetchModelsAction());
      toast("模型已切换", "success");
    } catch (err) {
      toast((err as Error).message || "切换失败", "error");
    }
  };

  const stop = () => {
    stopRef.current = true;
    setStopRequested(true);
    toast("已停止后续阶段推进，当前阶段会继续完成", "info");
  };

  const continueNext = () => {
    stopRef.current = false;
    setStopRequested(false);
    if (nextStage) void runStage(nextStage);
  };

  const saveDoc = async () => {
    if (!selectedSnapshot) return;
    if (editMode === "data") {
      if (!draftData || typeof draftData !== "object") {
        toast("结构化数据格式无效", "error");
        return;
      }
      try {
        await saveSnapshotDataAction(conversationId, selectedSnapshot.stage, draftData);
        await refresh();
        setEditing(false);
        toast("结构化数据已保存并锁定，文稿已同步更新", "success");
      } catch (err) {
        toast((err as Error).message || "保存失败", "error");
      }
      return;
    }
    try {
      await saveSnapshotContentAction(conversationId, selectedSnapshot.stage, draft);
      await refresh();
      setEditing(false);
      toast("阶段产出已保存并锁定", "success");
    } catch (err) {
      toast((err as Error).message || "保存失败", "error");
    }
  };

  /** 分批落库（草稿或确认），循环调用直到完成，期间在按钮上展示进度。 */
  const persistCases = async (mode: "draft" | "confirmed") => {
    if (busy || persistProgress) return;
    if (mode === "confirmed" && casesConfirmed) return;
    setBusy(true);
    setPersistProgress({ mode, total: casesCount, done: 0 });
    try {
      let res = { total: casesCount, done: 0 };
      do {
        res = await persistCasesBatchAction(conversationId, mode, res.done, 10);
        setPersistProgress({ mode, total: res.total, done: res.done });
      } while (res.done < res.total);
      if (mode === "confirmed") {
        toast(`已确认落库 ${res.total} 条用例并回流知识库`, "success");
      } else {
        toast(`已落库 ${res.total} 条草稿用例到用例管理`, "success");
      }
      await refresh();
    } catch (err) {
      toast((err as Error).message || "落库失败", "error");
    } finally {
      setBusy(false);
      setPersistProgress(null);
    }
  };

  /** 切换执行权限：切到完全访问时，当前待确认阶段与最终落库也纳入自动推进。 */
  const setPermission = (next: typeof permission) => {
    if (next.mode === "yolo" && permission.mode !== "yolo") {
      if (currentGate) autoArmedRef.current.add(currentGate);
      autoPersistArmedRef.current = true;
      autoPersistDoneRef.current = false;
      stopRef.current = false;
      setStopRequested(false);
    }
    setPermissionRaw(next);
  };

  // 完全访问：阶段生成完成即自动确认，确认后沿用既有链路自动生成下一阶段（澄清阶段按已填回答直接确认）。
  // 每个快照版本只自动确认一次；停止推进 / 补充修改 / 编辑中 / 生成中均不触发。
  useEffect(() => {
    if (permission.mode !== "yolo" || terminated || busy || serverRunning || stopRef.current) return;
    if (!currentGate || activeModifyStage || editing) return;
    if (!autoArmedRef.current.has(currentGate)) return;
    const snap = snapshotMap.get(currentGate);
    if (!snap || snap.locked) return;
    const key = `${currentGate}:${snap.updated_at}`;
    if (autoConfirmedRef.current.has(key)) return;
    autoConfirmedRef.current.add(key);
    void confirmStage(currentGate);
  }, [permission.mode, terminated, busy, serverRunning, currentGate, activeModifyStage, editing, snapshotMap, confirmStage]);

  // 完全访问：全部阶段确认后自动「批量确认并落库」；质量门禁不通过则停下交给人工。
  useEffect(() => {
    if (permission.mode !== "yolo" || terminated || busy || serverRunning || stopRef.current) return;
    if (!allDone || casesConfirmed || casesCount === 0 || persistProgress) return;
    if (!autoPersistArmedRef.current || autoPersistDoneRef.current) return;
    autoPersistDoneRef.current = true;
    if (gate && !gate.passed) {
      toast(`质量门禁未通过（${gate.blockerCount} 项阻断），已停止自动落库，请处理后手动落库`, "info");
      return;
    }
    void persistCases("confirmed");
    // persistCases 每次渲染重建，由 ref 保证只触发一次
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [permission.mode, terminated, busy, serverRunning, allDone, casesConfirmed, casesCount, persistProgress, gate]);

  const startResize = (e: React.MouseEvent) => {
    e.preventDefault();
    defaultModeRef.current = false;
    resizingRef.current = { startX: e.clientX, startWidth: panelWidth };
    document.body.classList.add("resizing");
    const onMove = (ev: MouseEvent) => {
      const start = resizingRef.current;
      if (!start) return;
      const next = Math.min(panelMaxWidth(), Math.max(PANEL_MIN, start.startWidth + (start.startX - ev.clientX)));
      setPanelWidth(next);
    };
    const onUp = () => {
      resizingRef.current = null;
      document.body.classList.remove("resizing");
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
    };
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
  };

  const toggleCollapse = () => {
    setPanelCollapsed((v) => !v);
  };

  const toggleEdit = () => {
    if (editing) {
      setEditing(false);
      return;
    }
    if (!selectedSnapshot) return;
    setEditMode(panelMode);
    setDraft(panelMode === "doc" ? selectedSnapshot.content : "");
    setDraftData(panelMode === "data" ? selectedSnapshot.data ?? {} : null);
    setEditing(true);
    setPanelCollapsed(false);
  };

  const leftStatus = terminated
    ? "对话已终止"
    : busy || serverRunningStages.length
      ? `生成中…${runningStage ? `（${STAGE_LABELS[runningStage]}）` : serverRunningStages[0] ? `（${STAGE_LABELS[serverRunningStages[0]]}）` : ""}${retryNote ? ` · ${retryNote}` : ""}`
      : stopRequested
        ? "已停止后续推进"
        : permission.mode === "yolo"
          ? "完全访问：自动确认并推进"
          : "";
  // 生成中（本地执行或刷新后服务端仍在生成）：输入框与发送一并禁用，避免中途插入请求
  const generating = busy || serverRunning;
  const composerLocked = terminated || generating;

  return (
    <div className="production-page">
      <div className="production-shell">
        <main className="production-main">
          <header className="production-head">
            <div className="production-head-main">
              <h1 className="production-title">{conversation?.title ?? "用例生成"}</h1>
              <div className="production-sub">
                {conversation?.task_name ? `任务：${conversation.task_name}` : "用例生成"}
                {conversation?.project_name ? ` · 项目：${conversation.project_name}` : " · 未关联项目"}
              </div>
            </div>
            <div className="production-progress">
              {terminated
                ? "已终止"
                : runningStage || serverRunningStages.length
                  ? `生成中…（${STAGE_LABELS[runningStage ?? serverRunningStages[0]]}）`
                  : casesConfirmed
                    ? "用例已落库"
                    : allDone
                      ? "全部完成"
                      : currentGate
                        ? `${STAGE_LABELS[currentGate]} · 待确认`
                        : nextStage
                          ? `下一阶段：${STAGE_LABELS[nextStage]}`
                          : "进行中"}
            </div>
          </header>

          <div className="production-thread-scroll" ref={threadRef}>
            <div className="production-thread">
              {firstUserMessage && <UserBubble content={firstUserMessage.content} />}
              <div className="prod-intro">
                {streamIntro ? <StreamingMarkdown source={intro} onDone={handleIntroDone} /> : <Markdown source={intro} />}
              </div>

              {introHint && !introDone && (
                <div className="prod-intro-hint">
                  {/* Lucian UX/UI Prompt #263 · MIT License (c) 2026 Seokwoooo · https://lucianlabs.dev/uxui-prompt/#263 */}
                  <span className="hint-shimmer">接下来，开始进行用例生成流程</span>
                </div>
              )}

              {visibleThreadItems.map((item) => {
                if (item.kind === "msg") {
                  return <UserBubble key={item.msg.id} content={item.msg.content} />;
                }

                if (item.kind === "notice") {
                  // 新版归档消息携带完整阶段数据 → 还原原始需求澄清卡片；旧消息回退琥珀气泡
                  if (isClarifyArchiveMsg(item.msg)) {
                    return <ArchivedClarifyCard key={item.msg.id} msg={item.msg} />;
                  }
                  return (
                    <div key={item.msg.id} className="prod-thread-notice">
                      <div className="prod-thread-notice-head">需求理解拦截</div>
                      <div className="prod-thread-notice-body">
                        <Markdown source={item.msg.content} />
                      </div>
                    </div>
                  );
                }

                if (item.kind === "stage") {
                  const stage = item.stage;
                  const snapshot = snapshotMap.get(stage);
                  const failedHere = failedStage === stage && !terminated;
                  const retryFailed = () => {
                    stopRef.current = false;
                    setStopRequested(false);
                    void runStage(stage);
                  };
                  // 失败且尚无快照：只渲染失败卡（含失败原因 + 重新生成），不再渲染「待生成」占位卡
                  if (failedHere && !snapshot) {
                    return (
                      <div key={`${stage}-failed`} className="prod-thread-notice prod-thread-failed">
                        <div className="prod-thread-notice-head">⚠ {STAGE_LABELS[stage]}生成失败</div>
                        <div className="prod-thread-fail-body">{failedMessage}</div>
                        <div className="prod-thread-fail-actions">
                          <button className="prod-btn primary" disabled={busy} onClick={retryFailed}>
                            重新生成
                          </button>
                        </div>
                      </div>
                    );
                  }
                  const state: StageCardState = stageStateOf(stage);
                  return (
                    <Fragment key={stage}>
                      <StageCard
                      stage={stage}
                      snapshot={snapshot}
                      analysisVia={stage === "prd-clarify" ? snapshotsRef.current.find((sn) => sn.stage === "prd-analysis")?.via : undefined}
                      state={state}
                      selected={selectedStage === stage}
                      busy={busy || terminated}
                      terminated={terminated}
                      collapsed={isStageCollapsed(stage, state)}
                      onToggleCollapsed={() =>
                        setStageCollapsedOverrides((prev) => ({
                          ...prev,
                          [stage]: !(prev[stage] ?? defaultStageCollapsed(stage, state)),
                        }))
                      }
                      // LLM/Pi 流式的原始输出是 JSON：增量解析为可读文稿后再进卡片（本地引擎模拟流原样透传）。
                      streamText={runningStage === stage ? renderStreamPreview(stage, streamText) || undefined : undefined}
                      thinking={runningStage === stage ? thinkingText || undefined : snapshot?.thinking}
                      thinkingRunning={state === "running" && THINKING_STAGES.has(stage)}
                      thinkingEnded={runningStage === stage ? thinkingEnded : false}
                      thinkingSeconds={snapshot?.thinkingSeconds}
                      onSelect={() => selectStage(stage)}
                      onModify={() => modify(stage)}
                      onConfirm={() => void confirmStage(stage)}
                      onRun={() => {
                        stopRef.current = false;
                        setStopRequested(false);
                        void runStage(stage);
                      }}
                      onView={() => {
                        selectStage(stage);
                        setPanelCollapsed(false);
                      }}
                      onSkip={SKIPPABLE_STAGES.has(stage) ? () => void skipStage(stage) : undefined}
                      clarify={
                        stage === "prd-clarify" && !terminated
                          ? {
                              questions: clarifyQuestions,
                              answers: clarifyAnswers,
                              additional: clarifyAdditional,
                              onAnswerChange: (i, v) =>
                                setClarifyAnswers((prev) => {
                                  const next = [...prev];
                                  next[i] = v;
                                  return next;
                                }),
                              onAdditionalChange: setClarifyAdditional,
                              onCorrectUnderstanding: (text: string) => void correctUnderstanding(text),
                              onCancel: () => setTerminateConfirmOpen(true),
                              onConfirm: () => {
                                // 存在未回答的澄清问题时先弹窗确认；全部回答（或无问题）直接进入下一阶段。
                                if (unansweredClarifyCount > 0) setClarifyConfirmOpen(true);
                                else void confirmStage(stage);
                              },
                            }
                          : undefined
                      }
                      />
                      {/* 重跑失败：已有快照保持展示，卡片下方追加失败原因与「重新生成」入口 */}
                      {failedHere && snapshot && (
                        <div className="prod-thread-notice prod-thread-failed">
                          <div className="prod-thread-notice-head">⚠ {STAGE_LABELS[stage]}本次重跑失败，已保留上一版产出</div>
                          <div className="prod-thread-fail-body">{failedMessage}</div>
                          <div className="prod-thread-fail-actions">
                            <button className="prod-btn primary" disabled={busy} onClick={retryFailed}>
                              重新生成
                            </button>
                          </div>
                        </div>
                      )}
                    </Fragment>
                  );
                }

                if (item.kind === "terminated") {
                  return (
                    <section key="terminated" className="prod-stage-card terminated" aria-label="对话已终止">
                      <header className="prod-stage-head">
                        <span className="prod-stage-icon state-terminated">■</span>
                        <div className="prod-stage-head-main">
                          <span className="prod-stage-title">对话已终止</span>
                          <span className="prod-stage-kicker">本次用例生产任务已由用户取消</span>
                        </div>
                        <span className="prod-stage-status state-terminated">已终止</span>
                      </header>
                      <div className="prod-final-body">
                        <p className="prod-final-hint">已生成的阶段产出保留供回看，但不再推进后续阶段。如需重新生产，请在左侧任务下新建对话。</p>
                      </div>
                    </section>
                  );
                }

                return (
                  <section key="final" className="prod-stage-card final">
                    <header className="prod-stage-head">
                      <span className="prod-stage-icon state-confirmed"><NavIcon name="check" size={13} /></span>
                      <div className="prod-stage-head-main">
                        <span className="prod-stage-title">人工确认</span>
                        <span className="prod-stage-kicker">阶段 {WORKFLOW_ORDER.length}</span>
                      </div>
                      <span className={`prod-stage-status ${casesConfirmed ? "state-confirmed" : "state-current"}`}>
                        {casesConfirmed ? "已落库" : draftPersisted ? "已落库草稿" : "待落库"}
                      </span>
                    </header>
                    <div className="prod-final-body">
                      <div className="prod-final-stats">
                        <span>共产出 <strong>{casesCount}</strong> 条用例</span>
                        {reviewSkipped ? (
                          <span>评审已跳过</span>
                        ) : reviewSummary ? (
                          <span>
                            评审通过 {reviewSummary.passed ?? 0} · 需修复 {reviewSummary.need_fix ?? 0}
                          </span>
                        ) : null}
                        {persistState && (
                          <span>
                            已于 {persistState.at} {persistState.mode === "confirmed" ? "确认落库" : "落库草稿"}
                          </span>
                        )}
                      </div>
                      {gate && (
                        <div className={`prod-gate${gate.passed ? " passed" : " failed"}`}>
                          <div className="prod-gate-head">
                            <b>{gate.passed ? "质量门禁通过" : "质量门禁未通过"}</b>
                            <span>
                              阻断 {gate.blockerCount} · 必改 {gate.majorCount} · 优化 {gate.minorCount}
                            </span>
                          </div>
                          {!gate.passed && (
                            <>
                              <ul className="prod-gate-list">
                                {gateBlockers.slice(0, 5).map((f, i) => (
                                  <li key={`${f.code}-${f.subject}-${i}`}>
                                    <span className="prod-gate-subject">{f.subject}</span>
                                    {f.title}
                                    <span className="prod-gate-sug">→ {f.suggestion}</span>
                                  </li>
                                ))}
                              </ul>
                              {gateBlockers.length > 5 && (
                                <p className="prod-gate-more">另有 {gateBlockers.length - 5} 项阻断，详见评审卡片。</p>
                              )}
                              <p className="prod-gate-hint">
                                存在阻断项时无法确认落库。请按建议修复后重跑「生成测试用例」与「用例评审」，或先「落库草稿」保留产出。
                              </p>
                            </>
                          )}
                        </div>
                      )}
                      {pendingClarifications.length > 0 && (
                        <details className="prod-clarify-pending" open={pendingClarifications.length <= 3}>
                          <summary>
                            <span className="prod-clarify-caret" aria-hidden><NavIcon name="chevron-right" size={12} /></span>
                            待澄清 {pendingClarifications.length} 项
                            <span className="prod-clarify-sub">
                              （已登记为占位，不编造；澄清后重跑对应阶段补齐）
                            </span>
                          </summary>
                          <ul className="prod-clarify-list">
                            {pendingClarifications.map((item) => (
                              <li key={item.id}>
                                <span className="prod-clarify-id">{item.id}</span>
                                {item.severity === "blocking" && <span className="prod-clarify-flag">阻断执行</span>}
                                <span className="prod-clarify-q">{item.question}</span>
                                {item.related_ids?.length ? (
                                  <span className="prod-clarify-rel">关联：{item.related_ids.join("、")}</span>
                                ) : null}
                                {item.reason && <span className="prod-clarify-reason">{item.reason}</span>}
                              </li>
                            ))}
                          </ul>
                        </details>
                      )}
                      <p className="prod-final-hint">
                        确认后的用例状态变为「已确认」，并自动回流知识库。
                      </p>
                      <button
                        className="prod-success-link"
                        onClick={() => {
                          selectStage("generate-testcase");
                          setPanelCollapsed(false);
                        }}
                      >
                        <span className="prod-success-icon"><NavIcon name="testcases" size={18} /></span>
                        <span className="prod-success-text">
                          <span className="prod-success-title">测试用例 · 完整产出</span>
                          <span className="prod-success-sub">点击查看完整用例集</span>
                        </span>
                        <span className="prod-success-arrow">›</span>
                      </button>
                    </div>
                    <div className="prod-stage-actions">
                      {casesConfirmed ? (
                        <Link
                          className="prod-btn primary"
                          href={conversation?.project_id ? `/test-cases?project=${conversation.project_id}` : "/test-cases"}
                        >
                          查看用例
                        </Link>
                      ) : (
                        <>
                          <button
                            className="prod-btn"
                            disabled={busy || persistProgress != null || casesCount === 0 || casesConfirmed || draftPersisted}
                            onClick={() => void persistCases("draft")}
                          >
                            {persistProgress?.mode === "draft"
                              ? `落库中 ${persistProgress.done}/${persistProgress.total}…`
                              : draftPersisted
                                ? "已落库草稿"
                                : "落库草稿"}
                          </button>
                          <button
                            className="prod-btn primary"
                            disabled={
                              busy || persistProgress != null || casesCount === 0 || casesConfirmed || (gate != null && !gate.passed)
                            }
                            title={gate && !gate.passed ? `质量门禁未通过（${gate.blockerCount} 项阻断），修复后才能落库` : undefined}
                            onClick={() => void persistCases("confirmed")}
                          >
                            {persistProgress?.mode === "confirmed"
                              ? `确认落库中 ${persistProgress.done}/${persistProgress.total}…`
                              : gate && !gate.passed
                                ? `质量门禁未通过（${gate.blockerCount}）`
                                : "批量确认并落库"}
                          </button>
                        </>
                      )}
                    </div>
                  </section>
                );
              })}
            </div>
          </div>

          <div className="production-composer">
            <div className="prod-composer-wrap">
              <div className="prod-composer-box">
                {activeModifyStage && (
                  <div className="prod-modify-banner">
                    <span>正在补充/修改：{STAGE_LABELS[activeModifyStage]}</span>
                    <button className="prod-text-btn" onClick={() => setModifyStage(null)}>取消</button>
                  </div>
                )}
                <textarea
                  ref={composerRef}
                  className="prod-composer-input"
                  disabled={composerLocked}
                  placeholder={
                    terminated
                      ? "对话已终止，无法继续发送"
                      : generating
                        ? "生成中，请等待当前阶段完成…"
                        : activeModifyStage
                          ? `请补充/修改「${STAGE_LABELS[activeModifyStage]}」的产出…`
                          : "输入需求描述，或对当前阶段提出修改请求…"
                  }
                  value={input}
                  rows={1}
                  maxLength={COMPOSER_MAX_LENGTH}
                  onChange={(e) => setInput(e.target.value.slice(0, COMPOSER_MAX_LENGTH))}
                  onCompositionStart={() => setComposerComposing(true)}
                  onCompositionEnd={() => setComposerComposing(false)}
                  onKeyDown={(e) => {
                    // 对齐 ZCode：Enter 发送、Shift+Enter 换行；输入法组合中的 Enter 仅确认候选词
                    if (e.key === "Enter" && !e.shiftKey) {
                      if (composerComposing || e.nativeEvent.isComposing) return;
                      e.preventDefault();
                      void send();
                    }
                  }}
                />
                <div className="prod-composer-tools">
                  <div className="prod-composer-tools-left">
                    <PermissionModeSwitch
                      value={permission}
                      onChange={setPermission}
                      disabled={terminated}
                      descriptions={{
                        build: "每个阶段确认后再推进，落库需手动操作。",
                        yolo: "自动确认各阶段，门禁通过后自动落库。",
                      }}
                    />
                  </div>
                  <div className="prod-composer-tools-right">
                  {/* 模型选择（对齐 ZCode ModelConfigSelect），与知识库对话输入框共用 */}
                  <ModelPicker models={models} onSwitch={switchModel} className="prod-model-switch" />
                  <button
                    className="prod-send-btn"
                    disabled={composerLocked || !input.trim()}
                    onClick={() => void send()}
                    title="发送"
                    aria-label="发送"
                  >
                    <NavIcon name="arrow-up" size={16} />
                  </button>
                  </div>
                </div>
              </div>
              <div className="prod-status">
                <span className="prod-status-left">{leftStatus}</span>
                <span className="prod-status-center">内容由 AI 生成</span>
                <span className="prod-status-right">
                  {busy && !terminated && (
                    <button className="prod-text-btn" onClick={stop}>停止推进</button>
                  )}
                  {stopRequested && !busy && nextStage && !currentGate && !terminated && (
                    <button className="prod-text-btn" onClick={continueNext}>继续生成</button>
                  )}
                </span>
              </div>
            </div>
          </div>

          {/* 左侧阶段流转图（Lucian #370）：对话流滚动点亮；文稿面板展开或主列不够宽时隐藏 */}
          {introDone && panelCollapsed && <StageTimeline items={timelineItems} threadRef={threadRef} />}
        </main>

        {!panelCollapsed && (
          <div
            className="prod-splitter"
            role="separator"
            aria-orientation="vertical"
            aria-label="拖拽调整文稿面板宽度"
            onMouseDown={startResize}
            title="拖拽调整宽度"
          />
        )}

        <ArtifactPanel
          stage={selectedStage}
          snapshot={selectedSnapshot}
          width={panelWidth}
          collapsed={panelCollapsed}
          editing={editing}
          editMode={editMode}
          draft={draft}
          draftData={draftData}
          onDraftDataChange={setDraftData}
          running={busy && runningStage === selectedStage}
          mode={panelMode}
          onModeChange={setPanelMode}
          onDraftChange={setDraft}
          onToggleCollapse={toggleCollapse}
          onToggleEdit={toggleEdit}
          onSave={() => void saveDoc()}
          onRunStage={selectedStage !== "confirm" && !terminated ? () => void runStage(selectedStage) : undefined}
        />
      </div>

      {/* 澄清表单「取消」= 终止整个对话任务（不可逆），二次确认后再执行 */}
      <Modal
        open={terminateConfirmOpen}
        title="终止对话任务"
        onClose={() => setTerminateConfirmOpen(false)}
        width={420}
        footer={
          <>
            <button className="btn" onClick={() => setTerminateConfirmOpen(false)}>
              取消
            </button>
            <button
              className="btn primary"
              disabled={busy}
              onClick={() => {
                setTerminateConfirmOpen(false);
                void terminate();
              }}
            >
              确认终止
            </button>
          </>
        }
      >
        <p className="prod-confirm-text">
          终止后本次对话任务将无法继续推进任何阶段，已生成的阶段产出保留供回看。确认要终止吗？
        </p>
      </Modal>

      {/* 澄清「确认」时存在未回答问题：可选择返回继续填写，或确认后带未答问题进入下一阶段 */}
      <Modal
        open={clarifyConfirmOpen}
        title="存在未回答的澄清问题"
        onClose={() => setClarifyConfirmOpen(false)}
        width={420}
        footer={
          <>
            <button className="btn" disabled={busy} onClick={() => setClarifyConfirmOpen(false)}>
              取消
            </button>
            <button
              className="btn primary"
              disabled={busy}
              onClick={() => {
                setClarifyConfirmOpen(false);
                void confirmStage("prd-clarify");
              }}
            >
              确认
            </button>
          </>
        }
      >
        <p className="prod-confirm-text">
          还有 {unansweredClarifyCount} 个澄清问题未填写回答。未回答的问题将不注入后续阶段（按原需求文本继续生成），确认进入下一阶段吗？
        </p>
      </Modal>
    </div>
  );
}
