// 知识库 Vault：把「本地 wiki」知识库绑定的目录包装成受沙箱约束的文件视图。
// ai-knowledge-base 技能要求先读 CLAUDE.md / README.md，再按库规则检索与写入；
// 这里提供路径解析、目录遍历、文本读取与关键词检索，供 kb_* 工具使用。
// 所有路径都相对知识库根目录，任何越界、隐藏目录、符号链接逃逸都会被拒绝。

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { getKnowledgeBase } from "../queries";
import { resolveWikiDir, resolveWikiDirForWrite } from "../knowledge-sync";
import { KB_RAW_CATEGORIES, rawCategoryOf } from "./skeleton";
import type { KnowledgeBase } from "../types";

export const KB_RULES_FILES = ["CLAUDE.md", "AGENTS.md"] as const;
export const KB_INDEX_FILE = "README.md";
export const KB_RAW_DIR = "Raw";
export const KB_META_FILES = new Set<string>([...KB_RULES_FILES, KB_INDEX_FILE]);

const HIDDEN_SEGMENTS = new Set([".obsidian", ".git", ".pi", "node_modules"]);
const TEXT_EXT = new Set([".md", ".markdown", ".txt"]);
const MAX_LIST_ENTRIES = 400;
const MAX_WALK_DEPTH = 4;
const READ_LIMIT = 128 * 1024;

export class KbVaultError extends Error {}

export interface KbVault {
  kb: KnowledgeBase;
  root: string;
  rulesPath: string | null;
  rulesName: string | null;
  indexPath: string | null;
  hasRules: boolean;
  hasIndex: boolean;
  initialized: boolean;
}

function realRoot(root: string): string {
  try {
    return realpathSync(root);
  } catch {
    return resolve(root);
  }
}

function assertInsideRoot(root: string, abs: string): void {
  const base = realRoot(root);
  // 目标存在时检查真实路径（防符号链接逃逸）；不存在时检查最近的已存在父目录。
  let probe = abs;
  while (!existsSync(probe)) {
    const parent = dirname(probe);
    if (parent === probe) break;
    probe = parent;
  }
  const real = realpathSync(probe);
  const rel = relative(base, real);
  if (rel.startsWith("..") || isAbsolute(rel)) {
    throw new KbVaultError(`路径越出知识库目录：${abs}`);
  }
}

function normalizeRel(input: string): string {
  const raw = (input ?? "").replace(/\\/g, "/").trim();
  if (!raw || raw === "/") return "";
  if (isAbsolute(raw)) throw new KbVaultError("只接受相对知识库根目录的路径");
  if (raw.includes("\0")) throw new KbVaultError("路径包含非法字符");
  const segs = raw.split("/").filter(Boolean);
  for (const seg of segs) {
    if (seg === "." || seg === "..") throw new KbVaultError("路径不允许包含 . 或 ..");
    if (seg.startsWith(".") || HIDDEN_SEGMENTS.has(seg)) {
      throw new KbVaultError(`路径包含受保护的隐藏目录：${seg}`);
    }
  }
  return segs.join("/");
}

/** 解析知识库绑定的 Vault；create=true 时目录不存在会自动创建。 */
export function resolveKbVault(kbId: string, options: { create?: boolean } = {}): KbVault | null {
  const kb = getKnowledgeBase(kbId);
  if (!kb || kb.category !== "local-wiki" || !kb.path?.trim()) return null;
  const root = options.create ? resolveWikiDirForWrite(kb.path) : resolveWikiDir(kb.path);
  if (!root) return null;

  let rulesName: string | null = null;
  for (const name of KB_RULES_FILES) {
    const candidate = join(root, name);
    if (!existsSync(candidate)) continue;
    try {
      assertInsideRoot(root, candidate);
      if (statSync(candidate).isFile()) {
        rulesName = name;
        break;
      }
    } catch {
      /* 指向库外的符号链接视为不存在 */
    }
  }
  let indexPath: string | null = null;
  const indexCandidate = join(root, KB_INDEX_FILE);
  if (existsSync(indexCandidate)) {
    try {
      assertInsideRoot(root, indexCandidate);
      if (statSync(indexCandidate).isFile()) indexPath = indexCandidate;
    } catch {
      indexPath = null;
    }
  }
  return {
    kb,
    root,
    rulesPath: rulesName ? join(root, rulesName) : null,
    rulesName,
    indexPath,
    hasRules: Boolean(rulesName),
    hasIndex: Boolean(indexPath),
    initialized: Boolean(rulesName && indexPath),
  };
}

export interface ResolvedVaultPath {
  abs: string;
  rel: string;
  exists: boolean;
  isDir: boolean;
}

/** 把相对路径解析为 Vault 内绝对路径，并做沙箱校验。 */
export function resolveVaultPath(vault: KbVault, rel: string): ResolvedVaultPath {
  const normalized = normalizeRel(rel);
  const abs = resolve(vault.root, normalized || ".");
  assertInsideRoot(vault.root, abs);
  const exists = existsSync(abs);
  return { abs, rel: normalized, exists, isDir: exists && statSync(abs).isDirectory() };
}

export function isRawPath(rel: string): boolean {
  return rel === KB_RAW_DIR || rel.startsWith(`${KB_RAW_DIR}/`);
}

export function hashText(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

function readText(abs: string, maxChars = READ_LIMIT): { text: string; truncated: boolean } {
  const buf = readFileSync(abs);
  const slice = buf.subarray(0, maxChars);
  return { text: slice.toString("utf8"), truncated: buf.length > maxChars };
}

/** 读取 Vault 内文本文件；非文本扩展名或目录会被拒绝。 */
export function readVaultText(vault: KbVault, rel: string, maxChars = 48 * 1024): {
  path: string;
  content: string;
  truncated: boolean;
  size: number;
} {
  const target = resolveVaultPath(vault, rel);
  if (!target.exists) throw new KbVaultError(`文件不存在：${target.rel || "/"}`);
  if (target.isDir) throw new KbVaultError(`目标是目录，不是文件：${target.rel}`);
  if (!TEXT_EXT.has(extname(target.abs).toLowerCase())) {
    throw new KbVaultError("只支持读取 Markdown / 文本文件（.md / .txt）");
  }
  const st = statSync(target.abs);
  const { text, truncated } = readText(target.abs, maxChars);
  return { path: target.rel, content: text, truncated, size: st.size };
}

export interface VaultEntry {
  path: string;
  type: "dir" | "file";
  size?: number;
}

/** 列出目录树（默认根目录，深度 ≤ 4，最多 400 项）。 */
export function listVaultTree(vault: KbVault, rel = "", maxDepth = MAX_WALK_DEPTH): VaultEntry[] {
  const start = resolveVaultPath(vault, rel);
  if (!start.exists) throw new KbVaultError(`目录不存在：${start.rel || "/"}`);
  if (!start.isDir) throw new KbVaultError(`不是目录：${start.rel}`);
  const out: VaultEntry[] = [];
  const walk = (dir: string, depth: number) => {
    if (depth > maxDepth || out.length >= MAX_LIST_ENTRIES) return;
    let names: string[];
    try {
      names = readdirSync(dir).sort();
    } catch {
      return;
    }
    for (const name of names) {
      if (out.length >= MAX_LIST_ENTRIES) return;
      if (name.startsWith(".") || HIDDEN_SEGMENTS.has(name)) continue;
      const abs = join(dir, name);
      try {
        assertInsideRoot(vault.root, abs);
      } catch {
        continue;
      }
      let st;
      try {
        st = statSync(abs);
      } catch {
        continue;
      }
      const relPath = relative(vault.root, abs).split(sep).join("/");
      if (st.isDirectory()) {
        out.push({ path: relPath, type: "dir" });
        walk(abs, depth + 1);
      } else if (st.isFile()) {
        out.push({ path: relPath, type: "file", size: st.size });
      }
    }
  };
  walk(start.abs, 0);
  return out;
}

export interface VaultSearchHit {
  path: string;
  title: string;
  score: number;
  snippet: string;
}

function titleOf(text: string, path: string): string {
  const heading = /^#{1,6}\s+(.+)$/m.exec(text);
  if (heading) return heading[1].trim();
  return basename(path).replace(/\.(md|markdown|txt)$/i, "");
}

function makeSnippet(text: string, index: number, length = 220): string {
  const start = Math.max(0, index - 80);
  const end = Math.min(text.length, index + length);
  return `${start > 0 ? "…" : ""}${text.slice(start, end).replace(/\s+/g, " ").trim()}${end < text.length ? "…" : ""}`;
}

/** 关键词检索：标题、正文命中计分，返回路径与片段。Raw/ 也可检索，但始终只读。 */
export function searchVault(vault: KbVault, query: string, limit = 20): VaultSearchHit[] {
  const q = query.trim();
  if (!q) return [];
  const terms = q
    .split(/[\s,，。;；、/|]+/)
    .map((s) => s.trim())
    .filter((s) => s.length >= 1)
    .slice(0, 12);
  const lowerQ = q.toLowerCase();
  const files = listVaultTree(vault, "", MAX_WALK_DEPTH).filter(
    (entry) => entry.type === "file" && TEXT_EXT.has(extname(entry.path).toLowerCase()),
  );
  const hits: VaultSearchHit[] = [];
  for (const file of files) {
    let text: string;
    try {
      text = readText(join(vault.root, file.path), READ_LIMIT).text;
    } catch {
      continue;
    }
    const lower = text.toLowerCase();
    let score = 0;
    let firstIndex = -1;
    if (lowerQ && lower.includes(lowerQ)) {
      score += 6;
      firstIndex = lower.indexOf(lowerQ);
    }
    const title = titleOf(text, file.path);
    if (title.toLowerCase().includes(lowerQ)) score += 4;
    for (const term of terms) {
      const t = term.toLowerCase();
      if (!t || t === lowerQ) continue;
      let idx = lower.indexOf(t);
      if (idx >= 0) {
        score += 1;
        if (firstIndex < 0) firstIndex = idx;
      }
      if (title.toLowerCase().includes(t)) score += 2;
      if (file.path.toLowerCase().includes(t)) score += 1;
    }
    if (score <= 0) continue;
    hits.push({
      path: file.path,
      title,
      score,
      snippet: firstIndex >= 0 ? makeSnippet(text, firstIndex) : makeSnippet(text, 0),
    });
  }
  return hits.sort((a, b) => b.score - a.score || a.path.localeCompare(b.path)).slice(0, limit);
}

/** 写入文件；Raw/ 为只读区，规则文件与普通笔记都允许（由提案门禁控制）。 */
export function writeVaultFile(vault: KbVault, rel: string, content: string): { path: string; bytes: number } {
  const target = resolveVaultPath(vault, rel);
  if (!target.rel) throw new KbVaultError("不能写入知识库根目录");
  if (isRawPath(target.rel)) throw new KbVaultError("Raw/ 是原始素材只读区，不能写入");
  if (target.exists && target.isDir) throw new KbVaultError(`目标是目录：${target.rel}`);
  mkdirSync(dirname(target.abs), { recursive: true });
  assertInsideRoot(vault.root, target.abs);
  writeFileSync(target.abs, content, "utf8");
  return { path: target.rel, bytes: Buffer.byteLength(content, "utf8") };
}

/** 供 Agent prompt 使用的知识库概况。 */
export function describeVault(vault: KbVault): string {
  return [
    `知识库：${vault.kb.name}（${vault.kb.id}）`,
    `根目录：${vault.root}`,
    `规则文件：${vault.rulesName ? `${vault.rulesName}（已存在，必须先读取并遵守）` : "缺失（按初始化流程生成 CLAUDE.md 与 README.md）"}`,
    `知识索引：${vault.hasIndex ? "README.md（已存在，检索前先读取）" : "缺失（按初始化流程生成）"}`,
  ].join("\n");
}

/** 规则与索引的现有内容，供路由在启动事件里附带展示。 */
export function vaultRulesSnapshot(vault: KbVault): { rules: string | null; rulesName: string | null; index: string | null } {
  const read = (abs: string | null) => {
    if (!abs) return null;
    try {
      return readText(abs, 32 * 1024).text;
    } catch {
      return null;
    }
  };
  return {
    rules: read(vault.rulesPath),
    rulesName: vault.rulesName,
    index: read(vault.indexPath),
  };
}

/**
 * 归档对话上传的附件：按文件名路由到 Raw 下的需求文档/接口文档/UI 设计稿/其他素材。
 * Raw 只进不出、不参与目录同步；后续由 parseRawFileToWiki 解析生成 Wiki 模块页。
 */
export function archiveChatAttachment(vault: KbVault, name: string, content: string): string | null {
  try {
    const category = rawCategoryOf(name);
    const rawDir = KB_RAW_CATEGORIES[category];
    const dir = join(vault.root, rawDir);
    mkdirSync(dir, { recursive: true });
    const safe =
      name
        .replace(/[\\/:*?"<>|\r\n]+/g, "-")
        .replace(/\.(md|markdown|txt)$/i, "")
        .trim()
        .slice(0, 60) || "附件";
    const ts = new Date().toISOString().slice(0, 16).replace(/[-:T]/g, "");
    const rel = `${rawDir}/${ts}-${safe}.md`;
    const file = join(vault.root, rel);
    if (!existsSync(file)) {
      writeFileSync(
        file,
        [
          "---",
          `title: 原始素材 · ${safe}`,
          "tags: [Raw, 上传归档]",
          `原文件名: ${name}`,
          `素材类型: ${category}`,
          `归档时间: ${new Date().toISOString()}`,
          "---",
          "",
          content,
          "",
        ].join("\n"),
      );
    }
    return rel;
  } catch {
    return null;
  }
}
