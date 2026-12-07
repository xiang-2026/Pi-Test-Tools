// 知识库目录骨架：Raw（原始素材，只进不出）+ Wiki（AI 解析后的笔记）+ 根目录元文件。
//
// 设计约定（2026-11 调整）：
// - 「复制本地文件夹」初始化时不再把原文复制进库，源目录只读解析，库内 Raw 保留为空骨架；
// - Wiki 是唯一检索入口，由 source-parse 按「目录名 + 文件名」生成模块页；
// - 「对话上传」场景把归档文件写入 Raw 对应子目录，再解析生成/更新 Wiki 页面。
//
// 空目录不参与 knowledge-sync 的 walk（只收文件），但在 Obsidian 中可见，
// 也用于约束 AI 的沉淀路由（CLAUDE.md 里写的 Wiki/项目功能模块 等路径真实存在）。

import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { KbVault } from "./vault";

export const KB_RAW_DIR = "Raw";
export const KB_WIKI_DIR = "Wiki";
export const KB_MODULE_DIR = "Wiki/项目功能模块";
export const KB_ATTACHMENT_DIR = "Wiki/附件";

/** Raw 下的素材分类：对话上传按文件名路由到对应目录。 */
export const KB_RAW_CATEGORIES = {
  prd: "Raw/需求文档/PRD",
  api: "Raw/接口文档",
  ui: "Raw/UI设计稿",
  other: "Raw/其他素材",
} as const;

export type KbRawCategory = keyof typeof KB_RAW_CATEGORIES;

/** 新建知识库时创建的完整骨架（顺序即 Obsidian 文件树展示顺序）。
 *  「相关文档」「测试相关」不预建：内容确实需要时由 CLAUDE.md 的沉淀路由按需创建。 */
export const KB_SKELETON_DIRS = [
  KB_RAW_CATEGORIES.prd,
  KB_RAW_CATEGORIES.api,
  KB_RAW_CATEGORIES.ui,
  KB_RAW_CATEGORIES.other,
  KB_MODULE_DIR,
  "Wiki/全局规则",
  KB_ATTACHMENT_DIR,
] as const;

export interface KbSkeletonResult {
  /** 本次实际创建的目录（相对库根）。 */
  created: string[];
  /** 已存在、无需创建的目录。 */
  existing: string[];
  errors: Array<{ path: string; error: string }>;
}

/**
 * 确保骨架目录存在。幂等：已存在的目录记为 existing，不报错。
 * 单个目录创建失败只记录 error，不抛出——骨架不全不应阻断建库。
 */
export function ensureVaultSkeleton(vault: KbVault): KbSkeletonResult {
  const result: KbSkeletonResult = { created: [], existing: [], errors: [] };
  for (const rel of KB_SKELETON_DIRS) {
    const abs = join(vault.root, rel);
    try {
      mkdirSync(abs, { recursive: true });
      result.created.push(rel);
    } catch (err) {
      result.errors.push({ path: rel, error: (err as Error).message || "创建目录失败" });
    }
  }
  return result;
}

/** 按上传文件名判断应归档到 Raw 的哪个子目录。 */
export function rawCategoryOf(name: string): KbRawCategory {
  const value = (name ?? "").toLowerCase();
  if (/prd|需求|requirement|spec/.test(value)) return "prd";
  if (/api|接口|swagger|openapi/.test(value)) return "api";
  if (/ui|设计|原型|figma|prototype|mockup/.test(value)) return "ui";
  return "other";
}
