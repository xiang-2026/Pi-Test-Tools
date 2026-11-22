// 轻量 Markdown 解析器：满足“使用说明”与阶段产出文本的渲染需求，
// 支持标题(1-3级)、有序/无序列表、代码块、引用、表格、行内加粗/代码/链接。

export type MdBlock =
  | { type: "heading"; level: 1 | 2 | 3; text: string }
  | { type: "paragraph"; text: string }
  | { type: "list"; ordered: boolean; items: string[] }
  | { type: "code"; lang: string; text: string }
  | { type: "quote"; text: string }
  /** Obsidian callout：`> [!kind] 标题` 开头的引用块，正文逐行保留。 */
  | { type: "callout"; kind: string; title: string; lines: string[] }
  | { type: "table"; header: string[]; rows: string[][] }
  | { type: "hr" };

const CALLOUT_HEAD = /^\[!([\w-]+)\][+-]?\s*(.*)$/;

export function parseMarkdown(src: string): MdBlock[] {
  const lines = src.replace(/\r\n/g, "\n").split("\n");
  const blocks: MdBlock[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];

    if (/^\s*$/.test(line)) {
      i++;
      continue;
    }
    // 代码块
    const fence = line.match(/^```(\w*)\s*$/);
    if (fence) {
      const lang = fence[1] ?? "";
      const buf: string[] = [];
      i++;
      while (i < lines.length && !/^```\s*$/.test(lines[i])) {
        buf.push(lines[i]);
        i++;
      }
      i++; // 跳过结束 fence
      blocks.push({ type: "code", lang, text: buf.join("\n") });
      continue;
    }
    // 标题
    const h = line.match(/^(#{1,6})\s+(.*)$/);
    if (h) {
      const level = Math.min(h[1].length, 3) as 1 | 2 | 3;
      blocks.push({ type: "heading", level, text: h[2].trim() });
      i++;
      continue;
    }
    // 分隔线
    if (/^(-{3,}|\*{3,})\s*$/.test(line)) {
      blocks.push({ type: "hr" });
      i++;
      continue;
    }
    // 引用（首行为 [!kind] 时按 Obsidian callout 解析）
    if (/^>\s?/.test(line)) {
      const buf: string[] = [];
      while (i < lines.length && /^>\s?/.test(lines[i])) {
        buf.push(lines[i].replace(/^>\s?/, ""));
        i++;
      }
      const head = buf[0]?.trim().match(CALLOUT_HEAD);
      if (head) {
        blocks.push({
          type: "callout",
          kind: head[1].toLowerCase(),
          title: head[2].trim(),
          lines: buf.slice(1).map((l) => l.trim()).filter((l, idx, arr) => l || (idx > 0 && idx < arr.length - 1)),
        });
      } else {
        blocks.push({ type: "quote", text: buf.join(" ") });
      }
      continue;
    }
    // 表格
    if (line.includes("|") && i + 1 < lines.length && /^\s*\|?[\s:|-]+\|?\s*$/.test(lines[i + 1])) {
      const header = splitRow(line);
      const rows: string[][] = [];
      i += 2;
      while (i < lines.length && lines[i].includes("|") && !/^\s*$/.test(lines[i])) {
        rows.push(splitRow(lines[i]));
        i++;
      }
      blocks.push({ type: "table", header, rows });
      continue;
    }
    // 列表
    const ul = line.match(/^\s*[-*+]\s+(.*)$/);
    const ol = line.match(/^\s*\d+[.)]\s+(.*)$/);
    if (ul || ol) {
      const ordered = Boolean(ol);
      const items: string[] = [];
      while (i < lines.length) {
        const m = ordered ? lines[i].match(/^\s*\d+[.)]\s+(.*)$/) : lines[i].match(/^\s*[-*+]\s+(.*)$/);
        if (!m) break;
        items.push(m[1].trim());
        i++;
      }
      blocks.push({ type: "list", ordered, items });
      continue;
    }
    // 段落
    const buf: string[] = [];
    while (
      i < lines.length &&
      !/^\s*$/.test(lines[i]) &&
      !/^(#{1,6})\s+/.test(lines[i]) &&
      !/^```/.test(lines[i]) &&
      !/^\s*[-*+]\s+/.test(lines[i]) &&
      !/^\s*\d+[.)]\s+/.test(lines[i]) &&
      !/^>\s?/.test(lines[i])
    ) {
      buf.push(lines[i]);
      i++;
    }
    blocks.push({ type: "paragraph", text: buf.join(" ") });
  }
  return blocks;
}

function splitRow(line: string): string[] {
  return line
    .replace(/^\s*\|/, "")
    .replace(/\|\s*$/, "")
    .split("|")
    .map((c) => c.trim());
}

// 抽取大纲（用于“使用说明”左侧目录）
export function extractOutline(src: string): Array<{ level: 1 | 2 | 3; text: string; id: string }> {
  const out: Array<{ level: 1 | 2 | 3; text: string; id: string }> = [];
  for (const block of parseMarkdown(src)) {
    if (block.type === "heading") {
      out.push({ level: block.level, text: block.text, id: slug(block.text) });
    }
  }
  return out;
}

export function slug(text: string): string {
  return "h-" + text.trim().toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "-").replace(/^-|-$/g, "");
}
