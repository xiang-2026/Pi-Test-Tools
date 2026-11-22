"use client";

/* Lucian UX/UI Prompt #088 · MIT License (c) 2026 Seokwoooo · https://lucianlabs.dev/uxui-prompt/#088
   Element: Empty folder that swallows paper
   移植适配：保留插画 / hover 张口 / 纸张飞入 + 吞下动画与模板按钮；
   去掉原卡片外框与内置项目列表（真实表格承担），CTA 点击后播放动画再执行外部动作。 */
import { useEffect, useRef, useState } from "react";

/** 模板按钮图标（沿用原元素的三枚线性图标） */
const ICONS = {
  doc: (
    <>
      <path d="M4 1.8h5.4L12.4 5v9.2H4z" />
      <path d="M9.4 1.8V5h3" />
    </>
  ),
  note: (
    <>
      <rect x="2.6" y="2.6" width="10.8" height="10.8" rx="2.4" />
      <path d="M5.4 6.2h5.2M5.4 9.4h3.4" />
    </>
  ),
  map: (
    <>
      <path d="M2 4.2l4-1.8 4 1.8 4-1.8v9.4l-4 1.8-4-1.8-4 1.8z" />
      <path d="M6 2.4v9.4M10 4.2v9.4" />
    </>
  ),
} as const;

export interface EmptyFolderAction {
  label: string;
  icon?: keyof typeof ICONS;
  /** 按钮图标底色（--c），同时作为飞入纸张的颜色 */
  color: string;
  onClick: () => void;
}

export default function EmptyFolder({
  title,
  subtitle,
  actions,
}: {
  title: string;
  subtitle: string;
  actions: EmptyFolderAction[];
}) {
  const root = useRef<HTMLDivElement>(null);
  const art = useRef<HTMLDivElement>(null);
  const fly = useRef<HTMLSpanElement>(null);
  // 动画期间锁住重复点击
  const [busy, setBusy] = useState(false);
  // 飞入动画的挂起定时器：卸载时清空，避免对已卸载组件 setState / 触发动作
  const timers = useRef<number[]>([]);
  useEffect(() => () => timers.current.forEach(clearTimeout), []);

  const run = (a: EmptyFolderAction, from: HTMLElement) => {
    if (busy) return;
    const rm = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    if (rm || !root.current || !art.current || !fly.current) {
      a.onClick();
      return;
    }
    setBusy(true);
    const rr = root.current.getBoundingClientRect();
    const s = root.current.offsetWidth / rr.width;
    const fr = from.getBoundingClientRect();
    const ar = art.current.getBoundingClientRect();
    // 纸张起点：按钮中心；终点：文件夹上部
    const x0 = (fr.left + fr.width / 2 - rr.left) * s;
    const y0 = (fr.top + fr.height / 2 - rr.top) * s;
    const x1 = (ar.left + ar.width / 2 - rr.left) * s;
    const y1 = (ar.top + ar.height * 0.3 - rr.top) * s;
    const dx = x1 - x0;
    const dy = y1 - y0;
    fly.current.style.setProperty("--c", a.color);
    fly.current.style.left = x0 - 13 + "px";
    fly.current.style.top = y0 - 16 + "px";
    art.current.classList.add("eat");
    fly.current.animate(
      [
        { transform: "translate(0,0) rotate(-10deg) scale(.5)", opacity: 0 },
        { transform: `translate(${dx * 0.45}px,${dy * 0.45 - 70}px) rotate(12deg) scale(1.1)`, opacity: 1, offset: 0.45 },
        { transform: `translate(${dx}px,${dy}px) rotate(0deg) scale(.8)`, opacity: 1, offset: 0.82 },
        { transform: `translate(${dx}px,${dy + 26}px) rotate(0deg) scale(.6)`, opacity: 0 },
      ],
      { duration: 760, easing: "cubic-bezier(.45,0,.25,1)" }
    );
    timers.current.push(
      window.setTimeout(() => {
        if (!art.current) return;
        art.current.classList.remove("eat");
        art.current.classList.add("gulp");
      }, 700)
    );
    timers.current.push(
      window.setTimeout(() => {
        if (art.current) art.current.classList.remove("gulp");
        setBusy(false);
        timers.current = [];
        a.onClick();
      }, 1180)
    );
  };

  return (
    <div className="ux u088" ref={root}>
      <div className="u088-empty">
        <div className="u088-art" ref={art} aria-hidden="true">
          <div className="u088-fl">
            <svg viewBox="0 0 168 128">
              <path d="M16 26a10 10 0 0 1 10-10h34a8 8 0 0 1 6 2.6l8 8.4h68a10 10 0 0 1 10 10v66a10 10 0 0 1-10 10H26a10 10 0 0 1-10-10z" fill="#0B9B70" />
              <g className="u088-pp a"><rect x="30" y="26" width="92" height="72" rx="6" fill="#EEF1F7" /><path d="M42 40h48M42 50h62M42 60h36" stroke="#C9D1DF" strokeWidth="3" strokeLinecap="round" /></g>
              <g className="u088-pp b"><rect x="50" y="32" width="90" height="68" rx="6" fill="#fff" /><path d="M62 46h52M62 56h64M62 66h30" stroke="#D3DAE6" strokeWidth="3" strokeLinecap="round" /></g>
              <g className="u088-front"><path d="M10 50a10 10 0 0 1 10-10h128a10 10 0 0 1 10 10.8l-5 52a10 10 0 0 1-10 9.2H25a10 10 0 0 1-10-9.2z" fill="#16C08C" /><path d="M22 47h124" stroke="#fff" strokeOpacity=".35" strokeWidth="2" strokeLinecap="round" /><rect x="66" y="72" width="36" height="8" rx="4" fill="#fff" fillOpacity=".38" /></g>
            </svg>
          </div>
          <span className="u088-sh" />
        </div>
        <p className="u088-t">{title}</p>
        <p className="u088-s">{subtitle}</p>
        <div className="u088-tpl" role="group" aria-label="开始操作">
          {actions.map((a) => (
            <button
              key={a.label}
              type="button"
              onClick={(e) => run(a, e.currentTarget)}
            >
              <i style={{ ["--c" as string]: a.color }} aria-hidden="true">
                <svg viewBox="0 0 16 16">{ICONS[a.icon ?? "doc"]}</svg>
              </i>
              {a.label}
            </button>
          ))}
        </div>
      </div>
      <span className="u088-fly" ref={fly} aria-hidden="true" />
    </div>
  );
}
