// 知识库问答会话与写入提案的持久化。
// 消息按 conversationId 存储，刷新页面可恢复；写提案在用户确认前不落盘。

import { all, get, newId, nowIso, run } from "../db";

export type KbChatRole = "user" | "assistant" | "system";
export type KbProposalMode = "create" | "update" | "append";
export type KbProposalStatus = "pending" | "applied" | "rejected" | "superseded" | "conflict";

export interface KbChatMessageRow {
  id: string;
  kb_id: string;
  conversation_id: string;
  role: KbChatRole;
  content: string;
  created_at: string;
  /** 消息附加元数据（JSON）：助手消息带脚注引用映射（[K编号] → 原文与位置）。 */
  meta_json?: string | null;
}

export interface KbProposalRow {
  id: string;
  kb_id: string;
  conversation_id: string;
  path: string;
  mode: KbProposalMode;
  base_hash: string;
  base_content: string | null;
  content: string;
  reason: string | null;
  status: KbProposalStatus;
  created_at: string;
  applied_at: string | null;
}

export function createKbConversationId(): string {
  return newId("kbc");
}

/** 历史会话的全局存储上限：超出自动删除最旧的非置顶会话（含消息与提案）。 */
export const KB_CONVERSATION_KEEP = 10;

/** 会话元信息行（置顶 / 重命名标题）：首条消息落库时建行，旧会话没有行则补建。 */
function ensureKbConversationRow(kbId: string, conversationId: string): void {
  run(
    `INSERT OR IGNORE INTO kb_conversations (id, kb_id, created_at, updated_at) VALUES (?, ?, ?, ?)`,
    [conversationId, kbId, nowIso(), nowIso()],
  );
}

export function appendKbChatMessage(
  kbId: string,
  conversationId: string,
  role: KbChatRole,
  content: string,
  meta?: unknown,
): KbChatMessageRow {
  ensureKbConversationRow(kbId, conversationId);
  const metaJson = meta === undefined ? null : JSON.stringify(meta);
  const row: KbChatMessageRow = {
    id: newId("kbm"),
    kb_id: kbId,
    conversation_id: conversationId,
    role,
    content,
    created_at: nowIso(),
    meta_json: metaJson,
  };
  run(
    `INSERT INTO kb_chat_messages (id, kb_id, conversation_id, role, content, created_at, meta_json)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
    [row.id, row.kb_id, row.conversation_id, row.role, row.content, row.created_at, row.meta_json],
  );
  return row;
}

/** 最近 N 条消息，按时间正序返回。 */
export function listKbChatMessages(conversationId: string, limit = 40): KbChatMessageRow[] {
  const rows = all<KbChatMessageRow>(
    `SELECT * FROM (
       SELECT * FROM kb_chat_messages WHERE conversation_id = ? ORDER BY created_at DESC, id DESC LIMIT ?
     ) ORDER BY created_at ASC, id ASC`,
    [conversationId, limit],
  );
  return rows;
}

export interface KbConversationSummary {
  conversation_id: string;
  /** 所属知识库：跨库展示与跳转使用。 */
  kb_id: string;
  kb_name: string;
  /** 会话标题：重命名标题优先，否则首条用户消息截断。 */
  title: string;
  message_count: number;
  last_active_at: string;
  pinned: boolean;
}

/** 最近会话列表（跨全部知识库，历史下拉使用）：置顶优先，其后按最后活跃倒序，最多 limit 条。 */
export function listKbConversations(limit = KB_CONVERSATION_KEEP): KbConversationSummary[] {
  const rows = all<{
    conversation_id: string;
    kb_id: string;
    kb_name: string | null;
    title: string | null;
    derived_title: string | null;
    message_count: number;
    last_active_at: string;
    pinned: number;
  }>(
    `SELECT k.conversation_id,
            k.kb_id,
            b.name AS kb_name,
            c.title AS title,
            (
              SELECT f.content FROM kb_chat_messages f
              WHERE f.conversation_id = k.conversation_id AND f.role = 'user'
              ORDER BY f.created_at ASC, f.id ASC LIMIT 1
            ) AS derived_title,
            SUM(k.role IN ('user', 'assistant')) AS message_count,
            MAX(k.created_at) AS last_active_at,
            COALESCE(c.pinned, 0) AS pinned
     FROM kb_chat_messages k
     LEFT JOIN kb_conversations c ON c.id = k.conversation_id
     LEFT JOIN knowledge_bases b ON b.id = k.kb_id
     GROUP BY k.conversation_id
     ORDER BY pinned DESC, last_active_at DESC, k.conversation_id DESC
     LIMIT ?`,
    [limit],
  );
  return rows.map((row) => ({
    conversation_id: row.conversation_id,
    kb_id: row.kb_id,
    kb_name: row.kb_name ?? "（知识库已删除）",
    // 首条消息可能拼接了附件正文（## 上传文件：…），派生标题只取提问部分。
    title:
      row.title?.trim().slice(0, 60) ||
      (row.derived_title ?? "").split("\n\n## 上传文件")[0].slice(0, 60) ||
      "（无正文）",
    message_count: row.message_count ?? 0,
    last_active_at: row.last_active_at,
    pinned: Boolean(row.pinned),
  }));
}

/** 删除会话：清掉消息、元信息与该会话的全部写入提案（含已应用的历史记录）。 */
export function deleteKbConversation(conversationId: string): void {
  run(`DELETE FROM kb_chat_messages WHERE conversation_id = ?`, [conversationId]);
  run(`DELETE FROM kb_write_proposals WHERE conversation_id = ?`, [conversationId]);
  run(`DELETE FROM kb_conversations WHERE id = ?`, [conversationId]);
}

/**
 * 全部知识库合计只保留最近 keep 个非置顶会话（置顶会话不参与上限）：
 * 更旧的连消息带写入提案一并清理（存储上限）。
 */
export function pruneKbConversations(keep = KB_CONVERSATION_KEEP): void {
  const stale = all<{ conversation_id: string; pinned: number }>(
    `SELECT conversation_id, COALESCE(c.pinned, 0) AS pinned
     FROM (
       SELECT conversation_id, MAX(created_at) AS last_active
       FROM kb_chat_messages
       GROUP BY conversation_id
       ORDER BY last_active DESC, conversation_id DESC
       LIMIT -1 OFFSET ?
     ) s
     LEFT JOIN kb_conversations c ON c.id = s.conversation_id`,
    [keep],
  );
  for (const row of stale) {
    if (row.pinned) continue;
    deleteKbConversation(row.conversation_id);
  }
}

/** 置顶 / 取消置顶：会话行不存在时按消息补建（旧数据）。 */
export function setKbConversationPinned(conversationId: string, pinned: boolean): void {
  const row = get<{ kb_id: string }>(
    `SELECT kb_id FROM kb_conversations WHERE id = ?
     UNION ALL
     SELECT kb_id FROM kb_chat_messages WHERE conversation_id = ? LIMIT 1`,
    [conversationId, conversationId],
  );
  if (!row) throw new Error("会话不存在");
  ensureKbConversationRow(row.kb_id, conversationId);
  run(`UPDATE kb_conversations SET pinned = ?, updated_at = ? WHERE id = ?`, [
    pinned ? 1 : 0,
    nowIso(),
    conversationId,
  ]);
  // 取消置顶后可能超出存储上限，立即按上限清理一次。
  if (!pinned) pruneKbConversations();
}

/** 重命名会话标题：空标题视为恢复派生（删除覆盖行标题）。 */
export function renameKbConversation(conversationId: string, title: string): void {
  const row = get<{ kb_id: string }>(
    `SELECT kb_id FROM kb_conversations WHERE id = ?
     UNION ALL
     SELECT kb_id FROM kb_chat_messages WHERE conversation_id = ? LIMIT 1`,
    [conversationId, conversationId],
  );
  if (!row) throw new Error("会话不存在");
  ensureKbConversationRow(row.kb_id, conversationId);
  run(`UPDATE kb_conversations SET title = ?, updated_at = ? WHERE id = ?`, [
    title.trim() ? title.trim().slice(0, 100) : null,
    nowIso(),
    conversationId,
  ]);
}

export interface CreateKbProposalInput {
  kbId: string;
  conversationId: string;
  path: string;
  mode: KbProposalMode;
  baseHash: string;
  baseContent: string | null;
  content: string;
  reason?: string;
}

export function createKbProposal(input: CreateKbProposalInput): KbProposalRow {
  // 同一会话、同一路径的新提案会使旧提案失效，避免待确认列表里堆叠相互冲突的版本。
  run(
    `UPDATE kb_write_proposals SET status = 'superseded'
     WHERE conversation_id = ? AND path = ? AND status = 'pending'`,
    [input.conversationId, input.path],
  );
  const row: KbProposalRow = {
    id: newId("kbp"),
    kb_id: input.kbId,
    conversation_id: input.conversationId,
    path: input.path,
    mode: input.mode,
    base_hash: input.baseHash,
    base_content: input.baseContent,
    content: input.content,
    reason: input.reason ?? null,
    status: "pending",
    created_at: nowIso(),
    applied_at: null,
  };
  run(
    `INSERT INTO kb_write_proposals
       (id, kb_id, conversation_id, path, mode, base_hash, base_content, content, reason, status, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?)`,
    [
      row.id,
      row.kb_id,
      row.conversation_id,
      row.path,
      row.mode,
      row.base_hash,
      row.base_content,
      row.content,
      row.reason,
      row.created_at,
    ],
  );
  return row;
}

export function listKbProposals(conversationId: string): KbProposalRow[] {
  return all<KbProposalRow>(
    `SELECT * FROM kb_write_proposals
     WHERE conversation_id = ? AND status IN ('pending', 'applied', 'conflict')
     ORDER BY created_at ASC, rowid ASC`,
    [conversationId],
  );
}

export function listPendingKbProposals(conversationId: string): KbProposalRow[] {
  return all<KbProposalRow>(
    `SELECT * FROM kb_write_proposals WHERE conversation_id = ? AND status = 'pending'
     ORDER BY created_at ASC, rowid ASC`,
    [conversationId],
  );
}

export function getKbProposal(id: string): KbProposalRow | undefined {
  return get<KbProposalRow>(`SELECT * FROM kb_write_proposals WHERE id = ?`, [id]);
}

export function setKbProposalStatus(id: string, status: KbProposalStatus, applied = false): void {
  run(
    `UPDATE kb_write_proposals SET status = ?, applied_at = ? WHERE id = ?`,
    [status, applied ? nowIso() : null, id],
  );
}

/** 新的一轮问答开始时，上一轮未确认的提案失效，避免用户在界面看不到却被整批应用。 */
export function supersedePendingKbProposals(conversationId: string): void {
  run(
    `UPDATE kb_write_proposals SET status = 'superseded'
     WHERE conversation_id = ? AND status = 'pending'`,
    [conversationId],
  );
}

/** 取某知识库最近一次有提案的会话，供页面恢复入口使用。 */
export function latestKbProposalConversation(kbId: string): string | null {
  const row = get<{ conversation_id: string }>(
    `SELECT conversation_id FROM kb_write_proposals WHERE kb_id = ? ORDER BY created_at DESC LIMIT 1`,
    [kbId],
  );
  return row?.conversation_id ?? null;
}
