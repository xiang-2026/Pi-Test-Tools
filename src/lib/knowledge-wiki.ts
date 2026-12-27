// 本地 wiki 页面、目录与链接：纯解析 + SQLite 存储。
// 存储模型对齐 WeKnora：
// - wiki_pages 保存当前版本的完整 Markdown、摘要、slug、source_refs/chunk_refs、in_links/out_links；
// - wiki_folders 保存目录树（邻接表 + 物化 path）；wiki_page_revisions 保存被替换版本；
// - 链接数组是检索/图谱的读模型，wiki_links 继续作为检索扩展的次级索引。
// 该模块同时被 knowledge-sync（写入）与 knowledge（检索扩展）使用，避免规则不一致。

import { createHash } from "node:crypto";
import { posix } from "node:path";
import { all, get, getDb, newId, nowIso, run } from "./db";

export interface WikiPageRef {
  path: string;
  title: string;
  basename: string;
  /** 别名（frontmatter aliases），用于 [[别名]] 形式链接的解析。 */
  aliases?: string[];
}

export interface WikiPageIndex {
  byPath: Map<string, WikiPageRef>;
  byTitle: Map<string, WikiPageRef[]>;
  byName: Map<string, WikiPageRef[]>;
  byAlias: Map<string, WikiPageRef[]>;
}

export interface ParsedImageRef {
  src: string;
  alt: string;
  raw: string;
}

export type WikiLinkKind = "wikilink" | "markdown" | "image";

export interface ParsedLinkRef {
  target: string;
  anchor?: string;
  alias?: string;
  kind: WikiLinkKind;
  raw: string;
}

export interface ResolvedWikiLink {
  toPath: string;
  kind: "wikilink" | "markdown";
  anchor?: string;
  alias?: string;
}

export interface WikiPageRecord {
  id: string;
  kb_id: string;
  project_id: string | null;
  path: string;
  slug: string;
  title: string;
  page_type: string;
  status: string;
  content: string;
  summary: string;
  aliases_json: string;
  parent_slug: string;
  folder_id: string;
  category_path_json: string;
  wiki_path: string;
  depth: number;
  sort_order: number;
  source_refs_json: string;
  chunk_refs_json: string;
  in_links_json: string;
  out_links_json: string;
  page_metadata: string;
  content_hash: string;
  metadata_json: string | null;
  version: number;
  last_edit_source: string;
  last_editor_id: string;
  created_at: string | null;
  updated_at: string;
  deleted_at: string | null;
  match_rank?: number;
}

export interface WikiFolderRecord {
  id: string;
  kb_id: string;
  project_id: string | null;
  parent_id: string;
  name: string;
  path: string;
  depth: number;
  sort_order: number;
  created_at: string;
  updated_at: string;
  deleted_at: string | null;
}

export interface WikiPageDetail extends WikiPageRecord {
  in_link_titles: Record<string, string>;
  out_link_titles: Record<string, string>;
  /** 正文中解析不到目标页面的 [[链接]]（悬空链接），供工作台提示并一键补建。 */
  dangling_links: string[];
}

export const WIKI_PAGE_TYPE_DOCUMENT = "document";
export const WIKI_STATUS_PUBLISHED = "published";
export const WIKI_EDIT_SOURCE_PIPELINE = "pipeline";
export const WIKI_REVISION_KEEP = 50;

function key(value: string): string {
  return value.trim().toLowerCase();
}

function parseJsonArray(value: string | null | undefined): string[] {
  if (!value) return [];
  try {
    const parsed = JSON.parse(value) as unknown;
    return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === "string" && Boolean(item.trim())) : [];
  } catch {
    return [];
  }
}

function parseJsonObject(value: string | null | undefined): Record<string, unknown> {
  if (!value) return {};
  try {
    const parsed = JSON.parse(value) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

function uniqueStrings(values: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const value of values) {
    const trimmed = value.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

/** 统一成正斜杠、去掉前导 ./ 的相对路径；空结果表示根目录。 */
export function normalizeWikiPath(input: string): string {
  const raw = input.trim().replace(/\\/g, "/").replace(/^\.\/+/, "").replace(/^\/+/, "");
  if (!raw) return "";
  const normalized = posix.normalize(raw);
  return normalized === "." ? "" : normalized.replace(/^\/+/, "");
}

export function splitAnchor(target: string): { path: string; anchor?: string } {
  const index = target.indexOf("#");
  if (index < 0) return { path: target.trim() };
  return {
    path: target.slice(0, index).trim(),
    anchor: target.slice(index + 1).trim() || undefined,
  };
}

export function pageName(path: string): string {
  const base = posix.basename(normalizeWikiPath(path));
  const dot = base.lastIndexOf(".");
  return dot > 0 ? base.slice(0, dot) : base;
}

export function pageDir(path: string): string {
  const dir = posix.dirname(normalizeWikiPath(path));
  return dir === "." ? "" : dir;
}

export function resolveRelativeWikiPath(fromPath: string, target: string): string {
  const raw = target.trim().replace(/\\/g, "/");
  if (raw.startsWith("/")) return normalizeWikiPath(raw);
  return normalizeWikiPath(posix.join(pageDir(fromPath), raw));
}

export function isExternalTarget(target: string): boolean {
  return /^(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(target.trim());
}

export function parseFrontmatter(text: string): Record<string, string> {
  const normalized = text.replace(/\r\n/g, "\n");
  const match = normalized.match(/^---\n([\s\S]*?)\n---\n?/);
  if (!match) return {};
  const meta: Record<string, string> = {};
  let lastKey: string | null = null;
  for (const line of match[1].split("\n")) {
    const trimmed = line.trim();
    // YAML 列表续行（`- item`）归属上一个键：tags/aliases 合并为逗号分隔
    const item = trimmed.match(/^-\s+(.+)$/);
    if (item && lastKey) {
      meta[lastKey] = meta[lastKey] ? `${meta[lastKey]},${item[1]}` : item[1];
      continue;
    }
    const index = line.indexOf(":");
    if (index <= 0) continue;
    const name = line.slice(0, index).trim().toLowerCase();
    const value = line.slice(index + 1).trim().replace(/^["']|["']$/g, "");
    if (name) {
      meta[name] = value;
      lastKey = name;
    }
  }
  return meta;
}

/** 页面标题：frontmatter.title → 首个一级标题 → 文件名。 */
export function titleFromMarkdown(text: string, fallback: string): string {
  const meta = parseFrontmatter(text);
  if (meta.title) return meta.title;
  const body = text.replace(/^---\n[\s\S]*?\n---\n?/, "");
  const heading = body.match(/^\s*#\s+(.+)$/m);
  return heading ? heading[1].trim() : fallback;
}

/** 一行摘要：优先 frontmatter.summary，否则取第一个非标题段落。 */
export function summarizeWikiContent(text: string, fallback = ""): string {
  const meta = parseFrontmatter(text);
  if (meta.summary) return meta.summary.slice(0, 200);
  const body = text.replace(/^---\n[\s\S]*?\n---\n?/, "");
  for (const raw of body.split("\n")) {
    const line = raw.trim();
    if (!line || line.startsWith("#") || line.startsWith("```")) continue;
    const clean = line
      .replace(/!\[[^\]]*\]\([^)]*\)/g, "")
      .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
      .replace(/[`*_>#]/g, "")
      .replace(/\s+/g, " ")
      .trim();
    if (clean) return clean.slice(0, 200);
  }
  return fallback.slice(0, 200);
}

export function aliasesFromMarkdown(text: string): string[] {
  const meta = parseFrontmatter(text);
  const raw = meta.aliases ?? meta.alias ?? "";
  return uniqueStrings(raw.split(/[,，、;；]/).map((item) => item.trim()).filter(Boolean));
}

/** 标签：frontmatter.tags 支持 YAML 列表（`- a`）或逗号分隔字符串；兼容 #tag 行内形式。 */
export function tagsFromMarkdown(text: string): string[] {
  const meta = parseFrontmatter(text);
  const raw = meta.tags ?? meta.tag ?? "";
  const tags = new Set<string>();
  for (const item of raw.split(/[\n,，、;；]+/)) {
    const tag = item.trim().replace(/^-\s*/, "").replace(/^#/, "").replace(/^\[+/, "").replace(/\]+$/, "").trim();
    if (tag) tags.add(tag);
  }
  for (const match of text.matchAll(/(?:^|\s)#([\p{L}\p{N}_/-]{2,40})/gu)) {
    tags.add(match[1]);
  }
  return uniqueStrings([...tags]).slice(0, 20);
}

/** 剥离 frontmatter，返回正文（用于页面 content 存储，避免渲染出 --- 块）。 */
export function stripFrontmatter(text: string): string {
  return text.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, "").trim();
}

export interface MarkdownSection {
  matched: boolean;
  /** 实际命中的标题原文（查询可能是前缀 / 包含匹配）。 */
  matchedHeading?: string;
  /** 小节正文（含标题行，到下一个同级或更高级标题为止；代码块内的 # 行不算标题）。 */
  text: string;
  /** 全文标题清单，未命中时供调用方回显、让模型自纠错。 */
  headings: string[];
}

const HEADING_LINE_RE = /^(#{1,6})\s+(.+?)\s*#*\s*$/;

/**
 * 按标题截取 Markdown 小节：给 Agent「只读这一节」的能力，避免为一个小节把整篇 48K 塞进上下文。
 * 标题匹配依次尝试：全等 → 标题包含查询 → 查询包含标题（≥2 字）。
 */
export function extractMarkdownSection(markdown: string, heading: string): MarkdownSection {
  const lines = markdown.replace(/\r\n/g, "\n").split("\n");
  const target = heading.trim().replace(/^#+\s*/, "").toLowerCase();
  const headings: string[] = [];
  const found: Array<{ index: number; level: number; text: string }> = [];
  let inFence = false;
  for (let i = 0; i < lines.length; i++) {
    if (/^```/.test(lines[i])) inFence = !inFence;
    if (inFence) continue;
    const m = HEADING_LINE_RE.exec(lines[i]);
    if (!m) continue;
    const text = m[2].trim();
    headings.push(text);
    found.push({ index: i, level: m[1].length, text });
  }
  if (!target) return { matched: false, text: "", headings };
  const lowerOf = (text: string) => text.toLowerCase();
  const hit =
    found.find((h) => lowerOf(h.text) === target) ??
    found.find((h) => lowerOf(h.text).includes(target)) ??
    found.find((h) => h.text.length >= 2 && target.includes(lowerOf(h.text)));
  if (!hit) return { matched: false, text: "", headings };

  let end = lines.length;
  inFence = false;
  for (let i = hit.index + 1; i < lines.length; i++) {
    if (/^```/.test(lines[i])) inFence = !inFence;
    if (inFence) continue;
    const m = HEADING_LINE_RE.exec(lines[i]);
    if (m && m[1].length <= hit.level) {
      end = i;
      break;
    }
  }
  return { matched: true, matchedHeading: hit.text, text: lines.slice(hit.index, end).join("\n").trim(), headings };
}

/** 生成 Obsidian 风格 frontmatter（title/tags/aliases/summary）。 */
export function buildFrontmatter(fields: {
  title?: string;
  tags?: string[];
  aliases?: string[];
  summary?: string;
}): string {
  const lines = ["---"];
  if (fields.title?.trim()) lines.push(`title: ${fields.title.trim().replace(/\n/g, " ")}`);
  const tags = uniqueStrings(fields.tags ?? []);
  if (tags.length) lines.push(`tags:\n${tags.map((tag) => `  - ${tag}`).join("\n")}`);
  const aliases = uniqueStrings(fields.aliases ?? []);
  if (aliases.length) lines.push(`aliases:\n${aliases.map((alias) => `  - ${alias}`).join("\n")}`);
  if (fields.summary?.trim()) lines.push(`summary: ${fields.summary.trim().replace(/\n/g, " ")}`);
  lines.push("---");
  return lines.join("\n");
}

/** 目录路径（不含文件名）。 */
export function wikiFolderSegments(path: string): string[] {
  return pageDir(path).split("/").filter(Boolean);
}

/** 页面 slug：document/相对路径，保留中文，空格等转连字符。 */
export function wikiSlugForPath(path: string): string {
  const withoutExt = normalizeWikiPath(path).replace(/\.[a-z0-9]{1,8}$/i, "");
  const slug = withoutExt
    .split("/")
    .map((segment) =>
      segment
        .normalize("NFKC")
        .toLowerCase()
        .replace(/[^\p{L}\p{N}-]+/gu, "-")
        .replace(/-+/g, "-")
        .replace(/^-|-$/g, ""),
    )
    .filter(Boolean)
    .join("/");
  return `${WIKI_PAGE_TYPE_DOCUMENT}/${slug || "page"}`.slice(0, 200);
}

export function buildWikiPath(pageType: string, categoryPath: string[], display: string): string {
  return [pageType.trim(), ...categoryPath.filter(Boolean), display.trim()]
    .filter(Boolean)
    .join("/")
    .slice(0, 1000);
}

function uniqueWikiSlug(kbId: string, base: string, excludeId = ""): string {
  let slug = base;
  let index = 2;
  while (
    get<{ id: string }>(
      `SELECT id FROM wiki_pages WHERE kb_id = ? AND slug = ? AND deleted_at IS NULL AND id <> ?`,
      [kbId, slug, excludeId],
    )
  ) {
    slug = `${base}-${index}`;
    index += 1;
  }
  return slug;
}

// 图片：Markdown 图片语法 + Obsidian 嵌入语法 ![[image.png]]。
const IMAGE_MD_RE = /!\[([^\]]*)\]\(([^)\s]+)(?:\s+["'][^"']*["'])?\)/g;
const IMAGE_EMBED_RE = /!\[\[([^\]|#]+)(?:#([^\]|]+))?(?:\|([^\]]+))?\]\]/g;
// 链接：排除图片与嵌入（![[...]]），只保留普通 wikilink / Markdown link。
const WIKI_LINK_RE = /(?<!!)\[\[([^\]|#]+)(?:#([^\]|]+))?(?:\|([^\]]+))?\]\]/g;
const MD_LINK_RE = /(?<!!)\[([^\]]*)\]\(([^)\s]+)(?:\s+["'][^"']*["'])?\)/g;

/** 代码块/行内代码里的示例链接不参与 wiki 图。 */
function withoutCode(markdown: string): string {
  return markdown.replace(/```[\s\S]*?```/g, "").replace(/`[^`\n]*`/g, "");
}

export function extractImageRefs(markdown: string): ParsedImageRef[] {
  const text = withoutCode(markdown);
  const out: ParsedImageRef[] = [];
  const seen = new Set<string>();
  const push = (image: ParsedImageRef) => {
    if (!image.src || seen.has(image.raw)) return;
    seen.add(image.raw);
    out.push(image);
  };
  for (const match of text.matchAll(IMAGE_MD_RE)) {
    push({ src: match[2], alt: match[1] ?? "", raw: match[0] });
  }
  for (const match of text.matchAll(IMAGE_EMBED_RE)) {
    push({ src: match[1], alt: match[3] ?? match[1], raw: match[0] });
  }
  return out;
}

export function extractLinkRefs(markdown: string): ParsedLinkRef[] {
  const text = withoutCode(markdown);
  const out: ParsedLinkRef[] = [];
  const seen = new Set<string>();
  const push = (link: ParsedLinkRef) => {
    if (!link.target || isExternalTarget(link.target)) return;
    const dedupeKey = `${link.kind}|${link.target}|${link.anchor ?? ""}`;
    if (seen.has(dedupeKey)) return;
    seen.add(dedupeKey);
    out.push(link);
  };
  for (const match of text.matchAll(WIKI_LINK_RE)) {
    push({
      target: match[1].trim(),
      anchor: match[2]?.trim() || undefined,
      alias: match[3]?.trim() || undefined,
      kind: "wikilink",
      raw: match[0],
    });
  }
  for (const match of text.matchAll(MD_LINK_RE)) {
    const target = match[2].trim();
    if (target.startsWith("#")) continue;
    push({
      target,
      alias: match[1].trim() || undefined,
      kind: "markdown",
      raw: match[0],
    });
  }
  return out;
}

function pushIndex(map: Map<string, WikiPageRef[]>, indexKey: string, ref: WikiPageRef): void {
  if (!indexKey) return;
  const list = map.get(indexKey);
  if (list) list.push(ref);
  else map.set(indexKey, [ref]);
}

/** Obsidian 解析规则：同名候选取路径段最少者，相同则按路径字典序。 */
function bestWikiCandidate(refs: WikiPageRef[]): WikiPageRef {
  return [...refs].sort((a, b) => {
    const segA = a.path.split("/").length;
    const segB = b.path.split("/").length;
    if (segA !== segB) return segA - segB;
    return a.path.localeCompare(b.path);
  })[0];
}

export function buildPageIndex(pages: WikiPageRef[]): WikiPageIndex {
  const byPath = new Map<string, WikiPageRef>();
  const byTitle = new Map<string, WikiPageRef[]>();
  const byName = new Map<string, WikiPageRef[]>();
  const byAlias = new Map<string, WikiPageRef[]>();
  for (const page of pages) {
    const path = normalizeWikiPath(page.path);
    if (!path) continue;
    const ref: WikiPageRef = { ...page, path };
    if (!byPath.has(key(path))) byPath.set(key(path), ref);
    if (page.title) pushIndex(byTitle, key(page.title), ref);
    const name = pageName(path);
    if (name) pushIndex(byName, key(name), ref);
    for (const alias of page.aliases ?? []) {
      const aliasKey = key(alias);
      if (aliasKey) pushIndex(byAlias, aliasKey, ref);
    }
  }
  return { byPath, byTitle, byName, byAlias };
}

/** 把 [[Page]]、[[Page#标题]]、[文本](相对路径.md) 解析成当前知识库内的页面路径（Obsidian 最短路径优先）。 */
export function resolveWikiTarget(target: string, fromPath: string, index: WikiPageIndex): string | null {
  const { path } = splitAnchor(target);
  const raw = path.split("?")[0].trim();
  if (!raw) return null;

  if (raw.includes("/") || /\.[a-z0-9]{1,8}$/i.test(raw)) {
    const relative = resolveRelativeWikiPath(fromPath, raw.startsWith("/") ? raw.slice(1) : raw);
    const hit = index.byPath.get(key(relative)) ?? index.byPath.get(key(`${relative}.md`));
    if (hit) return hit.path;
  }

  const candidates: WikiPageRef[] = [];
  const normalized = key(raw);
  for (const list of [index.byName.get(normalized), index.byTitle.get(normalized), index.byAlias.get(normalized)]) {
    if (list) candidates.push(...list);
  }
  const byPathHit = index.byPath.get(normalized) ?? index.byPath.get(key(`${normalizeWikiPath(raw)}.md`));
  if (byPathHit) candidates.push(byPathHit);
  if (!candidates.length) return null;
  return bestWikiCandidate(candidates).path;
}

export function resolveLinks(links: ParsedLinkRef[], fromPath: string, index: WikiPageIndex): ResolvedWikiLink[] {
  const out: ResolvedWikiLink[] = [];
  const seen = new Set<string>();
  for (const link of links) {
    if (link.kind === "image") continue;
    const toPath = resolveWikiTarget(link.target, fromPath, index);
    if (!toPath || toPath === fromPath) continue;
    const dedupeKey = `${toPath}|${link.kind}|${link.anchor ?? ""}`;
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    out.push({ toPath, kind: link.kind, anchor: link.anchor, alias: link.alias });
  }
  return out;
}

// ---------- 目录 ----------

export function ensureWikiFolder(
  kbId: string,
  projectId: string | null,
  segments: string[],
): { id: string; categoryPath: string[]; depth: number } {
  let parentId = "";
  let folderId = "";
  const cleaned = segments.map((segment) => segment.trim()).filter(Boolean);
  for (let index = 0; index < cleaned.length; index += 1) {
    const name = cleaned[index];
    const path = cleaned.slice(0, index + 1).join("/");
    const existing = get<{ id: string; deleted_at: string | null }>(
      `SELECT id, deleted_at FROM wiki_folders WHERE kb_id = ? AND parent_id = ? AND name = ?`,
      [kbId, parentId, name],
    );
    if (existing) {
      folderId = existing.id;
      if (existing.deleted_at) {
        run(`UPDATE wiki_folders SET deleted_at = NULL, updated_at = ? WHERE id = ?`, [nowIso(), existing.id]);
      }
    } else {
      folderId = newId("wfd");
      run(
        `INSERT INTO wiki_folders (id, kb_id, project_id, parent_id, name, path, depth, sort_order, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, ?)`,
        [folderId, kbId, projectId, parentId, name, path, index + 1, nowIso(), nowIso()],
      );
    }
    parentId = folderId;
  }
  return { id: cleaned.length ? folderId : "", categoryPath: cleaned, depth: cleaned.length };
}

// ---------- 页面写入/版本 ----------

export interface SaveWikiPageInput {
  kbId: string;
  projectId: string | null;
  path: string;
  title: string;
  content: string;
  summary?: string;
  pageType?: string;
  status?: string;
  aliases?: string[];
  tags?: string[];
  sourceRefs?: string[];
  chunkRefs?: string[];
  contentHash?: string;
  metadata?: Record<string, unknown> | null;
  pageMeta?: Record<string, unknown> | null;
  editSource?: string;
  editorId?: string;
  /** 原始 frontmatter（key-value），用于 Obsidian 风格属性面板展示。 */
  frontmatter?: Record<string, string>;
}

export interface SaveWikiPageResult {
  id: string;
  slug: string;
  path: string;
  version: number;
  changed: boolean;
}

const PAGE_COLUMNS = `id, kb_id, project_id, path, slug, title, page_type, status, content, summary,
  aliases_json, parent_slug, folder_id, category_path_json, wiki_path, depth, sort_order,
  source_refs_json, chunk_refs_json, in_links_json, out_links_json, page_metadata,
  content_hash, metadata_json, version, last_edit_source, last_editor_id, created_at, updated_at, deleted_at`;

/** 写入当前页面版本；内容可见字段变化时写 revision 并 bump version。 */
export function saveWikiPage(input: SaveWikiPageInput): SaveWikiPageResult {
  const path = normalizeWikiPath(input.path);
  const existing = getWikiPage(input.kbId, path);
  const title = input.title.trim() || existing?.title || pageName(path);
  const content = input.content ?? "";
  const pageType = input.pageType ?? existing?.page_type ?? WIKI_PAGE_TYPE_DOCUMENT;
  const status = input.status ?? existing?.status ?? WIKI_STATUS_PUBLISHED;
  const summary =
    input.summary ??
    (existing && existing.content === content ? existing.summary : summarizeWikiContent(content, title));
  const aliases = input.aliases ?? (existing ? parseJsonArray(existing.aliases_json) : aliasesFromMarkdown(content));
  const folder = ensureWikiFolder(input.kbId, input.projectId, wikiFolderSegments(path));
  const slug = existing?.slug?.trim() || uniqueWikiSlug(input.kbId, wikiSlugForPath(path), existing?.id);
  const sourceRefs = input.sourceRefs ?? (existing ? parseJsonArray(existing.source_refs_json) : [`${path}|${title}`]);
  const chunkRefs = input.chunkRefs ?? (existing ? parseJsonArray(existing.chunk_refs_json) : []);
  const metadata = input.metadata ?? parseJsonObject(existing?.metadata_json);
  const mergedPageMeta = parseJsonObject(existing?.page_metadata);
  if (input.pageMeta) Object.assign(mergedPageMeta, input.pageMeta);
  const tags = uniqueStrings(input.tags ?? []);
  if (tags.length) mergedPageMeta.tags = tags;
  if (input.frontmatter && Object.keys(input.frontmatter).length) mergedPageMeta.frontmatter = input.frontmatter;
  const pageMeta = mergedPageMeta;
  const contentHash = input.contentHash ?? createHash("sha256").update(content).digest("hex");
  const wikiPath = buildWikiPath(pageType, folder.categoryPath, title);
  const aliasesJson = JSON.stringify(uniqueStrings(aliases));
  const changed =
    !existing ||
    Boolean(existing.deleted_at) ||
    existing.title !== title ||
    existing.content !== content ||
    existing.summary !== summary ||
    existing.page_type !== pageType ||
    existing.status !== status ||
    existing.aliases_json !== aliasesJson;
  const version = existing ? existing.version + (changed ? 1 : 0) : 1;
  const timestamp = nowIso();
  const id = existing?.id ?? newId("wp");
  const editSource = input.editSource ?? (changed ? WIKI_EDIT_SOURCE_PIPELINE : existing?.last_edit_source ?? WIKI_EDIT_SOURCE_PIPELINE);
  const editorId = input.editorId ?? existing?.last_editor_id ?? "";

  if (changed && existing && existing.content) {
    run(
      `INSERT OR IGNORE INTO wiki_page_revisions
       (id, kb_id, project_id, page_id, slug, version, title, page_type, status, content, summary, aliases_json, edit_source, editor_id, edited_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        newId("wrev"),
        input.kbId,
        existing.project_id,
        existing.id,
        existing.slug,
        existing.version,
        existing.title,
        existing.page_type,
        existing.status,
        existing.content,
        existing.summary,
        existing.aliases_json,
        existing.last_edit_source || WIKI_EDIT_SOURCE_PIPELINE,
        existing.last_editor_id,
        existing.updated_at || timestamp,
        timestamp,
      ],
    );
  }

  const inLinksJson = existing?.in_links_json ?? "[]";
  const outLinksJson = existing?.out_links_json ?? "[]";
  if (existing) {
    run(
      `UPDATE wiki_pages SET
         project_id = ?, slug = ?, title = ?, page_type = ?, status = ?, content = ?, summary = ?,
         aliases_json = ?, folder_id = ?, category_path_json = ?, wiki_path = ?, depth = ?,
         source_refs_json = ?, chunk_refs_json = ?, in_links_json = ?, out_links_json = ?,
         page_metadata = ?, content_hash = ?, metadata_json = ?, version = ?,
         last_edit_source = ?, last_editor_id = ?, updated_at = ?, deleted_at = NULL
       WHERE id = ?`,
      [
        input.projectId,
        slug,
        title,
        pageType,
        status,
        content,
        summary,
        aliasesJson,
        folder.id,
        JSON.stringify(folder.categoryPath),
        wikiPath,
        folder.depth,
        JSON.stringify(uniqueStrings(sourceRefs)),
        JSON.stringify(uniqueStrings(chunkRefs)),
        inLinksJson,
        outLinksJson,
        JSON.stringify(pageMeta),
        contentHash,
        JSON.stringify(metadata),
        version,
        editSource,
        editorId,
        timestamp,
        existing.id,
      ],
    );
  } else {
    run(
      `INSERT INTO wiki_pages (${PAGE_COLUMNS})
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        id,
        input.kbId,
        input.projectId,
        path,
        slug,
        title,
        pageType,
        status,
        content,
        summary,
        aliasesJson,
        "",
        folder.id,
        JSON.stringify(folder.categoryPath),
        wikiPath,
        folder.depth,
        0,
        JSON.stringify(uniqueStrings(sourceRefs)),
        JSON.stringify(uniqueStrings(chunkRefs)),
        "[]",
        "[]",
        JSON.stringify(pageMeta),
        contentHash,
        JSON.stringify(metadata),
        1,
        editSource,
        editorId,
        timestamp,
        timestamp,
        null,
      ],
    );
  }

  if (changed) pruneWikiRevisions(input.kbId, id);
  return { id, slug, path, version, changed };
}

export function pruneWikiRevisions(kbId: string, pageId: string): void {
  run(
    `DELETE FROM wiki_page_revisions
     WHERE kb_id = ? AND page_id = ?
       AND id NOT IN (
         SELECT id FROM wiki_page_revisions WHERE kb_id = ? AND page_id = ?
         ORDER BY version DESC LIMIT ?
       )`,
    [kbId, pageId, kbId, pageId, WIKI_REVISION_KEEP],
  );
}

// ---------- 旧库回填 ----------

function chunksForSource(kbId: string, sourceRef: string): Array<{ id: string; content: string }> {
  return all<{ id: string; content: string }>(
    `SELECT id, content FROM knowledge_chunks
     WHERE knowledge_base_id = ? AND source_ref = ? AND source_type = 'wiki'
     ORDER BY rowid ASC`,
    [kbId, sourceRef],
  );
}

/**
 * 为旧库回填 WeKnora 页面字段：
 * - 已有 wiki_pages 但缺 slug/content/summary 的行，从该页 chunks 拼出完整内容；
 * - 只有 wiki chunks、没有 wiki_pages 的旧库，按 source_ref 生成页面行。
 */
export function ensureWikiBackfill(kbId: string): void {
  const kb = get<{ project_id: string | null }>(`SELECT project_id FROM knowledge_bases WHERE id = ?`, [kbId]);
  if (!kb) return;
  const pages = all<WikiPageRecord>(
    `SELECT ${PAGE_COLUMNS} FROM wiki_pages
     WHERE kb_id = ? AND (slug = '' OR content = '' OR wiki_path = '' OR title = '')`,
    [kbId],
  );
  for (const page of pages) {
    const chunks = chunksForSource(kbId, page.path);
    const content = page.content || chunks.map((chunk) => chunk.content).join("\n\n");
    const title = page.title || titleFromMarkdown(content, pageName(page.path));
    const folder = ensureWikiFolder(kbId, kb.project_id, wikiFolderSegments(page.path));
    const slug = page.slug || uniqueWikiSlug(kbId, wikiSlugForPath(page.path), page.id);
    const summary = page.summary || summarizeWikiContent(content, title);
    const aliases = page.aliases_json && page.aliases_json !== "[]" ? page.aliases_json : JSON.stringify(aliasesFromMarkdown(content));
    const sourceRefs = page.source_refs_json && page.source_refs_json !== "[]"
      ? page.source_refs_json
      : JSON.stringify([`${page.path}|${title}`]);
    const chunkRefs = page.chunk_refs_json && page.chunk_refs_json !== "[]"
      ? page.chunk_refs_json
      : JSON.stringify(chunks.map((chunk) => chunk.id));
    const contentHash = page.content_hash || createHash("sha256").update(content).digest("hex");
    run(
      `UPDATE wiki_pages SET
         slug = ?, title = ?, content = ?, summary = ?, aliases_json = ?,
         folder_id = ?, category_path_json = ?, wiki_path = ?, depth = ?,
         source_refs_json = ?, chunk_refs_json = ?, content_hash = ?, updated_at = ?
       WHERE id = ?`,
      [
        slug,
        title,
        content,
        summary,
        aliases,
        folder.id,
        JSON.stringify(folder.categoryPath),
        buildWikiPath(page.page_type || WIKI_PAGE_TYPE_DOCUMENT, folder.categoryPath, title),
        folder.depth,
        sourceRefs,
        chunkRefs,
        contentHash,
        nowIso(),
        page.id,
      ],
    );
  }

  const orphanSources = all<{ source_ref: string }>(
    `SELECT DISTINCT source_ref FROM knowledge_chunks
     WHERE knowledge_base_id = ? AND source_type = 'wiki' AND source_ref IS NOT NULL AND source_ref <> ''
       AND source_ref NOT IN (SELECT path FROM wiki_pages WHERE kb_id = ?)`,
    [kbId, kbId],
  );
  for (const source of orphanSources) {
    const chunks = chunksForSource(kbId, source.source_ref);
    const content = chunks.map((chunk) => chunk.content).join("\n\n");
    if (!content.trim()) continue;
    const title = titleFromMarkdown(content, pageName(source.source_ref));
    saveWikiPage({
      kbId,
      projectId: kb.project_id,
      path: source.source_ref,
      title,
      content,
      summary: summarizeWikiContent(content, title),
      aliases: aliasesFromMarkdown(content),
      sourceRefs: [`${source.source_ref}|${title}`],
      chunkRefs: chunks.map((chunk) => chunk.id),
      contentHash: createHash("sha256").update(content).digest("hex"),
      metadata: {},
      pageMeta: {},
    });
  }

  rebuildWikiPageLinks(kbId);
}

// ---------- 链接重建 ----------

/** 从页面内容重新计算 out_links/in_links，并同步 wiki_links 检索索引。 */
export function rebuildWikiPageLinks(kbId: string): { pages: number; links: number } {
  const pages = all<{ path: string; slug: string; title: string; content: string; aliases_json: string }>(
    `SELECT path, slug, title, content, aliases_json FROM wiki_pages WHERE kb_id = ? AND deleted_at IS NULL`,
    [kbId],
  );
  if (!pages.length) return { pages: 0, links: 0 };
  const index = buildPageIndex(
    pages.map((page) => ({
      path: page.path,
      title: page.title,
      basename: pageName(page.path),
      aliases: parseJsonArray(page.aliases_json),
    })),
  );
  const slugByPath = new Map(pages.map((page) => [page.path, page.slug]));
  const outByPath = new Map<string, string[]>();
  const inBySlug = new Map<string, Set<string>>();
  let linkCount = 0;

  for (const page of pages) {
    const resolved = resolveLinks(extractLinkRefs(page.content), page.path, index);
    const outSlugs = uniqueStrings(
      resolved.map((link) => slugByPath.get(link.toPath) ?? "").filter(Boolean),
    );
    outByPath.set(page.path, outSlugs);
    linkCount += outSlugs.length;
    replaceWikiLinks(kbId, page.path, resolved);
    for (const slug of outSlugs) {
      const sources = inBySlug.get(slug) ?? new Set<string>();
      sources.add(page.slug);
      inBySlug.set(slug, sources);
    }
  }

  const db = getDb();
  db.exec("BEGIN");
  try {
    for (const page of pages) {
      run(`UPDATE wiki_pages SET out_links_json = ?, in_links_json = ?, updated_at = ? WHERE kb_id = ? AND id = ?`, [
        JSON.stringify(outByPath.get(page.path) ?? []),
        JSON.stringify([...(inBySlug.get(page.slug) ?? [])]),
        nowIso(),
        kbId,
        get<{ id: string }>(`SELECT id FROM wiki_pages WHERE kb_id = ? AND path = ?`, [kbId, page.path])?.id ?? "",
      ]);
    }
    db.exec("COMMIT");
  } catch (err) {
    try {
      db.exec("ROLLBACK");
    } catch {
      /* 事务已结束 */
    }
    throw err;
  }
  return { pages: pages.length, links: linkCount };
}

// ---------- 查询 ----------

export function getWikiPage(kbId: string, path: string): WikiPageRecord | undefined {
  return get<WikiPageRecord>(
    `SELECT ${PAGE_COLUMNS} FROM wiki_pages WHERE kb_id = ? AND path = ?`,
    [kbId, normalizeWikiPath(path)],
  );
}

export function getWikiPageBySlug(kbId: string, slug: string): WikiPageRecord | undefined {
  return get<WikiPageRecord>(
    `SELECT ${PAGE_COLUMNS} FROM wiki_pages WHERE kb_id = ? AND slug = ? AND deleted_at IS NULL`,
    [kbId, slug],
  );
}

export function listWikiPages(kbId: string): Array<{ path: string; title: string }> {
  return all<{ path: string; title: string }>(
    `SELECT path, title FROM wiki_pages WHERE kb_id = ? AND deleted_at IS NULL ORDER BY path ASC`,
    [kbId],
  );
}

export function getWikiPageDetail(kbId: string, slug: string): WikiPageDetail | undefined {
  const page = getWikiPageBySlug(kbId, slug);
  if (!page) return undefined;
  const allPages = all<{ path: string; slug: string; title: string; aliases_json: string }>(
    `SELECT path, slug, title, aliases_json FROM wiki_pages WHERE kb_id = ? AND deleted_at IS NULL`,
    [kbId],
  );
  const titleBySlug = new Map(allPages.map((item) => [item.slug, item.title]));
  const inLinkTitles = Object.fromEntries(parseJsonArray(page.in_links_json).map((s) => [s, titleBySlug.get(s) ?? s]));
  const outLinkTitles = Object.fromEntries(parseJsonArray(page.out_links_json).map((s) => [s, titleBySlug.get(s) ?? s]));

  // 悬空链接：正文中出现、但按 Obsidian 规则解析不到目标页面的引用。
  const index = buildPageIndex(
    allPages.map((item) => ({
      path: item.path,
      title: item.title,
      basename: pageName(item.path),
      aliases: parseJsonArray(item.aliases_json),
    })),
  );
  const dangling = new Map<string, string>();
  for (const link of extractLinkRefs(stripFrontmatter(page.content))) {
    if (link.kind === "image") continue;
    const resolved = resolveWikiTarget(link.target, page.path, index);
    if (resolved && resolved !== page.path) continue;
    const display = link.alias?.trim() || link.target.trim();
    if (display && !dangling.has(display)) dangling.set(display, display);
  }
  return { ...page, in_link_titles: inLinkTitles, out_link_titles: outLinkTitles, dangling_links: [...dangling.keys()] };
}

// ---------- wiki_links 检索索引 ----------

export function replaceWikiLinks(kbId: string, fromPath: string, links: ResolvedWikiLink[]): void {
  run(`DELETE FROM wiki_links WHERE kb_id = ? AND from_path = ?`, [kbId, fromPath]);
  for (const link of links) {
    run(
      `INSERT OR IGNORE INTO wiki_links (id, kb_id, from_path, to_path, kind, anchor) VALUES (?, ?, ?, ?, ?, ?)`,
      [newId("wl"), kbId, fromPath, link.toPath, link.kind, link.anchor ?? null],
    );
  }
}

export function outboundLinkTargets(kbId: string, fromPath: string, limit = 6): string[] {
  return all<{ to_path: string }>(
    `SELECT DISTINCT to_path FROM wiki_links WHERE kb_id = ? AND from_path = ? ORDER BY to_path ASC LIMIT ?`,
    [kbId, fromPath, limit],
  ).map((row) => row.to_path);
}

export function inboundLinkSources(kbId: string, toPath: string, limit = 6): string[] {
  return all<{ from_path: string }>(
    `SELECT DISTINCT from_path FROM wiki_links WHERE kb_id = ? AND to_path = ? ORDER BY from_path ASC LIMIT ?`,
    [kbId, toPath, limit],
  ).map((row) => row.from_path);
}

/** 软删除页面：出链清理、抽取缓存删除；入链由下一次链接重建清理。 */
export function deleteWikiSource(kbId: string, path: string): void {
  const normalized = normalizeWikiPath(path);
  run(`DELETE FROM wiki_links WHERE kb_id = ? AND from_path = ?`, [kbId, normalized]);
  run(`UPDATE wiki_pages SET deleted_at = ?, updated_at = ? WHERE kb_id = ? AND path = ?`, [nowIso(), nowIso(), kbId, normalized]);
  run(`DELETE FROM kg_extractions WHERE kb_id = ? AND source_ref = ?`, [kbId, normalized]);
}

// ---------- 人工维护（新增 / 编辑 / 删除） ----------

/** 从标题生成安全文件名（保留中文，符号转连字符）。 */
export function wikiFileName(title: string): string {
  const cleaned = title
    .normalize("NFKC")
    .trim()
    .replace(/[\\/:*?"<>|]+/g, "-")
    .replace(/\s+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "");
  return (cleaned || "page").slice(0, 80);
}

/** 计算可用页面路径：folderPath 为空时放根目录；重名自动加序号。 */
export function nextWikiPagePath(kbId: string, folderPath: string, title: string, excludePath = ""): string {
  const folder = normalizeWikiPath(folderPath);
  const base = `${folder ? `${folder}/` : ""}${wikiFileName(title)}.md`;
  let path = base;
  let index = 2;
  while (
    get<{ id: string }>(
      `SELECT id FROM wiki_pages WHERE kb_id = ? AND path = ? AND id <> ?`,
      [kbId, path, excludePath],
    )
  ) {
    const dot = base.lastIndexOf(".");
    path = `${base.slice(0, dot)}-${index}.md`;
    index += 1;
  }
  return path;
}

/** 删除页面：软删除 + 清理分块/链接/抽取缓存，并重建链接与图谱。 */
export function deleteWikiPageRecord(kbId: string, path: string): void {
  const existing = getWikiPage(kbId, path);
  if (!existing || existing.deleted_at) return;
  deleteWikiSource(kbId, existing.path);
  rebuildWikiPageLinks(kbId);
}
