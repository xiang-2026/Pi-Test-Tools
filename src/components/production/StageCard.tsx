"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import Markdown from "@/components/Markdown";
import NavIcon from "@/components/layout/NavIcon";
import {
  STAGE_LABELS,
  WORKFLOW_ORDER,
  isSkippedStageData,
  stageHasDocument,
  type ClarifyQuestion,
  type ClarifyStageData,
  type StageSnapshot,
  type WorkflowStage,
} from "@/lib/types";

export type StageCardState = "confirmed" | "current" | "pending" | "running";

const STATUS_LABEL: Record<StageCardState, string> = {
  confirmed: "已确认",
  current: "请确认",
  pending: "待生成",
  running: "生成中",
};

const PRIORITY_LABEL: Record<string, string> = { high: "高", medium: "中", low: "低" };

/** 需求澄清表单：逐题作答 + 补充说明。仅在澄清阶段「请确认」状态下展示。 */
export interface ClarifyFormProps {
  questions: ClarifyQuestion[];
  answers: string[];
  additional: string;
  onAnswerChange: (index: number, value: string) => void;
  onAdditionalChange: (value: string) => void;
  onCancel: () => void;
  onConfirm: () => void;
  /** 提交「需求理解」纠偏：以纠偏内容为准重跑本阶段（可选，只读态不提供）。 */
  onCorrectUnderstanding?: (text: string) => void;
}

/** 相关性置信度低于此值时提示用户复查输入（与 prompt 中 0.8/0.6 的判定口径一致）。 */
const LOW_RELEVANCE_CONFIDENCE = 0.6;

/**
 * 需求理解区块：理解正文 + 推断假设 + 低置信提示。
 * 推断假设单独成块，避免与「原文说的」混在一起被当成需求事实。
 */
function ClarifyUnderstanding({ data }: { data: ClarifyStageData }) {
  const understanding = data.understanding?.trim();
  const assumptions = (Array.isArray(data.assumptions) ? data.assumptions : []).map((a) => String(a).trim()).filter(Boolean);
  const confidence = typeof data.relevant_confidence === "number" ? data.relevant_confidence : null;
  const lowConfidence = data.relevant === true && confidence !== null && confidence < LOW_RELEVANCE_CONFIDENCE;
  if (!understanding && !assumptions.length && !lowConfidence) return null;
  return (
    <div className="prod-clarify-item">
      {understanding && (
        <>
          <div className="prod-clarify-q">
            <span className="prod-clarify-no">需求理解</span>
          </div>
          <div className="prod-clarify-understanding">{understanding}</div>
        </>
      )}
      {assumptions.length > 0 && (
        <div className="prod-clarify-assumptions">
          <div className="prod-clarify-assumptions-head">
            <NavIcon name="alert" size={13} />
            <span>推断假设（原文未写明，按行业惯例补全，需确认）</span>
          </div>
          <ul>
            {assumptions.map((a, i) => (
              <li key={i}>{a}</li>
            ))}
          </ul>
        </div>
      )}
      {lowConfidence && confidence !== null && (
        <div className="prod-clarify-conf-hint">
          相关性判定把握较低（约 {Math.round(confidence * 100)}%）：如果这份输入确实不是要测的需求，请补充说明后重新生成本阶段。
        </div>
      )}
    </div>
  );
}

export default function StageCard({
  stage,
  snapshot,
  state,
  selected,
  busy,
  onSelect,
  onModify,
  onConfirm,
  onRun,
  onView,
  onSkip,
  clarify,
  terminated = false,
  collapsed = false,
  onToggleCollapsed,
  streamText,
  thinking,
  thinkingRunning = false,
  thinkingEnded = false,
  thinkingSeconds = null,
  analysisVia = null,
}: {
  stage: WorkflowStage;
  snapshot?: StageSnapshot;
  state: StageCardState;
  selected: boolean;
  busy: boolean;
  onSelect: () => void;
  onModify: () => void;
  onConfirm: () => void;
  onRun: () => void;
  onView: () => void;
  /** 提供时，待生成卡片额外展示「跳过」按钮（仅可跳过的阶段）。 */
  onSkip?: () => void;
  clarify?: ClarifyFormProps;
  /** 对话已终止：未确认阶段显示为「未确认」，并隐藏全部操作按钮。 */
  terminated?: boolean;
  /** 卡片折叠：只显示头部，点击头部可切换。 */
  collapsed?: boolean;
  onToggleCollapsed?: () => void;
  /** 生成中的流式增量文本：有值时在卡片内实时渲染（替代骨架条）。 */
  streamText?: string;
  /** 深度思考内容：已完成阶段的持久化思路大纲，或运行中流式到达的文本。 */
  thinking?: string | null;
  /** 该阶段正在生成：思考条显示「深度思考中」并自动展开。 */
  thinkingRunning?: boolean;
  /** 思考已结束（首个正文增量到达）：标签定格耗时并自动收起，卡片开始流式生成。 */
  thinkingEnded?: boolean;
  /** 持久化的思考用时（秒）：本次会话没有计时（如刷新后回看）时展示。 */
  thinkingSeconds?: number | null;
  /** 隐藏前置「需求解析」的执行通道：local 时在需求澄清卡片提示解析已降级。 */
  analysisVia?: string | null;
}) {
  const index = Math.max(1, WORKFLOW_ORDER.indexOf(stage) + 1);
  const showClarifyForm = Boolean(clarify) && state === "current" && Boolean(snapshot) && !terminated;
  // 需求澄清在非编辑态（已确认 / 已终止）仍以表单样式只读展示，不退回 Markdown 列表。
  const isClarify = stage === "prd-clarify";
  const showClarifyReadOnly = isClarify && Boolean(snapshot) && state !== "running" && !showClarifyForm;
  const savedClarify: ClarifyStageData = isClarify && snapshot ? ((snapshot.data ?? {}) as ClarifyStageData) : {};
  const savedQuestions: ClarifyQuestion[] = Array.isArray(savedClarify.questions) ? savedClarify.questions : [];
  const skipped = isSkippedStageData(snapshot?.data);
  // 需求澄清状态细分：
  // - 生成中 →「需求理解中」（模型正在理解需求并产出澄清问题）
  // - 拦截（relevant=false）→「需求拦截」（等待用户在对话框补充有效需求）
  // - 存在澄清问题且未全部回答 →「待补充」（含理解纠偏重跑后产生的新问题）
  // - 全部问题已回答 →「已补充」（弱化色调，等待用户确认进入下一阶段）
  // - 本轮没有澄清问题 →「进行中」
  const clarifyIrrelevant = isClarify && Boolean(snapshot) && savedClarify.relevant === false;
  const liveAnswers = clarify?.answers;
  const clarifyAllAnswered =
    savedQuestions.length > 0 &&
    savedQuestions.every((q, i) => ((liveAnswers?.[i] ?? q.answer) ?? "").trim() !== "");
  const statusLabel =
    terminated && state === "current"
      ? "未确认"
      : skipped && state === "confirmed"
        ? "已跳过"
        : isClarify && state === "running"
          ? "需求理解中"
          : isClarify && state === "current"
            ? clarifyIrrelevant
              ? "需求拦截"
              : clarifyAllAnswered
                ? "已补充"
                : savedQuestions.length > 0
                  ? "待补充"
                  : "进行中"
            : STATUS_LABEL[state];
  const statusClass =
    terminated && state === "current"
      ? "terminated"
      : isClarify && state === "current" && clarifyIrrelevant
        ? "intercept"
        : isClarify && state === "current" && clarifyAllAnswered
          ? "filled"
          : state;

  // 评审卡片的程序化门禁结论（评审阶段快照的 data.quality_gate）。
  const reviewData = stage === "testcase-review"
    ? (snapshot?.data as
        | {
            quality_gate?: import("@/lib/quality-gate").GateResult;
            repair_log?: Array<{
              round: number;
              findingsBefore: { blocker: number; major: number; minor: number };
              addressed: string[];
              outcome: "applied" | "failed" | "unchanged";
              durationMs: number;
              findingsAfter?: { blocker: number; major: number };
            }>;
            pending_clarifications?: Array<{ id: string; question: string; severity?: string; related_ids?: string[] }>;
          }
        | undefined)
    : undefined;
  const reviewGate = reviewData?.quality_gate ?? null;
  const repairLog = reviewData?.repair_log ?? [];
  // 自动修复后仍不通过 → 剩余阻断多属业务口径缺失，需要人工补充。
  const needsHuman = Boolean(reviewGate && !reviewGate.passed);
  const humanQuestions = needsHuman
    ? (reviewData?.pending_clarifications ?? []).filter((c) => c.severity === "blocking")
    : [];
  const thinkingBody = thinking?.trim() ?? "";
  const showThinking = thinkingRunning || Boolean(thinkingBody);
  // 思考进行中 = 阶段在生成且正文尚未开始；首个正文增量（thinkingEnded）即思考结束。
  const thinkingActive = thinkingRunning && !thinkingEnded;

  // 思考耗时：从首片思考文本到达开始计时，思考结束即定格（仅计推理时长，不含正文生成）；
  // 本次会话没有计时时（刷新后回看）回退到快照持久化的用时。
  const [liveSeconds, setLiveSeconds] = useState(0);
  const displaySeconds = liveSeconds > 0 ? liveSeconds : thinkingSeconds ?? 0;
  const thinkingStartRef = useRef<number | null>(null);
  const thinkingTimerRef = useRef<number | null>(null);
  useEffect(() => {
    if (thinkingActive && thinkingBody) {
      // 思考增量每帧重跑 effect（cleanup 会清掉 interval），起点保留、计时器按需重建。
      if (thinkingStartRef.current == null) {
        thinkingStartRef.current = Date.now();
        setLiveSeconds(0);
      }
      if (thinkingTimerRef.current == null) {
        thinkingTimerRef.current = window.setInterval(() => {
          setLiveSeconds(Math.max(1, Math.round((Date.now() - (thinkingStartRef.current ?? Date.now())) / 1000)));
        }, 1000);
      }
    }
    if (!thinkingActive) {
      // 思考结束/未开始：清计时器并复位起点，同一实例重跑该阶段时重新计时（不残留上一轮耗时）。
      thinkingStartRef.current = null;
      if (thinkingTimerRef.current != null) {
        window.clearInterval(thinkingTimerRef.current);
        thinkingTimerRef.current = null;
      }
    }
    return () => {
      // 卸载（含思考流每帧重跑）清理 interval，由上方分支按需重建。
      if (thinkingTimerRef.current != null) {
        window.clearInterval(thinkingTimerRef.current);
        thinkingTimerRef.current = null;
      }
    };
  }, [thinkingActive, thinkingBody]);

  // 思考条：思考中自动展开；思考结束（正文开始生成）或阶段完成时自动收起；用户可手动切换。
  const [thinkingOpen, setThinkingOpen] = useState(false);
  const thinkingWasActive = useRef(false);
  useEffect(() => {
    if (thinkingActive && !thinkingWasActive.current) setThinkingOpen(true);
    if (!thinkingActive && thinkingWasActive.current) setThinkingOpen(false);
    thinkingWasActive.current = thinkingActive;
  }, [thinkingActive]);

  // 思考内容限高滚动：思考进行中流式追加时吸底跟随；用户手动滚动后暂停，滚回底部恢复。
  // scroll 事件异步派发：程序赋值 scrollTop 后若新内容已再次增长，事件触发时已不在底部，
  // 不能按「是否在底部」判定用户意图，需对比 scrollTop 与最近一次程序赋值来识别程序滚动。
  const thinkingScrollRef = useRef<HTMLDivElement>(null);
  const thinkingFollowBottom = useRef(true);
  const thinkingLastSetScrollTop = useRef(0);
  useEffect(() => {
    if (!thinkingOpen || !thinkingActive) return;
    const el = thinkingScrollRef.current;
    if (!el || !thinkingFollowBottom.current) return;
    thinkingLastSetScrollTop.current = el.scrollHeight;
    el.scrollTop = el.scrollHeight;
  }, [thinkingBody, thinkingOpen, thinkingActive]);

  // 收起态摘要：始终展示思考内容的最后一行（滚动到行尾，旧内容向左滚出）。
  const thinkingSummaryLine = useMemo(() => {
    const lines = thinkingBody.split("\n");
    for (let i = lines.length - 1; i >= 0; i--) {
      const line = lines[i]?.trim();
      if (line) return line;
    }
    return "";
  }, [thinkingBody]);
  const thinkingSummaryRef = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    if (!thinkingOpen && thinkingSummaryRef.current) {
      const el = thinkingSummaryRef.current;
      // 等布局稳定后再对齐行尾，避免首帧宽度未定导致停留在旧位置
      requestAnimationFrame(() => {
        el.scrollLeft = el.scrollWidth;
      });
    }
  }, [thinkingSummaryLine, thinkingOpen]);

  // 流式生成中：预览内容增长时自动滚动到底部，跟随最新输出。
  const streamPreviewRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (state === "running" && streamText) {
      const el = streamPreviewRef.current;
      if (el) el.scrollTop = el.scrollHeight;
    }
  }, [streamText, state]);

  const stop = (fn: () => void) => (e: React.MouseEvent) => {
    e.stopPropagation();
    fn();
  };

  // 需求理解纠偏：仅可编辑的澄清表单提供入口，提交后由上层以纠偏内容重跑本阶段。
  const [correctOpen, setCorrectOpen] = useState(false);
  const [correctText, setCorrectText] = useState("");

  const toggleThinking = () => setThinkingOpen((v) => !v);

  return (
    <>
      {showThinking && (
        <div
          className={`prod-thinking${thinkingActive ? " is-running" : ""}${thinkingOpen ? " is-open" : ""}`}
          role="button"
          tabIndex={0}
          aria-expanded={thinkingOpen}
          aria-label={thinkingRunning ? "深度思考中" : "深度思考完成"}
          title={thinkingOpen ? "收起深度思考" : "展开深度思考"}
          onClick={toggleThinking}
          onKeyDown={(e) => {
            if (e.key === "Enter" || e.key === " ") {
              e.preventDefault();
              toggleThinking();
            }
          }}
        >
          <div className="prod-thinking-head">
            {/* 对齐 ZCode ReasoningTrigger：脑图标 + 「深度思考 · 持续了 N 秒」+ 右侧悬停显现箭头 */}
            <span className="prod-thinking-icon" aria-hidden>
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" focusable="false">
                <path d="M12 5a3 3 0 1 0-5.997.125 4 4 0 0 0-2.526 5.77 4 4 0 0 0 .556 6.588A4 4 0 1 0 12 18Z" />
                <path d="M12 5a3 3 0 1 1 5.997.125 4 4 0 0 1 2.526 5.77 4 4 0 0 1-.556 6.588A4 4 0 1 1 12 18Z" />
                <path d="M15 13a4.5 4.5 0 0 1-3-4 4.5 4.5 0 0 1-3 4" />
                <path d="M17.599 6.5a3 3 0 0 0 .399-1.375" />
                <path d="M6.003 5.125A3 3 0 0 0 6.401 6.5" />
                <path d="M3.477 10.896a4 4 0 0 1 .585-.396" />
                <path d="M19.938 10.5a4 4 0 0 1 .585.396" />
                <path d="M6 18a4 4 0 0 1-1.967-.516" />
                <path d="M19.967 17.484A4 4 0 0 1 18 18Z" />
              </svg>
            </span>
            {thinkingActive ? (
              <span className="prod-thinking-label">
                <span className="prod-thinking-shimmer">深度思考中</span>
              </span>
            ) : (
              <span className="prod-thinking-label">
                <span className="prod-thinking-strong">深度思考</span>
                <span className="prod-thinking-sep" aria-hidden>·</span>
                <span className="prod-thinking-duration">
                  {displaySeconds > 0 ? `持续了 ${displaySeconds} 秒` : "持续了几秒"}
                </span>
              </span>
            )}
            {/* 未展开时始终单行展示最新思考（对齐 ZCode 折叠态尾行预览）；进行中自动滚动到最新 */}
            {!thinkingOpen && thinkingSummaryLine && (
              <span className="prod-thinking-summary" ref={thinkingSummaryRef}>
                <span className="prod-thinking-summary-text">{thinkingSummaryLine}</span>
              </span>
            )}
            <svg
              className="prod-thinking-caret"
              width="14"
              height="14"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
              aria-hidden="true"
              focusable="false"
            >
              <path d="m9 18 6-6-6-6" />
            </svg>
          </div>
          {thinkingOpen && (
            <div className="prod-thinking-body">
              {thinkingBody ? (
                <div
                  ref={thinkingScrollRef}
                  className="prod-thinking-text"
                  onScroll={(e) => {
                    const el = e.currentTarget;
                    // 程序赋值产生的滚动事件直接忽略；仅用户滚动改变跟随状态
                    if (Math.abs(el.scrollTop - thinkingLastSetScrollTop.current) < 1) return;
                    thinkingFollowBottom.current = el.scrollHeight - el.clientHeight - el.scrollTop <= 2;
                    thinkingLastSetScrollTop.current = el.scrollTop;
                  }}
                >
                  {thinkingBody}
                </div>
              ) : (
                <span className="prod-shimmer-bar" />
              )}
            </div>
          )}
        </div>
      )}
      <section
      className={`prod-stage-card${selected ? " selected" : ""}${state === "running" ? " is-running" : ""}${collapsed ? " is-collapsed" : ""}`}
      onClick={onSelect}
      aria-label={`${STAGE_LABELS[stage]}阶段卡片`}
      data-stage={stage}
    >
      <header
        className={`prod-stage-head${onToggleCollapsed ? " collapsible" : ""}`}
        onClick={
          onToggleCollapsed
            ? (e) => {
                // 头部点击：选中该阶段 + 切换折叠（stop 防止卡片 onSelect 重复触发）
                e.stopPropagation();
                onSelect();
                onToggleCollapsed();
              }
            : undefined
        }
        title={onToggleCollapsed ? (collapsed ? "展开" : "收起") : undefined}
      >
        <span className={`prod-stage-icon state-${state}`}>{state === "confirmed" ? <NavIcon name="check" size={13} /> : index}</span>
        <div className="prod-stage-head-main">
          <span className="prod-stage-title">{STAGE_LABELS[stage]}</span>
          <span className="prod-stage-kicker">阶段 {index}</span>
        </div>
        {stage === "testcase-review" && repairLog.length > 0 && (
          <span
            className="prod-repair-badge"
            title={repairLog
              .map(
                (r) =>
                  `第 ${r.round} 轮：${r.outcome === "applied" ? "已修复" : r.outcome === "unchanged" ? "无改动" : "失败"} · ` +
                  `阻断 ${r.findingsBefore.blocker}${r.findingsAfter ? `→${r.findingsAfter.blocker}` : ""}`,
              )
              .join("\n")}
          >
            自动修复 {repairLog.filter((r) => r.outcome === "applied").length} 轮
          </span>
        )}
        {stage === "testcase-review" && reviewGate && (
          <span
            className={`prod-gate-badge${reviewGate.passed ? " passed" : " failed"}`}
            title={
              reviewGate.passed
                ? `程序化校验通过：阻断 0 / 必改 ${reviewGate.majorCount} / 优化 ${reviewGate.minorCount}`
                : `程序化校验未通过：${reviewGate.blockerCount} 项阻断`
            }
          >
            门禁{reviewGate.passed ? "通过" : `未通过 ${reviewGate.blockerCount}`}
          </span>
        )}
        {snapshot?.via === "local" && (
          <span
            className="prod-stage-via"
            title="模型调用失败或不可用，本次结果由本地规则引擎生成；可发送修改请求重新生成"
          >
            本地引擎
          </span>
        )}
        <span className={`prod-stage-status state-${statusClass}`}>
          {state === "running" && <span className="prod-dot" />}
          {statusLabel}
        </span>
        {onToggleCollapsed && (
          <button
            type="button"
            className={`prod-stage-caret${collapsed ? " collapsed" : ""}`}
            aria-expanded={!collapsed}
            aria-label={collapsed ? `展开${STAGE_LABELS[stage]}` : `收起${STAGE_LABELS[stage]}`}
            onClick={stop(onToggleCollapsed)}
          >
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
              <path d="m6 9 6 6 6-6" />
            </svg>
          </button>
        )}
      </header>

      {!collapsed && (
        <>
      {state === "running" && streamText && (
        <div className="prod-stage-body">
          <div className="prod-stage-preview is-streaming" ref={streamPreviewRef}>
            <Markdown source={streamText} />
          </div>
        </div>
      )}

      {state === "running" && !streamText && (
        <div className="prod-stage-running">
          <span className="prod-shimmer-bar" />
          <span>
            {stage === "prd-clarify"
              ? "正在进行需求解析 → 需求澄清…"
              : `正在进行${STAGE_LABELS[stage]}…`}
          </span>
        </div>
      )}

      {repairLog.some((r) => r.outcome === "applied") && (
        <div className="prod-repair-note">
          系统已自动修复 {repairLog.filter((r) => r.outcome === "applied").length} 轮：
          {repairLog
            .filter((r) => r.outcome === "applied")
            .map((r) => `阻断 ${r.findingsBefore.blocker}→${r.findingsAfter?.blocker ?? "?"}`)
            .join("，" + " ")}
          。下方「评审报告」为修复前发现的问题，卡片头部数字为修复后复算。
        </div>
      )}

      {needsHuman && (
        <div className="prod-needs-human">
          <div className="prod-needs-human-head">
            <b>需要人工补充</b>
            <span>
              自动修复 {repairLog.filter((r) => r.outcome === "applied").length} 轮后仍有 {reviewGate?.blockerCount} 项阻断
            </span>
          </div>
          <p className="prod-needs-human-hint">
            这些阻断多为业务口径缺失（知识库与需求都没有明确答案），系统不会编造。请回答下面的问题，或在对话框发送修改说明后重跑本阶段。
          </p>
          {humanQuestions.length > 0 ? (
            <ul className="prod-needs-human-list">
              {humanQuestions.slice(0, 8).map((q) => (
                <li key={q.id}>
                  <span className="prod-gate-subject">{q.id}</span>
                  {q.related_ids?.length ? <span className="prod-needs-human-rel">关联 {q.related_ids.join("、")}</span> : null}
                  {q.question}
                </li>
              ))}
            </ul>
          ) : (
            <ul className="prod-needs-human-list">
              {reviewGate?.findings
                .filter((f) => f.severity === "blocker")
                .slice(0, 8)
                .map((f, i) => (
                  <li key={`${f.code}-${i}`}>
                    <span className="prod-gate-subject">{f.subject}</span>
                    {f.title} — {f.suggestion}
                  </li>
                ))}
            </ul>
          )}
        </div>
      )}

      {isClarify && analysisVia === "local" && (
        <div className="prod-analysis-hint">
          需求解析由本地规则引擎完成（模型调用未成功），结论偏简化；可直接补充说明后重新生成本阶段。
        </div>
      )}

        {showClarifyForm && clarify && (
          <div className="prod-stage-body" onClick={(e) => e.stopPropagation()}>
            <div className="prod-clarify-form">
              <ClarifyUnderstanding data={savedClarify} />
              {savedClarify.relevant !== false && clarify.onCorrectUnderstanding && (
                <div className="prod-clarify-correct">
                  {!correctOpen ? (
                    <button
                      type="button"
                      className="prod-clarify-correct-link"
                      disabled={busy}
                      onClick={stop(() => setCorrectOpen(true))}
                    >
                      理解有偏差？点此纠正
                    </button>
                  ) : (
                    <div className="prod-clarify-correct-box">
                      <label className="prod-clarify-q" htmlFor="clarify-correction">
                        <span className="prod-clarify-no">理解纠偏</span>
                        <span className="prod-clarify-text">哪里理解错了？说明正确理解即可，将据此重新生成澄清问题</span>
                      </label>
                      <textarea
                        id="clarify-correction"
                        className="textarea prod-clarify-input"
                        rows={3}
                        placeholder="例如：不是 App 端登录，而是后台管理员登录；登录方式是手机号 + 验证码，不是账号密码"
                        value={correctText}
                        disabled={busy}
                        onChange={(e) => setCorrectText(e.target.value)}
                      />
                      <div className="prod-clarify-correct-actions">
                        <button
                          className="prod-btn"
                          disabled={busy}
                          onClick={stop(() => {
                            setCorrectOpen(false);
                            setCorrectText("");
                          })}
                        >
                          取消
                        </button>
                        <button
                          className="prod-btn primary"
                          disabled={busy || !correctText.trim()}
                          onClick={stop(() => {
                            const text = correctText.trim();
                            if (!text) return;
                            clarify.onCorrectUnderstanding?.(text);
                            setCorrectOpen(false);
                            setCorrectText("");
                          })}
                        >
                          提交并重新理解
                        </button>
                      </div>
                    </div>
                  )}
                </div>
              )}
              {savedClarify.relevant === false ? (
                <div className="prod-clarify-notice">
                  <NavIcon name="alert" size={14} />
                  <span>{savedClarify.notice?.trim() || "当前输入与测试用例生成无关，请在下方对话框补充要测试的需求。"}</span>
                </div>
              ) : (
                <>
              {clarify.questions.length === 0 && (
                <div className="prod-clarify-empty">当前无需澄清：需求已能写出可判定的用例。可直接确认；如有真实想法或补充规则，请写在下方「补充说明」中。</div>
              )}
              {clarify.questions.map((q, i) => (
                <div className="prod-clarify-item" key={`${q.field}-${i}`}>
                  <label className="prod-clarify-q" htmlFor={`clarify-q-${i}`}>
                    <span className="prod-clarify-no">澄清问题 {i + 1}</span>
                    {q.priority && (
                      <span className={`prod-clarify-pri pri-${q.priority}`}>{PRIORITY_LABEL[q.priority] ?? q.priority}</span>
                    )}
                    <span className="prod-clarify-text">{q.question}</span>
                  </label>
                  <textarea
                    id={`clarify-q-${i}`}
                    className="textarea prod-clarify-input"
                    rows={2}
                    placeholder="请输入回答（可留空）"
                    value={clarify.answers[i] ?? ""}
                    disabled={busy}
                    onChange={(e) => clarify.onAnswerChange(i, e.target.value)}
                  />
                </div>
              ))}
              <div className="prod-clarify-item">
                <label className="prod-clarify-q" htmlFor="clarify-additional">
                  <span className="prod-clarify-no">补充说明</span>
                  <span className="prod-clarify-text">对需求的其他补充或修改意见</span>
                </label>
                <textarea
                  id="clarify-additional"
                  className="textarea prod-clarify-input"
                  rows={3}
                  placeholder="选填"
                  value={clarify.additional}
                  disabled={busy}
                  onChange={(e) => clarify.onAdditionalChange(e.target.value)}
                />
              </div>
                </>
              )}
            </div>
          </div>
        )}

        {showClarifyReadOnly && (
          <div className="prod-stage-body">
            <div className="prod-clarify-form is-readonly">
              <ClarifyUnderstanding data={savedClarify} />
              {savedClarify.relevant === false && (
                <div className="prod-clarify-notice">
                  <NavIcon name="alert" size={14} />
                  <span>{savedClarify.notice?.trim() || "当前输入与测试用例生成无关，请在下方对话框补充要测试的需求。"}</span>
                </div>
              )}
              {savedQuestions.length === 0 && savedClarify.relevant !== false && (
                <div className="prod-clarify-empty">当前无需澄清，字段置信度均已达标。</div>
              )}
              {savedQuestions.map((q, i) => {
                const answer = q.answer?.trim();
                return (
                  <div className="prod-clarify-item" key={`${q.field}-${i}`}>
                    <div className="prod-clarify-q">
                      <span className="prod-clarify-no">澄清问题 {i + 1}</span>
                      {q.priority && (
                        <span className={`prod-clarify-pri pri-${q.priority}`}>{PRIORITY_LABEL[q.priority] ?? q.priority}</span>
                      )}
                      <span className="prod-clarify-text">{q.question}</span>
                    </div>
                    <div className={`prod-clarify-answer${answer ? "" : " is-empty"}`}>{answer || "（未回答）"}</div>
                  </div>
                );
              })}
              <div className="prod-clarify-item">
                <div className="prod-clarify-q">
                  <span className="prod-clarify-no">补充说明</span>
                  <span className="prod-clarify-text">对需求的其他补充或修改意见</span>
                </div>
                <div className={`prod-clarify-answer${savedClarify.additional?.trim() ? "" : " is-empty"}`}>
                  {savedClarify.additional?.trim() || "（无）"}
                </div>
              </div>
            </div>
          </div>
        )}

        {!showClarifyForm && !showClarifyReadOnly && state !== "running" && snapshot && (
          <>
            <div className="prod-stage-body">
              <div className="prod-stage-preview">
                <Markdown source={snapshot.content} />
              </div>
            </div>
            {stageHasDocument(stage) && !skipped && (
              <div className="prod-stage-foot">
                <button className="prod-success-link" onClick={stop(onView)}>
                  <span className="prod-success-icon"><NavIcon name="testcases" size={18} /></span>
                  <span className="prod-success-text">
                    <span className="prod-success-title">{STAGE_LABELS[stage]} · 完整产出</span>
                    <span className="prod-success-sub">点击查看完整报告</span>
                  </span>
                  <span className="prod-success-arrow">›</span>
                </button>
              </div>
            )}
        </>
      )}

      {state === "pending" && (
        <div className="prod-stage-pending">
          <div>
            <div className="prod-pending-title">下一步：{STAGE_LABELS[stage]}</div>
          </div>
          <div className="prod-pending-actions">
            {onSkip && (
              <button className="prod-btn" disabled={busy} onClick={stop(onSkip)} title={`跳过${STAGE_LABELS[stage]}，直接进入下一步`}>
                跳过
              </button>
            )}
            <button className="prod-btn primary" disabled={busy} onClick={stop(onRun)}>
              {busy ? "生成中" : "开始生成"}
            </button>
          </div>
        </div>
      )}

      {showClarifyForm && clarify && (
        <div className="prod-stage-actions">
          <button className="prod-btn" disabled={busy} onClick={stop(clarify.onCancel)}>
            取消
          </button>
          {/* 输入与用例生成无关时不允许确认：等用户在对话框补充需求后重跑澄清 */}
          {savedClarify.relevant !== false && (
            <button className="prod-btn primary" disabled={busy} onClick={stop(clarify.onConfirm)}>
              确认
            </button>
          )}
        </div>
      )}

      {/* 仅当前待确认阶段展示操作按钮；已确认/已终止/待生成/生成中的卡片不展示 */}
      {!showClarifyForm && !terminated && state === "current" && (
        <div className="prod-stage-actions">
          <button className="prod-btn" disabled={busy} onClick={stop(onModify)}>
            补充/修改
          </button>
          <button className="prod-btn primary" disabled={busy} onClick={stop(onConfirm)}>
            确认
          </button>
        </div>
      )}
        </>
      )}
    </section>
    </>
  );
}
