"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import Markdown from "@/components/Markdown";
import NavIcon from "@/components/layout/NavIcon";
import Modal from "@/components/ui/Modal";
import ModelPicker from "@/components/ui/ModelPicker";
import PermissionModeSwitch, { usePermissionMode } from "@/components/ui/PermissionModeSwitch";
import RadialAttachFab, { type RadialAttachAction } from "@/components/ui/RadialAttachFab";
import { useToast } from "@/components/ui/Toast";
import { useKbAttachments, MAX_KB_ATTACHMENTS, type KbAttachment } from "@/components/knowledge/useKbAttachments";
import { fetchModelsAction, setActiveModelAction, type ClientModel } from "@/actions/models";
import { fetchKbSuggestionsAction, fetchKnowledgeOptionsAction, pickKnowledgeBaseFolderAction, type CreateKnowledgeBaseFromFolderResult, type PickedFolderInfo } from "@/actions/knowledge";
import type { KnowledgeOption } from "@/lib/queries";
import { UPLOAD_ACCEPT, UPLOAD_MAX_BYTES } from "@/lib/parse/scopes";
// 目录导入的受支持格式集合：由 UPLOAD_ACCEPT 拆出，目录遍历时按扩展名过滤
const UPLOAD_EXT_SET = new Set(UPLOAD_ACCEPT.split(",").map((ext) => ext.trim().toLowerCase()));
import { streamSse, type SseProgress, type SseProposal } from "@/lib/sse";
import { KB_FINAL_MARK } from "@/lib/kb/final-mark";
import type { KbCitation } from "@/lib/kb/tools";
import type { KnowledgeBase } from "@/lib/types";

/** 待确认创建的知识库：含「复制进项目存储区」的目标位置与规模。 */
type PendingKbFolder = Extract<PickedFolderInfo, { kind: "new" }>;

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

interface Msg {
  role: "user" | "assistant";
  text: string;
  /** 本条消息发送时引用的 Skill。 */
  skill?: string;
  /** 实际回答通道（pi / llm / local），完成后回填。 */
  via?: string;
  /** 创建时间（毫秒），用于消息操作栏时间戳。 */
  createdAt?: number;
  /** 回答失败（服务端 error 事件），气泡标红并提供重试。 */
  error?: boolean;
  /** 用户主动停止生成。 */
  stopped?: boolean;
  /** 本轮回答的思考过程正文（流结束后回填）。 */
  thinking?: string;
  /** 思考耗时（秒），折叠块标题展示。 */
  thinkingSeconds?: number;
  /** 随消息发送的附件文件名（气泡下方以 pill 展示，对齐 ZCode）。 */
  attachments?: string[];
  /** 脚注引用映射（[K编号] → 原文与位置）：回答下方渲染来源块，点击编号可核对原文。 */
  citations?: KbCitation[];
}

/** 历史会话条目（问答页「历史」下拉）：跨全部知识库，置顶优先。 */
interface KbHistoryItem {
  conversation_id: string;
  kb_id: string;
  kb_name: string;
  title: string;
  message_count: number;
  last_active_at: string;
  pinned: boolean;
}

/** 上传文件解析后的附件内容（随消息一并发送）。 */
export interface Attachment {
  name: string;
  content: string;
  warnings: string[];
}

/** 首页入口带入对话页的首条附件（sessionStorage 暂存键）。 */
export const KB_PENDING_ATTACHMENT_KEY = "tcs.kbPendingAttachment";

/** Lucian #011 径向上传菜单的三个入口：「文件」全部受支持格式、「图片」带缩略图预览、「目录」整目录批量导入 */
const KB_ATTACH_ACTIONS: RadialAttachAction[] = [
  { key: "file", label: "文件", icon: "file", accept: UPLOAD_ACCEPT, tone: "linear-gradient(140deg,#6fa6ff,#2e7bdb)" },
  { key: "image", label: "图片", icon: "image", accept: ".png,.jpg,.jpeg,.webp", tone: "linear-gradient(140deg,#ffb066,#ff7a45)" },
  { key: "dir", label: "目录", icon: "folder", accept: "", tone: "linear-gradient(140deg,#a794f7,#6a56d6)" },
];

const SUGGESTED_QUESTIONS = [
  "这个知识库包含哪些内容？",
  "有哪些历史缺陷和根因？",
  "总结这个知识库的测试重点",
];

/** 初始化指令：交给知识库文档 Skill 在对话中生成规则与索引提案。 */
const INIT_PROMPT = "请按初始化模板为这个知识库生成 CLAUDE.md 和 README.md 规则与索引，并给出目录结构建议。";

/** 同时进行的初始化任务上限（后台创建）。 */
const KB_INIT_MAX_TASKS = 3;

/** 一个并行的知识库初始化任务：进度与「后台进行」状态各自独立。 */
interface KbInitTask {
  id: string;
  name: string;
  progress: SseProgress | null;
  minimized: boolean;
  status: "running" | "done" | "error";
}

/** 新建知识库（选文件夹）初始化实际调用的 Pi 技能，与后端 KB_SKILL_NAME 保持一致。 */
const KB_BOOTSTRAP_SKILL = "ai-knowledge-base";

/** 新建知识库的初始化阶段（与 /api/kb-create 的 progress.phase 一一对应）。 */
const KB_INIT_STEPS = [
  { phase: "copy", label: "登记源目录" },
  { phase: "skeleton", label: "创建目录骨架" },
  { phase: "scaffold", label: "初始化规则与索引" },
  { phase: "parse", label: "解析原文生成 Wiki" },
  { phase: "split", label: "拆分页面与检索块" },
  { phase: "index", label: "刷新知识总索引" },
  { phase: "caption", label: "生成图片描述" },
  { phase: "graph", label: "构建知识图谱" },
] as const;

/** 初始化整体进度（0-1）：阶段进度 + 当前阶段内的 done/total，供进度条与百分比共用。 */
function kbInitRatioOf(progress: SseProgress | null): number {
  if (!progress) return 0;
  if (progress.phase === "done") return 1;
  const index = KB_INIT_STEPS.findIndex((step) => step.phase === progress.phase);
  const fraction =
    typeof progress.total === "number" && progress.total > 0
      ? Math.min((progress.done ?? 0) / progress.total, 1)
      : 0;
  return Math.min(0.995, (Math.max(index, 0) + fraction) / KB_INIT_STEPS.length);
}

function channelLabel(via: string): string {
  if (via.startsWith("pi:")) return `Pi Agent · ${via.slice(3)}`;
  if (via.startsWith("llm:")) return `LLM · ${via.slice(4)}`;
  return "本地检索";
}

/** 消息时间戳：同天显示时刻，跨天显示「月日 时刻」（对齐 ZCode messageTimeLabel）。 */
function formatMsgTime(ts: number): string {
  const d = new Date(ts);
  const hm = `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
  return d.toDateString() === new Date().toDateString() ? hm : `${d.getMonth() + 1}月${d.getDate()}日 ${hm}`;
}

/** 历史列表时间：本年内「月-日 时:分」，跨年带年份。 */
function formatHistoryTime(value: string): string {
  const d = new Date(value.replace(" ", "T"));
  if (Number.isNaN(d.getTime())) return "";
  const pad = (n: number) => String(n).padStart(2, "0");
  const hm = `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  return d.getFullYear() === new Date().getFullYear()
    ? `${d.getMonth() + 1}-${d.getDate()} ${hm}`
    : `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()} ${hm}`;
}

/** 解析 DB 的 created_at（本地时区 "YYYY-MM-DD HH:MM:SS"）。 */
function parseDbTime(value: string): number {
  const ts = new Date(value.replace(" ", "T")).getTime();
  return Number.isNaN(ts) ? Date.now() : ts;
}

/** 思考折叠块未展开时的单行预览：取正文最后一段非空文本的尾部（对齐 ZCode 尾行预览）。 */
export function thinkingTail(text: string, max = 64): string {
  const clean = text.replace(/\s+/g, " ").trim();
  if (!clean) return "";
  return clean.length > max ? `…${clean.slice(-max)}` : clean;
}

/**
 * 思考块（对齐 ZCode Reasoning 的实现要点）：
 * - 计时下沉到本组件：只有思考中才每秒 tick，父级消息列表不再为「第 N 秒」整页重渲染；
 * - 思考正文自动锁定底部：流式追加时保持看到最新推理，用户上翻则不强拉；
 * - 展开跟随（对齐 ZCode）：思考流式输出时自动展开，本轮结束后自动收起；用户手动展开/收起后
 *   以用户的操作为准，不再自动切换；思考内容随消息持久化，刷新后仍可展开回看。
 */
function ThinkingBlock({
  text,
  live,
  active,
  since,
  ended,
  seconds,
}: {
  text: string;
  live: boolean;
  active: boolean;
  since?: number | null;
  ended?: number | null;
  seconds?: number;
}) {
  const preRef = useRef<HTMLPreElement>(null);
  const detailsRef = useRef<HTMLDetailsElement>(null);
  const userToggledRef = useRef(false);
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    // 只要本轮还在进行且未记录结束时间，就持续 tick：
    // 工具调用 / 等待模型期间也连续增长，避免秒数在工具前后「跳变」。
    if (!live || ended) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [live, ended]);

  // 展开跟随：思考增量到达时自动展开；本轮完成自动收起；用户手动切换后不再自动干预。
  useEffect(() => {
    const el = detailsRef.current;
    if (!el) return;
    if (live && active && !userToggledRef.current) el.open = true;
    else if (!live && !userToggledRef.current) el.open = false;
  }, [live, active]);

  useEffect(() => {
    if (!live) return;
    const el = preRef.current;
    if (!el) return;
    // 只在原本就贴近底部时跟随，避免用户回看较早推理时被强行拉回。
    if (el.scrollHeight - el.clientHeight - el.scrollTop <= 24) {
      el.scrollTop = el.scrollHeight;
    }
  }, [text, live]);

  const elapsed = since
    ? Math.max(1, Math.round(((ended ?? now) - since) / 1000))
    : (seconds ?? 0);

  return (
    <details ref={detailsRef} className={`kb-thinking${live && active ? " active" : ""}`}>
      <summary
        onClick={() => {
          // 用户点过折叠头之后，展开状态交给用户控制（本轮内不再自动开合）
          userToggledRef.current = true;
        }}
      >
        <svg className="kb-thinking-icon" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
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
        {live && active ? (
          <span className="kb-thinking-shimmer">正在思考</span>
        ) : (
          <span className="kb-thinking-label">
            <span className="kb-thinking-strong">思考</span>
            <span className="kb-thinking-sep">·</span>
            <span>持续了 {elapsed} 秒</span>
          </span>
        )}
        <span className="kb-thinking-preview">{thinkingTail(text)}</span>
        <svg className="kb-thinking-chevron" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
          <path d="m9 18 6-6-6-6" />
        </svg>
      </summary>
      <pre className="kb-thinking-pre" ref={preRef}>
        {text}
      </pre>
    </details>
  );
}

/**
 * 按最终回答标记切分流式/完成态文本（对齐 ZCode 过程提示语义）：
 * - 过程提示：最后一个标记之前的文字——流式期间以弱化样式展示，完成后隐藏（服务端 answer 已裁剪）；
 * - 正文：标记之后的内容；流式期间尚未出现标记时正文暂空（整段视为过程提示）。
 */
export function splitFinalMark(text: string, streaming: boolean): { process: string; body: string } {
  const idx = text.lastIndexOf(KB_FINAL_MARK);
  if (idx >= 0) return { process: text.slice(0, idx).trim(), body: text.slice(idx + KB_FINAL_MARK.length).trim() };
  return streaming ? { process: text.trim(), body: "" } : { process: "", body: text };
}

function proposalModeLabel(mode: SseProposal["mode"]): string {
  return mode === "create" ? "新增" : mode === "update" ? "更新" : "追加";
}

// 知识库对话调试页：独立路由，输入卡与整体布局参考「用例生成」的初始对话页。
// entryOnly：首页入口模式——只展示欢迎输入卡，点发送交给 onLaunch（由调用方跳转对话页）。
// initialQuestion：挂载后自动发送一次的问题（配合对话页 ?q= 参数），发出后从 URL 清掉避免刷新重发。
export default function KnowledgeChatPage({
  kb,
  entryOnly = false,
  initialQuestion,
  initialConversationId,
  onLaunch,
}: {
  kb: KnowledgeBase | null;
  entryOnly?: boolean;
  initialQuestion?: string;
  /** 首页历史入口带入的会话 ID：挂载后自动恢复该会话，并从 URL 清掉 conv 参数。 */
  initialConversationId?: string;
  onLaunch?: (question: string, kbId: string, attachments: Attachment[]) => void;
}) {
  const toast = useToast();
  const router = useRouter();
  const [messages, setMessages] = useState<Msg[]>([]);
  const [input, setInput] = useState("");
  const [busy, setBusy] = useState(false);
  // 中文输入法组合态：组合期间的 Enter 是确认候选词，不能触发发送（与其余两个输入框同一防护）。
  const [composing, setComposing] = useState(false);
  const [models, setModels] = useState<ClientModel[]>([]);
  // 单库本地 wiki 走 ai-knowledge-base 主脑技能；全部知识库 / 在线库仍走旧的问答技能。
  const skill = kb && kb.id !== "all" && kb.category !== "online" ? "ai-knowledge-base" : "kb-chat";
  // 知识库选择：首页入口默认不选中（占位「选择知识库」）；对话页进入时即为当前知识库。
  const [kbOptions, setKbOptions] = useState<KnowledgeOption[]>([]);
  const [selectedKbId, setSelectedKbId] = useState(entryOnly || kb?.id === "all" ? "" : (kb?.id ?? ""));
  // 回答里的 [[页面路径#小节标题]] 来源引用：跳到该知识库详情页的 Wiki 标签并定位到页面 / 小节。
  // 「全部知识库」没有可落地的单个库，不传 handler（此时 wikilink 按纯文本渲染）。
  const citationKbId = selectedKbId || (kb?.id === "all" ? "" : (kb?.id ?? ""));
  const openCitation = (target: string, anchor: string) => {
    if (!citationKbId) return;
    const qs = new URLSearchParams();
    if (target) qs.set("page", target);
    if (anchor) qs.set("anchor", anchor);
    router.push(`/knowledge-base/${encodeURIComponent(citationKbId)}${qs.toString() ? `?${qs.toString()}` : ""}`);
  };
  const [kbMenuOpen, setKbMenuOpen] = useState(false);
  const [kbQuery, setKbQuery] = useState("");
  // 新建知识库：吊起原生文件夹选择器（macOS Finder），选中目录后复制进项目存储区，确认后才建库。
  const [pickingFolder, setPickingFolder] = useState(false);
  const [confirmFolder, setConfirmFolder] = useState<PendingKbFolder | null>(null);
  // 并行初始化任务：最多 KB_INIT_MAX_TASKS 个，各自独立进度与「后台进行」状态。
  const [initTasks, setInitTasks] = useState<KbInitTask[]>([]);
  const [activeTaskId, setActiveTaskId] = useState<string | null>(null);
  const initTasksRef = useRef<KbInitTask[]>([]);
  const activeTaskIdRef = useRef<string | null>(null);
  const activeTask = initTasks.find((task) => task.id === activeTaskId) ?? null;
  const activeProgress = activeTask?.progress ?? null;
  const backgroundTasks = initTasks.filter((task) => task.status === "running" && task.minimized);

  const updateInitTasks = (updater: (prev: KbInitTask[]) => KbInitTask[]) => {
    setInitTasks((prev) => {
      const next = updater(prev);
      initTasksRef.current = next;
      return next;
    });
  };
  const activateTask = (id: string | null) => {
    activeTaskIdRef.current = id;
    setActiveTaskId(id);
  };
  const [via, setVia] = useState<string | null>(null);
  // 多附件（对齐 ZCode）：每个文件独立解析（parsing → ready/failed），全部就绪才可发送。
  const kbAttachments = useKbAttachments("kb-import", (max) => toast(`最多只能添加 ${max} 个附件`, "error"));
  const { items: attachItems, addFiles, remove: removeAttachment, retry: retryAttachment, clearAll: clearAttachments, blocked: attachmentsBlocked } = kbAttachments;
  const [previewKbAttach, setPreviewKbAttach] = useState<KbAttachment | null>(null);
  // 拖拽态：文件悬停输入框时高亮。
  const [dragOver, setDragOver] = useState(false);
  // 回答内图片点击放大（对话命中图片的适配展示）。
  const [zoomImage, setZoomImage] = useState<{ src: string; alt: string } | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const dirFileRef = useRef<HTMLInputElement>(null);
  // 知识库主脑会话：conversationId 用于持久化多轮消息与写入提案；刷新后从 sessionStorage 恢复。
  const [conversationId, setConversationId] = useState<string | null>(null);
  // 执行权限（对齐 ZCode 权限模式）：按会话保存，新会话沿用最近一次选择。
  const [permission, setPermission] = usePermissionMode("kb", conversationId);
  const appliedRecordRef = useRef<string | null>(null);
  const [proposals, setProposals] = useState<SseProposal[]>([]);
  const [toolActivity, setToolActivity] = useState<string | null>(null);
  // 对话进行状态：思考阶段 / 工具调用阶段 / 生成回答阶段。
  const [thinking, setThinking] = useState(false);
  // 思考过程（对齐 ZCode reasoning 折叠块）：正文流式累积，计时在首个正文增量时冻结，结束后回填到最后一条消息。
  const [thinkingDraft, setThinkingDraft] = useState("");
  const thinkingDraftRef = useRef("");
  const [thinkingClock, setThinkingClock] = useState<{ since: number; ended: number | null } | null>(null);
  const thinkingSinceRef = useRef<number | null>(null);
  // 历史会话（轻量）：顶部下拉列表，点击恢复 / 删除。
  const [historyOpen, setHistoryOpen] = useState(false);
  const [history, setHistory] = useState<KbHistoryItem[]>([]);
  // 重命名中的会话：ID + 输入草稿（Enter 保存 / Esc 取消）。
  const [renaming, setRenaming] = useState<{ id: string; title: string } | null>(null);
  const historyRef = useRef<HTMLDivElement>(null);
  // 消息复制反馈：最近复制成功的消息下标，1200ms 后恢复。
  const [copiedIdx, setCopiedIdx] = useState<number | null>(null);
  // 滚动跟随（对齐 ZCode timelineScrollAnchor 的简化版）：离底 48px 内视为跟随，否则显示回底按钮。
  const followingRef = useRef(true);
  const [showJump, setShowJump] = useState(false);
  const [hasRules, setHasRules] = useState<boolean | null>(null);
  const [applying, setApplying] = useState(false);
  const [applyError, setApplyError] = useState<string | null>(null);
  // 预置提示词可在系统设置中配置；挂载时异步拉取，未加载前先显示内置默认。
  const [suggestions, setSuggestions] = useState<string[]>(SUGGESTED_QUESTIONS);
  const threadRef = useRef<HTMLDivElement>(null);
  const kbMenuRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const abortRef = useRef<AbortController | null>(null);
  // 流活动看门狗：记录最近一次收到 SSE 事件的时刻；长时间无任何事件视为流悬挂，自动中断，
  // 避免 busy 永久为 true（表现为输入框无法发送、「流程卡死」）。
  const lastActivityRef = useRef(Date.now());
  const watchdogFiredRef = useRef(false);
  // 看门狗中止后的自动重试：每轮最多一次。autoRetried 记录额度是否已用；retryCall 标记
  // 「下一次 send 调用是重试」，用于在 send 入口区分并保持额度已用状态。
  const autoRetriedRef = useRef(false);
  const retryCallRef = useRef(false);
  // 流式增量合并：thinking / delta 事件可能每秒上百条，逐条 setState 会带来大量无意义重渲染。
  // 这里只累积到 ref，由 60ms 定时器统一刷新；收尾（done / error / finally）强制 flush，避免丢字。
  const pendingDeltaRef = useRef("");
  const thinkingActiveRef = useRef(false);
  const lastThinkingFlushRef = useRef("");
  const streamFlushRef = useRef<ReturnType<typeof setInterval> | null>(null);

  const selectedKbName =
    (selectedKbId && kb && selectedKbId === kb.id && kb.id !== "all" ? kb.name : undefined) ??
    kbOptions.find((option) => option.id === selectedKbId)?.name ??
    "";
  const kbKeyword = kbQuery.trim().toLowerCase();
  const filteredKbOptions = kbKeyword
    ? kbOptions.filter(
        (option) =>
          option.name.toLowerCase().includes(kbKeyword) ||
          (option.project_name ?? "").toLowerCase().includes(kbKeyword),
      )
    : kbOptions;

  const chooseKb = (id: string) => {
    setKbMenuOpen(false);
    setKbQuery("");
    setSelectedKbId(id);
    // 对话页切换知识库需要重新建立会话；首页入口仅记录选择，发送时再跳转。
    if (!entryOnly && kb && id !== kb.id) {
      router.push(`/knowledge-base/chat?kb=${encodeURIComponent(id)}`);
    }
  };

  const conversationKey =
    kb && kb.id !== "all" && kb.category !== "online" ? `tcs:kb-conv:${kb.id}` : "";

  // 每次进入对话页都开启新对话，不恢复历史记录；确认规则初始化状态并预载历史会话列表。
  useEffect(() => {
    if (!conversationKey || entryOnly || !kb) return;
    let cancelled = false;
    fetch(`/api/kb-chat?kbId=${encodeURIComponent(kb.id)}`, { cache: "no-store" })
      .then((res) => (res.ok ? res.json() : null))
      .then((data) => {
        if (cancelled || !data) return;
        if (typeof data.hasRules === "boolean") setHasRules(data.hasRules);
        if (Array.isArray(data.conversations)) setHistory(data.conversations);
      })
      .catch(() => {});
    setConversationId(null);
    setMessages([]);
    setProposals([]);
    return () => {
      cancelled = true;
    };
  }, [conversationKey, entryOnly, kb?.id]);

  // 首页历史入口带入 ?conv=：挂载后恢复该会话，并从 URL 清掉 conv 参数避免刷新重复恢复。
  const initialConvRef = useRef(false);
  useEffect(() => {
    if (entryOnly || !kb || kb.id === "all" || kb.category === "online") return;
    const convId = initialConversationId?.trim();
    if (!convId || initialConvRef.current) return;
    initialConvRef.current = true;
    void restoreConversation(convId);
    try {
      const url = new URL(window.location.href);
      if (url.searchParams.has("conv")) {
        url.searchParams.delete("conv");
        window.history.replaceState(null, "", url.pathname + url.search);
      }
    } catch {
      /* URL 解析失败不影响恢复 */
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [initialConversationId, entryOnly, kb?.id]);

  const newConversation = () => {
    if (conversationKey) sessionStorage.removeItem(conversationKey);
    setConversationId(null);
    setMessages([]);
    setProposals([]);
    setApplyError(null);
    setVia(null);
    followingRef.current = true;
    setShowJump(false);
  };

  useEffect(() => {
    fetchModelsAction().then(setModels).catch(() => setModels([]));
    fetchKbSuggestionsAction()
      .then((list) => setSuggestions(list.length ? list : SUGGESTED_QUESTIONS))
      .catch(() => {});
  }, []);

  // 知识库列表：新建/删除知识库后由页面广播 tcs:kb-changed 刷新。
  useEffect(() => {
    const load = () =>
      fetchKnowledgeOptionsAction()
        .then((items) => {
          setKbOptions(items);
          // 当前选中的知识库被移除后回到未选择状态，避免继续向已删除的库提问。
          setSelectedKbId((current) =>
            current && !items.some((item) => item.id === current) ? "" : current,
          );
        })
        .catch(() => setKbOptions([]));
    load();
    window.addEventListener("tcs:kb-changed", load);
    return () => window.removeEventListener("tcs:kb-changed", load);
  }, []);

  // 对话页 URL 变更（前进/后退）时，选中项跟随当前知识库；首页入口保持用户选择。
  useEffect(() => {
    if (entryOnly) return;
    setSelectedKbId(kb?.id && kb.id !== "all" ? kb.id : "");
  }, [entryOnly, kb?.id]);

  // 系统设置里切换/增删模型后同步下拉列表
  useEffect(() => {
    const handler = () => fetchModelsAction().then(setModels).catch(() => {});
    window.addEventListener("tcs:models-changed", handler);
    return () => window.removeEventListener("tcs:models-changed", handler);
  }, []);


  // 点击菜单外部时关闭知识库下拉
  useEffect(() => {
    if (!kbMenuOpen) return;
    const onDown = (e: MouseEvent) => {
      if (!kbMenuRef.current?.contains(e.target as Node)) setKbMenuOpen(false);
    };
    document.addEventListener("mousedown", onDown);
    return () => document.removeEventListener("mousedown", onDown);
  }, [kbMenuOpen]);

  // 流式期间按「跟随」状态滚动（对齐 ZCode timelineScrollAnchor）：用户上翻即停止跟随，
  // 是否回到跟随由 onScroll 里的落点裁决（程序化滚动始终落在底部，因此只会确认跟随）。
  useEffect(() => {
    const el = threadRef.current;
    if (!el || !followingRef.current) return;
    el.scrollTo({ top: el.scrollHeight, behavior: busy ? "auto" : "smooth" });
  }, [messages, busy, thinkingDraft]);

  // 点击菜单外部时关闭历史下拉
  useEffect(() => {
    if (!historyOpen) return;
    const onDown = (e: MouseEvent) => {
      if (!historyRef.current?.contains(e.target as Node)) setHistoryOpen(false);
    };
    document.addEventListener("mousedown", onDown);
    return () => document.removeEventListener("mousedown", onDown);
  }, [historyOpen]);

  useEffect(() => () => abortRef.current?.abort(), []);

  // ?q= 自动发送一次（首页输入后跳转对话页）；发出后从 URL 清掉 q，避免刷新页面重复发送。
  // StrictMode 双挂载时卸载清理会 abort 刚发出的请求：发送延迟到挂载定时器，清理时撤销并复位标记。
  const autoSentRef = useRef(false);
  useEffect(() => {
    const q = initialQuestion?.trim();
    if (!q || autoSentRef.current || !kb) return;
    autoSentRef.current = true;
    const timer = setTimeout(() => {
      autoSentRef.current = false;
      // 读取首页入口带入的首条附件并合并进首条消息，读后即清避免刷新重发。
      // 兼容旧格式（单个对象）与新格式（数组）。
      let pending: Attachment[] = [];
      try {
        const raw = sessionStorage.getItem(KB_PENDING_ATTACHMENT_KEY);
        if (raw) {
          const parsed = JSON.parse(raw) as Attachment | Attachment[];
          pending = Array.isArray(parsed) ? parsed.filter((a) => a && a.name && a.content) : parsed?.content ? [parsed] : [];
          sessionStorage.removeItem(KB_PENDING_ATTACHMENT_KEY);
        }
      } catch {
        /* 忽略损坏的暂存 */
      }
      try {
        const url = new URL(window.location.href);
        if (url.searchParams.has("q")) {
          url.searchParams.delete("q");
          window.history.replaceState(null, "", url.pathname + url.search);
        }
      } catch {
        /* URL 解析失败不影响发送 */
      }
      void send(q, pending);
    }, 0);
    return () => {
      clearTimeout(timer);
      autoSentRef.current = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [initialQuestion, kb]);

  // 入口模式：发送 → 交给 onLaunch（由调用方跳转对话页）；普通模式：就地发送
  const launchOrSend = () => {
    const q = input.trim();
    // 首页入口未选择知识库时不允许发送（Enter 路径兜底提示；按钮同步置灰）。
    if (entryOnly && !selectedKbId) {
      toast("请先选择知识库，再开始对话", "info");
      return;
    }
    if (!q && !attachItems.length) return;
    if (entryOnly && onLaunch) {
      const sending = attachItems.filter((item) => item.status === "ready");
      const first = sending[0];
      onLaunch(q || `请分析上传的文件「${first?.name ?? ""}」`, selectedKbId || "all", sending.map((item) => ({ name: item.name, content: item.content ?? "", warnings: item.warnings })));
      clearAttachments();
      setInput("");
      return;
    }
    void send();
  };

  // 选择/拖拽/粘贴文件：超限与超大小直接提示，其余进入逐文件解析队列。
  const acceptFiles = (files: FileList | File[] | null | undefined, displayNames?: string[]) => {
    const list = [...(files ?? [])];
    if (!list.length) return;
    const oversize = list.filter((f) => f.size > UPLOAD_MAX_BYTES);
    if (oversize.length === 1 && list.length === 1) {
      toast("文件大小不能超过 16MB", "error");
      return;
    }
    if (oversize.length) toast(`${oversize.map((f) => f.name).join("、")} 超过 16MB，已跳过`, "error");
    const rest = list.filter((f) => f.size <= UPLOAD_MAX_BYTES);
    if (rest.length) addFiles(rest, displayNames);
  };

  // 目录导入：过滤隐藏目录 / 系统文件与不受支持格式，按相对路径排序后批量加入附件队列。
  const acceptDirectory = (files: FileList | null | undefined) => {
    const list = [...(files ?? [])];
    if (!list.length) return;
    const supported = list
      .filter((file) => {
        const rel = file.webkitRelativePath || file.name;
        if (rel.split("/").some((segment) => segment.startsWith("."))) return false; // .git / .obsidian / .DS_Store 等
        const ext = `.${(file.name.split(".").pop() ?? "").toLowerCase()}`;
        return UPLOAD_EXT_SET.has(ext);
      })
      .sort((a, b) => (a.webkitRelativePath || a.name).localeCompare(b.webkitRelativePath || b.name));
    if (!supported.length) {
      toast("目录内没有受支持的文件（支持 PDF / Word / PPT / Excel / 图片 / 文本等格式）", "error");
      return;
    }
    const accepted = supported.slice(0, MAX_KB_ATTACHMENTS);
    if (supported.length > accepted.length) {
      toast(`目录内受支持文件共 ${supported.length} 个，已导入前 ${accepted.length} 个（单轮上限 ${MAX_KB_ATTACHMENTS}）`, "info");
    }
    acceptFiles(
      accepted,
      accepted.map((file) => file.webkitRelativePath || file.name),
    );
  };

  if (!kb) {
    return (
      <div className="page page-fill">
        <div className="page-head">
          <div>
            <h1 className="page-title">对话调试</h1>
            <div className="page-sub">知识库不存在或已被删除</div>
          </div>
        </div>
        <div className="card">
          <div className="empty">
            <div className="big"><NavIcon name="book" size={26} /></div>
            请返回知识库列表重新选择。
            <div className="mt12"><Link className="link-btn link-back" href="/knowledge-base"><NavIcon name="arrow-left" size={13} /> 返回知识库</Link></div>
          </div>
        </div>
      </div>
    );
  }

  /** 结束本轮思考计时：返回要回填到最后一条消息的思考字段（对齐 ZCode reasoning 耗时）。 */
  const finalizeThinking = (): Pick<Msg, "thinking" | "thinkingSeconds"> => {
    const since = thinkingSinceRef.current;
    thinkingSinceRef.current = null;
    thinkingActiveRef.current = false;
    setThinkingClock(null);
    setThinking(false);
    if (!since) return {};
    return {
      thinking: thinkingDraftRef.current,
      thinkingSeconds: Math.max(1, Math.round((Date.now() - since) / 1000)),
    };
  };

  /** 把累积的增量一次性刷进界面；thinking 只在内容变化时更新。 */
  const flushStream = () => {
    const pending = pendingDeltaRef.current;
    if (pending) {
      pendingDeltaRef.current = "";
      setMessages((m) => {
        if (!m.length) return m;
        const copy = [...m];
        const last = copy[copy.length - 1];
        copy[copy.length - 1] = { ...last, text: last.text + pending };
        return copy;
      });
    }
    if (thinkingDraftRef.current !== lastThinkingFlushRef.current) {
      lastThinkingFlushRef.current = thinkingDraftRef.current;
      setThinkingDraft(thinkingDraftRef.current);
    }
  };

  // 看门狗：生成中每 5s 检查一次，超过 150s 没有任何流事件即中止请求。
  // 服务端执行期每 10s 发 calling 心跳、并有 120s 总超时，正常情况下会先由服务端收尾。
  useEffect(() => {
    if (!busy) return;
    const id = setInterval(() => {
      if (Date.now() - lastActivityRef.current > 150_000) {
        watchdogFiredRef.current = true;
        abortRef.current?.abort();
      }
    }, 5_000);
    return () => clearInterval(id);
  }, [busy]);

  const send = async (questionArg?: string, attachmentsArg?: Attachment[]) => {
    // retryCallRef 标记本次调用来自看门狗自动重试：重试轮内 autoRetried 保持 true（不再重试）；
    // 其余发送（手动 / 重新生成 / 首条入口）都把 autoRetried 复位，重新获得一次重试额度。
    const isRetryCall = retryCallRef.current;
    retryCallRef.current = false;
    if (!isRetryCall) autoRetriedRef.current = false;
    const question = (questionArg ?? input).trim();
    // 首条入口流程显式传附件；常规发送取输入框中已就绪的附件（解析中/失败会阻止发送）。
    const attachList = attachmentsArg ?? attachItems.filter((item) => item.status === "ready").map((item) => ({ name: item.name, content: item.content ?? "", warnings: item.warnings }));
    if ((!question && !attachList.length) || busy || attachmentsBlocked) return;
    setInput("");
    clearAttachments();
    setApplyError(null);
    thinkingDraftRef.current = "";
    setThinkingDraft("");
    const createdAt = Date.now();
    setMessages((m) => [
      ...m,
      {
        role: "user",
        text: question || (attachList.length === 1 ? `上传文件：${attachList[0].name}` : `上传 ${attachList.length} 个文件`),
        skill,
        createdAt,
        ...(attachList.length ? { attachments: attachList.map((a) => a.name) } : {}),
      },
      { role: "assistant", text: "", skill, createdAt },
    ]);
    setBusy(true);
    setVia(null);
    setThinking(false);
    setToolActivity(null);
    thinkingSinceRef.current = Date.now();
    setThinkingClock({ since: Date.now(), ended: null });
    // 新一轮回复重置为滚动跟随（对齐 ZCode：轮次切换重置跟随）。
    followingRef.current = true;
    setShowJump(false);
    const controller = new AbortController();
    abortRef.current = controller;
    lastActivityRef.current = Date.now();
    watchdogFiredRef.current = false;
    // 本轮缓冲复位并启动 60ms 合并刷新；收尾时统一清理并 flush，避免最后一段增量丢失。
    pendingDeltaRef.current = "";
    lastThinkingFlushRef.current = "";
    thinkingActiveRef.current = false;
    if (streamFlushRef.current) clearInterval(streamFlushRef.current);
    streamFlushRef.current = setInterval(flushStream, 60);
    try {
      await streamSse(
        "/api/kb-chat",
        {
          kbId: selectedKbId || kb.id,
          // 正文只传问题本身：附件内容经 attachments 单独传递，由服务端决定归档/内联
          message: question,
          conversationId: conversationId ?? undefined,
          // 执行权限：变更前确认 / 完全访问，服务端据此决定写入是走提案还是直接落盘
          permission,
          // 附件单独传递：服务端自动归档进知识库（大文件不内联），图片全量入索引且跨轮可读
          attachments: attachList.length ? attachList.map((a) => ({ name: a.name, content: a.content })) : undefined,
        },
        {
          onStart: (payload) => {
            lastActivityRef.current = Date.now();
            const data = payload as {
              conversationId?: string;
              hasRules?: boolean;
              mode?: string;
              skill?: string | null;
            };
            if (data.conversationId) {
              setConversationId(data.conversationId);
            }
            if (typeof data.hasRules === "boolean") setHasRules(data.hasRules);
            if (data.mode === "local") setVia("local");
          },
          // 服务端执行期心跳：推理/工具调用期间没有正文增量，也需要刷新活跃时间，
          // 否则看门狗会把正常的长任务误判为挂死并中止请求。
          onCalling: () => {
            lastActivityRef.current = Date.now();
            // 心跳除了保活，还必须给界面一个「仍在执行」的信号：
            // 工具结束后模型可能长时间无增量，只有打字点会让用户以为卡死。
            setToolActivity((current) => current ?? "模型正在处理，请稍候…");
          },
          onThinking: (text) => {
            lastActivityRef.current = Date.now();
            // 思考阶段：展示「正在思考…」，正文累积到折叠块，完成后可展开回看。
            // 逐字 setState 会产生大量重渲染，这里只累加，由 flushStream 每 60ms 刷新一次。
            thinkingActiveRef.current = true;
            setThinking(true);
            setToolActivity(null);
            // 工具调用后再次出现推理增量：清除结束时间，让计时继续走，而不是冻结在旧秒数。
            setThinkingClock((c) => (c && c.ended != null ? { ...c, ended: null } : c));
            if (text) thinkingDraftRef.current += text;
          },
          onTool: (event) => {
            lastActivityRef.current = Date.now();
            thinkingActiveRef.current = false;
            setThinking(false);
            // 不写 ended：工具阶段也持续计时，秒数连续增长；只由首个正文增量或收尾结束计时。
            if (event.phase === "start") {
              const labels: Record<string, string> = {
                kb_list: "正在查看知识库目录",
                kb_read: "正在读取知识库文件",
                kb_search: "正在检索知识库",
                kb_images: "正在检索知识库图片",
                kb_propose_write: permission.mode === "yolo" ? "正在写入知识库" : "正在整理写入提案",
                kb_propose_init: permission.mode === "yolo" ? "正在初始化知识库规则" : "正在生成初始化提案",
              };
              setToolActivity(labels[event.name] ?? `正在执行 ${event.name}`);
            } else {
              // 工具结束到模型下一次输出之间常有空档：保留等待提示，避免界面静止。
              setToolActivity("模型正在处理，请稍候…");
            }
          },
          onProposal: (proposal) => {
            // 同一路径的新提案会替换旧提案（服务端也会把旧提案标记为 superseded）。
            setProposals((list) => [
              ...list.filter((item) => item.id !== proposal.id && item.path !== proposal.path),
              proposal,
            ]);
          },
          onDelta: (text) => {
            lastActivityRef.current = Date.now();
            // 首个正文增量结束思考计时；后续增量只入缓冲，避免每字一次 setState。
            if (thinkingActiveRef.current) {
              thinkingActiveRef.current = false;
              setThinking(false);
              setThinkingClock((c) => (c && c.ended == null ? { ...c, ended: Date.now() } : c));
            }
            setToolActivity(null);
            pendingDeltaRef.current += text;
          },
          onError: (msg) => {
            flushStream();
            const finalize = finalizeThinking();
            // error 事件之后流可能不再有 done：立即解除生成态，避免输入框一直处于禁用。
            setBusy(false);
            setToolActivity(null);
            setMessages((m) => {
              const copy = [...m];
              const last = copy[copy.length - 1];
              copy[copy.length - 1] = { ...last, text: msg || "请求失败", error: true, ...finalize };
              return copy;
            });
          },
          onDone: (payload) => {
            // 先刷完缓冲，再由服务端权威答案覆盖最后一条消息。
            flushStream();
            setBusy(false);
            setThinking(false);
            setToolActivity(null);
            const finalize = finalizeThinking();
            const data = payload as {
              via?: string;
              skill?: string | null;
              conversationId?: string;
              mode?: string;
              answer?: string;
              proposals?: number;
              proposalErrors?: Array<{ path: string; reason: string }>;
              citations?: KbCitation[];
            } | undefined;
            // 写入提案全部未通过校验时明确提示，避免「模型说已提交、界面却什么都没有」的错觉。
            if (data?.proposalErrors?.length && (data.proposals ?? 0) === 0) {
              toast(`写入提案未生成：${data.proposalErrors[0].path}（${data.proposalErrors[0].reason}）`, "error");
            }
            if (data?.via) setVia(data.via);
            if (data?.conversationId) {
              setConversationId(data.conversationId);
            }
            setMessages((m) => {
              const copy = [...m];
              const last = copy[copy.length - 1];
              // 失败消息保留错误态，不覆盖成「未返回内容」。
              if (last.error) return copy;
              copy[copy.length - 1] = {
                ...last,
                skill: data?.skill ?? last.skill,
                via: data?.via,
                // 服务端带回的最终答案是权威版本（流式增量可能只是模型的中间叙述）。
                text: data?.answer?.trim() || last.text || "（未返回内容）",
                citations: data?.citations?.length ? data.citations : last.citations,
                ...finalize,
              };
              // 完全访问模式：本轮直接写入的记录追加为一条助手消息（服务端已持久化，刷新恢复后同样可见）。
              const record = appliedRecordRef.current;
              appliedRecordRef.current = null;
              if (record) copy.push({ role: "assistant", text: record, createdAt: Date.now() });
              return copy;
            });
          },
          onApplied: (data) => {
            appliedRecordRef.current = data.record;
            toast(
              data.synced
                ? `已自动写入 ${data.applied.length} 个文件并同步知识库`
                : `已写入 ${data.applied.length} 个文件，但同步失败：${data.error ?? "请稍后重试"}`,
              data.synced ? "success" : "error",
            );
            window.dispatchEvent(new Event("tcs:kb-changed"));
          },
        },
        controller.signal,
      );
    } catch (err) {
      // 用户停止（对齐 ZCode Stop）：保留已生成内容并标注；其余异常按失败消息处理。
      flushStream();
      const aborted = (err as Error)?.name === "AbortError";
      const finalize = finalizeThinking();
      // 看门狗触发的中止（连接长时间无任何事件）：自动重试一次——截断本轮消息原样重发，
      // 避免重复气泡与服务端重复落库；仅重试一次，第二次停滞仍按已停止收尾。
      if (aborted && watchdogFiredRef.current && !autoRetriedRef.current) {
        watchdogFiredRef.current = false;
        autoRetriedRef.current = true;
        retryCallRef.current = true;
        toast("连接长时间无响应，自动重试一次", "info");
        setMessages((m) => (m.length >= 2 ? m.slice(0, -2) : m));
        void send(question, attachList.length ? attachList : undefined);
        return;
      }
      setMessages((m) => {
        const copy = [...m];
        const last = copy[copy.length - 1];
        copy[copy.length - 1] = aborted
          ? { ...last, stopped: true, ...finalize }
          : { ...last, text: (err as Error).message || "请求失败", error: true, ...finalize };
        return copy;
      });
      // 看门狗触发的中止（区别于用户主动停止）：明确告知原因，避免误以为还在生成。
      if (aborted && watchdogFiredRef.current) {
        watchdogFiredRef.current = false;
        toast("长时间无响应，已自动中断本轮回答；可点击消息下方的「重新生成」重试", "error");
      }
    } finally {
      if (streamFlushRef.current) {
        clearInterval(streamFlushRef.current);
        streamFlushRef.current = null;
      }
      flushStream();
      setBusy(false);
    }
  };

  /** 停止生成（发送键状态机的 Stop 态 / Esc）：中止请求，已生成内容保留。 */
  const stopGenerating = () => {
    if (!busy) return;
    abortRef.current?.abort();
  };

  /** 重新生成：截断「对应提问 → 该回复」的一段并按原文重发（对齐 ZCode 重试语义）。 */
  const regenerateFrom = (assistantIdx: number) => {
    if (busy || assistantIdx < 0 || messages[assistantIdx]?.role !== "assistant") return;
    let userIdx = assistantIdx - 1;
    while (userIdx >= 0 && messages[userIdx].role !== "user") userIdx--;
    if (userIdx < 0) return;
    const userText = messages[userIdx].text;
    setMessages(messages.slice(0, userIdx));
    void send(userText);
  };

  /** 复制消息正文，成功后按钮打勾 1.2s（对齐 ZCode CopyRowAction）。 */
  const copyMessage = async (idx: number, text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedIdx(idx);
      setTimeout(() => setCopiedIdx((v) => (v === idx ? null : v)), 1200);
    } catch {
      toast("复制失败，请手动选择文本复制", "error");
    }
  };

  // ---------- 历史会话：跨全部知识库的最近 10 条 / 恢复 / 置顶 / 重命名 / 删除 ----------

  const loadHistory = async () => {
    try {
      const res = await fetch(`/api/kb-chat`, { cache: "no-store" });
      const data = await res.json();
      setHistory(Array.isArray(data?.conversations) ? data.conversations : []);
    } catch {
      /* 列表加载失败不打扰主流程 */
    }
  };

  const toggleHistory = () => {
    const next = !historyOpen;
    setHistoryOpen(next);
    setRenaming(null);
    if (next) void loadHistory();
  };

  /** 打开历史会话：同库就地恢复；首页入口或跨库会话跳转到对应知识库对话页并带 conv 参数自动恢复。 */
  const openConversation = (item: KbHistoryItem) => {
    if (entryOnly || !kb || item.kb_id !== kb.id) {
      setHistoryOpen(false);
      router.push(`/knowledge-base/chat?kb=${encodeURIComponent(item.kb_id)}&conv=${encodeURIComponent(item.conversation_id)}`);
      return;
    }
    void restoreConversation(item.conversation_id);
  };

  /** 恢复历史会话：拉取整段消息与未确认提案，继续以原 conversationId 追问。 */
  const restoreConversation = async (id: string) => {
    if (busy) return;
    setHistoryOpen(false);
    try {
      const res = await fetch(`/api/kb-chat?conversationId=${encodeURIComponent(id)}`, { cache: "no-store" });
      if (!res.ok) throw new Error("会话加载失败");
      const data = (await res.json()) as {
        messages?: Array<{ role: string; content: string; created_at: string; meta_json?: string | null }>;
        proposals?: Array<{
          id: string;
          path: string;
          mode: string;
          reason?: string | null;
          content: string;
          base_content?: string | null;
          status: string;
        }>;
      };
      const rows = (data.messages ?? []).filter((r) => r.role === "user" || r.role === "assistant");
      const metaOf = (raw?: string | null): Pick<Msg, "citations" | "thinking" | "thinkingSeconds"> | undefined => {
        if (!raw) return undefined;
        try {
          const parsed = JSON.parse(raw) as { citations?: KbCitation[]; thinking?: string; thinkingSeconds?: number };
          const out: Pick<Msg, "citations" | "thinking" | "thinkingSeconds"> = {};
          if (parsed.citations?.length) out.citations = parsed.citations;
          if (parsed.thinking) out.thinking = parsed.thinking;
          if (parsed.thinkingSeconds) out.thinkingSeconds = parsed.thinkingSeconds;
          return Object.keys(out).length ? out : undefined;
        } catch {
          return undefined;
        }
      };
      setMessages(
        rows.map((r) => ({
          role: r.role as Msg["role"],
          text: r.content,
          skill,
          createdAt: parseDbTime(r.created_at),
          ...metaOf(r.meta_json),
        })),
      );
      setProposals(
        (data.proposals ?? [])
          .filter((p) => p.status === "pending")
          .map((p) => ({
            id: p.id,
            path: p.path,
            mode: p.mode as SseProposal["mode"],
            reason: p.reason ?? null,
            content: p.content,
            truncated: false,
            baseContent: p.base_content ?? null,
          })),
      );
      setConversationId(id);
      setVia(null);
      setApplyError(null);
      followingRef.current = true;
      setShowJump(false);
    } catch (err) {
      toast((err as Error).message || "会话恢复失败", "error");
    }
  };

  const deleteConversation = async (id: string) => {
    if (!window.confirm("确定删除该会话？消息与写入提案记录将一并删除，且不可恢复。")) return;
    try {
      const res = await fetch(`/api/kb-chat?conversationId=${encodeURIComponent(id)}`, { method: "DELETE" });
      const data = await res.json();
      if (!res.ok) throw new Error(data?.error || "删除失败");
      setHistory(Array.isArray(data?.conversations) ? data.conversations : []);
      if (id === conversationId) newConversation();
    } catch (err) {
      toast((err as Error).message || "删除失败", "error");
    }
  };

  /** 置顶 / 重命名共用：PATCH 后用服务端返回的最新列表刷新。 */
  const patchConversation = async (body: { conversationId: string; action: "pin" | "rename"; pinned?: boolean; title?: string }) => {
    try {
      const res = await fetch("/api/kb-chat", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data?.error || "操作失败");
      setHistory(Array.isArray(data?.conversations) ? data.conversations : []);
      return true;
    } catch (err) {
      toast((err as Error).message || "操作失败", "error");
      return false;
    }
  };

  const togglePin = (item: KbHistoryItem) =>
    void patchConversation({ conversationId: item.conversation_id, action: "pin", pinned: !item.pinned });

  const commitRename = async () => {
    if (!renaming) return;
    const title = renaming.title.trim();
    const current = history.find((h) => h.conversation_id === renaming.id);
    if (!title || title === current?.title) {
      setRenaming(null);
      return;
    }
    if (await patchConversation({ conversationId: renaming.id, action: "rename", title })) setRenaming(null);
  };

  /** 历史条目：标题 / 所属知识库 / 条数时间 + 置顶、重命名、删除操作；两处下拉共用。 */
  const renderHistoryItem = (item: KbHistoryItem) => {
    const editing = renaming?.id === item.conversation_id;
    return (
      <div
        key={item.conversation_id}
        className={`kb-history-item${item.conversation_id === conversationId ? " active" : ""}${item.pinned ? " pinned" : ""}`}
      >
        {editing ? (
          <div className="kb-history-main">
            <input
              className="kb-history-rename-input"
              value={renaming.title}
              maxLength={100}
              autoFocus
              aria-label="会话名称"
              onChange={(e) => setRenaming({ id: item.conversation_id, title: e.target.value })}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  void commitRename();
                } else if (e.key === "Escape") {
                  e.preventDefault();
                  setRenaming(null);
                }
              }}
              onBlur={() => void commitRename()}
            />
            <span className="kb-history-meta">Enter 保存 · Esc 取消</span>
          </div>
        ) : (
          <button
            type="button"
            className="kb-history-main"
            title={item.title}
            onClick={() => openConversation(item)}
          >
            <span className="kb-history-title">
              {item.pinned && <span className="kb-history-pin-mark" aria-label="已置顶">置顶</span>}
              {item.title}
            </span>
            <span className="kb-history-meta">
              {item.kb_name} · {item.message_count} 条 · {formatHistoryTime(item.last_active_at)}
            </span>
          </button>
        )}
        {!editing && (
          <div className="kb-history-ops">
            <button
              type="button"
              className={`kb-history-op${item.pinned ? " on" : ""}`}
              aria-label={item.pinned ? "取消置顶" : "置顶"}
              title={item.pinned ? "取消置顶" : "置顶"}
              onClick={() => togglePin(item)}
            >
              <svg viewBox="0 0 16 16" width="13" height="13" aria-hidden fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
                <path d="M3 2.5h10M8 13.5V6M5 8.5 8 5.5l3 3" />
              </svg>
            </button>
            <button
              type="button"
              className="kb-history-op"
              aria-label="重命名"
              title="重命名"
              onClick={() => setRenaming({ id: item.conversation_id, title: item.title })}
            >
              <svg viewBox="0 0 16 16" width="13" height="13" aria-hidden fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
                <path d="M10.5 2.5l3 3L6 13H3v-3l7.5-7.5z" />
              </svg>
            </button>
            <button
              type="button"
              className="kb-history-op kb-history-del"
              aria-label="删除会话"
              title="删除会话"
              onClick={() => void deleteConversation(item.conversation_id)}
            >
              <NavIcon name="x" size={13} />
            </button>
          </div>
        )}
      </div>
    );
  };

  /** 消息区滚动落点裁决：离底 48px 内视为跟随，否则停止跟随并显示回底按钮。 */
  const onThreadScroll = () => {
    const el = threadRef.current;
    if (!el) return;
    const near = el.scrollHeight - el.scrollTop - el.clientHeight <= 48;
    followingRef.current = near;
    setShowJump(!near);
  };

  /** 回到底部：恢复跟随并平滑滚到底。 */
  const jumpToBottom = () => {
    const el = threadRef.current;
    followingRef.current = true;
    setShowJump(false);
    el?.scrollTo({ top: el.scrollHeight, behavior: "smooth" });
  };

  // 写入授权快捷键（对齐 ZCode 数字键选择）：1 允许 / 2 拒绝；生成中与写入中不响应。
  useEffect(() => {
    if (!proposals.length || busy || applying) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "1") {
        e.preventDefault();
        void applyProposals();
      } else if (e.key === "2") {
        e.preventDefault();
        void rejectProposals();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [proposals.length, busy, applying, conversationId]);

  const applyProposals = async () => {
    if (!conversationId || !proposals.length || applying) return;
    setApplying(true);
    setApplyError(null);
    try {
      const res = await fetch("/api/kb-chat/apply", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ conversationId }),
      });
      const data = (await res.json().catch(() => ({}))) as {
        error?: string;
        applied?: Array<{ path: string }>;
        conflicts?: Array<{ path: string; reason: string }>;
        record?: string;
      };
      if (!res.ok) {
        const conflictPaths = (data.conflicts ?? []).map((item) => item.path).join("、");
        setApplyError(conflictPaths ? `${data.error || "写入失败"}：${conflictPaths}` : data.error || "写入失败");
        // 冲突提案已被服务端标记为不可应用；已写入但同步失败时文件也已落盘，两种情况都不应重复提交。
        if (data.conflicts?.length || data.applied?.length) {
          setProposals([]);
          if (data.applied?.length) window.dispatchEvent(new Event("tcs:kb-changed"));
        }
        return;
      }
      toast(`已写入 ${data.applied?.length ?? 0} 个文件并同步知识库`, "success");
      setProposals([]);
      // 把写入结果作为一条助手消息追加进对话，让「同意 → 落盘」在会话里有可见记录。
      if (data.record) {
        setMessages((m) => [...m, { role: "assistant", text: data.record as string, createdAt: Date.now() }]);
      }
      window.dispatchEvent(new Event("tcs:kb-changed"));
    } catch (err) {
      setApplyError((err as Error).message || "写入失败");
    } finally {
      setApplying(false);
    }
  };

  const rejectProposals = async () => {
    if (!conversationId || !proposals.length || applying) return;
    setApplying(true);
    setApplyError(null);
    try {
      await fetch("/api/kb-chat/reject", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ conversationId }),
      });
      setProposals([]);
      toast("已取消本次写入", "info");
    } catch (err) {
      setApplyError((err as Error).message || "取消失败");
    } finally {
      setApplying(false);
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

  const pickFolderAndConfirm = async () => {
    if (pickingFolder) return;
    setKbMenuOpen(false);
    setKbQuery("");
    setPickingFolder(true);
    try {
      const picked = await pickKnowledgeBaseFolderAction();
      if (picked.kind === "existing") {
        // 路径已绑定知识库：本次会话直接引用，不新建。
        const options = await fetchKnowledgeOptionsAction();
        setKbOptions(options);
        setSelectedKbId(picked.id);
        toast(`已引用现有知识库「${picked.name}」`, "success");
        if (!entryOnly && kb && picked.id !== kb.id) {
          router.push(`/knowledge-base/chat?kb=${encodeURIComponent(picked.id)}`);
        }
        return;
      }
      // 新路径：校验通过后弹出确认框；确认后才真正创建空知识库。
      if (initTasksRef.current.filter((task) => task.status === "running").length >= KB_INIT_MAX_TASKS) {
        toast(`最多同时进行 ${KB_INIT_MAX_TASKS} 个创建任务，请等待其中一个完成`, "error");
        return;
      }
      setConfirmFolder(picked);
    } catch (err) {
      const msg = (err as Error).message || "选择文件夹失败";
      toast(msg, msg === "已取消选择" ? "info" : "error");
    } finally {
      setPickingFolder(false);
    }
  };

  const confirmCreateKnowledgeBase = async () => {
    const target = confirmFolder;
    if (!target) return;
    if (initTasksRef.current.filter((task) => task.status === "running").length >= KB_INIT_MAX_TASKS) {
      toast(`最多同时进行 ${KB_INIT_MAX_TASKS} 个创建任务，请等待其中一个完成`, "error");
      return;
    }
    const taskId = `kbtask_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
    // 新任务接管弹窗：此前的活动任务自动转入后台，避免出现「既不在弹窗、也不在后台提示」的隐形任务。
    const previousActiveId = activeTaskIdRef.current;
    updateInitTasks((prev) => [
      ...prev.map((task) => (task.id === previousActiveId ? { ...task, minimized: true } : task)),
      {
        id: taskId,
        name: target.name,
        progress: { phase: "copy", label: "正在准备复制…" },
        minimized: false,
        status: "running",
      },
    ]);
    activateTask(taskId);
    setConfirmFolder(null);

    const outcome: { created: CreateKnowledgeBaseFromFolderResult | null } = { created: null };
    let failure: string | null = null;
    try {
      await streamSse(
        "/api/kb-create",
        { path: target.path },
        {
          onProgress: (event) => {
            updateInitTasks((prev) => prev.map((task) => (task.id === taskId ? { ...task, progress: event } : task)));
          },
          onDone: (data) => {
            outcome.created = data as CreateKnowledgeBaseFromFolderResult;
          },
          onError: (message) => {
            failure = message;
          },
        },
      );
    } catch (err) {
      failure = (err as Error).message || "创建失败";
    }

    const created = outcome.created;
    // 任务结束即从列表移除；是否「后台进行」决定要不要打断当前页面。
    const ranInBackground = Boolean(initTasksRef.current.find((task) => task.id === taskId)?.minimized);
    updateInitTasks((prev) => prev.filter((task) => task.id !== taskId));
    if (activeTaskIdRef.current === taskId) activateTask(null);

    if (!created) {
      toast(failure || "创建失败", "error");
      return;
    }

    const options = await fetchKnowledgeOptionsAction();
    setKbOptions(options);
    // 后台完成时不切换当前选中的知识库，避免打断用户正在进行的操作。
    if (!ranInBackground) setSelectedKbId(created.id);
    window.dispatchEvent(new Event("tcs:kb-changed"));
    const parts = [`知识库「${created.name}」已创建`];
    parts.push(
      created.sourceFiles?.files
        ? `已登记源目录 ${created.sourceFiles.files} 个文件（${formatSize(created.sourceFiles.bytes)}，原文不复制）`
        : `已创建知识库目录 ${created.path}`,
    );
    const stats = created.bootstrap;
    if (stats) {
      if (stats.wikiPages) parts.push(`已生成 ${stats.wikiPages} 个 Wiki 模块页`);
      if (stats.wikiImages) parts.push(`已挂载原型图 / 配图 ${stats.wikiImages} 张`);
      parts.push(`已拆分 ${stats.pages} 个页面 / ${stats.chunks} 个检索块`);
      if (stats.images) {
        parts.push(
          `图片 ${stats.images} 张，已生成描述 ${stats.captioned} 张${stats.fallback ? `（其中 ${stats.fallback} 张为替代文本）` : ""}`,
        );
      }
      if (stats.nodes || stats.edges) parts.push(`图谱 ${stats.nodes} 个节点 / ${stats.edges} 条关系`);
      if (stats.warnings.length) parts.push(`注意：${stats.warnings.slice(0, 2).join("；")}`);
    }
    if (created.notice) parts.push(created.notice);
    toast(parts.join("，"), created.notice || stats?.warnings.length ? "info" : "success");
    // 后台进行时不打断用户当前操作，只在列表刷新与 toast 中体现结果。
    if (!entryOnly && !ranInBackground && kb && created.id !== kb.id) {
      router.push(`/knowledge-base/chat?kb=${encodeURIComponent(created.id)}`);
    }
  };

  // 初始化进度：阶段索引与百分比（done 视为全部完成）。
  const initStepIndex =
    activeProgress?.phase === "done"
      ? KB_INIT_STEPS.length
      : KB_INIT_STEPS.findIndex((step) => step.phase === activeProgress?.phase);
  // 环形进度用阶段级比例（done 时 initStepIndex 等于阶段总数）。
  const initRatio = Math.max(initStepIndex, 0) / KB_INIT_STEPS.length;
  // 进度条额外叠加「阶段内子进度」（如 4/9），避免同一阶段内长时间静止被误认为卡死。
  const initDisplayRatio = kbInitRatioOf(activeProgress);
  const backgroundPercent = backgroundTasks.length
    ? Math.round(kbInitRatioOf(backgroundTasks[0].progress) * 100)
    : 0;
  // 副标题展示本次初始化实际调用的 Pi 技能名（不是各阶段的程序步骤名）。
  const currentInitSkill = KB_BOOTSTRAP_SKILL;
  const composer = (
    <div className="welcome-inner">
      <div className="welcome-shell">
        <div className="welcome-box-head">
          <div className="kb-chip-switch" ref={kbMenuRef}>
            <button
              type="button"
              className={`welcome-task kb-chat-chip${selectedKbName ? "" : " placeholder"}${kbMenuOpen ? " open" : ""}`}
              onClick={() => {
                setKbMenuOpen((v) => !v);
                setKbQuery("");
              }}
              title={selectedKbName || "选择知识库"}
              aria-haspopup="listbox"
              aria-expanded={kbMenuOpen}
            >
              <NavIcon name="knowledge" size={16} />
              <span className="welcome-task-name">{selectedKbName || "选择知识库"}</span>
              <span className="kb-chip-caret" aria-hidden><NavIcon name="chevron-left" size={16} /></span>
            </button>
            {kbMenuOpen && (
              <div className="kb-chip-menu" role="listbox" aria-label="选择知识库">
                <div className="kb-chip-search">
                  <NavIcon name="search" size={14} />
                  <input
                    autoFocus
                    className="kb-chip-search-input"
                    placeholder="搜索知识库"
                    aria-label="搜索知识库"
                    value={kbQuery}
                    onChange={(e) => setKbQuery(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Escape") {
                        setKbMenuOpen(false);
                      } else if (e.key === "Enter" && filteredKbOptions.length === 1) {
                        e.preventDefault();
                        chooseKb(filteredKbOptions[0].id);
                      }
                    }}
                  />
                </div>
                {filteredKbOptions.map((option) => (
                  <button
                    key={option.id}
                    type="button"
                    role="option"
                    aria-selected={option.id === selectedKbId}
                    className={`skill-menu-item${option.id === selectedKbId ? " active" : ""}`}
                    onClick={() => chooseKb(option.id)}
                  >
                    <span className="check" aria-hidden>{option.id === selectedKbId ? <NavIcon name="check" size={13} /> : null}</span>
                    <span className="skill-menu-main">
                      <span className="skill-menu-name">{option.name}</span>
                      <span className="skill-menu-desc">
                        {option.project_name
                          ? `关联项目：${option.project_name}${option.is_global ? " · 全局" : ""}`
                          : option.is_global
                            ? "全局知识"
                            : "未关联项目"}
                      </span>
                    </span>
                  </button>
                ))}
                {!filteredKbOptions.length && (
                  <div className="skill-menu-empty">{kbOptions.length ? "无匹配知识库" : "暂无知识库"}</div>
                )}
                {entryOnly && selectedKbId && (
                  <button
                    type="button"
                    className="kb-chip-clear"
                    onClick={() => {
                      setSelectedKbId("");
                      setKbQuery("");
                      setKbMenuOpen(false);
                    }}
                  >
                    清除选择
                  </button>
                )}
                {/* 固定在枚举末尾的新建入口：吊起原生文件管理器选择/新建文件夹 */}
                <button
                  type="button"
                  role="option"
                  aria-selected={false}
                  className="kb-chip-init"
                  disabled={pickingFolder}
                  onClick={() => void pickFolderAndConfirm()}
                >
                  <NavIcon name="folder" size={14} />
                  <span>{pickingFolder ? "正在打开文件夹选择器…" : "选择文件夹(New)"}</span>
                </button>
                {/* 后台进行中的常驻提示：弹窗收起后，用户仍能确认任务没有中断 */}
                {backgroundTasks.length ? (
                  <div className="kb-chip-running" role="status">
                    <span className="kb-chip-running-dot" aria-hidden="true" />
                    <span className="kb-chip-running-text">
                      {backgroundTasks.length === 1
                        ? `知识库「${backgroundTasks[0].name}」后台创建中`
                        : `知识库「${backgroundTasks[0].name}」等 ${backgroundTasks.length} 个后台创建中`}{" "}
                      <span className="kb-chip-running-pct">{backgroundPercent}%</span>
                    </span>
                  </div>
                ) : null}
              </div>
            )}
          </div>
        </div>
        <div
          className={`welcome-box${dragOver ? " is-dragover" : ""}`}
          onDragOver={(e) => {
            if (e.dataTransfer?.types?.includes("Files")) {
              e.preventDefault();
              setDragOver(true);
            }
          }}
          onDragLeave={(e) => {
            if (!e.currentTarget.contains(e.relatedTarget as Node)) setDragOver(false);
          }}
          onDrop={(e) => {
            if (e.dataTransfer?.files?.length) {
              e.preventDefault();
              acceptFiles(e.dataTransfer.files);
            }
            setDragOver(false);
          }}
        >
          {/* 附件条（对齐 ZCode）：图片缩略块 + 文件 chip，逐文件展示解析状态，悬停移除、失败重试 */}
          {attachItems.length > 0 && (
            <div className="kb-attach-bar" role="list" aria-label="附件">
              {attachItems
                .filter((item) => item.objectUrl)
                .map((item) => (
                  <span key={item.id} className={`kb-att-tile${item.status === "failed" ? " failed" : ""}`} role="listitem">
                    {/* eslint-disable-next-line @next/next/no-img-element */}
                    <img src={item.objectUrl} alt={item.name} />
                    {item.status === "parsing" && <span className="kb-att-tile-mask" aria-hidden />}
                    {item.status === "failed" && <span className="kb-att-tile-fail" role="alert">!</span>}
                    <button
                      type="button"
                      className="kb-att-remove"
                      aria-label="移除附件"
                      title="移除附件"
                      onClick={() => removeAttachment(item.id)}
                    >
                      <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="3" strokeLinecap="round" aria-hidden="true" focusable="false">
                        <path d="M18 6 6 18M6 6l12 12" />
                      </svg>
                    </button>
                  </span>
                ))}
              {attachItems
                .filter((item) => !item.objectUrl)
                .map((item) => {
                  return (
                    <span
                      key={item.id}
                      className={`kb-att-chip${item.status === "failed" ? " failed" : ""}${item.warnings.length ? " has-warning" : ""}`}
                      role="listitem"
                      title={item.status === "parsing" ? `解析中 · ${item.progressText ?? ""}` : item.error ?? item.warnings.join("\n") ?? item.name}
                    >
                      {/* 整块可点：点击查看解析后的全文（不单独占「查看」按钮） */}
                      <button
                        type="button"
                        className="kb-att-main"
                        aria-label={`查看附件 ${item.name}`}
                        disabled={item.status !== "ready"}
                        onClick={() => setPreviewKbAttach(item)}
                      >
                        {item.status === "parsing" && <span className="welcome-chip-spinner" aria-hidden />}
                        <span className="kb-att-info">
                          <span className="kb-att-name">{item.name}</span>
                          <span className={`kb-att-status${item.status === "failed" ? " error" : ""}`}>
                            {item.status === "parsing" ? "解析中" : item.status === "failed" ? "解析失败" : item.warnings.length ? "已解析（有提醒）" : "解析完成"}
                          </span>
                        </span>
                      </button>
                      {item.status === "failed" && (
                        <button
                          type="button"
                          className="kb-att-retry"
                          aria-label="重试解析"
                          title={`重试：${item.error ?? ""}`}
                          onClick={() => retryAttachment(item)}
                        >
                          <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
                            <path d="M3 12a9 9 0 0 1 15-6.7L21 8" />
                            <path d="M21 3v5h-5" />
                            <path d="M21 12a9 9 0 0 1-15 6.7L3 16" />
                            <path d="M3 21v-5h5" />
                          </svg>
                        </button>
                      )}
                      <button
                        type="button"
                        className="kb-att-remove"
                        aria-label="移除附件"
                        title="移除附件"
                        onClick={() => removeAttachment(item.id)}
                      >
                        <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="3" strokeLinecap="round" aria-hidden="true" focusable="false">
                          <path d="M18 6 6 18M6 6l12 12" />
                        </svg>
                      </button>
                    </span>
                  );
                })}
            </div>
          )}
          <textarea
            ref={inputRef}
            className="welcome-input"
            autoFocus
            placeholder="请输入你的问题，例如：这个知识库包含哪些登录相关的测试点？"
            value={input}
            onChange={(e) => setInput(e.target.value)}
            onCompositionStart={() => setComposing(true)}
            onCompositionEnd={() => setComposing(false)}
            onPaste={(e) => {
              // 粘贴文件（截图等）直接转为附件（对齐 ZCode）。
              if (e.clipboardData?.files?.length) {
                e.preventDefault();
                acceptFiles(e.clipboardData.files);
              }
            }}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey) {
                // 输入法组合中的 Enter 仅确认候选词（部分平台 isComposing 会过早变回 false，本地状态兜底）。
                if (composing || e.nativeEvent.isComposing) return;
                e.preventDefault();
                launchOrSend();
              } else if (e.key === "Escape" && busy) {
                // 生成中按 Esc 停止（对齐 ZCode 全局 Esc → Stop）。
                e.preventDefault();
                stopGenerating();
              }
            }}
          />
          <div className="welcome-box-foot has-attach">
            <div className="welcome-foot-left">
              {/* Lucian #011 径向上传菜单：「文件」多选 / 「目录」整目录批量导入 */}
              <RadialAttachFab
                actions={KB_ATTACH_ACTIONS}
                disabled={busy}
                tip="上传文件（PDF / Word / PPT / Excel / 图片 / 文本）或整个目录，支持多选、拖拽与粘贴"
                onPick={(accept) => {
                  // 「文件」按入口改写隐藏 input 的 accept；「目录」走 webkitdirectory 选择器
                  if (!accept) {
                    dirFileRef.current?.click();
                    return;
                  }
                  const input = fileRef.current;
                  if (!input) return;
                  input.accept = accept;
                  input.click();
                }}
              />
              <input
                ref={fileRef}
                type="file"
                hidden
                multiple
                accept={UPLOAD_ACCEPT}
                onChange={(e) => {
                  acceptFiles(e.target.files);
                  // 允许再次选择同一批文件
                  if (fileRef.current) fileRef.current.value = "";
                }}
              />
              <input
                ref={dirFileRef}
                type="file"
                hidden
                multiple
                {...({ webkitdirectory: "", directory: "" } as Record<string, string>)}
                onChange={(e) => {
                  acceptDirectory(e.target.files);
                  if (dirFileRef.current) dirFileRef.current.value = "";
                }}
              />
              {/* 执行权限（对齐 ZCode）：仅单库本地 wiki 的主脑技能会写文件；首页入口沿用到对话页 */}
              {(entryOnly || skill === "ai-knowledge-base") && (
                <PermissionModeSwitch
                  value={permission}
                  onChange={setPermission}
                  disabled={busy}
                  descriptions={{
                    build: "写入知识库前先问我，确认后才落盘。",
                    yolo: "写入直接落盘并同步，减少确认次数。",
                  }}
                />
              )}
            </div>
            <div className="welcome-foot-right">
            {/* 模型选择（对齐 ZCode ModelConfigSelect），与用例生成输入框共用 */}
            <ModelPicker models={models} onSwitch={switchModel} />
            {busy ? (
              <button
                type="button"
                className="welcome-send stop"
                aria-label="停止生成"
                title="停止生成（Esc）"
                onClick={stopGenerating}
              >
                <svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true" focusable="false">
                  <rect x="6" y="6" width="12" height="12" rx="2" />
                </svg>
              </button>
            ) : (
              <button
                className="welcome-send"
                aria-label="发送"
                title={
                  entryOnly && !selectedKbId
                    ? "请先选择知识库，再开始对话"
                    : attachmentsBlocked
                      ? "附件解析完成前不可发送（失败的可移除或重试）"
                      : "发送"
                }
                disabled={(!input.trim() && attachItems.length === 0) || attachmentsBlocked || (entryOnly && !selectedKbId)}
                onClick={launchOrSend}
              >
                <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
                  <path d="M12 19V5" />
                  <path d="m5 12 7-7 7 7" />
                </svg>
              </button>
            )}
            </div>
          </div>
        </div>
      </div>
      <div className="kb-chat-hint">
        Enter 发送 · Shift+Enter 换行
        {via && <span className={`kb-chat-via${via.startsWith("pi:") ? " pi" : ""}`}>{channelLabel(via)}</span>}
      </div>
    </div>
  );

  return (
    <div className={`page kb-chat-page${messages.length === 0 && !entryOnly ? " is-welcome" : ""}`}>
      {/* 首页入口模式：右上角常驻「历史会话」，展示全部知识库最近 10 条会话 */}
      {entryOnly && (
        <div className="kb-history kb-entry-history" ref={historyRef}>
          <button
            type="button"
            className="kb-chat-new kb-entry-history-btn"
            onClick={toggleHistory}
            disabled={busy}
            aria-haspopup="menu"
            aria-expanded={historyOpen}
          >
            历史会话
          </button>
          {historyOpen && (
            <div className="kb-history-menu" role="menu" aria-label="历史会话">
              <div className="kb-history-head">最近会话（全部知识库，最多保留 10 条）</div>
              {history.length === 0 && <div className="kb-history-empty">暂无历史会话</div>}
              {history.map(renderHistoryItem)}
            </div>
          )}
        </div>
      )}
      <div className="kb-chat-top">
        <Link className="kb-chat-back" href="/knowledge-base">返回首页</Link>
        <span className="kb-chat-top-name" title={kb.name}>{kb.name}</span>
        <span className="badge plain">{kb.category === "online" ? "在线知识库" : "本地 Wiki"}</span>
        <span className="kb-chat-top-meta">
          {kb.project_name
            ? `关联项目：${kb.project_name}${kb.is_global ? " · 全局" : ""}`
            : kb.is_global
              ? "全局知识"
              : "未关联项目"}
        </span>
        <div className="kb-chat-top-actions">
          {skill === "ai-knowledge-base" && (messages.length > 0 || proposals.length > 0) && (
            <button type="button" className="kb-chat-new" onClick={newConversation} disabled={busy}>
              新对话
            </button>
          )}
          {skill === "ai-knowledge-base" && (
            <div className="kb-history" ref={historyRef}>
            <button
              type="button"
              className="kb-chat-new"
              onClick={toggleHistory}
              disabled={busy}
              aria-haspopup="menu"
              aria-expanded={historyOpen}
            >
              历史会话
            </button>
            {historyOpen && (
              <div className="kb-history-menu" role="menu" aria-label="历史会话">
                <div className="kb-history-head">最近会话（全部知识库，最多保留 10 条）</div>
                {history.length === 0 && <div className="kb-history-empty">暂无历史会话</div>}
                {history.map(renderHistoryItem)}
              </div>
            )}
          </div>
          )}
        </div>
      </div>

      {messages.length === 0 ? (
        <div className="welcome kb-chat-welcome">
          <div className="kb-welcome-title">
            <h2 className="welcome-title">{skill === "ai-knowledge-base" ? "知识库 · 问答" : "知识库问答"}</h2>
            <span className="kb-help" tabIndex={0} aria-label="知识库问答说明">
              <span aria-hidden>?</span>
              <span className="kb-help-tip" role="tooltip">
                {skill === "ai-knowledge-base"
                  ? permission.mode === "yolo"
                    ? "按知识库的 CLAUDE.md / README.md 规则检索与写作；完全访问模式下写入直接落盘并同步。"
                    : "按知识库的 CLAUDE.md / README.md 规则检索与写作；写入会先提交提案，确认后才落盘。"
                  : "基于所选知识库的内容回答问题；未选择知识库时使用全部知识库，回答仅依据知识库内容。"}
              </span>
            </span>
          </div>
          {skill === "ai-knowledge-base" && hasRules === false && (
            <div className="kb-init-callout">
              <div>
                <b>该知识库尚未初始化规则</b>
                <p>生成 CLAUDE.md 与 README.md 后，检索和写入才会遵循库内规则。</p>
              </div>
              <button
                type="button"
                className="btn primary sm"
                disabled={busy}
                onClick={() => void send(INIT_PROMPT)}
              >
                {permission.mode === "yolo" ? "直接初始化" : "生成初始化提案"}
              </button>
            </div>
          )}
          {composer}
          <div className="kb-chat-suggestions">
            {suggestions.map((q) => (
              <button
                key={q}
                type="button"
                className="kb-suggestion"
                onClick={() => {
                  // 对齐 ZCode 建议点击即触发；首页入口仍先填充（发送前还需选择知识库）。
                  if (entryOnly) {
                    setInput(q);
                    inputRef.current?.focus();
                  } else {
                    void send(q);
                  }
                }}
              >
                {q}
              </button>
            ))}
          </div>
        </div>
      ) : (
        <>
          <div className="kb-chat-main-wrap">
            <div className="kb-chat-main" ref={threadRef} onScroll={onThreadScroll}>
              <div
                className="kb-chat-thread"
                onClick={(e) => {
                  // 回答中的图片点击放大（事件委托：Markdown 渲染的 <img> 无需逐个绑定）。
                  const img = (e.target as HTMLElement).closest(".msg.assistant .md img");
                  if (img instanceof HTMLImageElement) setZoomImage({ src: img.src, alt: img.alt });
                }}
              >
                {messages.map((m, i) => {
                  const isLast = i === messages.length - 1;
                  const streamingTurn = busy && isLast;
                  const liveThinking = streamingTurn && thinkingClock != null;
                  return (
                    <div key={i} className={`msg ${m.role}`}>
                      <div className="avatar">{m.role === "user" ? "我" : "AI"}</div>
                      {m.role === "assistant" ? (
                        <div className="kb-msg-body">
                          {/* 完成态不展示 Skill / 模型通道元信息；仅在失败、停止或生成中时显示状态行 */}
                          {/* 元信息行仅在失败 / 已停止时显示；进行状态由「思考」扫光与打字动画承载 */}
                          {(m.error || m.stopped) && (
                            <div className="kb-msg-meta">
                              {m.error && <span className="kb-msg-channel error">回答失败</span>}
                              {m.stopped && <span className="kb-msg-channel">已停止</span>}
                            </div>
                          )}
                          {(m.thinking || liveThinking) && (
                            <ThinkingBlock
                              text={liveThinking && !m.thinking ? thinkingDraft : (m.thinking ?? "")}
                              live={liveThinking}
                              active={thinking}
                              since={thinkingClock?.since ?? null}
                              ended={thinkingClock?.ended ?? null}
                              seconds={m.thinkingSeconds}
                            />
                          )}
                          {/* 工具执行 / 心跳等待提示：纯文字行，不用气泡底色 */}
                          {streamingTurn && toolActivity && (
                            <div className="kb-msg-wait" role="status">{toolActivity}</div>
                          )}
                          {(() => {
                            // 过程提示 vs 最终正文：流式期间标记前文字作为过程提示（弱化样式，完成即隐藏）。
                            const { process: processText, body: bodyText } = splitFinalMark(m.text, streamingTurn);
                            return (
                              <div className={`bubble${m.error ? " error" : ""}`}>
                                {streamingTurn && processText && (
                                  <div className="kb-msg-process" role="status">{processText}</div>
                                )}
                                {bodyText ? (
                                  <>
                                    <Markdown
                                      source={bodyText}
                                      onWikiLink={citationKbId ? openCitation : undefined}
                                      onFootnote={(key) => {
                                        const cited = m.citations?.find((x) => x.key === key);
                                        if (cited) openCitation(cited.path, cited.headingPath[cited.headingPath.length - 1] ?? "");
                                      }}
                                      onDiagramRegenerate={(source, error) => {
                                        // 图表重生成（对齐 Knowly diagram_regenerate）：源码 + 错误发回模型修正重渲染
                                        void send(
                                          [
                                            "上一条回答里的 Mermaid 流程图渲染失败，请在保持表达内容不变的前提下修正语法，重新输出完整流程图（遵守流程图规范：flowchart TD/LR、[步骤]/{判断}、节点不超过 12 个、无子图/样式指令/HTML）。",
                                            `渲染错误信息：${error.replace(/\s+/g, " ").slice(0, 200)}`,
                                            "",
                                            "原始源码：",
                                            "```mermaid",
                                            source,
                                            "```",
                                          ].join("\n"),
                                        );
                                      }}
                                    />
                                    {!streamingTurn && m.citations?.length ? (
                                      <div className="kb-citations">
                                        <div className="kb-citations-title">来源（编号对应原文，可核对）</div>
                                        {m.citations.map((c) => (
                                          <div key={c.key} className="kb-citation-item">
                                            <button
                                              type="button"
                                              className="kb-citation-key"
                                              title="打开来源页面"
                                              onClick={() => openCitation(c.path, c.headingPath[c.headingPath.length - 1] ?? "")}
                                            >
                                              [{c.key}]
                                            </button>
                                            <div className="kb-citation-main">
                                              <div className="kb-citation-path">
                                                {c.path}
                                                {c.headingPath.length ? ` › ${c.headingPath.join(" › ")}` : ""}
                                              </div>
                                              <div className="kb-citation-text" title={c.text}>{c.text}</div>
                                            </div>
                                          </div>
                                        ))}
                                      </div>
                                    ) : null}
                                    {/* 生成中：正文末尾换行追加打字动画，完成后自动消失（对齐 ZCode 流式光标） */}
                                    {streamingTurn && !m.stopped && (
                                      <span className="kb-bubble-loading" aria-label="正在生成回答">
                                        <span className="kb-typing">
                                          <span /><span /><span />
                                        </span>
                                      </span>
                                    )}
                                  </>
                                ) : m.stopped ? (
                                  <span className="kb-msg-stopped">（已停止）</span>
                                ) : streamingTurn ? (
                                  <span className="kb-typing" aria-label="正在生成回答">
                                    <span /><span /><span />
                                  </span>
                                ) : null}
                              </div>
                            );
                          })()}
                          {!busy && m.text && (
                            // 消息操作栏（对齐 ZCode ConversationRowView）：悬停显现，复制/重新生成/时间戳。
                            <div className="kb-msg-actions">
                              <button
                                type="button"
                                className={`kb-msg-action${copiedIdx === i ? " copied" : ""}`}
                                title={copiedIdx === i ? "已复制" : "复制"}
                                aria-label="复制"
                                onClick={() => void copyMessage(i, m.text)}
                              >
                                {copiedIdx === i ? (
                                  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
                                    <path d="M20 6 9 17l-5-5" />
                                  </svg>
                                ) : (
                                  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
                                    <rect width="14" height="14" x="8" y="8" rx="2" />
                                    <path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2" />
                                  </svg>
                                )}
                              </button>
                              {isLast && (
                                <button
                                  type="button"
                                  className="kb-msg-action"
                                  title={m.error ? "重试" : "重新生成"}
                                  aria-label={m.error ? "重试" : "重新生成"}
                                  onClick={() => regenerateFrom(i)}
                                >
                                  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
                                    <path d="M3 12a9 9 0 0 1 9-9 9.75 9.75 0 0 1 6.74 2.74L21 8" />
                                    <path d="M21 3v5h-5" />
                                    <path d="M21 12a9 9 0 0 1-9 9 9.75 9.75 0 0 1-6.74-2.74L3 16" />
                                    <path d="M8 16H3v5" />
                                  </svg>
                                </button>
                              )}
                              {m.createdAt != null && <span className="kb-msg-time">{formatMsgTime(m.createdAt)}</span>}
                            </div>
                          )}
                        </div>
                      ) : (
                        <>
                          <div className="bubble">{m.text}</div>
                          {m.attachments?.length ? (
                            <div className="kb-msg-attachments">
                              {m.attachments.map((name) => (
                                <span key={name} className="kb-msg-att-pill" title={name}>
                                  <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
                                    <path d="M20.4 11.6 12.6 19.4a5 5 0 0 1-7.1-7.1l8.6-8.6a3.35 3.35 0 0 1 4.7 4.7l-8.5 8.5a1.7 1.7 0 0 1-2.4-2.4l7.8-7.8" />
                                  </svg>
                                  <span className="kb-msg-att-name">{name}</span>
                                </span>
                              ))}
                            </div>
                          ) : null}
                        </>
                      )}
                    </div>
                  );
                })}
              </div>
            </div>
            {showJump && (
              <button type="button" className="kb-chat-jump" aria-label="回到底部" onClick={jumpToBottom}>
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
                  <path d="M12 5v14" />
                  <path d="m19 12-7 7-7-7" />
                </svg>
                回到底部
              </button>
            )}
          </div>
          {proposals.length > 0 && (
            <section className="kb-perm" aria-label="待确认写入">
              {/* 对齐 ZCode PermissionDialog：卡片头部「需要权限」+ 来源徽章，正文为工具调用预览，底部编号选项 */}
              <header className="kb-perm-head">
                <b>需要权限</b>
                <span className="kb-perm-badge">知识库写入 · ai-knowledge-base</span>
              </header>
              <div className="kb-perm-await">
                等待确认 · {proposals.length} 个文件，确认后才会写入知识库目录并同步 Wiki 页面与检索索引
              </div>
              {applyError && <div className="kb-proposal-error">{applyError}</div>}
              <div className="kb-proposal-list">
                {proposals.map((proposal) => (
                  <details className="kb-proposal-card" key={proposal.id} open={proposals.length === 1}>
                    <summary>
                      <span className="kb-proposal-caret" aria-hidden><NavIcon name="chevron-right" size={12} /></span>
                      <span className={`kb-proposal-mode ${proposal.mode}`}>{proposalModeLabel(proposal.mode)}</span>
                      <span className="kb-proposal-path">{proposal.path}</span>
                      {proposal.reason && <span className="kb-proposal-reason">{proposal.reason}</span>}
                    </summary>
                    <div className="kb-proposal-body">
                      {proposal.baseContent && (
                        <div className="kb-proposal-section">
                          <div className="kb-proposal-label">当前内容</div>
                          <pre className="kb-proposal-pre">{proposal.baseContent}</pre>
                        </div>
                      )}
                      <div className="kb-proposal-section">
                        <div className="kb-proposal-label">写入后内容</div>
                        <pre className="kb-proposal-pre">{proposal.content}</pre>
                      </div>
                      {proposal.truncated && (
                        <div className="kb-proposal-note">预览仅显示前 60000 字符；实际写入以服务端提案为准。</div>
                      )}
                    </div>
                  </details>
                ))}
              </div>
              <div className="kb-perm-options" role="listbox" aria-label="写入授权选项">
                <button
                  type="button"
                  role="option"
                  aria-selected={false}
                  className="kb-perm-option"
                  onClick={() => void applyProposals()}
                  disabled={applying}
                >
                  <span className="kb-perm-idx" aria-hidden>1.</span>
                  <span className="kb-perm-option-text">
                    <b>{applying ? "写入中…" : "允许"}</b>
                    <span>仅允许这一次，写入 {proposals.length} 个文件并同步知识库</span>
                  </span>
                </button>
                <button
                  type="button"
                  role="option"
                  aria-selected={false}
                  className="kb-perm-option is-danger"
                  onClick={() => void rejectProposals()}
                  disabled={applying}
                >
                  <span className="kb-perm-idx" aria-hidden>2.</span>
                  <span className="kb-perm-option-text">
                    <b>拒绝</b>
                    <span>这次先拒绝，可让模型重新整理提案</span>
                  </span>
                </button>
              </div>
              <div className="kb-perm-hint">使用 1 / 2 数字键或点击选择</div>
            </section>
          )}
          <div className="kb-chat-composer">{composer}</div>
        </>
      )}

      {/* 回答内图片放大预览 */}
      <Modal
        open={Boolean(zoomImage)}
        title={zoomImage?.alt || "图片预览"}
        onClose={() => setZoomImage(null)}
        width={760}
        footer={<button className="btn" onClick={() => setZoomImage(null)}>关闭</button>}
      >
        <div className="kb-attach-image">
          {/* eslint-disable-next-line @next/next/no-img-element */}
          {zoomImage && <img src={zoomImage.src} alt={zoomImage.alt} />}
        </div>
      </Modal>

      {/* 附件预览：图片直接看图，其余查看解析后的 Markdown 全文（发送前核对内容） */}
      <Modal
        open={Boolean(previewKbAttach)}
        title={`附件预览 · ${previewKbAttach?.name ?? ""}`}
        onClose={() => setPreviewKbAttach(null)}
        width={720}
        footer={<button className="btn" onClick={() => setPreviewKbAttach(null)}>关闭</button>}
      >
        {previewKbAttach?.objectUrl ? (
          <div className="kb-attach-image">
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img src={previewKbAttach.objectUrl} alt={previewKbAttach.name} />
          </div>
        ) : (
          <>
            {previewKbAttach?.warnings.length ? (
              <div className="kb-attach-warnings">
                {previewKbAttach.warnings.map((w) => (
                  <div key={w} className="kb-attach-warning-item"><NavIcon name="alert" size={13} /> {w}</div>
                ))}
              </div>
            ) : null}
            <div className="kb-attach-preview">
              <Markdown source={previewKbAttach?.content ?? ""} />
            </div>
          </>
        )}
      </Modal>

      <Modal
        open={Boolean(confirmFolder)}
        title="新建知识库"
        onClose={() => setConfirmFolder(null)}
        width={480}
        footer={
          <>
            <button className="btn" onClick={() => setConfirmFolder(null)}>取消</button>
            <button className="btn primary" onClick={() => void confirmCreateKnowledgeBase()}>确认</button>
          </>
        }
      >
        <div className="kb-confirm-rows">
          <div className="kb-confirm-row">
            <span className="kb-confirm-label">知识库名称</span>
            <span className="kb-confirm-value">{confirmFolder?.name}</span>
          </div>
          <div className="kb-confirm-row">
            <span className="kb-confirm-label">来源目录</span>
            <span className="kb-confirm-value">{confirmFolder?.path}</span>
          </div>
          <div className="kb-confirm-row">
            <span className="kb-confirm-label">{confirmFolder?.mode === "adopt" ? "绑定位置" : "将解析到"}</span>
            <span className="kb-confirm-value">{confirmFolder?.storePath}</span>
          </div>
          <div className="kb-confirm-row">
            <span className="kb-confirm-label">待复制内容</span>
            <span className="kb-confirm-value">
              {confirmFolder?.mode === "adopt"
                ? "已在项目存储区内，无需复制"
                : `${confirmFolder?.fileCount ?? 0} 个文件 · ${formatSize(confirmFolder?.totalBytes ?? 0)}`}
            </span>
          </div>
          <p className="kb-confirm-hint">
            {confirmFolder?.mode === "adopt"
              ? "该目录已在项目知识库目录内，确认后直接绑定并建立索引。"
              : `本地文件夹内容将被只读解析，按模块生成 Wiki 笔记到项目知识库目录（${confirmFolder?.storeRoot ?? "data/wiki"}），原始目录不会被修改或删除；原文不复制进知识库。`}
          </p>
        </div>
      </Modal>

      <Modal
        open={Boolean(activeTask && activeTask.status === "running")}
        title={`初始化「${activeTask?.name ?? "知识库"}」`}
        onClose={() => {
          /* 初始化进行中不允许关闭：中途取消会留下已复制的目录与半成品索引 */
        }}
        width={440}
        className="kb-initprog-modal"
      >
        <div
          className={`ux u014${activeProgress?.phase === "done" ? " is-all" : ""}`}
          style={{ "--p": initRatio.toFixed(3) } as React.CSSProperties}
        >
          <div className="u014-head">
            <div>
              <b>{activeTask?.name ?? "新建知识库"}</b>
              <span className="u014-sub" aria-live="polite" title={`调用 ${currentInitSkill} 技能`}>
                <span>
                  调用 <em className="u014-skill">{currentInitSkill}</em> 技能
                </span>
                <span>初始化完成</span>
              </span>
            </div>
            <div className="u014-ring" aria-hidden="true">
              <svg viewBox="0 0 48 48">
                <circle className="bg" cx="24" cy="24" r="20" />
                <circle className="fg" cx="24" cy="24" r="20" />
              </svg>
              <span className="u014-num">
                {Math.max(initStepIndex, 0)}/{KB_INIT_STEPS.length}
              </span>
              <span className="u014-done">
                <svg viewBox="0 0 16 16">
                  <path d="M3.5 8.4l3 3 6-6.4" />
                </svg>
              </span>
            </div>
          </div>
          <div
            className="u014-bar"
            role="progressbar"
            aria-valuenow={Math.round(initDisplayRatio * 100)}
            aria-valuemin={0}
            aria-valuemax={100}
            aria-label="初始化进度"
          >
            <span style={{ width: `${(initDisplayRatio * 100).toFixed(1)}%` }} />
          </div>
          <ul className="u014-list">
            {KB_INIT_STEPS.map((step, idx) => {
              const stepDone = activeProgress?.phase === "done" || idx < initStepIndex;
              const stepActive = activeProgress?.phase !== "done" && idx === initStepIndex;
              return (
                <li key={step.phase}>
                  <label className="u014-row">
                    <input className="u014-in" type="checkbox" checked={stepDone} disabled />
                    <span className="u014-box" aria-hidden="true">
                      <svg viewBox="0 0 26 26">
                        <path d="M7.5 13.5l3.8 3.8 7.4-8" />
                      </svg>
                    </span>
                    <span className="u014-t">{step.label}</span>
                    <span
                      className="u014-tag"
                      style={
                        {
                          "--k": stepDone ? "var(--ux-mint)" : stepActive ? "var(--ux-accent)" : "var(--ux-ink-3)",
                        } as React.CSSProperties
                      }
                    >
                      {stepActive &&
                      activeProgress &&
                      typeof activeProgress.total === "number" &&
                      activeProgress.total > 0
                        ? `${activeProgress.done ?? 0}/${activeProgress.total}`
                        : stepDone
                          ? "完成"
                          : stepActive
                            ? "进行中"
                            : "等待"}
                    </span>
                  </label>
                </li>
              );
            })}
          </ul>
          <div className="u014-foot">
            <button
              type="button"
              className="btn sm primary"
              onClick={() => {
                if (!activeTask) return;
                // 只收起弹窗，不中断请求：该任务转入后台继续跑完，完成后 toast 提示。
                updateInitTasks((prev) =>
                  prev.map((task) => (task.id === activeTask.id ? { ...task, minimized: true } : task)),
                );
                activateTask(null);
                toast("初始化已转入后台，完成后会提示", "info");
              }}
            >
              后台进行
            </button>
          </div>
        </div>
      </Modal>
    </div>
  );
}
