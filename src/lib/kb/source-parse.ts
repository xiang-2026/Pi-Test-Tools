// 源目录解析：把本地文件夹里的原始文档按「目录名 + 文件名」分组，逐个模块生成 Wiki 页面。
//
// 设计约定（2026-11 调整）：
// - 「复制本地文件夹」初始化不再复制原文，源目录只读；库内 Raw 为空骨架；
// - Wiki 是唯一检索入口：源目录内容解析后写入 Wiki/项目功能模块/<模块>.md；
// - 「对话上传」先归档到 Raw，再用 parseRawFileToWiki 生成/更新对应模块页；
// - 生成页带 generated-by 标记：只覆盖平台生成的页面，人工编辑过的同名页面不覆盖。

import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, extname, join, relative, resolve } from "node:path";
import { chatComplete, getLlmConfig } from "../agent/provider";
import { extractImageRefs, isExternalTarget, parseFrontmatter, stripFrontmatter } from "../knowledge-wiki";
import { parseDocument } from "../parse";
import { UPLOAD_ACCEPT, UPLOAD_MAX_BYTES } from "../parse/scopes";
import { ensureUploadsDir, uploadUrl } from "../uploads";
import { KB_MODULE_DIR } from "./skeleton";
import { writeVaultFile, type KbVault } from "./vault";

/** 平台生成标记：只有带此标记的模块页才允许被重新生成覆盖。 */
export const WIKI_DIGEST_MARKER = "<!-- generated-by: tcs-wiki-digest -->";

/** 单次初始化的模块组上限（防止超大目录把模型调用拖到不可控）。 */
const MAX_GROUPS = 40;
/** 单组文件数上限；超过后按文件再拆组。 */
const MAX_FILES_PER_GROUP = 8;
/** 单组送入模型的字符上限。 */
const MAX_INPUT_CHARS = 24000;
/** 单次生成超时。 */
const GENERATION_TIMEOUT_MS = 180_000;
/** 扫描的文件数上限，与目录同步保持一致。 */
const MAX_SCAN_FILES = 200;

const IMAGE_EXT = new Set([".png", ".jpg", ".jpeg", ".webp", ".gif", ".bmp", ".tif", ".tiff"]);
const DOC_EXT = new Set(
  UPLOAD_ACCEPT.split(",")
    .map((item) => item.trim().toLowerCase())
    .filter((ext) => ext && !IMAGE_EXT.has(ext)),
);

/** 这些目录名过于泛化，不能直接当模块名，回退到文件名。 */
const GENERIC_DIR_NAMES = new Set([
  "raw",
  "wiki",
  "需求文档",
  "prd",
  "需求",
  "接口文档",
  "接口",
  "ui设计稿",
  "ui",
  "设计稿",
  "其他素材",
  "附件",
  "项目功能模块",
  "全局规则",
  "相关文档",
  "测试相关",
  "docs",
  "doc",
  "documents",
  "files",
]);

/** 工具/配置目录：图片扫描时排除。素材类隐藏目录（如 .screenshots）不在此列，需要正常收集。 */
const TOOL_DIRS = new Set([".git", ".obsidian", ".pi", ".workbuddy", "node_modules", ".trae-html-share-packages"]);

/** 图片目录别名：prototype / screenshots 等归入「原型图」，避免生成 prototype.md 这类页面。 */
const DIR_ALIASES: Record<string, string> = {
  prototype: "原型图",
  prototypes: "原型图",
  screenshot: "原型图",
  screenshots: "原型图",
  mockup: "原型图",
  mockups: "原型图",
  ui: "原型图",
  design: "设计稿",
  designs: "设计稿",
};

const FALLBACK_PROMPT = [
  "你是测试知识库的模块页撰写器。输入是同一业务模块的一组原始文档（Markdown）。",
  "输出一篇模块页 Markdown 正文（不要 frontmatter、不要整体代码围栏），固定章节：模块概述、业务规则、操作路径、字段与约束、异常与边界、依赖与关联、待确认、来源。",
  "只依据输入内容，缺失处写「待补充 / 待确认」，不要编造；保留原文图片语法与 [[双链]]；同一规则重复出现时合并。",
].join("\n");

export interface SourceFileInfo {
  /** 源目录内的相对路径。 */
  rel: string;
  abs: string;
}

export interface SourceGroup {
  /** 分组键（目录或文件）。 */
  key: string;
  /** 模块名（用于页面标题与文件名）。 */
  title: string;
  /** 分组依据，便于排查。 */
  groupBy: "dir" | "file";
  files: SourceFileInfo[];
}

export interface WikiPageResult {
  group: string;
  path: string;
  bytes: number;
  merged: boolean;
}

export interface WikiParseReport {
  configured: boolean;
  /** 扫描到的源文档数。 */
  scanned: number;
  groups: number;
  pages: WikiPageResult[];
  /** 挂载到模块页的独立图片数（原型图 / 设计稿等）。 */
  images: number;
  skipped: Array<{ group: string; reason: string }>;
  errors: Array<{ group: string; error: string }>;
}

/** 清洗模块名：去扩展名、归档时间戳前缀、末尾版本号、日期括号与常见文档后缀。 */
export function cleanModuleTitle(raw: string): string {
  let value = (raw ?? "").trim();
  value = value.replace(/\.[a-z0-9]{1,8}$/i, "");
  // 归档文件名形如 202611281622-支付PRD.md，时间戳不是模块名的一部分。
  value = value.replace(/^\d{12,14}[-_\s]*/, "");
  value = value.replace(/[（(]\s*\d{4}[-._]?\d{0,2}[-._]?\d{0,2}\s*[)）]/g, "");
  value = value.replace(/[_\-\s]*v?\d+(?:\.\d+){1,3}$/i, "");
  // PRD / 需求文档 是文档类型后缀，不构成模块名；保留「需求」这类业务词。
  value = value.replace(/[_\-\s]*(prd|需求文档|产品需求)$/i, "");
  value = value.replace(/[_\-\s]+/g, " ").trim();
  return value.slice(0, 40) || "未分类";
}

function safeFileName(title: string): string {
  return (
    title
      .replace(/[\\/:*?"<>|\r\n]+/g, "-")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 60) || "未分类"
  );
}

function walkSource(root: string): SourceFileInfo[] {
  const out: SourceFileInfo[] = [];
  const walk = (dir: string, depth: number) => {
    if (depth > 6 || out.length >= MAX_SCAN_FILES) return;
    let names: string[];
    try {
      names = readdirSync(dir).sort();
    } catch {
      return;
    }
    for (const name of names) {
      if (out.length >= MAX_SCAN_FILES) return;
      if (name.startsWith(".") || name === "node_modules") continue;
      const abs = join(dir, name);
      let stat;
      try {
        stat = statSync(abs);
      } catch {
        continue;
      }
      if (stat.isDirectory()) {
        walk(abs, depth + 1);
        continue;
      }
      if (!stat.isFile()) continue;
      if (stat.size > UPLOAD_MAX_BYTES) continue;
      if (!DOC_EXT.has(extname(name).toLowerCase())) continue;
      out.push({ rel: relative(root, abs).replace(/\\/g, "/"), abs });
    }
  };
  walk(root, 0);
  return out;
}

/** 扫描图片：允许进入素材类隐藏目录（.screenshots 等），只排除工具目录。 */
function walkImages(root: string): SourceFileInfo[] {
  const out: SourceFileInfo[] = [];
  const walk = (dir: string, depth: number) => {
    if (depth > 6 || out.length >= MAX_SCAN_FILES) return;
    let names: string[];
    try {
      names = readdirSync(dir).sort();
    } catch {
      return;
    }
    for (const name of names) {
      if (out.length >= MAX_SCAN_FILES) return;
      if (name === "node_modules" || TOOL_DIRS.has(name) || /^\.trae-/.test(name)) continue;
      const abs = join(dir, name);
      let stat;
      try {
        stat = statSync(abs);
      } catch {
        continue;
      }
      if (stat.isDirectory()) {
        walk(abs, depth + 1);
        continue;
      }
      if (!stat.isFile() || stat.size > UPLOAD_MAX_BYTES) continue;
      if (!IMAGE_EXT.has(extname(name).toLowerCase())) continue;
      out.push({ rel: relative(root, abs).replace(/\\/g, "/"), abs });
    }
  };
  walk(root, 0);
  return out;
}

/** 图片归组标题：目录名（跳过隐藏段）→ 别名 → 清洗；无目录时归入「原型图」。 */
function imageGroupTitle(rel: string): string {
  const dir = dirname(rel).replace(/\\/g, "/");
  const segments = dir.split("/").filter((segment) => segment && !segment.startsWith("."));
  const leaf = segments[segments.length - 1] ?? "";
  const alias = DIR_ALIASES[leaf.toLowerCase()];
  return cleanModuleTitle(alias || leaf || "原型图");
}

/**
 * 复制图片到 uploads 并返回可直接访问的 /api/files URL。
 * 页面里写绝对 URL，保证磁盘文件、wiki_pages 内容与 kb_read 读到的引用一致；
 * 否则模型会把 ../附件/<hash>.png 自行拼成不可访问的地址（已实测出现破图）。
 */
function copyImageToUploads(vault: KbVault, abs: string): { url: string; alt: string } | null {
  try {
    const bytes = readFileSync(abs);
    const hash = createHash("sha256").update(bytes).digest("hex").slice(0, 24);
    const ext = extname(abs).toLowerCase() || ".bin";
    const fileName = `${hash}${ext}`;
    const dir = ensureUploadsDir("kb", vault.kb.id);
    const target = join(dir, fileName);
    if (!existsSync(target)) writeFileSync(target, bytes);
    return { url: uploadUrl("kb", vault.kb.id, fileName), alt: basename(abs, ext) || fileName };
  } catch (err) {
    console.warn(`[wiki-digest] 图片复制失败 ${abs}:`, (err as Error).message);
    return null;
  }
}

/**
 * 把未被文档引用的图片追加到对应模块页的「配图」章节。
 * 页面不存在时新建图文页；人工维护的页面（无平台标记）不覆盖。
 */
function appendImagesToPage(
  vault: KbVault,
  title: string,
  images: Array<{ url: string; alt: string }>,
): { path: string; added: number } | null {
  const rel = `${KB_MODULE_DIR}/${safeFileName(title)}.md`;
  const abs = join(vault.root, rel);
  const current = existsSync(abs) ? readFileSync(abs, "utf8") : null;
  if (current && !current.includes(WIKI_DIGEST_MARKER)) return null;

  const lines = images
    .filter((image) => !current || !current.includes(image.url))
    .map((image) => `- ![${image.alt}](${image.url})`);
  if (!lines.length) return current ? { path: rel, added: 0 } : null;

  let next: string;
  if (!current) {
    next = [
      "---",
      `title: ${yamlString(title)}`,
      `module: ${yamlString(title)}`,
      "generated_by: tcs-wiki-digest",
      "---",
      "",
      WIKI_DIGEST_MARKER,
      "",
      `# ${title}`,
      "",
      "## 一、模块概述",
      "",
      "（依据原始素材中的图片生成，待补充说明。）",
      "",
      "## 配图",
      "",
      ...lines,
      "",
    ].join("\n");
  } else if (current.includes("## 配图")) {
    next = `${current.trimEnd()}\n${lines.join("\n")}\n`;
  } else {
    next = `${current.trimEnd()}\n\n## 配图\n\n${lines.join("\n")}\n`;
  }
  const written = writeVaultFile(vault, rel, next);
  return { path: written.path, added: lines.length };
}

/** 分组：目录名优先（非泛化目录），否则按文件名；超大目录组再按文件拆。 */
export function groupSourceFiles(root: string): { files: SourceFileInfo[]; groups: SourceGroup[] } {
  const files = walkSource(root);
  const byKey = new Map<string, SourceGroup>();
  for (const file of files) {
    const dir = dirname(file.rel).replace(/\\/g, "/");
    const segments = dir.split("/").filter(Boolean);
    const leaf = segments[segments.length - 1] ?? "";
    const useDir = Boolean(leaf) && !GENERIC_DIR_NAMES.has(leaf.toLowerCase());
    const key = useDir ? `dir:${dir}` : `file:${file.rel}`;
    const title = cleanModuleTitle(useDir ? leaf : basename(file.rel));
    const existing = byKey.get(key);
    if (existing) {
      existing.files.push(file);
    } else {
      byKey.set(key, { key, title, groupBy: useDir ? "dir" : "file", files: [file] });
    }
  }

  // 超大目录组按文件再拆：避免一个目录塞入几十份文档导致输入截断。
  const groups: SourceGroup[] = [];
  for (const group of byKey.values()) {
    if (group.groupBy === "dir" && group.files.length > MAX_FILES_PER_GROUP) {
      for (const file of group.files) {
        groups.push({
          key: `file:${file.rel}`,
          title: cleanModuleTitle(basename(file.rel)),
          groupBy: "file",
          files: [file],
        });
      }
      continue;
    }
    groups.push(group);
  }
  return { files, groups: groups.slice(0, MAX_GROUPS) };
}

function resolveSourceImage(root: string, fileRel: string, src: string): string | null {
  if (!src || src.startsWith("data:") || src.startsWith("/api/files/") || isExternalTarget(src)) return null;
  let raw = src.split(/[?#]/)[0].trim();
  try {
    raw = decodeURIComponent(raw);
  } catch {
    /* 保留原值 */
  }
  if (!raw) return null;
  const target = raw.startsWith("/")
    ? resolve(root, raw.replace(/^\/+/, ""))
    : resolve(root, dirname(fileRel), raw);
  const rel = relative(root, target);
  if (!rel || rel.startsWith("..")) return null;
  try {
    if (existsSync(target) && statSync(target).isFile()) return target;
  } catch {
    /* 无权限视为不存在 */
  }
  return null;
}

/** 把源文档里的本地图片复制到 Wiki/附件，并把引用重写为页面相对路径。 */
function rewriteImages(vault: KbVault, root: string, fileRel: string, markdown: string): string {
  let result = markdown;
  for (const ref of extractImageRefs(markdown)) {
    if (!ref.src || ref.src.startsWith("/api/files/") || ref.src.startsWith("data:") || isExternalTarget(ref.src)) continue;
    const local = resolveSourceImage(root, fileRel, ref.src);
    if (!local) continue;
    try {
      const copied = copyImageToUploads(vault, local);
      if (!copied) continue;
      const alt = ref.alt?.trim() || copied.alt;
      result = result.split(ref.raw).join(`![${alt}](${copied.url})`);
    } catch (err) {
      console.warn(`[wiki-digest] 图片复制失败 ${ref.src}:`, (err as Error).message);
    }
  }
  return result;
}

function loadSystemPrompt(): string {
  try {
    const file = join(process.cwd(), ".pi", "skills", "ai-knowledge-base", "references", "Wiki generation prompt.md");
    if (existsSync(file)) {
      const text = readFileSync(file, "utf8").trim();
      if (text) return text;
    }
  } catch {
    /* 回退内置提示词 */
  }
  return FALLBACK_PROMPT;
}

function stripOverallFence(text: string): string {
  const value = text.trim();
  const matched = value.match(/^```(?:markdown|md)?\s*\n([\s\S]*?)\n```$/);
  return (matched ? matched[1] : value).trim();
}

function yamlString(value: string): string {
  return JSON.stringify(value);
}

/**
 * 生成单篇模块页。
 * @param existing 已有页面正文（带平台标记）：传入时让模型输出合并后的完整页面。
 */
async function generatePage(
  vault: KbVault,
  title: string,
  files: Array<{ rel: string; content: string }>,
  existing?: string,
): Promise<{ content: string; merged: boolean }> {
  const cfg = getLlmConfig();
  if (!cfg.configured) throw new Error("未配置模型，无法生成 Wiki 模块页");
  const system = loadSystemPrompt();
  const blocks = files.map((file) => `## 原始文件：${file.rel}\n\n${file.content}`);
  const mergedNote = existing
    ? `\n\n## 已有页面（需要合并更新，输出合并后的完整页面）\n\n${existing}`
    : "";
  const input = `模块名称：${title}\n\n${blocks.join("\n\n---\n\n")}${mergedNote}`.slice(0, MAX_INPUT_CHARS);

  const controller = new AbortController();
  const timer = setTimeout(
    () => controller.abort(new Error(`模块页生成超时（${GENERATION_TIMEOUT_MS / 1000} 秒）`)),
    GENERATION_TIMEOUT_MS,
  );
  let raw = "";
  try {
    const result = await chatComplete(
      [
        { role: "system", content: system },
        { role: "user", content: input },
      ],
      controller.signal,
      cfg,
      // 模块页是 Markdown 正文，不是 JSON；强制 response_format=json_object 会被服务端拒绝。
      { jsonMode: false },
    );
    raw = result.text;
  } finally {
    clearTimeout(timer);
  }
  const body = stripOverallFence(raw);
  if (!body) throw new Error("模型返回空内容");
  return { content: body, merged: Boolean(existing) };
}

function pageContent(title: string, body: string, sources: string[]): string {
  return [
    "---",
    `title: ${yamlString(title)}`,
    `module: ${yamlString(title)}`,
    "generated_by: tcs-wiki-digest",
    `source_refs: [${sources.map((s) => yamlString(s)).join(", ")}]`,
    `generated_at: ${new Date().toISOString()}`,
    "---",
    "",
    WIKI_DIGEST_MARKER,
    "",
    body,
    "",
  ].join("\n");
}

/** 写入模块页；同名页面由人工维护（无平台标记）时跳过，返回 null。 */
function writePage(vault: KbVault, title: string, body: string, sources: string[]): { path: string; bytes: number } | null {
  const rel = `${KB_MODULE_DIR}/${safeFileName(title)}.md`;
  const abs = join(vault.root, rel);
  if (existsSync(abs)) {
    try {
      const current = readFileSync(abs, "utf8");
      if (!current.includes(WIKI_DIGEST_MARKER)) return null;
    } catch {
      /* 读取失败按可写处理，后续 writeVaultFile 会再次校验 */
    }
  }
  const written = writeVaultFile(vault, rel, pageContent(title, body, sources));
  return { path: written.path, bytes: written.bytes };
}

/**
 * 解析整个源目录并生成 Wiki 模块页。
 * 仅写入 Wiki，不复制原文；Raw 骨架保持为空。
 */
export async function parseSourceToWiki(
  vault: KbVault,
  sourceDir: string,
  options: { onProgress?: (done: number, total: number, group: string) => void } = {},
): Promise<WikiParseReport> {
  const cfg = getLlmConfig();
  const report: WikiParseReport = {
    configured: cfg.configured,
    scanned: 0,
    groups: 0,
    pages: [],
    images: 0,
    skipped: [],
    errors: [],
  };
  if (!cfg.configured) return report;

  const { files, groups } = groupSourceFiles(sourceDir);
  report.scanned = files.length;
  report.groups = groups.length;

  let done = 0;
  for (const group of groups) {
    done += 1;
    options.onProgress?.(done, groups.length, group.title);
    try {
      const contents: Array<{ rel: string; content: string }> = [];
      for (const file of group.files) {
        const bytes = new Uint8Array(readFileSync(file.abs));
        const parsed = await parseDocument(basename(file.abs), bytes, "kb-import");
        const markdown = parsed.markdown?.trim();
        if (!markdown) continue;
        contents.push({ rel: file.rel, content: rewriteImages(vault, sourceDir, file.rel, markdown) });
      }
      if (!contents.length) {
        report.skipped.push({ group: group.title, reason: "未解析出可写入内容" });
        continue;
      }
      const targetRel = `${KB_MODULE_DIR}/${safeFileName(group.title)}.md`;
      const targetAbs = join(vault.root, targetRel);
      let existing: string | undefined;
      if (existsSync(targetAbs)) {
        try {
          const current = readFileSync(targetAbs, "utf8");
          if (!current.includes(WIKI_DIGEST_MARKER)) {
            report.skipped.push({ group: group.title, reason: "同名页面由人工维护，未覆盖" });
            continue;
          }
          existing = stripFrontmatter(current).replace(WIKI_DIGEST_MARKER, "").trim();
        } catch {
          /* 读取失败按新建处理 */
        }
      }
      const generated = await generatePage(vault, group.title, contents, existing || undefined);
      const written = writePage(
        vault,
        group.title,
        generated.content,
        contents.map((item) => item.rel),
      );
      if (!written) {
        report.skipped.push({ group: group.title, reason: "同名页面由人工维护，未覆盖" });
        continue;
      }
      report.pages.push({ group: group.title, path: written.path, bytes: written.bytes, merged: generated.merged });
    } catch (err) {
      report.errors.push({ group: group.title, error: (err as Error).message || "生成失败" });
    }
  }

  // ---------- 独立图片：原型图 / 设计稿等未被文档引用的素材 ----------
  // 源目录常见 .screenshots/prototype/*.png 这类文件：既不在文档里被引用，也不在文档扫描范围。
  // 这里复制到 Wiki/附件，并按目录归入对应模块页的「配图」章节，保证图片进入知识库与检索。
  try {
    const imageFiles = walkImages(sourceDir);
    const byTitle = new Map<string, Array<{ url: string; alt: string }>>();
    for (const image of imageFiles) {
      const copied = copyImageToUploads(vault, image.abs);
      if (!copied) continue;
      const title = imageGroupTitle(image.rel);
      const list = byTitle.get(title);
      if (list) list.push(copied);
      else byTitle.set(title, [copied]);
    }
    for (const [title, images] of byTitle) {
      try {
        const appended = appendImagesToPage(vault, title, images);
        if (!appended) {
          report.skipped.push({ group: title, reason: "同名页面由人工维护，图片未挂载（已复制到附件）" });
          continue;
        }
        report.images += appended.added;
      } catch (err) {
        report.errors.push({ group: title, error: (err as Error).message || "图片挂载失败" });
      }
    }
  } catch (err) {
    report.errors.push({ group: "图片", error: (err as Error).message || "图片扫描失败" });
  }
  return report;
}

/**
 * 解析单个 Raw 文件并生成/更新对应模块页（对话上传场景）。
 * 模块名优先取 Raw 子目录最后一级（如 Raw/需求文档/PRD → PRD 是泛化名，回退文件名）。
 */
export async function parseRawFileToWiki(
  vault: KbVault,
  rawRel: string,
): Promise<{ path: string; merged: boolean }> {
  const abs = join(vault.root, rawRel);
  if (!existsSync(abs)) throw new Error(`归档文件不存在：${rawRel}`);
  const config = getLlmConfig();
  if (!config.configured) throw new Error("未配置模型，无法生成 Wiki 模块页");

  const rawText = readFileSync(abs, "utf8");
  // 归档文件带时间戳文件名，优先用 frontmatter 里保留的原文件名推导模块名。
  const meta = parseFrontmatter(rawText);
  const originalName = typeof meta["原文件名"] === "string" ? meta["原文件名"].trim() : "";
  const title = cleanModuleTitle(originalName || basename(rawRel));

  const markdown = stripFrontmatter(rawText).trim();
  if (!markdown) throw new Error("归档文件为空，无法生成模块页");

  const targetRel = `${KB_MODULE_DIR}/${safeFileName(title)}.md`;
  const targetAbs = join(vault.root, targetRel);
  let existing: string | undefined;
  if (existsSync(targetAbs)) {
    const current = readFileSync(targetAbs, "utf8");
    if (!current.includes(WIKI_DIGEST_MARKER)) {
      throw new Error(`同名页面「${title}」由人工维护，未自动覆盖`);
    }
    existing = stripFrontmatter(current).replace(WIKI_DIGEST_MARKER, "").trim();
  }

  const content = rewriteImages(vault, join(vault.root, "Raw"), rawRel.replace(/^Raw\//, ""), markdown);
  const generated = await generatePage(vault, title, [{ rel: rawRel, content }], existing || undefined);
  const written = writePage(vault, title, generated.content, [rawRel]);
  if (!written) throw new Error(`同名页面「${title}」由人工维护，未自动覆盖`);
  return { path: written.path, merged: generated.merged };
}
