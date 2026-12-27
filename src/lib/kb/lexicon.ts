// 知识库级同义词表（借鉴 Knowly 全局词表 lexicon_store）：
// 主词 + 别名构成同义组，查询侧扩展召回（查询写法 ↔ 库内写法），不需要重建检索索引。
// 只作用于单库问答检索（searchKnowledgeBase）；生产路径按功能点组查询，暂不扩展。

import { all, get, newId, nowIso, run } from "../db";

export interface KbLexiconEntry {
  id: string;
  kb_id: string;
  term: string;
  aliases: string[];
  created_at: string;
}

function parseAliases(raw: string | null | undefined): string[] {
  try {
    const list = JSON.parse(raw ?? "[]") as unknown;
    return Array.isArray(list) ? list.filter((s): s is string => typeof s === "string" && Boolean(s.trim())) : [];
  } catch {
    return [];
  }
}

function rowToEntry(row: { id: string; kb_id: string; term: string; aliases_json: string; created_at: string }): KbLexiconEntry {
  return { ...row, aliases: parseAliases(row.aliases_json) };
}

export function listKbLexicon(kbId: string): KbLexiconEntry[] {
  return all<{ id: string; kb_id: string; term: string; aliases_json: string; created_at: string }>(
    `SELECT id, kb_id, term, aliases_json, created_at FROM kb_lexicon WHERE kb_id = ? ORDER BY term ASC, rowid ASC`,
    [kbId],
  ).map(rowToEntry);
}

/** 同义组（小写变体数组，含主词）：检索侧查询扩展使用。 */
export function listKbLexiconGroups(kbId: string): string[][] {
  return listKbLexicon(kbId)
    .map((entry) => [entry.term, ...entry.aliases].map((v) => v.trim().toLowerCase()).filter(Boolean))
    .filter((variants) => variants.length >= 2);
}

/** 新增 / 更新一个同义组：同库同名主词覆盖。 */
export function saveKbLexiconEntry(kbId: string, term: string, aliases: string[]): KbLexiconEntry {
  const cleanedTerm = term.trim();
  const cleaned = [...new Set(aliases.map((a) => a.trim()).filter(Boolean))].filter((a) => a !== cleanedTerm);
  if (!cleanedTerm) throw new Error("主词不能为空");
  if (!cleaned.length) throw new Error("至少要有一个别名");
  const existing = get<{ id: string }>(`SELECT id FROM kb_lexicon WHERE kb_id = ? AND term = ?`, [kbId, cleanedTerm]);
  const id = existing?.id ?? newId("kblx");
  run(
    `INSERT INTO kb_lexicon (id, kb_id, term, aliases_json, created_at) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(kb_id, term) DO UPDATE SET aliases_json = excluded.aliases_json`,
    [id, kbId, cleanedTerm, JSON.stringify(cleaned), nowIso()],
  );
  return { id, kb_id: kbId, term: cleanedTerm, aliases: cleaned, created_at: nowIso() };
}

export function deleteKbLexiconEntry(kbId: string, id: string): void {
  run(`DELETE FROM kb_lexicon WHERE kb_id = ? AND id = ?`, [kbId, id]);
}

export interface KbLexiconImportResult {
  added: number;
  updated: number;
  skipped: number;
  errors: string[];
}

/**
 * 批量导入：每行「主词,别名,别名」（逗号 / 中文逗号 / 制表符分隔），主词与至少一个别名必有才入库。
 * 部分行失败不影响其余行（对齐 Knowly 的批量导入语义）。
 */
export function importKbLexiconText(kbId: string, text: string): KbLexiconImportResult {
  const result: KbLexiconImportResult = { added: 0, updated: 0, skipped: 0, errors: [] };
  for (const [index, rawLine] of text.split(/\r?\n/).entries()) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const parts = line.split(/[,，\t]/).map((p) => p.trim()).filter(Boolean);
    if (parts.length < 2) {
      result.skipped += 1;
      result.errors.push(`第 ${index + 1} 行：至少需要「主词,别名」两个字段`);
      continue;
    }
    try {
      const existed = get<{ id: string }>(`SELECT id FROM kb_lexicon WHERE kb_id = ? AND term = ?`, [kbId, parts[0]]);
      saveKbLexiconEntry(kbId, parts[0], parts.slice(1));
      if (existed) result.updated += 1;
      else result.added += 1;
    } catch (err) {
      result.skipped += 1;
      result.errors.push(`第 ${index + 1} 行：${(err as Error).message}`);
    }
  }
  return result;
}
