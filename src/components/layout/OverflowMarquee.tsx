"use client";

import { useEffect, useRef, useState } from "react";

// 名称溢出时 hover 滚动显示完整文案（对齐 ZCode 的 TaskTitleOverflowText）：
// - 溢出时右侧用渐隐遮罩替代省略号，并额外渲染一份文字副本
// - 鼠标停留满 1 秒后启动位移，速度为 40px/s、最少 6 秒，滚动结束停留 2 秒后循环
// - 遮罩与位移共用时长：起步 0.15s 内补出左侧遮罩，主体尾部到达左缘后收回左侧遮罩
// - 尊重 prefers-reduced-motion

const GAP_PX = 24; // 两份副本之间的间隔
const PX_PER_SECOND = 40;
const MIN_DURATION_S = 6;
const PAUSE_S = 2;
const HOVER_DELAY_MS = 1000;
const MASK_FADE_IN_S = 0.15;
const RIGHT_FADE = "linear-gradient(to right, black 0, black calc(100% - 1.5rem), transparent 100%)";
const BOTH_FADE = "linear-gradient(to right, transparent 0, black 1.5rem, black calc(100% - 1.5rem), transparent 100%)";

function maskKeyframe(maskImage: string, offset: number): Keyframe {
  return { maskImage, WebkitMaskImage: maskImage, offset };
}

export default function OverflowMarquee({
  children,
  className,
}: {
  children: React.ReactNode;
  className?: string;
}) {
  const containerRef = useRef<HTMLSpanElement>(null);
  const originalRef = useRef<HTMLSpanElement>(null);
  const trackRef = useRef<HTMLSpanElement>(null);
  const [state, setState] = useState({ distance: 0, duration: MIN_DURATION_S, overflow: false });

  useEffect(() => {
    const container = containerRef.current;
    const original = originalRef.current;
    if (!container || !original) return;

    // 以单份文案的实际排版宽度判断溢出，避免副本撑大 scrollWidth 后无法退出溢出态
    const update = () => {
      const contentWidth = original.scrollWidth;
      const overflow = contentWidth > container.clientWidth;
      const distance = overflow ? contentWidth + GAP_PX : 0;
      const duration = overflow ? Math.max(MIN_DURATION_S, distance / PX_PER_SECOND) : MIN_DURATION_S;
      setState((cur) =>
        cur.overflow === overflow && cur.distance === distance && cur.duration === duration
          ? cur
          : { distance, duration, overflow },
      );
    };

    update();
    if (typeof ResizeObserver === "undefined") {
      window.addEventListener("resize", update);
      return () => window.removeEventListener("resize", update);
    }
    const observer = new ResizeObserver(update);
    observer.observe(container);
    observer.observe(original);
    return () => observer.disconnect();
  }, [children]);

  useEffect(() => {
    const container = containerRef.current;
    const track = trackRef.current;
    if (!state.overflow || !container || !track || typeof track.animate !== "function") return;

    const reducedMotion =
      typeof window.matchMedia === "function" ? window.matchMedia("(prefers-reduced-motion: reduce)") : null;
    // 悬停整行即可触发（鼠标落在时间/操作区时同样生效）
    const hoverTarget = container.closest<HTMLElement>(".nav-item") ?? container;
    let animations: Animation[] = [];
    let startTimer: number | null = null;

    const stop = () => {
      if (startTimer !== null) {
        window.clearTimeout(startTimer);
        startTimer = null;
      }
      animations.forEach((a) => a.cancel());
      animations = [];
    };

    const start = () => {
      if (reducedMotion?.matches) return;
      stop();
      const { distance, duration } = state;
      const total = duration + PAUSE_S;
      const moveEndOffset = duration / total;
      const maskFadeInEndOffset = MASK_FADE_IN_S / total;
      // 主体尾部到达左缘的时刻：此后只需保留右侧遮罩
      const tailArrivalOffset = (duration * ((distance - GAP_PX) / distance)) / total;
      const options: KeyframeAnimationOptions = {
        duration: total * 1000,
        easing: "linear",
        iterations: Infinity,
      };

      const trackAnimation = track.animate(
        [
          { offset: 0, transform: "translate3d(0, 0, 0)" },
          { offset: moveEndOffset, transform: `translate3d(-${distance}px, 0, 0)` },
          { offset: 1, transform: `translate3d(-${distance}px, 0, 0)` },
        ],
        options,
      );
      const maskAnimation = container.animate(
        [
          maskKeyframe(RIGHT_FADE, 0),
          maskKeyframe(BOTH_FADE, maskFadeInEndOffset),
          maskKeyframe(BOTH_FADE, tailArrivalOffset),
          maskKeyframe(RIGHT_FADE, tailArrivalOffset),
          maskKeyframe(RIGHT_FADE, 1),
        ],
        options,
      );

      animations = [trackAnimation, maskAnimation];
    };

    const schedule = () => {
      if (reducedMotion?.matches) return;
      stop();
      // 短暂划过不触发运动，停留满 1 秒才开始
      startTimer = window.setTimeout(() => {
        startTimer = null;
        start();
      }, HOVER_DELAY_MS);
    };

    const onMotionPreferenceChange = (e: MediaQueryListEvent) => {
      if (e.matches) stop();
    };

    hoverTarget.addEventListener("mouseenter", schedule);
    hoverTarget.addEventListener("mouseleave", stop);
    reducedMotion?.addEventListener("change", onMotionPreferenceChange);

    return () => {
      hoverTarget.removeEventListener("mouseenter", schedule);
      hoverTarget.removeEventListener("mouseleave", stop);
      reducedMotion?.removeEventListener("change", onMotionPreferenceChange);
      stop();
    };
  }, [state]);

  return (
    <span
      ref={containerRef}
      className={`nav-label nav-label-marquee${state.overflow ? " is-overflow" : ""}${className ? ` ${className}` : ""}`}
    >
      <span ref={trackRef} className="nav-label-track">
        <span ref={originalRef} className="nav-label-copy">
          {children}
        </span>
        {state.overflow ? (
          <span className="nav-label-copy" aria-hidden="true">
            {children}
          </span>
        ) : null}
      </span>
    </span>
  );
}
