// 解析引擎共用的 Markdown 后处理：图片引用重写 / data URI 图片落盘 / HTML 表格转管道表格。
// 目标是让不同引擎（MinerU、MarkItDown）的产出在页面渲染器与模型输入上保持一致。

import { writeFile } from "node:fs/promises";
import { basename, join } from "node:path";

/** 把 `images/<file>` 形式的图片引用（Markdown 与 <img>）重写为可访问 URL。 */
export function rewriteImageRefs(md: string, toUrl: (file: string) => string): string {
  const resolve = (raw: string) => {
    let file = raw.trim();
    try {
      file = decodeURIComponent(file);
    } catch {
      // 保留原文件名
    }
    return toUrl(basename(file));
  };
  return md
    .replace(/(!\[[^\]]*\]\()\s*(?:\.\/)?images\/([^)\s]+)\s*\)/g, (_m, pre: string, file: string) => `${pre}${resolve(file)})`)
    .replace(/(<img\b[^>]*\bsrc=["'])(?:\.\/)?images\/([^"']+)(["'])/gi, (_m, pre: string, file: string, post: string) => `${pre}${resolve(file)}${post}`);
}

const DATA_URI_EXT: Record<string, string> = {
  png: "png",
  jpeg: "jpg",
  jpg: "jpg",
  gif: "gif",
  webp: "webp",
  bmp: "bmp",
  "svg+xml": "svg",
};

/**
 * 把 Markdown / <img> 中的 base64 data URI 图片写入 dir，并重写为 toUrl(file) 生成的 URL。
 * 内嵌 base64 会让需求文本体积暴涨并污染模型输入，落盘后仅保留引用。
 * 注意：mammoth 的 markdown 写出器会把 base64 中的 + / ( 等字符转义为 \+ / \(，
 * 因此字符类包含反斜杠，解码前统一剥掉（合法 base64 不含反斜杠，剥离无副作用）。
 */
export async function extractDataUriImages(
  md: string,
  dir: string,
  toUrl: (file: string) => string,
): Promise<{ text: string; count: number }> {
  const pattern = /data:image\/([a-z0-9.+-]+);base64,([A-Za-z0-9+/=\\\s]+?)(?=[)"'\s])/gi;
  const writes: Promise<void>[] = [];
  let count = 0;
  const text = md.replace(pattern, (_m, mime: string, b64: string) => {
    const ext = DATA_URI_EXT[mime.toLowerCase()];
    if (!ext) return _m;
    count++;
    const file = `img-${String(count).padStart(3, "0")}.${ext}`;
    const clean = b64.replace(/\s+/g, "").replace(/\\/g, "");
    writes.push(writeFile(join(dir, file), Buffer.from(clean, "base64")));
    return toUrl(file);
  });
  await Promise.all(writes);
  return { text, count };
}

/**
 * HTML 表格 → Markdown 管道表格。MinerU 默认以 <table> 输出表格（可能带 <html><body> 包裹）；
 * 页面渲染器与模型都更适合管道表格。含 rowspan / colspan 的表格按单元格顺序展平并计入 lossy。
 */
export function convertHtmlTables(md: string): { text: string; converted: number; lossy: number } {
  let converted = 0;
  let lossy = 0;
  const text = md.replace(
    /(?:<html>\s*<body>\s*)?<table\b[^>]*>([\s\S]*?)<\/table>(?:\s*<\/body>\s*<\/html>)?/gi,
    (whole: string, inner: string) => {
      const rows = Array.from(inner.matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr>/gi), (m) => m[1]);
      if (!rows.length) return whole;
      let spans = false;
      const grid = rows.map((row) =>
        Array.from(row.matchAll(/<t[dh]\b([^>]*)>([\s\S]*?)<\/t[dh]>/gi), (m) => {
          if (/\b(?:row|col)span\s*=/i.test(m[1])) spans = true;
          return cellText(m[2]);
        }),
      );
      const width = Math.max(...grid.map((r) => r.length));
      if (!width) return whole;
      const pad = (r: string[]) => [...r, ...Array<string>(width - r.length).fill("")];
      const [head, ...body] = grid.map(pad);
      const line = (cells: string[]) => `| ${cells.join(" | ")} |`;
      converted++;
      if (spans) lossy++;
      return `\n\n${line(head)}\n${line(head.map(() => "---"))}\n${body.map(line).join("\n")}\n\n`;
    },
  );
  return { text, converted, lossy };
}

function cellText(html: string): string {
  return html
    .replace(/<br\s*\/?>/gi, " ")
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/g, " ")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, "&")
    .replace(/\|/g, "\\|")
    .replace(/\s+/g, " ")
    .trim();
}
