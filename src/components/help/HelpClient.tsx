"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import Markdown from "@/components/Markdown";
import { extractOutline } from "@/lib/markdown";
import type { HelpPage } from "@/lib/help-content";

/** 左侧导航的页面图标序号（01 起的等宽编号，对齐文档站的目录条目）。 */
function pad2(n: number) {
  return String(n + 1).padStart(2, "0");
}

export default function HelpClient({ pages }: { pages: HelpPage[] }) {
  const [index, setIndex] = useState(0);
  const [activeId, setActiveId] = useState<string>("");
  const [voted, setVoted] = useState<"yes" | "no" | null>(null);
  const [copied, setCopied] = useState(false);
  const mainRef = useRef<HTMLDivElement>(null);
  const page = pages[index];

  const outlines = useMemo(
    () => pages.map((p) => extractOutline(p.content).filter((o) => o.level > 1)),
    [pages],
  );

  // 初始与切页时默认高亮第一个小节（滚动后再由 scroll-spy 接管）。
  useEffect(() => {
    setActiveId(outlines[index]?.[0]?.id ?? "");
  }, [index, outlines]);

  /** 切换页面：重置阅读状态并把 ?page= 同步到地址栏（replaceState 不产生历史记录）。 */
  const goTo = useCallback(
    (i: number) => {
      if (i === index) {
        mainRef.current?.scrollTo({ top: 0, behavior: "smooth" });
        return;
      }
      setIndex(i);
      setVoted(null);
      setActiveId("");
      mainRef.current?.scrollTo({ top: 0 });
      const slug = pages[i]?.slug;
      if (slug) window.history.replaceState(null, "", `/help?page=${slug}`);
    },
    [index, pages],
  );

  // 支持直达：/help?page=<slug>#<标题锚点>（如从系统设置的「使用说明」入口跳转）。
  // 用 window.location 读取而非 useSearchParams，避免静态渲染时的 Suspense 要求。
  useEffect(() => {
    const applySearch = () => {
      const params = new URLSearchParams(window.location.search);
      const target = params.get("page");
      const found = target ? pages.findIndex((p) => p.slug === target || p.title === target) : -1;
      if (found >= 0) setIndex(found);
      const hash = window.location.hash.replace(/^#/, "");
      if (hash) {
        const id = decodeURIComponent(hash);
        setTimeout(() => document.getElementById(id)?.scrollIntoView({ block: "start" }), 80);
      }
    };
    applySearch();
    // 浏览器前进/后退时恢复对应页面（replaceState 切页不产生记录，但直达链接仍可后退回首页）
    window.addEventListener("popstate", applySearch);
    return () => window.removeEventListener("popstate", applySearch);
  }, [pages]);

  /** 滚动侦测（scroll-spy）：当前读到的标题高亮到右侧目录。 */
  const handleScroll = useCallback(() => {
    const main = mainRef.current;
    if (!main) return;
    const marks = outlines[index];
    if (!marks.length) return;
    const top = main.scrollTop + 96;
    let current = marks[0].id;
    for (const m of marks) {
      const el = document.getElementById(m.id);
      if (el && el.offsetTop <= top) current = m.id;
    }
    setActiveId((prev) => (prev === current ? prev : current));
  }, [index, outlines]);

  const jumpTo = (id: string) => {
    document.getElementById(id)?.scrollIntoView({ behavior: "smooth", block: "start" });
  };

  const copyLink = async () => {
    const url = `${window.location.origin}/help?page=${page.slug}`;
    try {
      await navigator.clipboard.writeText(url);
      setCopied(true);
    } catch {
      // 剪贴板 API 不可用（非安全上下文等）：退回 execCommand 同步复制
      const ta = document.createElement("textarea");
      ta.value = url;
      ta.style.position = "fixed";
      ta.style.opacity = "0";
      document.body.appendChild(ta);
      ta.select();
      const ok = document.execCommand("copy");
      ta.remove();
      if (!ok) {
        window.prompt("复制页面链接：", url);
        return;
      }
      setCopied(true);
    }
    setTimeout(() => setCopied(false), 2000);
  };

  const prev = index > 0 ? pages[index - 1] : null;
  const next = index < pages.length - 1 ? pages[index + 1] : null;

  return (
    <div className="page page-fill help-doc-page">
      <div className="card help-doc-card">
        <div className="help-doc">
          {/* 左：页面导航 */}
          <aside className="help-doc-nav">
            <div className="help-doc-nav-hd">使用说明</div>
            <div className="help-doc-nav-sub">平台工作流、页面功能与使用方式</div>
            <nav aria-label="文档页面">
              {pages.map((p, i) => (
                <button
                  key={p.slug}
                  className={`help-nav-item${i === index ? " active" : ""}`}
                  onClick={() => goTo(i)}
                  aria-current={i === index ? "page" : undefined}
                >
                  <span className="help-nav-no">{pad2(i)}</span>
                  <span className="help-nav-label">{p.title}</span>
                </button>
              ))}
            </nav>
          </aside>

          {/* 中：正文（滚动容器） */}
          <div className="help-doc-main" ref={mainRef} onScroll={handleScroll}>
            <article className="help-article">
              <div className="help-crumb">
                <span>使用说明</span>
                <span className="help-crumb-sep">/</span>
                <span className="help-crumb-cur">{page.title}</span>
                <button className="help-copy-btn" onClick={() => void copyLink()} title="复制本页链接">
                  {copied ? "已复制" : "复制链接"}
                </button>
              </div>
              <Markdown source={page.content} />

              <div className="help-feedback">
                <span>这份文档对您有帮助吗？</span>
                <div className="help-feedback-btns">
                  <button
                    className={`help-feedback-btn${voted === "yes" ? " voted" : ""}`}
                    onClick={() => setVoted("yes")}
                    disabled={voted !== null}
                  >
                    <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M7 10v12" /><path d="M15 5.88 14 10h5.83a2 2 0 0 1 1.92 2.56l-2.33 8A2 2 0 0 1 17.5 22H4a2 2 0 0 1-2-2v-8a2 2 0 0 1 2-2h2.76a2 2 0 0 0 1.79-1.11L12 2a3.13 3.13 0 0 1 3 3.88Z" /></svg>
                    有帮助
                  </button>
                  <button
                    className={`help-feedback-btn${voted === "no" ? " voted" : ""}`}
                    onClick={() => setVoted("no")}
                    disabled={voted !== null}
                  >
                    <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M17 14V2" /><path d="M9 18.12 10 14H4.17a2 2 0 0 1-1.92-2.56l2.33-8A2 2 0 0 1 6.5 2H20a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2h-2.76a2 2 0 0 0-1.79 1.11L12 22a3.13 3.13 0 0 1-3-3.88Z" /></svg>
                    无帮助
                  </button>
                </div>
                {voted && <span className="help-feedback-done">感谢您的反馈</span>}
              </div>

              <div className="help-pager">
                {prev ? (
                  <button className="help-pager-card" onClick={() => goTo(index - 1)}>
                    <span className="help-pager-label">← 上一篇</span>
                    <span className="help-pager-title">{prev.title}</span>
                  </button>
                ) : (
                  <span className="help-pager-card is-empty" aria-hidden="true" />
                )}
                {next ? (
                  <button className="help-pager-card next" onClick={() => goTo(index + 1)}>
                    <span className="help-pager-label">下一篇 →</span>
                    <span className="help-pager-title">{next.title}</span>
                  </button>
                ) : (
                  <span className="help-pager-card is-empty" aria-hidden="true" />
                )}
              </div>
            </article>
          </div>

          {/* 右：本页目录（滚动侦测高亮） */}
          <aside className="help-doc-toc">
            <div className="help-toc-hd">本页目录</div>
            {outlines[index].length ? (
              outlines[index].map((h, j) => (
                <a
                  key={j}
                  className={`help-toc-item${h.level === 3 ? " lv3" : ""}${activeId === h.id ? " active" : ""}`}
                  onClick={() => jumpTo(h.id)}
                >
                  {h.text}
                </a>
              ))
            ) : (
              <div className="help-toc-empty">本页没有小节</div>
            )}
          </aside>
        </div>
      </div>
    </div>
  );
}
