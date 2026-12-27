// 轻量 Markdown 解析器：满足“使用说明”与阶段产出文本的渲染需求，
// 支持标题(1-3级)、有序/无序列表、代码块、引用、表格、行内加粗/代码/链接。

export type MdBlock =
  | { type: "heading"; level: 1 | 2 | 3; text: string }
  | { type: "paragraph"; text: string }
  | { type: "list"; ordered: boolean; items: string[] }
  /** closed=false：流式输出时围栏尚未闭合，渲染器据此推迟解析（如 Mermaid 图）。 */
  | { type: "code"; lang: string; text: string; closed: boolean }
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
    // 代码块：围栏行允许带附加信息（```mermaid title=x、```c++），闭合行须与开围栏等长；
    // 未闭合时读到行尾为止并标记 closed=false。
    const fence = line.match(/^(`{3,})(\w*)/);
    if (fence) {
      const closing = new RegExp(`^${fence[1]}\\s*$`);
      const lang = fence[2].toLowerCase();
      const buf: string[] = [];
      i++;
      while (i < lines.length && !closing.test(lines[i])) {
        buf.push(lines[i]);
        i++;
      }
      const closed = i < lines.length;
      i++; // 跳过结束 fence（未闭合时已到行尾）
      blocks.push({ type: "code", lang, text: buf.join("\n"), closed });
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
    // HTML 注释（<!-- … -->）：按 Markdown 语义不可见——平台生成标记（<!-- generated-by: … -->）
    // 是元数据不是正文，标准渲染里浏览器本就不显示它；这里同样整块跳过（注释可跨多行）。
    if (line.trimStart().startsWith("<!--")) {
      while (i < lines.length && !lines[i].includes("-->")) i++;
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
    // 兜底保证推进：若某行被所有块规则的守卫拒绝又不属于任何块，按普通文本消费，避免死循环
    if (!buf.length) {
      buf.push(line);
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
