"use client";

/* Lucian UX/UI Prompt #092 · MIT License (c) 2026 Seokwoooo · https://lucianlabs.dev/uxui-prompt/#092
   Element: Empty search that loosens filters
   移植适配：保留放大镜扫空货架插画、标题/副标题、活动筛选 chips（× 移除带折叠动画）与重置按钮；
   去掉搜索框与商品网格（页面自带筛选栏与表格），逐项筛选的结果计数需要服务端支持，暂不展示。 */
import { useEffect, useRef, useState } from "react";

export interface ActiveFilter {
  key: string;
  label: string;
  onRemove: () => void;
}

export default function EmptySearch({
  keyword,
  entity = "用例",
  filters,
  onReset,
}: {
  /** 当前搜索关键词（空串表示未搜索） */
  keyword?: string;
  /** 实体名称：用例 / 项目 */
  entity?: string;
  filters: ActiveFilter[];
  onReset: () => void;
}) {
  // 正在折叠退场的 chip：先播 330ms 折叠动画再真正移除
  const [leaving, setLeaving] = useState<string[]>([]);
  const timers = useRef<number[]>([]);
  useEffect(() => () => timers.current.forEach(clearTimeout), []);

  const drop = (f: ActiveFilter) => {
    if (leaving.includes(f.key)) return;
    setLeaving((s) => [...s, f.key]);
    timers.current.push(window.setTimeout(() => f.onRemove(), 330));
  };

  const title = keyword ? `没有找到与「${keyword}」匹配的${entity}` : `当前筛选条件下没有${entity}`;

  return (
    <div className="ux u092">
      <div className="u092-none">
        <div className="u092-art" aria-hidden="true">
          <svg viewBox="0 0 150 92">
            <path className="u092-shelf" d="M8 30h134M8 56h134M8 82h134" />
            <g className="u092-lens">
              <circle cx="34" cy="38" r="20" />
              <path className="gl" d="M24 30a12 12 0 0 1 8-5" />
              <path d="M48 52l14 14" />
            </g>
          </svg>
        </div>
        <p className="u092-nt">{title}</p>
        <p className="u092-ns">移除一个筛选条件，或清空全部重新搜索</p>
        {filters.length > 0 && (
          <div className="u092-chs" role="group" aria-label="当前筛选条件">
            {filters.map((f) => (
              <button
                key={f.key}
                type="button"
                className={`u092-ch${leaving.includes(f.key) ? " out" : " in"}`}
                disabled={leaving.includes(f.key)}
                aria-label={`移除筛选：${f.label}`}
                onClick={() => drop(f)}
              >
                <span>{f.label}</span>
                <svg viewBox="0 0 16 16" aria-hidden="true">
                  <path d="M5 5l6 6M11 5l-6 6" />
                </svg>
              </button>
            ))}
          </div>
        )}
        {filters.length > 0 && (
          <button className="u092-rs" type="button" onClick={onReset}>
            <svg viewBox="0 0 13 13" aria-hidden="true">
              <path d="M2.5 6.5a4 4 0 1 0 1.2-2.9M2.5 1.8v2.4h2.4" />
            </svg>
            清空全部筛选
          </button>
        )}
      </div>
    </div>
  );
}
