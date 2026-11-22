// 写入提案的确认与落盘：先全量校验（路径、存在性、基线哈希），全部通过后一次性写入，
// 再触发目录同步，使现有 Wiki 页面、分块、链接与图谱立即反映变更。

import { existsSync, readFileSync, statSync } from "node:fs";
import { extname } from "node:path";
import { syncKnowledgeBaseFromPath, type WikiSyncResult } from "../knowledge-sync";
import {
  listPendingKbProposals,
  setKbProposalStatus,
  type KbProposalRow,
} from "./chat-store";
import {
  KbVaultError,
  hashText,
  isRawPath,
  resolveKbVault,
  resolveVaultPath,
  writeVaultFile,
  type KbVault,
} from "./vault";

const MAX_PROPOSAL_BYTES = 256 * 1024;

export interface AppliedProposal {
  id: string;
  path: string;
  mode: string;
  bytes: number;
}

export interface ApplyConflict {
  id: string;
  path: string;
  reason: string;
}

export interface ApplyResult {
  kbId: string;
  applied: AppliedProposal[];
  conflicts: ApplyConflict[];
  sync: WikiSyncResult | null;
  verified: Array<{ path: string; ok: boolean; message?: string }>;
}

function currentText(abs: string): string | null {
  if (!existsSync(abs)) return null;
  if (!statSync(abs).isFile()) throw new KbVaultError("目标是目录或非普通文件");
  return readFileSync(abs, "utf8");
}

function validate(vault: KbVault, proposal: KbProposalRow): { finalContent: string } | { conflict: string } {
  let target;
  try {
    target = resolveVaultPath(vault, proposal.path);
  } catch (err) {
    return { conflict: (err as Error).message };
  }
  if (!target.rel) return { conflict: "不能写入知识库根目录" };
  if (isRawPath(target.rel)) return { conflict: "Raw/ 是只读区，不能写入" };
  if (proposal.content.length > MAX_PROPOSAL_BYTES) return { conflict: "提案内容超过 256KB 上限" };
  if (![".md", ".markdown", ".txt"].includes(extname(target.rel).toLowerCase())) {
    return { conflict: "只允许写入 Markdown / 文本文件" };
  }
  if (target.exists && target.isDir) return { conflict: "目标是目录" };

  const current = target.exists ? currentText(target.abs) : null;
  if (proposal.mode === "create" && current !== null) return { conflict: "文件已存在，请改用 update" };
  if (proposal.mode !== "create" && current === null) return { conflict: "文件已不存在，请重新生成提案" };
  if (current !== null && hashText(current) !== proposal.base_hash) {
    return { conflict: "文件在提案生成后已被修改，请重新读取并生成提案" };
  }
  const finalContent =
    proposal.mode === "append" && current !== null ? `${current.trimEnd()}\n\n${proposal.content}` : proposal.content;
  return { finalContent };
}

/**
 * 立即应用单条提案（完全访问模式）：沿用同一套校验（沙箱、Raw/ 只读、哈希锁），
 * 通过则写入并标记 applied；不触发目录同步——由调用方在本轮结束后统一同步一次。
 */
export function applyKbProposalNow(
  vault: KbVault,
  proposal: KbProposalRow,
): { ok: true; applied: AppliedProposal } | { ok: false; reason: string } {
  const result = validate(vault, proposal);
  if ("conflict" in result) return { ok: false, reason: result.conflict };
  const written = writeVaultFile(vault, proposal.path, result.finalContent);
  setKbProposalStatus(proposal.id, "applied", true);
  return { ok: true, applied: { id: proposal.id, path: written.path, mode: proposal.mode, bytes: written.bytes } };
}

/** 应用某会话下全部待确认提案。任一冲突则整批不写入。 */
export async function applyPendingKbProposals(conversationId: string): Promise<ApplyResult> {
  const pending = listPendingKbProposals(conversationId);
  if (!pending.length) {
    throw new KbVaultError("当前没有待确认的写入提案");
  }
  const kbId = pending[0].kb_id;
  if (pending.some((p) => p.kb_id !== kbId)) {
    throw new KbVaultError("同一批提案必须属于同一个知识库");
  }
  const vault = resolveKbVault(kbId, { create: true });
  if (!vault) throw new KbVaultError("该知识库未绑定可写入的本地目录");

  const validated: Array<{ proposal: KbProposalRow; finalContent: string }> = [];
  const conflicts: ApplyConflict[] = [];
  for (const proposal of pending) {
    const result = validate(vault, proposal);
    if ("conflict" in result) {
      conflicts.push({ id: proposal.id, path: proposal.path, reason: result.conflict });
    } else {
      validated.push({ proposal, finalContent: result.finalContent });
    }
  }
  if (conflicts.length) {
    for (const conflict of conflicts) setKbProposalStatus(conflict.id, "conflict");
    return { kbId, applied: [], conflicts, sync: null, verified: [] };
  }

  const applied: AppliedProposal[] = [];
  for (const { proposal, finalContent } of validated) {
    const written = writeVaultFile(vault, proposal.path, finalContent);
    setKbProposalStatus(proposal.id, "applied", true);
    applied.push({ id: proposal.id, path: written.path, mode: proposal.mode, bytes: written.bytes });
  }

  let sync: WikiSyncResult | null = null;
  try {
    sync = await syncKnowledgeBaseFromPath(kbId);
  } catch (err) {
    // 文件已经写入，同步失败不回滚；回报错误让用户重试同步。
    return {
      kbId,
      applied,
      conflicts: [],
      sync: null,
      verified: applied.map((item) => ({ path: item.path, ok: false, message: (err as Error).message })),
    };
  }

  const verified = applied.map((item) => {
    try {
      const target = resolveVaultPath(vault, item.path);
      const current = currentText(target.abs);
      return current === null
        ? { path: item.path, ok: false, message: "写入后文件不存在" }
        : { path: item.path, ok: true };
    } catch (err) {
      return { path: item.path, ok: false, message: (err as Error).message };
    }
  });

  return { kbId, applied, conflicts: [], sync, verified };
}

/** 拒绝某会话下全部待确认提案。 */
export function rejectPendingKbProposals(conversationId: string): number {
  const pending = listPendingKbProposals(conversationId);
  for (const proposal of pending) setKbProposalStatus(proposal.id, "rejected");
  return pending.length;
}
