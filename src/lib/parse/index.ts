// 文档解析栈 (PRD §3.1)：将 PDF / Office / 图片 / 文本统一归一化为 Markdown。
// 解析方式在「系统设置 → 文档处理」中选择（默认 MarkItDown），并可按入口（应用范围）启用：
// - MarkItDown：本机 CLI（microsoft/markitdown），保留标题、列表、表格与文档内嵌图片；
//   瞬时执行失败自动重试（最多 2 次，间隔 2s）；未安装 / 超时 / 重试耗尽不重试、不兜底。
// - MinerU：云端解析 API——有 Token 走精准解析（版面 / 表格 / OCR / 公式，保留图片），
//   无 Token 自动走 Agent 轻量解析（≤10MB、≤20 页、仅 Markdown，IP 限频）；
//   未使用（未配置且禁用轻量）或解析失败时回退 MarkItDown（同样带重试）。
// - 内置本地解析：pdfjs 文本层（字号启发式标题层级）/ mammoth（DOCX 图片落盘），
//   仅用于「应用范围」中未启用的入口，不参与失败兜底链。
// 解析链最终失败（引擎不可用 / 重试耗尽）不再回退本地解析：直接标记 needs_review
// 进入人工校正，失败原因按链路写入 warnings。派发前先做引擎前置检查（engines.ts），
// 格式 / 大小 / 页数超限直接失败，不消耗长超时预算。

import { existsSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import mammoth from "mammoth";
import { getDocument } from "pdfjs-dist/legacy/build/pdf.mjs";
import { extensionOf, normalizeMarkdown, type ParseEngine, type ParseResult, type ProgressReporter } from "./common";
import { precheckDocument } from "./engines";
import { parseWithMarkItDown } from "./markitdown";
import { getMinerUConfig, parseWithMinerU } from "./mineru";
import { extractDataUriImages } from "./postprocess";
import { getParseMethod, isParseScopeEnabled } from "./settings";
import type { ParseMethod, ParseScopeId } from "./scopes";
import { ensureUploadsDir, uploadUrl } from "../uploads";

export { extensionOf } from "./common";
export type { ParseEngine, ParseProgress, ParseResult, ParseStatus, ProgressReporter } from "./common";
export type { ParseMethod, ParseScopeId } from "./scopes";

// 标准字体目录（PDF 文本提取需要）。注意：不能在打包代码里用 require.resolve
// （webpack 会改写成模块 id），因此基于运行目录探测。
const FONT_CANDIDATES = [
  join(process.cwd(), "node_modules", "pdfjs-dist", "standard_fonts") + "/",
  join(process.cwd(), "..", "node_modules", "pdfjs-dist", "standard_fonts") + "/",
];
const PDFJS_STANDARD_FONTS = FONT_CANDIDATES.find((p) => existsSync(p)) ?? FONT_CANDIDATES[0];

const TEXT_EXT = new Set(["md", "markdown", "txt", "csv", "json", "html", "htm", "log", "yaml", "yml"]);
const IMAGE_EXT = new Set(["png", "jpg", "jpeg", "webp", "gif", "bmp", "tif", "tiff"]);

/**
 * 解析文档。scope 为触发解析的入口；入口在设置中未启用时直接使用内置本地解析。
 * 未传 scope（如调试调用）时按全局解析方式执行。onProgress 用于向上传入口回传阶段进度。
 */
export async function parseDocument(name: string, bytes: Uint8Array, scope?: ParseScopeId, onProgress?: ProgressReporter): Promise<ParseResult> {
  const ext = extensionOf(name);
  const report: ProgressReporter = (p) => onProgress?.(p);
  if (TEXT_EXT.has(ext)) {
    return { markdown: new TextDecoder("utf-8").decode(bytes), fileType: ext, status: "parsed", warnings: [], engine: "local" };
  }

  const method: ParseMethod = scope && !isParseScopeEnabled(scope) ? "local" : getParseMethod();

  if (method === "markitdown") {
    // 前置限制检查（借鉴 Cherry Studio）：格式/大小不支持时直接失败，不进入长超时的子进程转换
    const pre = await precheckDocument(name, bytes, "markitdown", getMinerUConfig().mode);
    if (!pre.ok) return parseFailure(ext, "markitdown", [pre.reason!]);
    try {
      return await parseWithMarkItDownRetry(name, bytes, report);
    } catch (err) {
      return parseFailure(ext, "markitdown", [(err as Error).message]);
    }
  }

  if (method === "mineru") {
    const mineru = getMinerUConfig();
    let reason: string | null = null;
    if (mineru.mode === "none") {
      // 情况一：MinerU 未使用（未配置 Token 且已禁用轻量解析）
      reason = "未配置 Token 且已禁用轻量解析";
    } else {
      const pre = await precheckDocument(name, bytes, "mineru", mineru.mode);
      if (!pre.ok) {
        reason = pre.reason!;
      } else {
        if (pre.pages) report({ phase: "MinerU 提交解析任务", detail: `PDF 共 ${pre.pages} 页` });
        try {
          return await parseWithMinerU(name, bytes, mineru, report);
        } catch (err) {
          // 情况二：MinerU 解析失败
          reason = (err as Error).message;
        }
      }
    }
    return fallbackFromMinerU(reason!, name, ext, bytes, report);
  }

  report({ phase: "内置本地解析中" });
  return parseLocally(ext, bytes);
}

/** MarkItDown 瞬时执行失败的最大重试次数（总尝试次数 = 1 + 重试次数）。 */
const MARKITDOWN_MAX_RETRIES = 2;
const MARKITDOWN_RETRY_DELAY_MS = 2000;

/**
 * MarkItDown 解析（带失败重试）：仅重试「MarkItDown 执行失败」类瞬时错误
 * （子进程非零退出等）；未安装（ENOENT）与执行超时重试无意义（超时单次已达分钟级），直接抛出。
 */
async function parseWithMarkItDownRetry(name: string, bytes: Uint8Array, report: ProgressReporter): Promise<ParseResult> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await parseWithMarkItDown(name, bytes, report);
    } catch (err) {
      const message = (err as Error).message ?? "";
      const retryable = message.startsWith("MarkItDown 执行失败") && attempt < MARKITDOWN_MAX_RETRIES;
      if (!retryable) throw err;
      console.warn(`[parse] MarkItDown 第 ${attempt + 1} 次执行失败（${name}）：${message}，${MARKITDOWN_RETRY_DELAY_MS / 1000}s 后重试`);
      report({ phase: "MarkItDown 瞬时失败，准备重试", detail: `第 ${attempt + 2} / ${MARKITDOWN_MAX_RETRIES + 1} 次尝试` });
      await new Promise((r) => setTimeout(r, MARKITDOWN_RETRY_DELAY_MS));
    }
  }
}

/**
 * 解析链最终失败：不再回退本地解析，标记 needs_review 进入人工校正，原因写入 warnings。
 */
function parseFailure(ext: string, engine: ParseEngine, warnings: string[]): ParseResult {
  return { markdown: "", fileType: ext || "unknown", status: "needs_review", engine, warnings };
}

/**
 * MinerU 兜底链：MinerU 未使用或解析失败时回退 MarkItDown（带瞬时失败重试）；
 * MarkItDown 前置检查不通过或重试后仍失败时，标记 needs_review 进入人工校正。
 * 全部失败原因按链路写入 warnings。
 */
async function fallbackFromMinerU(reason: string, name: string, ext: string, bytes: Uint8Array, report: ProgressReporter): Promise<ParseResult> {
  // MinerUError 自带「MinerU 解析失败：」前缀，归一化后避免 warning 文案重复
  const detail = reason.replace(/^MinerU 解析失败：/, "");
  console.warn(`[parse] MinerU 未使用或解析失败（${name}）: ${reason}，回退 MarkItDown`);
  report({ phase: "MinerU 不可用，回退 MarkItDown", detail: reason });

  const pre = await precheckDocument(name, bytes, "markitdown", getMinerUConfig().mode);
  if (!pre.ok) {
    return parseFailure(ext, "mineru", [
      `MinerU 未使用或解析失败（${detail}），MarkItDown 兜底不可用（${pre.reason}），已进入人工校正队列`,
    ]);
  }
  try {
    const result = await parseWithMarkItDownRetry(name, bytes, report);
    result.warnings.unshift(`MinerU 未使用或解析失败（${detail}），已回退 MarkItDown 解析`);
    return result;
  } catch (err) {
    const mdReason = (err as Error).message;
    console.warn(`[parse] MarkItDown 兜底重试后仍失败（${name}）: ${mdReason}`);
    report({ phase: "解析失败", detail: mdReason });
    return parseFailure(ext, "mineru", [
      `MinerU 未使用或解析失败（${detail}），MarkItDown 兜底失败（${mdReason}），已进入人工校正队列`,
    ]);
  }
}

async function parseLocally(ext: string, bytes: Uint8Array): Promise<ParseResult> {
  if (ext === "docx") return parseDocx(bytes);
  if (ext === "pdf") return parsePdf(bytes);
  if (ext === "doc") {
    return {
      markdown: "",
      fileType: ext,
      status: "needs_review",
      warnings: ["旧版 .doc 二进制格式不支持本地解析，请在设置中启用 MarkItDown / MinerU 解析，或转为 .docx 后重试"],
      engine: "local",
    };
  }
  if (IMAGE_EXT.has(ext)) {
    return {
      markdown: "",
      fileType: ext,
      status: "needs_review",
      warnings: ["图片需 OCR 识别（MinerU 解析支持 OCR），已标记进入人工校正队列"],
      engine: "local",
    };
  }
  return {
    markdown: "",
    fileType: ext || "unknown",
    status: "needs_review",
    warnings: [`暂不支持 .${ext || "未知"} 格式，已标记进入人工校正队列`],
    engine: "local",
  };
}

/** DOCX → Markdown（mammoth）。mammoth 默认把内嵌图片输出为 base64 data URI，这里落盘为 /api/files 引用，保留正文图片。 */
async function parseDocx(bytes: Uint8Array): Promise<ParseResult> {
  try {
    const result = await mammoth.convertToMarkdown({ buffer: Buffer.from(bytes) });
    const warnings: string[] = [];
    if (result.messages.length) {
      warnings.push(`DOCX 解析有 ${result.messages.length} 条提示（部分样式可能丢失，请人工校正）`);
    }
    let markdown = result.value;
    let imageCount = 0;
    if (/data:image\//i.test(markdown)) {
      // 与 MarkItDown 引擎同一处理：data URI 图片落盘并重写为可访问 URL，避免正文体积暴涨
      const docId = randomUUID();
      const dir = ensureUploadsDir("docx", docId, "images");
      const extracted = await extractDataUriImages(markdown, dir, (file) => uploadUrl("docx", docId, "images", file));
      markdown = extracted.text;
      imageCount = extracted.count;
    }
    markdown = normalizeMarkdown(markdown);
    return {
      markdown,
      fileType: "docx",
      // 有可提取内容即视为可用；内容为空才进入人工校正队列。
      status: markdown ? "parsed" : "needs_review",
      warnings,
      engine: "local",
      imageCount,
    };
  } catch (err) {
    return {
      markdown: "",
      fileType: "docx",
      status: "needs_review",
      warnings: [`DOCX 解析失败：${(err as Error).message}，已进入人工校正队列`],
      engine: "local",
    };
  }
}

/** PDF 文本行（已按 y 坐标聚合；size 为行内最大字号）。 */
interface PdfLine {
  size: number;
  text: string;
}

/**
 * PDF → Markdown（本地文本层提取 + 字号启发式标题）。
 * 层级策略：以全文档出现最多的正文字号为基准，行字号显著大于正文时映射为 #/##/###，
 * 让本地回退链产出的 Markdown 保留原文档的大纲层级（表格/图片仍无法还原，提示人工校正）。
 */
async function parsePdf(bytes: Uint8Array): Promise<ParseResult> {
  try {
    const loadingTask = getDocument({
      // 传副本：pdfjs 会 transfer 走 data 的 ArrayBuffer，避免上游（如页数探测）之后再次使用同一视图时拿到空字节
      data: bytes.slice(),
      useSystemFonts: false,
      disableFontFace: true,
      standardFontDataUrl: PDFJS_STANDARD_FONTS,
      verbosity: 0,
    });
    const doc = await loadingTask.promise;

    /** 每页的行集合；页内空页记 null。 */
    const pageLines: Array<PdfLine[] | null> = [];
    const sizeStats = new Map<number, number>();
    const numPages = doc.numPages;

    for (let i = 1; i <= numPages; i++) {
      const page = await doc.getPage(i);
      const content = await page.getTextContent();
      const lines: PdfLine[] = [];
      let current: { y: number; size: number; parts: string[] } | null = null;
      const flush = () => {
        if (!current) return;
        const text = current.parts.join(" ").replace(/[ \t]+/g, " ").trim();
        if (text) lines.push({ size: current.size, text });
        current = null;
      };
      for (const item of content.items) {
        if (!("str" in item)) continue;
        const str = item.str.replace(/\s+/g, " ");
        // transform = [a, b, c, d, e, f]；字号取纵向缩放 |d|（含旋转时用 hypot 更稳）
        const size = Math.hypot(item.transform[2], item.transform[3]) || 1;
        const y = item.transform[5];
        // hasEOL 或 y 跳变超过 0.6 倍字号视为换行
        if (current && (item.hasEOL || Math.abs(y - current.y) > Math.max(4, size * 0.6))) flush();
        if (!current) current = { y, size, parts: [] };
        current.size = Math.max(current.size, size);
        if (str) {
          current.parts.push(str);
          sizeStats.set(Math.round(size * 2) / 2, (sizeStats.get(Math.round(size * 2) / 2) ?? 0) + str.length);
        }
        if (item.hasEOL) flush();
      }
      flush();
      pageLines.push(lines.length ? lines : null);
      page.cleanup();
    }
    await loadingTask.destroy();

    // 正文字号 = 累计字符数最多的字号档
    let bodySize = 0;
    let bodyChars = -1;
    for (const [size, chars] of sizeStats) {
      if (chars > bodyChars) {
        bodyChars = chars;
        bodySize = size;
      }
    }
    const heading = (line: PdfLine): string | null => {
      if (!bodySize || line.size <= bodySize * 1.12) return null;
      const ratio = line.size / bodySize;
      if (ratio >= 1.7) return "#";
      if (ratio >= 1.35) return "##";
      return "###";
    };

    const sections: string[] = [];
    let emptyPages = 0;
    for (let i = 0; i < numPages; i++) {
      const lines = pageLines[i];
      if (!lines) {
        emptyPages++;
        sections.push(`---\n\n*(第 ${i + 1} 页无可提取文本，可能是图片或扫描件)*`);
        continue;
      }
      const rendered = lines
        .map((line) => {
          const prefix = heading(line);
          return prefix ? `\n${prefix} ${line.text}` : line.text;
        })
        .join("\n");
      if (rendered.trim()) sections.push(`---\n\n${rendered}`);
    }

    const warnings: string[] = [];
    if (emptyPages > 0) warnings.push(`有 ${emptyPages} 页未提取到文本（可能为图片/扫描件），需人工校正`);
    warnings.push("本地解析仅提取文本层：表格与图片未做结构化还原，标题层级按字号推断（供参考），重要内容请人工校正");

    const markdown = `# PDF 解析结果\n\n> 来源文件共 ${numPages} 页，以下为文本层提取内容（按字号推断标题层级）。\n\n${sections.join("\n\n")}`;
    return {
      markdown: normalizeMarkdown(markdown),
      fileType: "pdf",
      // 提取到任何文本即视为可用；整篇无文本层（扫描件）才进入人工校正队列。
      status: sizeStats.size > 0 || numPages === 0 ? "parsed" : "needs_review",
      warnings,
      engine: "local",
    };
  } catch (err) {
    return {
      markdown: "",
      fileType: "pdf",
      status: "needs_review",
      warnings: [`PDF 解析失败：${(err as Error).message}，已进入人工校正队列`],
      engine: "local",
    };
  }
}
