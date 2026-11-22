// 文档解析的公共类型与工具（被 index.ts / mineru.ts 共用，避免循环依赖）。

export type ParseStatus = "parsed" | "needs_review";

export type ParseEngine = "markitdown" | "mineru" | "local";

export interface ParseResult {
  markdown: string;
  fileType: string;
  status: ParseStatus;
  warnings: string[];
  /** 实际使用的解析引擎（可观测性；缺省视为 local）。 */
  engine?: ParseEngine;
  /** 已落盘并可通过 /api/files 访问的图片数量。 */
  imageCount?: number;
}

export function extensionOf(name: string): string {
  const i = name.lastIndexOf(".");
  return i >= 0 ? name.slice(i + 1).toLowerCase() : "";
}

export function normalizeMarkdown(md: string): string {
  return md
    // mammoth 等引擎会在标题/正文留下空锚点（<a id="_Toc…"></a>），渲染与模型输入都不需要
    .replace(/<a\b[^>]*>\s*<\/a>/gi, "")
    .replace(/\r\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/** 解析过程中的阶段进度（供上传入口展示）。done / total 仅在引擎能给出页数进度时存在。 */
export interface ParseProgress {
  phase: string;
  detail?: string;
  done?: number;
  total?: number;
}

export type ProgressReporter = (progress: ParseProgress) => void;
