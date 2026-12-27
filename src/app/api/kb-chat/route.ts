import { NextRequest } from "next/server";
import { all, get } from "@/lib/db";
import { chatComplete, getLlmConfig } from "@/lib/agent/provider";
import { runPiKnowledgeChat } from "@/lib/agent/pi-provider";
import { getKnowledgeBase } from "@/lib/queries";
import { runKbAgent, KB_FINAL_MARK, KB_SKILL_NAME } from "@/lib/kb/agent";
import {
  appendKbChatMessage,
  createKbConversationId,
  deleteKbConversation,
  listKbChatMessages,
  listKbConversations,
  listKbProposals,
  pruneKbConversations,
  renameKbConversation,
  setKbConversationPinned,
  supersedePendingKbProposals,
} from "@/lib/kb/chat-store";
import { archiveChatAttachment, resolveKbVault, searchVault, vaultRulesSnapshot, type KbVault } from "@/lib/kb/vault";
import type { AppliedProposal } from "@/lib/kb/proposals";
import { parseRawFileToWiki } from "@/lib/kb/source-parse";
import { ensureKbScaffold } from "@/lib/kb/scaffold";
import { listWikiPages } from "@/lib/knowledge-wiki";
import { syncKnowledgeBaseFromPath } from "@/lib/knowledge-sync";
import { normalizePermission } from "@/lib/permission-mode";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

interface Body {
  kbId: string;
  message: string;
  conversationId?: string;
  /** 聊天上传的附件（解析后的 Markdown）：服务端自动归档进知识库，保证图片全量入索引 */
  attachment?: { name?: unknown; content?: unknown };
  /** 多附件（对齐 ZCode）：与 attachment 二选一，优先生效。 */
  attachments?: Array<{ name?: unknown; content?: unknown }>;
  /** 执行权限：{ mode: "build" | "yolo" }，缺省为变更前确认。 */
  permission?: unknown;
}

/** 归一化附件列表：兼容单附件（旧客户端）与数组（新客户端）。 */
function normalizeAttachments(body: Body): Array<{ name: string; content: string }> {
  const list: Array<{ name?: unknown; content?: unknown }> = Array.isArray(body.attachments)
    ? body.attachments
    : body.attachment
      ? [body.attachment]
      : [];
  return list.filter(
    (a): a is { name: string; content: string } =>
      !!a && typeof (a as { name?: unknown }).name === "string" && typeof (a as { content?: unknown }).content === "string" && (a as { content: string }).content.trim().length > 0,
  );
}

const APPLIED_MODE_LABELS: Record<string, string> = { create: "新建", update: "更新", append: "追加" };

function sse(event: string, data: unknown): string {
  return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
}

/** 单库 local-wiki 走 ai-knowledge-base 技能；其余（全部知识库 / 在线库）保留旧的静态上下文通道。 */
function skillVault(kbId: string): KbVault | null {
  if (!kbId || kbId === "all") return null;
  const kb = getKnowledgeBase(kbId);
  if (!kb || kb.category !== "local-wiki" || !kb.path?.trim()) return null;
  return resolveKbVault(kbId, { create: true });
}

function buildLegacyContext(kbId: string): {
  kb: { name: string; project_name: string | null } | undefined;
  chunks: Array<{ content: string; source_type: string | null; kb_name: string | null }>;
} {
  const isAll = kbId === "all";
  const kb = isAll
    ? { name: "全部知识库", project_name: null }
    : get<{ name: string; project_name: string | null }>(
        `SELECT k.name, p.name AS project_name
         FROM knowledge_bases k LEFT JOIN projects p ON p.id = k.project_id
         WHERE k.id = ?`,
        [kbId],
      );
  const chunks = isAll
    ? all<{ content: string; source_type: string | null; kb_name: string | null }>(
        `SELECT c.content, c.source_type, b.name AS kb_name
         FROM knowledge_chunks c LEFT JOIN knowledge_bases b ON b.id = c.knowledge_base_id
         ORDER BY c.created_at DESC LIMIT 20`,
      )
    : all<{ content: string; source_type: string | null; kb_name: string | null }>(
        `SELECT c.content, c.source_type, b.name AS kb_name
         FROM knowledge_chunks c LEFT JOIN knowledge_bases b ON b.id = c.knowledge_base_id
         WHERE c.knowledge_base_id = ? LIMIT 20`,
        [kbId],
      );
  return { kb, chunks };
}

function overlap(a: string, b: string): number {
  const set = new Set(a.split(""));
  let n = 0;
  for (const ch of new Set(b.split(""))) if (set.has(ch)) n++;
  return n;
}

function localAnswer(question: string, contents: string[], kbName: string): string {
  if (!contents.length) {
    return `「${kbName}」当前没有已导入的知识内容。\n\n可在知识库中导入历史用例 / 缺陷 / Wiki / Swagger / 测试规范后再次对话。\n\n你的问题：${question}`;
  }
  const hits = contents
    .map((c) => ({ c, score: overlap(question, c) }))
    .sort((a, b) => b.score - a.score)
    .slice(0, 3)
    .filter((h) => h.score > 0);
  if (!hits.length) {
    return `未在「${kbName}」中检索到与「${question}」直接相关的知识。\n\n建议：换用关键词，或补充导入相关知识。`;
  }
  return [
    `根据「${kbName}」检索到 ${hits.length} 条相关知识：`,
    "",
    ...hits.map((h, i) => `**${i + 1}.** ${h.c.slice(0, 120)}`),
    "",
    "（本地检索引擎，未配置模型时仅做关键词匹配）",
  ].join("\n");
}

/** Agent 不可用时的只读降级：直接检索 Vault 文件，不声称执行了技能。 */
function vaultLocalAnswer(vault: KbVault, question: string): string {
  const hits = searchVault(vault, question, 5);
  if (!hits.length) {
    return `未在「${vault.kb.name}」中检索到与「${question}」直接相关的内容。\n\n可以换用关键词、模块名，或先补充导入知识后再试。`;
  }
  return [
    `根据「${vault.kb.name}」检索到 ${hits.length} 条相关内容（本地只读降级，未执行技能写入）：`,
    "",
    ...hits.map((hit, i) => `**${i + 1}. ${hit.path}** · ${hit.title}\n\n${hit.snippet}`),
  ].join("\n");
}

export async function GET(req: NextRequest) {
  const url = new URL(req.url);
  // 会话详情：按 conversationId 拉取整段消息与提案。
  const conversationId = url.searchParams.get("conversationId");
  if (conversationId) {
    return Response.json({
      conversationId,
      messages: listKbChatMessages(conversationId, 40),
      proposals: listKbProposals(conversationId),
    });
  }
  // 历史会话列表：跨全部知识库，只保留最新 10 条（超出自动清理最旧的非置顶会话）。
  pruneKbConversations();
  const kbId = url.searchParams.get("kbId");
  const vault = kbId && kbId !== "all" ? resolveKbVault(kbId) : null;
  return Response.json({
    ...(kbId ? { kbId } : {}),
    hasRules: vault?.hasRules ?? null,
    rulesName: vault?.rulesName ?? null,
    hasIndex: vault?.hasIndex ?? null,
    initialized: vault?.initialized ?? null,
    conversations: listKbConversations(),
  });
}

/** 删除会话（问答页「历史」列表）：清掉该会话的消息、元信息与写入提案。 */
export async function DELETE(req: NextRequest) {
  const url = new URL(req.url);
  const conversationId = url.searchParams.get("conversationId");
  if (!conversationId) {
    return Response.json({ error: "缺少 conversationId" }, { status: 400 });
  }
  deleteKbConversation(conversationId);
  pruneKbConversations();
  return Response.json({ ok: true, conversations: listKbConversations() });
}

/** 置顶 / 取消置顶 / 重命名会话（历史下拉条目操作）。 */
export async function PATCH(req: NextRequest) {
  const body = (await req.json().catch(() => ({}))) as {
    conversationId?: unknown;
    action?: unknown;
    pinned?: unknown;
    title?: unknown;
  };
  const conversationId = typeof body.conversationId === "string" ? body.conversationId.trim() : "";
  const action = typeof body.action === "string" ? body.action : "";
  if (!conversationId || !["pin", "rename"].includes(action)) {
    return Response.json({ error: "缺少 conversationId 或 action 不支持" }, { status: 400 });
  }
  try {
    if (action === "pin") {
      const pinned = body.pinned !== false;
      setKbConversationPinned(conversationId, pinned);
    } else {
      const title = typeof body.title === "string" ? body.title : "";
      if (!title.trim()) return Response.json({ error: "标题不能为空" }, { status: 400 });
      renameKbConversation(conversationId, title);
    }
  } catch (err) {
    return Response.json({ error: (err as Error).message || "操作失败" }, { status: 404 });
  }
  return Response.json({ ok: true, conversations: listKbConversations() });
}

export async function POST(req: NextRequest) {
  const body = (await req.json().catch(() => ({}))) as Body;
  const kbId = typeof body.kbId === "string" ? body.kbId : "";
  const message = typeof body.message === "string" ? body.message.trim() : "";
  if (!kbId || !message) {
    return Response.json({ error: "缺少知识库或问题" }, { status: 400 });
  }

  const vault = skillVault(kbId);
  const permission = normalizePermission(body.permission);
  const cfg = getLlmConfig();
  const encoder = new TextEncoder();
  const stream = new ReadableStream({
    async start(controller) {
      // 客户端断开（停止生成/离开页面）：停止推送即可；服务端的执行与落库继续完成。
      let clientGone = false;
      req.signal.addEventListener("abort", () => {
        clientGone = true;
      });
      const send = (event: string, data: unknown) => {
        if (clientGone) return;
        try {
          controller.enqueue(encoder.encode(sse(event, data)));
        } catch {
          clientGone = true;
        }
      };
      const streamAnswer = async (answer: string) => {
        const parts = answer.match(/[\s\S]{1,16}/g) ?? [];
        for (const part of parts) {
          send("delta", { text: part });
          await new Promise((r) => setTimeout(r, 16));
        }
      };

      try {
        // ---------- 单库本地 wiki：ai-knowledge-base 技能驱动 ----------
        if (vault) {
          const conversationId =
            typeof body.conversationId === "string" && body.conversationId.trim()
              ? body.conversationId.trim()
              : createKbConversationId();
          const history = listKbChatMessages(conversationId, 20);
          const rules = vaultRulesSnapshot(vault);
          send("start", {
            mode: "skill",
            skill: KB_SKILL_NAME,
            kbId,
            kb: vault.kb.name,
            conversationId,
            hasRules: vault.hasRules,
            rulesName: vault.rulesName,
            hasIndex: vault.hasIndex,
            rulesPreview: rules.rules?.slice(0, 4000) ?? null,
            indexPreview: rules.index?.slice(0, 4000) ?? null,
          });
          // 附件归档：上传文档全文（含全部图片引用）落库为溯源页；后续轮次历史被截断时仍可 kb_read 原文。
          // 大附件不再整篇拼进 Prompt：全文已在库内可 kb_read 分段读取，inline 只保留小附件——
          // 超大输入会让推理型模型在思考阶段烧满输出上限（stopReason=length），表现为对话中途卡死。
          const INLINE_ATTACH_LIMIT = 4000;
          let finalMessage = message;
          const attachments = normalizeAttachments(body);
          if (attachments.length) {
            const notes: string[] = [];
            const inlineBlocks: string[] = [];
            const archived: string[] = [];
            for (const att of attachments) {
              const archivedPath = archiveChatAttachment(vault, att.name, att.content);
              if (!archivedPath) continue;
              archived.push(archivedPath);
              if (att.content.length > INLINE_ATTACH_LIMIT) {
                notes.push(
                  `- 附件「${att.name}」全文约 ${att.content.length} 字符，已归档到 Raw \`${archivedPath}\`，请先用 kb_read 分段读取原文与配图后再处理，禁止凭空假设内容。`,
                );
              } else {
                inlineBlocks.push(`## 上传文件：${att.name}\n\n${att.content}`);
                notes.push(`- 附件「${att.name}」已归档到 Raw \`${archivedPath}\`，后续轮次可随时 kb_read 获取原文与配图。`);
              }
            }
            if (notes.length) {
              notes.push(
                "- 平台会在后台自动归档并生成/更新对应 Wiki 模块页，无需再为同一份内容提交写入提案；如需补充，请基于已生成的页面做增量更新。",
              );
              const marker = message.indexOf("## 上传文件：");
              const questionOnly = (marker >= 0 ? message.slice(0, marker).trim() : message) || `请处理上传的 ${attachments.length} 个附件。`;
              finalMessage = [questionOnly, ...inlineBlocks, `（平台归档：\n${notes.join("\n")}）`].filter(Boolean).join("\n\n");
              // 后台链路：Raw 只进不出、不参与同步，因此先生成 Wiki 模块页，再同步索引并刷新 README。
              // 不阻塞本轮对话；失败记录日志，原文仍可从 Raw 用 kb_read 读取。
              void (async () => {
                for (const rel of archived) {
                  try {
                    await parseRawFileToWiki(vault, rel);
                  } catch (err) {
                    console.warn(`[kb-digest] 归档文件生成模块页失败 ${rel}:`, (err as Error).message);
                  }
                }
                try {
                  await syncKnowledgeBaseFromPath(kbId);
                  const refreshed = resolveKbVault(kbId);
                  if (refreshed) ensureKbScaffold(refreshed, listWikiPages(kbId));
                } catch (err) {
                  console.warn("[kb-sync] 附件归档后同步失败:", (err as Error).message);
                }
              })();
            }
          }
          appendKbChatMessage(kbId, conversationId, "user", finalMessage);
          // 新一轮落库后执行存储上限清理：全部知识库合计只保留最近 10 个非置顶会话。
          pruneKbConversations();
          supersedePendingKbProposals(conversationId);

          if (!cfg.configured) {
            const answer = vaultLocalAnswer(vault, finalMessage);
            await streamAnswer(answer);
            appendKbChatMessage(kbId, conversationId, "assistant", answer);
            send("done", { mode: "local", via: "local", conversationId, skill: null });
            return;
          }

          const proposals: Array<{ id: string; path: string; mode: string }> = [];
          const proposalErrors: Array<{ path: string; mode: string; reason: string }> = [];
          const appliedWrites: AppliedProposal[] = [];
          let streamed = false;
          let streamedText = "";
          // 思考链持久化：服务端与前端同步累积增量，随助手消息落库（刷新 / 恢复会话后仍可展开回看）。
          let thinkingText = "";
          let thinkingFirstAt: number | null = null;
          let thinkingLastAt: number | null = null;
          /**
           * 完全访问模式的收尾：本轮直接写入的文件统一同步一次，写入记录落进会话，
           * 并推送 applied 事件让前端刷新知识库展示（不再出现待确认卡片）。
           */
          const finalizeApplied = async () => {
            if (!appliedWrites.length) return;
            let syncError: string | null = null;
            try {
              await syncKnowledgeBaseFromPath(kbId);
            } catch (err) {
              syncError = (err as Error).message || "知识库同步失败";
            }
            const record = [
              `完全访问模式：已自动写入 ${appliedWrites.length} 个文件${syncError ? `（同步失败：${syncError}，请稍后手动同步）` : "并同步知识库"}：`,
              ...appliedWrites.map((item) => `- ${APPLIED_MODE_LABELS[item.mode] ?? item.mode} ${item.path}`),
            ].join("\n");
            appendKbChatMessage(kbId, conversationId, "assistant", record);
            send("applied", { applied: appliedWrites, record, synced: !syncError, error: syncError });
          };
          // 执行期心跳：模型推理与多轮工具调用可能长时间没有正文增量，前端看门狗会把「仍在执行」
          // 误判为连接挂死并 abort，导致本轮被丢弃、历史里只剩一条没有回复的用户消息。
          // 每 10s 推送一次 calling，前端据此刷新活跃时间；真正挂死由 runKbAgent 的总超时收尾。
          let heartbeatId: ReturnType<typeof setInterval> | undefined;
          try {
            heartbeatId = setInterval(() => send("calling", { ts: Date.now(), mode: "skill" }), 10_000);
            const result = await runKbAgent({
              vault,
              conversationId,
              message: finalMessage,
              history,
              permission,
              callbacks: {
                onDelta: (text) => {
                  if (!text) return;
                  streamed = true;
                  streamedText += text;
                  send("delta", { text });
                },
                onThinking: (text) => {
                  if (!text) return;
                  if (thinkingFirstAt === null) thinkingFirstAt = Date.now();
                  thinkingLastAt = Date.now();
                  thinkingText = `${thinkingText}${text}`.slice(-30000);
                  send("thinking", { text });
                },
                onTool: (event) =>
                  send("tool", {
                    phase: event.phase,
                    name: event.name,
                    isError: event.isError ?? false,
                    durationMs: event.durationMs,
                  }),
                onProposal: (proposal) => {
                  proposals.push({ id: proposal.id, path: proposal.path, mode: proposal.mode });
                  send("proposal", {
                    id: proposal.id,
                    path: proposal.path,
                    mode: proposal.mode,
                    reason: proposal.reason,
                    content: proposal.content.slice(0, 60000),
                    truncated: proposal.content.length > 60000,
                    baseContent: proposal.base_content,
                  });
                },
                onApplied: (applied) => {
                  appliedWrites.push(applied);
                },
                onProposalError: (failure) => {
                  proposalErrors.push(failure);
                },
              },
            });
            // 结论裁剪：只保留最后一个【最终回答】标记之后的内容（标记前是过程说明，
            // 前端流式期间作为过程提示展示，完成/落库都不含过程文本，对齐 ZCode 收尾形态）。
            const cutFinal = (t: string): string => {
              const idx = t.lastIndexOf(KB_FINAL_MARK);
              return (idx >= 0 ? t.slice(idx + KB_FINAL_MARK.length) : t).trim();
            };
            let answer = cutFinal(result.text);
            // 最后一个 assistant 消息可能为空（工具调用后没有收尾文本），此时以实际流式内容裁剪后为准。
            if (!answer && streamedText.trim()) answer = cutFinal(streamedText);
            if (!answer) {
              answer = appliedWrites.length
                ? `已自动写入 ${appliedWrites.length} 个文件。`
                : proposals.length
                  ? `已生成 ${proposals.length} 个待确认写入提案，请在对话下方确认后再落盘。`
                  : "（模型未返回文字内容）";
            }
            if (!streamed) await streamAnswer(answer);
            // 脚注引用映射：仅当回答里真的写了 [^K编号] 脚注时才随消息持久化（默认引用走 [[页面#小节]] 内联，无来源块）。
            const citedKeys = new Set([...answer.matchAll(/\[\^(K\d+)\]/g)].map((m) => m[1]));
            const citations = result.citations.filter((c) => citedKeys.has(c.key));
            // 思考内容与耗时也随消息持久化：刷新 / 恢复会话后仍可展开回看（对齐 ZCode Reasoning）。
            const meta: Record<string, unknown> = {};
            if (citations.length) meta.citations = citations;
            if (thinkingText.trim()) {
              meta.thinking = thinkingText.trim();
              if (thinkingFirstAt !== null && thinkingLastAt !== null) {
                meta.thinkingSeconds = Math.max(1, Math.round((thinkingLastAt - thinkingFirstAt) / 1000));
              }
            }
            appendKbChatMessage(kbId, conversationId, "assistant", answer, Object.keys(meta).length ? meta : undefined);
            await finalizeApplied();
            send("done", {
              mode: "skill",
              via: `pi:${result.model}`,
              conversationId,
              skill: KB_SKILL_NAME,
              toolCalls: result.toolCalls,
              proposals: proposals.length,
              applied: appliedWrites.length,
              proposalErrors,
              permission,
              // 最终答案（已持久化）：流式增量可能是模型的中间叙述，以服务端落库文本为准覆盖显示。
              answer,
              citations: citations.length ? citations : undefined,
            });
          } catch (err) {
            const detail = (err as Error).message || "知识库 Agent 执行失败";
            // 中途失败前已直接写入的文件同样需要同步与记录。
            await finalizeApplied();
            // 已经流式输出部分内容时不伪装成完整回答；未输出时给只读降级并明确标注。
            if (!streamed) {
              const answer = `${vaultLocalAnswer(vault, finalMessage)}\n\n> 技能通道不可用：${detail}`;
              await streamAnswer(answer);
              appendKbChatMessage(kbId, conversationId, "assistant", answer);
              send("done", { mode: "local", via: "local", conversationId, skill: null, error: detail });
            } else {
              appendKbChatMessage(kbId, conversationId, "system", `技能执行中断：${detail}`);
              send("error", { message: detail });
            }
          } finally {
            if (heartbeatId) clearInterval(heartbeatId);
          }
          return;
        }

        // ---------- 全部知识库 / 在线库：保留旧的静态上下文通道 ----------
        // 旧通道没有 Vault 归档，附件内容直接内联进问题（沿用旧客户端的拼接格式）。
        const legacyAttachments = normalizeAttachments(body);
        const legacyMessage = legacyAttachments.length
          ? [message, ...legacyAttachments.map((a) => `## 上传文件：${a.name}\n\n${a.content}`)].filter(Boolean).join("\n\n")
          : message;
        const { kb, chunks } = buildLegacyContext(kbId);
        const context = chunks
          .map((c) => `[${c.kb_name ? `${c.kb_name}/` : ""}${c.source_type ?? "知识"}] ${c.content}`)
          .join("\n");
        send("start", { mode: "legacy", kb: kb?.name ?? "知识库" });

        if (cfg.configured) {
          let streamed = false;
          try {
            const result = await runPiKnowledgeChat("kb-chat", buildLegacyPrompt(kb, context, legacyMessage), (delta) => {
              if (!delta) return;
              streamed = true;
              send("delta", { text: delta });
            });
            if (!streamed && result.text) await streamAnswer(result.text);
            send("done", { mode: "legacy", via: `pi:${result.model}`, skill: "kb-chat" });
            return;
          } catch (err) {
            console.warn("[kb-chat] Pi Agent 执行失败，降级:", (err as Error).message);
            if (streamed) {
              send("error", { message: `Pi Agent 对话中断：${(err as Error).message}` });
              return;
            }
          }
        }

        let answer: string;
        let via: string;
        if (cfg.configured) {
          const { text } = await chatComplete([
            { role: "system", content: `你是知识库助手，仅依据下列知识回答问题，若无法从知识库得到答案请说明。\n知识库：${kb?.name ?? ""}\n${context || "(知识库为空)"}` },
            { role: "user", content: legacyMessage },
          ]);
          answer = text;
          via = `llm:${cfg.model}`;
        } else {
          answer = localAnswer(message, chunks.map((c) => c.content), kb?.name ?? "知识库");
          via = "local";
        }
        await streamAnswer(answer);
        send("done", { mode: "legacy", via });
      } catch (err) {
        send("error", { message: (err as Error).message });
      } finally {
        try {
          controller.close();
        } catch {
          /* 客户端已断开时 close 会抛错，忽略 */
        }
      }
    },
  });

  return new Response(stream, {
    headers: { "Content-Type": "text/event-stream; charset=utf-8", "Cache-Control": "no-cache, no-transform" },
  });
}

function buildLegacyPrompt(
  kb: { name: string; project_name: string | null; is_global?: boolean } | undefined,
  context: string,
  message: string,
): string {
  return [
    `知识库：${kb?.name ?? "知识库"}`,
    `关联项目：${kb?.project_name ?? (kb?.is_global ? "全局知识" : "未关联项目")}`,
    `全局模式：${kb?.is_global ? "已开启" : "未开启"}`,
    "",
    "知识库内容：",
    context || "(知识库为空)",
    "",
    `用户问题：${message}`,
  ].join("\n");
}
