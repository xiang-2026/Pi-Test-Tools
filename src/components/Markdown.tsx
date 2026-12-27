import { parseMarkdown, slug } from "@/lib/markdown";
import NavIcon from "@/components/layout/NavIcon";
import MermaidDiagram from "@/components/ui/MermaidDiagram";

/** 图片地址白名单：仅允许站内路径与 http(s) / data:image，避免文档内容注入脚本协议。 */
function safeImageSrc(src: string): string | null {
  const s = src.trim();
  if (s.startsWith("/") && !s.startsWith("//")) return s;
  if (/^https?:\/\//i.test(s) || /^data:image\//i.test(s)) return s;
  return null;
}

/** 单行内的 Obsidian wikilink 语法 → Markdown 链接：[[p]] / [[p|别名]] / [[p#标题]] / ![[文件]]。 */
function convertWikiLine(line: string): string {
  return line
    // 模型偶尔把嵌入语法和图片语法拼成 ![[描述]](url)：归一为标准图片写法。
    // 仅限站内路径 / http(s) 地址，避免吞掉后面恰好跟括号的普通嵌入（如 ![[logo]](左上角)）。
    .replace(
      /!\[\[([^\]|#]+)(?:#[^\]|]+)?(?:\|([^\]]+))?\]\]\(((?:\/(?!\/)|https?:\/\/)[^)\s]+)\)/g,
      (_m, alt: string, alias: string, url: string) => `![${(alias ?? alt).trim()}](${url})`,
    )
    .replace(/!\[\[([^\]|#]+)(?:#[^\]|]+)?(?:\|([^\]]+))?\]\]/g, (_m, file, alt) => `![${alt || file}](wikifile://${encodeURIComponent(file)})`)
    .replace(/\[\[([^\]|#]+)(?:#([^\]|]+))?(?:\|([^\]]+))?\]\]/g, (_m, target, anchor, alias) => {
      // 未写别名时对齐 Obsidian：[[页面#小节]] 显示「页面#小节」，否则同页多处引用无法分辨指向
      const label = alias || (anchor ? `${target}#${anchor}` : target);
      return `[${label}](wiki://${encodeURIComponent(`${target}${anchor ? `#${anchor}` : ""}`)})`;
    })
    // 行尾被截断、缺少 ]] 的 [[链接：转为「未闭合链接」，渲染时不泄露原始 [[ 文本。
    .replace(/\[\[([^\[\]]+?)[ \t]*$/g, (_m, target: string) =>
      `[${target.trim()}](wikipartial://${encodeURIComponent(target.trim())})`,
    );
}

/**
 * wikilink 预处理：代码围栏内的行原样保留——代码里的 [[ ]] 不是双链
 * （如 Mermaid 的 A[[节点]] 子程序形状，被改写后图就画不出来）。围栏规则与 parseMarkdown 一致。
 */
function preprocessWikiSyntax(source: string): string {
  let fence: string | null = null;
  return source
    .split("\n")
    .map((line) => {
      const marker = /^(`{3,})(\w*)/.exec(line)?.[1];
      if (fence) {
        if (marker === fence && /^\s*$/.test(line.slice(fence.length))) fence = null;
        return line;
      }
      if (marker) {
        fence = marker;
        return line;
      }
      return convertWikiLine(line);
    })
    .join("\n");
}

/** wikilink 渲染上下文：点击跳转 + 判断目标页面是否存在（未解析链接按 Obsidian 规则淡化）。 */
interface WikiCtx {
  onWikiLink?: WikiLinkHandler;
  isUnresolved?: (target: string, alias: string) => boolean;
  /** 来源脚注 [^K编号] 点击：由调用方按编号查引用映射并跳转（渲染层不持有映射）。 */
  onFootnote?: (key: string) => void;
}

function inline(text: string, keyPrefix: string, ctx: WikiCtx = {}): React.ReactNode[] {
  const { onWikiLink, isUnresolved, onFootnote } = ctx;
  const nodes: React.ReactNode[] = [];
  // 图片模式须排在链接之前，否则 ![alt](src) 会被当作普通链接并残留前导 "!"；脚注 [^K编号] 须在普通链接之前
  const regex = /(!\[([^\]]*)\]\(([^)\s]+)\))|(\*\*([^*]+)\*\*)|(`([^`]+)`)|(\[\^(K\d+)\])|(\[([^\]]+)\]\(([^)]+)\))/g;
  let last = 0;
  let m: RegExpExecArray | null;
  let i = 0;
  while ((m = regex.exec(text))) {
    if (m.index > last) nodes.push(text.slice(last, m.index));
    const key = `${keyPrefix}-${i++}`;
    if (m[1] !== undefined) {
      const src = m[3];
      if (src.startsWith("wikifile://")) {
        // Obsidian 嵌入 ![[文件]]：站内文件嵌入，先展示为嵌入占位（图片 URL 需由页面元数据提供）。
        const file = decodeURIComponent(src.slice("wikifile://".length));
        nodes.push(
          <span key={key} className="md-wiki-embed" title={file}>
            <NavIcon name="image" size={12} /> {file}
          </span>,
        );
      } else {
        const safe = safeImageSrc(src);
        nodes.push(safe ? <img key={key} src={safe} alt={m[2]} loading="lazy" /> : <span key={key}>{m[2]}</span>);
      }
    } else if (m[5] !== undefined) nodes.push(<strong key={key}>{m[5]}</strong>);
    else if (m[7] !== undefined) nodes.push(<code key={key}>{m[7]}</code>);
    else if (m[9] !== undefined) {
      // 来源脚注 [^K编号]：渲染为上标标记，点击由调用方解析编号并跳转 / 定位原文
      const keyId = m[9];
      nodes.push(
        <sup
          key={key}
          className={`kb-cite-mark${onFootnote ? " clickable" : ""}`}
          role={onFootnote ? "button" : undefined}
          tabIndex={onFootnote ? 0 : undefined}
          onClick={onFootnote ? () => onFootnote(keyId) : undefined}
        >
          {keyId}
        </sup>,
      );
    } else if (m[10] !== undefined) {
      const href = m[12];
      const alias = m[11];
      if (href.startsWith("wikipartial://")) {
        // 未闭合链接：对齐 Obsidian 编辑态，淡色 [[ + 链接色文字；点击按前缀匹配目标页面。
        const target = decodeURIComponent(href.slice("wikipartial://".length));
        nodes.push(
          <span key={key} className="md-wiki-partial" title="链接未闭合（缺少 ]]）">
            <span className="md-wiki-partial-bracket">[[</span>
            {onWikiLink ? (
              <a
                href="#"
                className="md-wiki-link is-unresolved"
                onClick={(event) => {
                  event.preventDefault();
                  onWikiLink(target, "", target);
                }}
              >
                {target}
              </a>
            ) : (
              <span className="md-wiki-text">{target}</span>
            )}
          </span>,
        );
      } else if (href.startsWith("wiki://")) {
        const raw = decodeURIComponent(href.slice("wiki://".length));
        const anchorIndex = raw.indexOf("#");
        const target = anchorIndex >= 0 ? raw.slice(0, anchorIndex) : raw;
        const anchor = anchorIndex >= 0 ? raw.slice(anchorIndex + 1) : "";
        // label 为「target#anchor」说明用户没写别名：处理函数拿到的 alias 仍为空
        const userAlias = anchor && alias === `${target}#${anchor}` ? "" : alias;
        if (onWikiLink) {
          const unresolved = isUnresolved?.(target, userAlias) ?? false;
          nodes.push(
            <a
              key={key}
              href="#"
              className={`md-wiki-link${unresolved ? " is-unresolved" : ""}`}
              title={unresolved ? `页面「${target}」尚未创建` : undefined}
              onClick={(event) => {
                  event.preventDefault();
                  onWikiLink(target, anchor, userAlias);
                }}
            >
              {alias || target}
            </a>,
          );
        } else {
          nodes.push(<span key={key} className="md-wiki-text">{alias || target}</span>);
        }
      } else {
        nodes.push(<a key={key} href={href} target="_blank" rel="noreferrer">{alias}</a>);
      }
    }
    last = regex.lastIndex;
  }
  if (last < text.length) nodes.push(text.slice(last));
  return nodes;
}

export type WikiLinkHandler = (target: string, anchor: string, alias: string) => void;

// Obsidian callout：别名归一到主类型，颜色取 Obsidian 默认主题的 RGB，图标为对应的线性 SVG。
const CALLOUT_ALIASES: Record<string, string> = {
  summary: "abstract", tldr: "abstract",
  hint: "tip", important: "tip",
  check: "success", done: "success",
  help: "question", faq: "question",
  caution: "warning", attention: "warning",
  fail: "failure", missing: "failure",
  error: "danger",
  cite: "quote",
};

const CALLOUT_COLORS: Record<string, string> = {
  note: "8, 109, 221",
  info: "8, 109, 221",
  todo: "8, 109, 221",
  abstract: "0, 191, 188",
  tip: "0, 191, 188",
  success: "8, 185, 78",
  question: "236, 117, 0",
  warning: "236, 117, 0",
  failure: "233, 49, 71",
  danger: "233, 49, 71",
  bug: "233, 49, 71",
  example: "120, 82, 238",
  quote: "158, 158, 158",
};

const CALLOUT_ICONS: Record<string, React.ReactNode> = {
  note: <><path d="M12 20h9" /><path d="M16.4 3.6a2.1 2.1 0 1 1 3 3L7 19l-4 1 1-4Z" /></>,
  info: <><circle cx="12" cy="12" r="10" /><path d="M12 16v-4" /><path d="M12 8h.01" /></>,
  todo: <><circle cx="12" cy="12" r="10" /><path d="m9 12 2 2 4-4" /></>,
  abstract: <><rect x="8" y="2" width="8" height="4" rx="1" /><path d="M16 4h2a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h2" /><path d="M12 11h4" /><path d="M12 16h4" /><path d="M8 11h.01" /><path d="M8 16h.01" /></>,
  tip: <path d="M8.5 14.5A2.5 2.5 0 0 0 11 12c0-1.4-.5-2-1-3-1.1-2.1-.2-4 2-6 .5 2.5 2 4.9 4 6.5 2 1.6 3 3.5 3 5.5a7 7 0 1 1-14 0c0-1.2.4-2.3 1-3.2.3 1.6 1.3 2.7 2.5 2.7Z" />,
  success: <path d="M20 6 9 17l-5-5" />,
  question: <><circle cx="12" cy="12" r="10" /><path d="M9.1 9a3 3 0 0 1 5.8 1c0 2-3 3-3 3" /><path d="M12 17h.01" /></>,
  warning: <><path d="m21.7 18-8-14a2 2 0 0 0-3.5 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.7-3Z" /><path d="M12 9v4" /><path d="M12 17h.01" /></>,
  failure: <><path d="M18 6 6 18" /><path d="m6 6 12 12" /></>,
  danger: <path d="M13 2 3 14h9l-1 8 10-12h-9l1-8z" />,
  bug: <><rect x="8" y="6" width="8" height="14" rx="4" /><path d="m19 7-3 2" /><path d="m5 7 3 2" /><path d="m19 19-3-2" /><path d="m5 19 3-2" /><path d="M20 13h-4" /><path d="M4 13h4" /><path d="m10 4 1 2" /><path d="m14 4-1 2" /></>,
  example: <><path d="M8 6h13" /><path d="M8 12h13" /><path d="M8 18h13" /><path d="M3 6h.01" /><path d="M3 12h.01" /><path d="M3 18h.01" /></>,
  quote: <><path d="M3 21c3 0 7-1 7-8V5c0-1.3-.8-2-2-2H4c-1.3 0-2 .8-2 2v6c0 1.1.9 2 2 2h2c1 0 1 0 1 1v1c0 1-1 2-2 2s-1 0-1 1v2c0 1 0 2 1 2z" /><path d="M15 21c3 0 7-1 7-8V5c0-1.3-.8-2-2-2h-4c-1.3 0-2 .8-2 2v6c0 1.1.9 2 2 2h.8c0 2.2-.8 4-2.8 4-1 0-1 0-1 1v2c0 1 0 2 1 2z" /></>,
};

function Callout({
  kind: rawKind,
  title,
  lines,
  keyPrefix,
  ctx,
}: {
  kind: string;
  title: string;
  lines: string[];
  keyPrefix: string;
  ctx: WikiCtx;
}) {
  const kind = CALLOUT_ALIASES[rawKind] ?? (CALLOUT_COLORS[rawKind] ? rawKind : "note");
  const label = title || rawKind.charAt(0).toUpperCase() + rawKind.slice(1);
  return (
    <div className={`md-callout md-callout-${kind}`} style={{ "--callout-color": CALLOUT_COLORS[kind] } as React.CSSProperties}>
      <div className="md-callout-title">
        <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
          {CALLOUT_ICONS[kind]}
        </svg>
        <span>{inline(label, `${keyPrefix}-t`, ctx)}</span>
      </div>
      {lines.length > 0 && (
        <div className="md-callout-content">
          {lines.map((line, i) => (
            <span key={i}>
              {inline(line, `${keyPrefix}-l${i}`, ctx)}
              {i < lines.length - 1 && <br />}
            </span>
          ))}
        </div>
      )}
    </div>
  );
}

export default function Markdown({
  source,
  onWikiLink,
  isUnresolved,
  onFootnote,
  onDiagramRegenerate,
}: {
  source: string;
  /** 提供时，[[wikilink]] 渲染为可点击链接（跳转/定位）；否则渲染为文本。 */
  onWikiLink?: WikiLinkHandler;
  /** 判断 wikilink 目标是否不存在；为 true 时按 Obsidian 未解析链接样式淡化。 */
  isUnresolved?: (target: string, alias: string) => boolean;
  /** 来源脚注 [^K编号] 点击：调用方按编号查引用映射后跳转 / 定位原文。 */
  onFootnote?: (key: string) => void;
  /** Mermaid 渲染失败时回调（源码 + 错误信息）：对话页用它把修正请求发回模型。 */
  onDiagramRegenerate?: (source: string, error: string) => void;
}) {
  const blocks = parseMarkdown(preprocessWikiSyntax(source));
  const ctx: WikiCtx = { onWikiLink, isUnresolved, onFootnote };
  return (
    <div className="md">
      {blocks.map((block, idx) => {
        switch (block.type) {
          case "heading": {
            const Tag = (`h${block.level}` as unknown) as "h1";
            return (
              <Tag key={idx} id={slug(block.text)}>
                {inline(block.text, `h${idx}`, ctx)}
              </Tag>
            );
          }
          case "paragraph":
            return <p key={idx}>{inline(block.text, `p${idx}`, ctx)}</p>;
          case "list":
            return block.ordered ? (
              <ol key={idx}>{block.items.map((it, i) => <li key={i}>{inline(it, `li${idx}-${i}`, ctx)}</li>)}</ol>
            ) : (
              <ul key={idx}>{block.items.map((it, i) => <li key={i}>{inline(it, `li${idx}-${i}`, ctx)}</li>)}</ul>
            );
          case "code":
            if (block.lang === "mermaid") {
              // 流式输出中围栏尚未闭合：先占位，闭合后再交给渲染器，避免拿半截源码反复解析
              return block.closed ? (
                <MermaidDiagram
                  key={idx}
                  source={block.text}
                  onRegenerate={onDiagramRegenerate}
                />
              ) : (
                <div key={idx} className="md-diagram md-diagram-pending" role="status">
                  流程图生成中…
                </div>
              );
            }
            return <pre key={idx}><code>{block.text}</code></pre>;
          case "quote":
            return <blockquote key={idx}>{inline(block.text, `q${idx}`, ctx)}</blockquote>;
          case "callout":
            return (
              <Callout
                key={idx}
                kind={block.kind}
                title={block.title}
                lines={block.lines}
                keyPrefix={`c${idx}`}
                ctx={ctx}
              />
            );
          case "hr":
            return <hr key={idx} />;
          case "table":
            return (
              <table key={idx}>
                <thead>
                  <tr>{block.header.map((h, i) => <th key={i}>{inline(h, `th${idx}-${i}`, ctx)}</th>)}</tr>
                </thead>
                <tbody>
                  {block.rows.map((row, r) => (
                    <tr key={r}>{row.map((c, i) => <td key={i}>{inline(c, `td${idx}-${r}-${i}`, ctx)}</td>)}</tr>
                  ))}
                </tbody>
              </table>
            );
          default:
            return null;
        }
      })}
    </div>
  );
}
