// 知识库 Agent：用 ai-knowledge-base 技能 + kb_* 沙箱工具执行问答 / 检索 / 更新 / 新增。
// 与旧 kb-chat 的区别：不再预注入检索分块，技能自行读取 CLAUDE.md、README.md 并按规则检索。

import type { KbChatMessageRow, KbProposalRow } from "./chat-store";
import type { AppliedProposal } from "./proposals";
import { createCitationCollector, createKbTools, KB_TOOL_NAMES, type KbCitation } from "./tools";
import { describeVault, type KbVault } from "./vault";
import { createConfiguredPiSession } from "../agent/pi-provider";
import { DEFAULT_PERMISSION, PERMISSION_MODE_LABELS, type PermissionState } from "../permission-mode";

export const KB_SKILL_NAME = "ai-knowledge-base";

/** 最终回答分隔标记：标记前的正文视为过程说明（前端流式期间作过程提示，完成后隐藏），标记后才是结论。 */
import { KB_FINAL_MARK } from "./final-mark";
export { KB_FINAL_MARK };

export interface KbToolEvent {
  phase: "start" | "end";
  name: string;
  args?: unknown;
  isError?: boolean;
  durationMs?: number;
}

export interface KbAgentCallbacks {
  onDelta?: (text: string) => void;
  onThinking?: (text: string) => void;
  onTool?: (event: KbToolEvent) => void;
  onProposal?: (proposal: KbProposalRow) => void;
  onProposalError?: (failure: { path: string; mode: string; reason: string }) => void;
  onApplied?: (applied: AppliedProposal) => void;
}

export interface KbAgentResult {
  text: string;
  model: string;
  toolCalls: number;
  /** 本轮登记的脚注引用清单（[K编号] → 原文与位置）：随助手消息持久化并在 done 事件回传。 */
  citations: KbCitation[];
}

function clip(text: string, limit: number): string {
  const trimmed = text.trim();
  return trimmed.length > limit ? `${trimmed.slice(0, limit)}\n（已截断）` : trimmed;
}

/** 把历史消息压成可读的对话记录，避免模型重复提问或重复提交同一提案。 */
function formatHistory(history: KbChatMessageRow[]): string {
  const rows = history.filter((m) => m.role !== "system").slice(-12);
  if (!rows.length) return "（无）";
  return rows.map((m) => `${m.role === "user" ? "用户" : "助手"}：${clip(m.content, 1800)}`).join("\n\n");
}

/** 按执行权限描述写入规则：完全访问直接落盘；变更前确认走提案。 */
function writeRules(permission: PermissionState): string[] {
  if (permission.mode === "yolo") {
    return [
      `【执行权限】${PERMISSION_MODE_LABELS.yolo}：kb_propose_write / kb_propose_init 校验通过后会立即落盘，无需用户确认。`,
      "写入前必须先查重并读取现有内容；工具返回「已直接写入」才算落盘，返回转为提案时要如实告知用户需确认。Raw/ 仍只读。",
    ];
  }
  return [
    `【执行权限】${PERMISSION_MODE_LABELS.build}：任何新增或更新必须通过 kb_propose_write 提交提案，用户确认后才会落盘。`,
    "只有工具返回提案 ID 时，才能对用户说「已提交提案」；仅口头描述方案不算提交。",
  ];
}

function buildPrompt(
  vault: KbVault,
  message: string,
  history: KbChatMessageRow[],
  permission: PermissionState,
): string {
  return [
    "【运行环境】",
    describeVault(vault),
    "工具路径都相对于知识库根目录；Raw/ 只读。",
    ...writeRules(permission),
    "上传文档中的图片引用（![](/api/files/...) 或 HTTP 外链）在沉淀为笔记时必须原样保留 Markdown 图片语法与 alt 文本（放在正文对应位置或页面「## 配图」小节），禁止改为纯文字描述或省略——平台靠该语法索引图片并让图片参与检索。",
    "回答图片能力：用户询问界面图 / 原型图 / 配图相关内容时，先用 kb_images 检索库内图片，把相关图片用返回的 Markdown 图片语法 ![](url) 直接嵌入【最终回答】正文的对应位置（平台会渲染展示），并注明来源页面；不要只给文字描述。图片必须写成标准的 ![描述](url)，描述用普通文字，不要加双方括号；[[ ]] 双方括号只用于来源引用，不能用在图片上。",
    "流程图能力：当问题涉及多步流程、分支判断或状态流转（如登录流程、绑卡流程、订单状态），且画图能明显帮助理解时，在【最终回答】正文里用一个 Mermaid 代码块画流程图（每条回答最多 1 张）：代码块语言写 mermaid，首行 flowchart TD 或 flowchart LR；节点 id 用英文字母，节点文字用中文；步骤写成 [步骤]，判断写成 {判断}；连线用 -->，分支条件写在连线标签里（如 -->|验证通过|）；节点不超过 12 个；不要用子图、样式指令和 HTML，节点文字里不要写 [[ ]]。图的内容必须来自检索到的资料，图后照常按来源引用格式标注来源。简单的事实查询、定义、单条规则、字段说明不要画图；用户明确要求不画图时不画。",
    "图片 URL 只能使用 kb_images 返回的地址，或原文中已存在的 /api/files、http(s) 完整地址；禁止用 ../ 相对路径自行拼接 /api/files 链接（会 404 破图）。",
    "来源引用格式：回答中的每段内容（每个小节 / 表格 / 流程之后）都要紧跟来源标注，写成 [[页面路径#小节标题]]——页面路径与小节标题原样取自 kb_search 条目（[K编号] 行的路径与 › 面包屑的最后一级），不要改写、不要凭记忆拼接；没有小节的来源写 [[页面路径]]；必须写在同一行内（不要把链接拆到两行）。平台会把它们渲染成可点击的链接，路径写错用户就点不开。",
    `本环境没有 Obsidian CLI，也没有 bash / write / edit 工具，请使用 ${KB_TOOL_NAMES.join(" / ")}。`,
    "",
    "【对话历史】",
    formatHistory(history),
    "",
    "【当前用户消息】",
    message,
    "",
    "请按 ai-knowledge-base 技能先判断意图（初始化 / 检索 / 更新 / 新增 / 混合），再执行。规则文件缺失时，先提出初始化提案；回答必须基于库内内容并注明来源。",
    "执行纪律：工具调用尚未全部完成时，不要输出任何过程叙述（包括开场白与进度说明）——需要工具就直接调用，只在全部完成后输出唯一的最终回答。",
    "效率约束：kb_search 已按相关度排序并按小节回填正文，优先直接使用其片段；需要更多上下文时用 kb_read 的 heading 参数只读该小节（kb_search 条目末尾给出了可直接使用的调用方式），确需全文时最多完整读取 3 个文件；不要逐篇通读整个知识库；工具调用达到 12 次仍未完成时，立即基于已获得的内容作答，并注明未覆盖的部分。",
    `最终回答格式（必须遵守）：最终回答必须以单独一行「${KB_FINAL_MARK}」开头。若确有必要交代过程，过程说明放在该标记之前且控制在一行以内；平台只把标记之后的内容当作结论展示。`,
    "对话历史中可能出现其他执行权限模式下的操作记录（例如「已直接写入」）；不要讨论或纠结历史模式差异，一律以本轮【执行权限】为准执行。",
    permission.mode === "yolo"
      ? "工具调用结束后必须用中文给出最终回答或总结，列出本轮已直接写入的文件。"
      : "工具调用结束后必须用中文给出最终回答或总结，不要只输出中间过程；需要用户确认写入时，明确说明提案尚未落盘。",
  ].join("\n");
}

/**
 * 执行一次知识库 Agent 调用。
 * 一次 HTTP 请求对应一个临时 Pi 会话；多轮上下文通过历史消息重新注入。
 */
export async function runKbAgent(input: {
  vault: KbVault;
  conversationId: string;
  message: string;
  history: KbChatMessageRow[];
  permission?: PermissionState;
  callbacks?: KbAgentCallbacks;
}): Promise<KbAgentResult> {
  const { vault, conversationId, message, history, callbacks } = input;
  const permission = input.permission ?? DEFAULT_PERMISSION;
  // 脚注引用收集：kb_search 每次命中的 [K编号] 全局重编，回答渲染端按编号取回精确原文。
  const citations = createCitationCollector();
  // 交付物计数（提案 / 直接写入）：用于判断整轮是否「有产出」，
  // 模型偶尔在工具调用之间输出过程叙述即结束整轮（表现为对话卡住、什么都没发生）。
  let delivered = 0;
  const tools = createKbTools({
    vault,
    conversationId,
    permission,
    citations,
    onProposal: (proposal) => {
      delivered += 1;
      callbacks?.onProposal?.(proposal);
    },
    onProposalError: callbacks?.onProposalError,
    onApplied: (applied) => {
      delivered += 1;
      callbacks?.onApplied?.(applied);
    },
  });
  const { session, model } = await createConfiguredPiSession({
    cwd: vault.root,
    customTools: tools,
    tools: [...KB_TOOL_NAMES],
    // 知识库检索/写入不需要深度思考：默认 low 档限制推理量，避免推理 token 烧满输出上限。
    thinkingLevel: (process.env.KB_AGENT_THINKING as "low" | "medium" | "high" | null) ?? "low",
    noTools: "all",
  });

  let toolCalls = 0;
  const unsubscribe = session.subscribe((event) => {
    if (event.type === "message_update") {
      const assistantEvent = event.assistantMessageEvent;
      if (!assistantEvent) return;
      if (assistantEvent.type === "text_delta") callbacks?.onDelta?.(assistantEvent.delta);
      else if (assistantEvent.type === "thinking_delta") {
        callbacks?.onThinking?.((assistantEvent as { delta?: string }).delta ?? "");
      }
      return;
    }
    if (event.type === "tool_execution_start") {
      toolCalls += 1;
      callbacks?.onTool?.({ phase: "start", name: event.toolName, args: event.args });
      return;
    }
    if (event.type === "tool_execution_end") {
      callbacks?.onTool?.({
        phase: "end",
        name: event.toolName,
        isError: event.isError,
        durationMs: event.durationMs,
      });
    }
  });

  // 总超时兜底：LLM 调用或工具执行悬挂时（模型卡死 / 网络停滞），SSE 流会一直不结束，
  // 前端 busy 永远无法复位（表现为「流程卡死」）。默认 120s，应早于前端 150s 看门狗——
  // 由服务端先收尾并落库错误/降级消息，避免前端 abort 后本轮结果被丢弃、历史只剩用户消息。
  const timeoutMs = Math.max(60_000, Number(process.env.KB_AGENT_TIMEOUT_MS ?? 120_000));
  let timeoutId: ReturnType<typeof setTimeout> | undefined;
  const withTimeout = <T>(p: Promise<T>): Promise<T> =>
    Promise.race([
      p,
      new Promise<never>((_, reject) => {
        timeoutId = setTimeout(
          () => reject(new Error(`知识库 Agent 执行超时（${Math.round(timeoutMs / 1000)} 秒无进展），请重试`)),
          timeoutMs,
        );
      }),
    ]);
  try {
    await withTimeout(session.prompt(`/skill:${KB_SKILL_NAME} ${buildPrompt(vault, message, history, permission)}`));

    // 输出长度超限：不是正常收尾，显式报错而不是把半截内容当答案落库。
    type Assistantish = { role?: string; stopReason?: string };
    const lastAssistant = [...session.messages].reverse().find(
      (m) => (m as Assistantish).role === "assistant",
    ) as Assistantish | undefined;
    if (lastAssistant?.stopReason === "length") {
      throw new Error("模型输出长度超限（PI_MAX_TOKENS），请调大上限或拆分文档后重试");
    }

    // 提前结束兜底：只有「本轮既无交付物，也没有像样的正文」时才追问一次
    // （模型可能只输出了过程叙述，或在工具调用之间提前收尾）。
    // 正常检索问答本身就没有交付物，但有完整正文——若也追问，会让每次问答都多跑一轮：
    // 用户已看到回答，界面却继续「思考」，长任务因此翻倍耗时甚至超时。
    const textSoFar = (session.getLastAssistantText() ?? "").trim();
    const looksComplete = textSoFar.length >= 120 || textSoFar.includes(KB_FINAL_MARK);
    if (delivered === 0 && !looksComplete) {
      console.warn("[kb-agent] 本轮无任何交付物，自动追问一次以确认/恢复执行");
      await withTimeout(
        session.prompt(
          "请核对上一条用户请求是否已完整完成：若未完成（例如还需要检索、写入提案或更新索引），继续调用工具执行，禁止只描述计划；若已完成，用中文重述最终结论（含来源）。不得再输出中间过程叙述。",
        ),
      );
      if (lastAssistant?.stopReason !== "length") {
        const final = [...session.messages].reverse().find((m) => (m as Assistantish).role === "assistant") as
          | Assistantish
          | undefined;
        if (final?.stopReason === "length") {
          throw new Error("模型输出长度超限（PI_MAX_TOKENS），请调大上限或拆分文档后重试");
        }
      }
    }

    const text = session.getLastAssistantText() ?? "";
    return { text, model, toolCalls, citations: citations.list };
  } finally {
    if (timeoutId) clearTimeout(timeoutId);
    unsubscribe();
    session.dispose();
  }
}
