"use client";

import { memo, useEffect, useId, useRef, useState } from "react";
import NavIcon from "@/components/layout/NavIcon";
import Modal from "@/components/ui/Modal";

/**
 * Mermaid 图渲染（Markdown 的 ```mermaid 代码块，对齐 Knowly 问答里的流程图）。
 * 采用开源库 mermaid（MIT，mermaid-js/mermaid）渲染：库体只在页面上真的出现图时才动态加载，
 * 不进首屏包；配色映射到项目令牌，与对话气泡观感一致。工具条：放大 / 复制源码 / 下载 SVG。
 * securityLevel 为 strict：标签内的 HTML 被转义、点击交互禁用，输出 SVG 可安全内联。
 * 语法错误或库加载失败时退回显示源码，不影响回答的其余部分。
 */

let initialized = false;
async function loadMermaid(): Promise<typeof import("mermaid").default> {
  const mermaid = (await import("mermaid")).default;
  if (!initialized) {
    mermaid.initialize({
      startOnLoad: false,
      securityLevel: "strict",
      // 解析失败时不让 mermaid 往文档里画它自带的「Syntax error」示意图：那张图渲染进 body 末尾的
      // 临时容器后，mermaid 先抛错、后清理，容器会残留在页面上。失败展示由本组件的源码兜底负责。
      suppressErrorRendering: true,
      theme: "base",
      themeVariables: {
        primaryColor: "#ece7fb", // --lavender-soft
        primaryBorderColor: "#8f7bf3", // --lavender
        primaryTextColor: "#1f2a44", // --text
        lineColor: "#98a2b8", // --text-3
        secondaryColor: "#f4f6fc", // --surface-soft
        tertiaryColor: "#ffffff",
        edgeLabelBackground: "#ffffff",
        fontFamily: "inherit",
        fontSize: "14px",
      },
      flowchart: { useMaxWidth: true },
    });
    initialized = true;
  }
  return mermaid;
}

/** 复制到剪贴板；Clipboard API 不可用（非安全上下文 / 权限被拒）时回退 execCommand。 */
async function copyText(text: string): Promise<boolean> {
  if (navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      /* 回退到下面的 execCommand */
    }
  }
  const ta = document.createElement("textarea");
  ta.value = text;
  ta.style.position = "fixed";
  ta.style.opacity = "0";
  document.body.appendChild(ta);
  ta.select();
  let ok = false;
  try {
    ok = document.execCommand("copy");
  } catch {
    ok = false;
  }
  ta.remove();
  return ok;
}

function clipMessage(message: string, limit = 160): string {
  const oneLine = message.replace(/\s+/g, " ").trim();
  return oneLine.length > limit ? `${oneLine.slice(0, limit)}…` : oneLine;
}

function MermaidDiagram({ source, onRegenerate }: { source: string; onRegenerate?: (source: string, error: string) => void }) {
  // mermaid 要求渲染 id 在文档内唯一；React 的 useId 含符号字符，这里只保留字母数字
  const baseId = `mmd-${useId().replace(/[^a-zA-Z0-9]/g, "")}`;
  // effect 每执行一次（开发模式 StrictMode 双调用、源码变化）换一个新的渲染 id
  const attemptRef = useRef(0);
  const [svg, setSvg] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [zoomOpen, setZoomOpen] = useState(false);
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    let disposed = false;
    // mermaid 把临时容器挂在 body 下、按 id 取回。两次渲染若共用同一个 id，先结束的那次会移走
    // 后者正在用的容器，后者随即报 "reading 'firstChild'"——一条消息里只有一张图时必现。
    const renderId = `${baseId}-${attemptRef.current++}`;
    setSvg(null);
    setError(null);
    void (async () => {
      try {
        const mermaid = await loadMermaid();
        // 库加载完成前已被下一轮执行取代：不再重复渲染
        if (disposed) return;
        const { svg: rendered } = await mermaid.render(renderId, source);
        if (!disposed) setSvg(rendered);
      } catch (err) {
        if (!disposed) setError((err as Error)?.message || "流程图渲染失败");
      } finally {
        // 只清本次渲染自己的临时容器（id 每次唯一，不会碰到别的渲染）
        document.getElementById(`d${renderId}`)?.remove();
      }
    })();
    return () => {
      disposed = true;
    };
  }, [source, baseId]);

  const copySource = async () => {
    if (await copyText(source)) {
      setCopied(true);
      setTimeout(() => setCopied(false), 1200);
    }
  };

  // 与 ExportDialog 同款的下载写法：Blob → 临时 URL → <a download>
  const download = () => {
    const blob = new Blob([svg ?? source], { type: svg ? "image/svg+xml" : "text/plain" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = svg ? "流程图.svg" : "流程图.mmd";
    a.click();
    URL.revokeObjectURL(url);
  };

  return (
    <>
      <div className="md-diagram">
        <div className="md-diagram-toolbar">
          <button
            type="button"
            className="md-diagram-btn"
            onClick={() => setZoomOpen(true)}
            disabled={!svg}
            aria-label="放大"
            title="放大"
          >
            <NavIcon name="maximize" size={15} />
          </button>
          <button
            type="button"
            className={`md-diagram-btn${copied ? " copied" : ""}`}
            onClick={() => void copySource()}
            aria-label="复制源码"
            title={copied ? "已复制" : "复制 Mermaid 源码"}
          >
            <NavIcon name={copied ? "check" : "copy"} size={15} />
          </button>
          <button
            type="button"
            className="md-diagram-btn"
            onClick={download}
            aria-label="下载"
            title={svg ? "下载 SVG" : "下载源码"}
          >
            <NavIcon name="download" size={15} />
          </button>
        </div>
        {error ? (
          <div className="md-diagram-error" role="note">
            <div className="md-diagram-error-row">
              <span className="md-diagram-error-note">流程图语法有误，已显示源码（{clipMessage(error)}）</span>
              {onRegenerate && (
                <button
                  type="button"
                  className="md-diagram-btn md-diagram-regen"
                  onClick={() => onRegenerate(source, error)}
                  aria-label="重新生成"
                  title="让模型修正语法后重新生成"
                >
                  <NavIcon name="refresh" size={14} />
                  重新生成
                </button>
              )}
            </div>
            <pre>
              <code>{source}</code>
            </pre>
          </div>
        ) : svg ? (
          // strict 模式下 mermaid 已对输出做净化，可安全内联
          <div className="md-diagram-body" dangerouslySetInnerHTML={{ __html: svg }} />
        ) : (
          <div className="md-diagram-error" role="status">流程图渲染中…</div>
        )}
      </div>
      {/* 放大：复用同一份 SVG，不二次渲染 */}
      <Modal open={zoomOpen} title="流程图" onClose={() => setZoomOpen(false)} width={960}>
        {svg ? <div className="md-diagram-body md-diagram-body-lg" dangerouslySetInnerHTML={{ __html: svg }} /> : null}
      </Modal>
    </>
  );
}

// 每个流式 chunk 都会重渲染父级 Markdown；源码不变时跳过，避免重复触发渲染
export default memo(MermaidDiagram);
