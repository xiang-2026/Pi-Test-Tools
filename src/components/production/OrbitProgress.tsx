// Lucian UX/UI Prompt #080 · MIT License (c) 2026 Seokwoooo · https://lucianlabs.dev/uxui-prompt/#080
// Orbit sync spinner：行星绕三条倾斜轨道公转、核心呼吸发光。移植适配见 globals.css 的 #080 段。
"use client";

import { useEffect, useRef, useState } from "react";
import type { CSSProperties } from "react";

/** 轨道参数：半径 / 倾角(deg) / 公转周期(s) / 行星颜色 / 行星直径(px)
 * 周期、倾角、相位沿用 #080 原值；半径与直径按面板留白整体缩小到约 3/4。 */
const ORBITS = [
  { r: 76, tilt: -18, period: 5.5, color: "#22C3A6", size: 9 },
  { r: 54, tilt: 24, period: 3.6, color: "#FF6B8B", size: 8 },
  { r: 36, tilt: -58, period: 2.2, color: "#FFB547", size: 7 },
] as const;

/** 每条轨道两颗行星，相位错开半圈，次行星缩小且降透明度（#080 原设计） */
const PLANETS = ORBITS.flatMap((o, i) =>
  [0, Math.PI].map((ph, k) => ({
    ...o,
    phase: ph + i,
    size: k ? o.size - 3 : o.size,
    dim: k > 0,
  })),
);

/** 画布中心点（= .u080-sys 宽高的一半），行星按此坐标位移 */
const CX = 86;
const CY = 74;

/** 生成链路运行中的加载动画：轨道 + 真实阶段文案 + 已运行秒数。 */
export function OrbitProgress({ label }: { label: string }) {
  const planetRefs = useRef<Array<HTMLElement | null>>([]);
  const [elapsed, setElapsed] = useState(0);

  // 行星公转由 rAF 驱动；prefers-reduced-motion 时只摆一次初始位置、不起循环
  useEffect(() => {
    const rm = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    let raf = 0;
    let orbitT = 0;
    let last = performance.now();
    const place = (t: number) => {
      PLANETS.forEach((p, i) => {
        const el = planetRefs.current[i];
        if (!el) return;
        const a = p.phase + (t * Math.PI * 2) / p.period;
        const tl = (p.tilt * Math.PI) / 180;
        const x = Math.cos(a) * p.r;
        const y = Math.sin(a) * p.r * 0.38;
        const rx = x * Math.cos(tl) - y * Math.sin(tl);
        const ry = x * Math.sin(tl) + y * Math.cos(tl);
        el.style.transform = `translate(${(CX + rx).toFixed(1)}px, ${(CY + ry).toFixed(1)}px)`;
        el.style.zIndex = Math.sin(a) < 0 ? "0" : "2";
      });
    };
    place(0);
    if (rm) return;
    const orbit = (now: number) => {
      orbitT += (now - last) / 1000;
      last = now;
      place(orbitT);
      raf = requestAnimationFrame(orbit);
    };
    raf = requestAnimationFrame(orbit);
    return () => cancelAnimationFrame(raf);
  }, []);

  // 已运行秒数：阶段开始到现在的真实耗时
  useEffect(() => {
    const id = window.setInterval(() => setElapsed((s) => s + 1), 1000);
    return () => window.clearInterval(id);
  }, []);

  return (
    <div className="ux u080">
      <div className="u080-sys" aria-hidden="true">
        <div className="u080-o" style={{ "--d": "152px", "--t": "-18deg" } as CSSProperties} />
        <div className="u080-o" style={{ "--d": "108px", "--t": "24deg" } as CSSProperties} />
        <div className="u080-o" style={{ "--d": "72px", "--t": "-58deg" } as CSSProperties} />
        {PLANETS.map((p, i) => (
          <i
            key={i}
            ref={(el) => {
              planetRefs.current[i] = el;
            }}
            className="u080-p"
            style={
              {
                "--c": p.color,
                "--s": `${p.size}px`,
                ...(p.dim ? { opacity: 0.7 } : null),
              } as CSSProperties
            }
          />
        ))}
        <span className="u080-core">
          <svg viewBox="0 0 34 34">
            <path d="M9 17.5l5.5 5.5L25.5 12" />
          </svg>
        </span>
      </div>
      <div className="u080-msg" role="status" aria-live="polite">
        <div className="u080-t">{label}</div>
        <p className="u080-sub">已进行 {elapsed}s</p>
      </div>
    </div>
  );
}
