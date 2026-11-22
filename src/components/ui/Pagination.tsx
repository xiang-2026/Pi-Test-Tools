"use client";

/* Lucian UX/UI Prompt #043 · MIT License (c) 2026 Seokwoooo · https://lucianlabs.dev/uxui-prompt/#043
   Element: Stretching pagination
   移植适配：保留拉伸胶囊指示器 / 页码 / 圆形箭头 / 滚动翻页数字 / 左右方向键；
   去掉画廊头部与作品网格，页码按钮窗口化以支持任意总页数（1 … n-1 n n+1 … N）。
   数字滚动与指示器定位保持原实现的 DOM 写入方式（React 不渲染其内容，避免双写）。 */
import { useLayoutEffect, useMemo, useRef } from "react";

/** 窗口化页码：总页数 ≤7 全量展示，否则 1 … current±1 … N */
function windowed(page: number, total: number): (number | "…")[] {
  if (total <= 7) return Array.from({ length: total }, (_, i) => i + 1);
  const out: (number | "…")[] = [1];
  if (page > 3) out.push("…");
  for (let p = Math.max(2, page - 1); p <= Math.min(total - 1, page + 1); p++) out.push(p);
  if (page < total - 2) out.push("…");
  out.push(total);
  return out;
}

export default function Pagination({
  page,
  totalPages,
  onChange,
}: {
  page: number;
  totalPages: number;
  onChange: (page: number) => void;
}) {
  const root = useRef<HTMLDivElement>(null);
  const nav = useRef<HTMLElement>(null);
  const ind = useRef<HTMLSpanElement>(null);
  // 上一页码：与当前 page 比较得出翻页方向（>0 向右，<0 向左，0 表示首次渲染直接就位）
  const prev = useRef(page);
  // 滚动数字的前台槽位（两个 span 轮换）
  const front = useRef(0);
  const pages = useMemo(() => windowed(page, Math.max(totalPages, 1)), [page, totalPages]);

  useLayoutEffect(() => {
    const d = page > prev.current ? 1 : page < prev.current ? -1 : 0;
    prev.current = page;
    const pager = nav.current;
    const indEl = ind.current;
    // 注意：计数器在 nav 外（.u043-cnt 是 .u043-pager 的兄弟节点），要从根节点查询
    const nums = root.current?.querySelectorAll<HTMLSpanElement>(".u043-num span");
    const rm = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    // 滚动翻页数字：前台滚出、后台滚入（与原实现一致的两槽轮换）
    if (nums && nums.length === 2) {
      const out = nums[front.current];
      const inn = nums[1 - front.current];
      front.current = 1 - front.current;
      inn.textContent = String(page);
      if (d === 0 || rm) {
        out.style.opacity = "0";
        inn.style.opacity = "1";
        inn.style.transform = "none";
      } else {
        inn.style.transition = "none";
        inn.style.transform = `translateY(${d * 100}%)`;
        inn.style.opacity = "0";
        void inn.offsetWidth;
        inn.style.transition = "";
        inn.style.transform = "none";
        inn.style.opacity = "1";
        out.style.transform = `translateY(${-d * 100}%)`;
        out.style.opacity = "0";
      }
    }
    // 拉伸指示器：按方向决定先动哪条边（先到的一侧立即贴住，另一侧弹性追赶）
    if (pager && indEl) {
      const btn = pager.querySelector<HTMLButtonElement>('.u043-pg[aria-current="page"]');
      if (btn) {
        pager.classList.remove("go-r", "go-l");
        if (d !== 0 && !rm) {
          pager.classList.toggle("go-r", d > 0);
          pager.classList.toggle("go-l", d < 0);
        } else {
          indEl.style.transition = "none";
        }
        indEl.style.setProperty("--l", btn.offsetLeft + "px");
        indEl.style.setProperty("--r", pager.clientWidth - btn.offsetLeft - btn.offsetWidth + "px");
        if (indEl.style.transition === "none") {
          void indEl.offsetWidth;
          indEl.style.transition = "";
        }
      }
    }
  }, [page, totalPages]);

  const total = Math.max(totalPages, 1);

  return (
    <div className="pagination ux u043" ref={root}>
      {total > 1 && (
        <nav
          className="u043-pager"
          ref={nav}
          aria-label="分页"
          onKeyDown={(e) => {
            const d = e.key === "ArrowRight" ? 1 : e.key === "ArrowLeft" ? -1 : 0;
            if (d) {
              e.preventDefault();
              const next = page + d;
              if (next >= 1 && next <= total) onChange(next);
            }
          }}
        >
          <span className="u043-ind" ref={ind} aria-hidden="true" />
          <button
            className="u043-ar"
            type="button"
            disabled={page <= 1}
            aria-label="上一页"
            onClick={() => onChange(page - 1)}
          >
            <svg viewBox="0 0 16 16" aria-hidden="true">
              <path d="M10 3.5L5.5 8l4.5 4.5" />
            </svg>
          </button>
          {pages.map((p, i) =>
            p === "…" ? (
              <span className="u043-el" key={`e${i}`} aria-hidden="true">
                …
              </span>
            ) : (
              <button
                className="u043-pg"
                key={p}
                type="button"
                aria-current={p === page ? "page" : undefined}
                aria-label={`第 ${p} 页`}
                onClick={() => onChange(p)}
              >
                {p}
              </button>
            )
          )}
          <button
            className="u043-ar"
            type="button"
            disabled={page >= total}
            aria-label="下一页"
            onClick={() => onChange(page + 1)}
          >
            <svg viewBox="0 0 16 16" aria-hidden="true">
              <path d="M6 3.5L10.5 8 6 12.5" />
            </svg>
          </button>
        </nav>
      )}
      <span className="u043-cnt" aria-hidden="true">
        <span className="u043-num">
          <span />
          <span />
        </span>
        <em>/ {total} 页</em>
      </span>
    </div>
  );
}
