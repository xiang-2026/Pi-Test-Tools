// Lucian UX/UI Prompt #370 · MIT License (c) 2026 Seokwoooo · https://lucianlabs.dev/uxui-prompt/#370
// 由「滚动点亮时间轴」改造为对话页左侧的阶段流转图：对话流滚动时中线自上而下点亮，
// 各阶段的圆点与左右交替的状态卡在光点到达时弹亮，回滚反向熄灭；点击圆点跳转到对应阶段卡片。
// 与原版差异：驱动源由组件内部滚动改为对话流容器滚动；事件数据换成工作流阶段与实时状态。
"use client";

import { useCallback, useEffect, useRef, useState, type RefObject } from "react";
import "./u370.css";

export interface StageFlowItem {
  stage: string;
  label: string;
  status: string;
  /** 状态色调：done → mint；running → accent；其余弱化。 */
  tone: "done" | "running" | "other";
}

/** 主列宽度低于此值时隐藏（轻量细栏仅 36px 宽，只需避开对话卡片左缘）。 */
const MIN_MAIN_WIDTH = 880;

export default function StageTimeline({
  items,
  threadRef,
}: {
  items: StageFlowItem[];
  /** 对话流滚动容器（.production-thread-scroll），滚动驱动与阶段卡片定位都基于它。 */
  threadRef: RefObject<HTMLDivElement | null>;
}) {
  const rootRef = useRef<HTMLDivElement>(null);
  const lineFillRef = useRef<HTMLElement>(null);
  const [reached, setReached] = useState<boolean[]>(() => items.map(() => false));
  // 初始 true 保证首帧挂载（effect 需要从已挂载元素找到父级主列）；观察器首轮回调立即按实际宽度校正。
  const [visible, setVisible] = useState(true);

  /** 光点进度与各阶段是否到达（对齐原版 draw：tip = scrollTop + clientHeight*0.6）。 */
  const draw = useCallback(() => {
    const sc = threadRef.current;
    if (!sc || !items.length) return;
    const scTop = sc.getBoundingClientRect().top;
    const tip = sc.scrollTop + sc.clientHeight * 0.6;
    const centers = items.map((it) => {
      const el = sc.querySelector<HTMLElement>(`[data-stage="${it.stage}"]`);
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return r.top - scTop + sc.scrollTop + r.height / 2;
    });
    const valid = centers.filter((c): c is number => c != null);
    if (!valid.length) return;
    const first = valid[0];
    const last = valid[valid.length - 1];
    const p = Math.max(0, Math.min(1, (tip - first) / Math.max(1, last - first)));
    lineFillRef.current?.style.setProperty("--p", p.toFixed(4));
    setReached((prev) => {
      const next = centers.map((c) => c != null && c <= tip);
      return next.every((v, i) => v === prev[i]) ? prev : next;
    });
  }, [items, threadRef]);

  // 宽度门控：主列够宽才显示（ResizeObserver 跟随文稿面板开合与窗口变化）
  useEffect(() => {
    const main = rootRef.current?.parentElement;
    if (!main || typeof ResizeObserver === "undefined") {
      setVisible(true);
      return;
    }
    const observer = new ResizeObserver(() => {
      setVisible(main.clientWidth >= MIN_MAIN_WIDTH);
    });
    observer.observe(main);
    return () => observer.disconnect();
  }, []);

  // 滚动驱动（rAF 节流，同原版）；thread 内容变化（快照更新/卡片增删）后重测一次
  useEffect(() => {
    const sc = threadRef.current;
    if (!sc) return;
    let raf = 0;
    const onScroll = () => {
      if (!raf) raf = requestAnimationFrame(() => {
        raf = 0;
        draw();
      });
    };
    sc.addEventListener("scroll", onScroll, { passive: true });
    draw();
    return () => {
      sc.removeEventListener("scroll", onScroll);
      if (raf) cancelAnimationFrame(raf);
    };
  }, [draw, threadRef]);

  useEffect(() => {
    const t = setTimeout(draw, 120);
    return () => clearTimeout(t);
  }, [draw, items]);

  if (!visible || !items.length) return null;

  const jumpTo = (stage: string) => {
    const el = threadRef.current?.querySelector<HTMLElement>(`[data-stage="${stage}"]`);
    if (!el) return;
    const smooth = !window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    el.scrollIntoView({ behavior: smooth ? "smooth" : "auto", block: "center" });
  };

  return (
    <div className="ux u370" ref={rootRef} role="navigation" aria-label="阶段流转图">
      <div className="u370-tl">
        <span className="u370-ln" aria-hidden="true">
          <i ref={lineFillRef} />
        </span>
        {items.map((it, i) => (
          <div className={`u370-ev${reached[i] ? " on" : ""}`} key={it.stage}>
            <button
              type="button"
              className="u370-dot"
              aria-label={`跳转到${it.label}`}
              onClick={() => jumpTo(it.stage)}
            />
            <div className="u370-cd">
              <b>{String(i + 1).padStart(2, "0")}</b>
              <span>{it.label}</span>
              <em className={it.tone === "done" ? "is-done" : it.tone === "running" ? "is-running" : undefined}>
                {it.status}
              </em>
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}
