// 知识库简介：优先用已入库的功能模块页面生成业务内容介绍，失败时保留原描述。
// 输出格式固定为「业务介绍（150 字以内）\n知识库目录：xxx」，只改写系统自动生成的描述。

import { all, run } from "./db";

const INTRO_LIMIT = 150;

/** 系统自动生成描述的特征：命中其一才允许重写，用户手写的描述保持不动。 */
const AUTO_DESC_PATTERNS = [/^本地 wiki，目录：/, /^已整理为 Wiki 笔记/, /^共收录 \d+ 个文档/, /^覆盖.+功能模块/];

/** 非业务模块的页面，不参与简介取名（原型图、表结构、需求汇总、模板等）。 */
const NON_MODULE_TITLE = /原型|表结构|数据库|索引|需求|说明|文档|汇总|模板|README|CLAUDE|AGENTS/i;

function clip(text: string): string {
  return text.length > INTRO_LIMIT ? `${text.slice(0, INTRO_LIMIT - 1)}…` : text;
}

/**
 * 从知识库的 Wiki 功能模块页面生成业务介绍：
 * 取正文最长的若干模块名（排除原型图、数据库表结构等非业务页），拼成一句话。
 */
export function buildVaultIntro(kbId: string): string | null {
  const rows = all<{ title: string; len: number }>(
    `SELECT title, length(content) AS len FROM wiki_pages
      WHERE kb_id = ? AND deleted_at IS NULL
        AND wiki_path LIKE '%/Wiki/项目功能模块/%'
      ORDER BY len DESC`,
    [kbId],
  );
  const names = rows
    .map((r) => r.title.trim())
    .filter((title) => title && !NON_MODULE_TITLE.test(title));
  if (!names.length) return null;
  const shown = names.slice(0, 4).join("、");
  const total = names.length;
  const body =
    total > 4
      ? `覆盖${shown}等 ${total} 个功能模块`
      : `覆盖${shown} ${total} 个功能模块`;
  return clip(`${body}，含业务规则、操作路径与字段约束，供生成测试用例时检索。`);
}

/**
 * 生成并写回「业务介绍 + 知识库目录」两行描述。
 * - 只处理系统自动生成的描述（旧模板 / 占位文案），用户手写内容不覆盖。
 * - 无可用 Wiki 页面时保留原描述。
 * - 保留原描述里已有的「知识库目录」行，缺失时用 kb.path 补。
 */
export function ensureKbDescription(kb: { id: string; path?: string | null; description?: string | null }): string {
  const current = (kb.description ?? "").trim();
  if (current && !AUTO_DESC_PATTERNS.some((re) => re.test(current))) return current;

  const intro = buildVaultIntro(kb.id);
  if (!intro) return current;

  const dirLine = /知识库目录：(.+)/.exec(current)?.[1]?.trim() || (kb.path ?? "").trim();
  const next = dirLine ? `${intro}\n知识库目录：${dirLine}` : intro;
  if (next !== current) {
    run(`UPDATE knowledge_bases SET description = ? WHERE id = ?`, [next, kb.id]);
  }
  return next;
}
