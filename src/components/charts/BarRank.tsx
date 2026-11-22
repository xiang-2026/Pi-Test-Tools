// Lucian UX/UI Prompt #246 视觉规格（静态排名版）· MIT License (c) 2026 Seokwoooo · https://lucianlabs.dev/uxui-prompt/#246
// 由动态 bar race 改造：去掉时间轴 / 自动播放 / 拖动 / 键盘 / 全部动效，改为按最终用例数降序的固定排名。
// 零客户端 JS（无 "use client"、无 effect / 事件监听），完全由服务端渲染；hover 放大反馈纯 CSS 实现。
import type { CSSProperties } from "react";
import "./u246.css";

export interface BarRankItem {
  name: string;
  value: number;
  color: string;
}

/** 固定排名：数据已按 value 降序，逐行按名次渲染。 */
export default function BarRank({ items }: { items: BarRankItem[] }) {
  if (!items.length) return <div className="dash-empty">暂无项目数据</div>;
  const max = Math.max(1, ...items.map((d) => d.value));
  /** 条形最大占轨比：第一名不满轨，与右侧数值列留出呼吸感。 */
  const BAR_MAX = 0.72;

  return (
    <div className="ux u246">
      <div className="u246-hd">
        <b>用例数排名</b>
        <span>按用例数降序</span>
      </div>
      <div className="u246-ch" role="list" aria-label="各项目用例数固定排名">
        {items.map((d, i) => (
          <div
            className="u246-r"
            role="listitem"
            key={`${d.name}-${i}`}
            style={{ "--c": d.color } as CSSProperties}
            aria-label={`第 ${i + 1} 名 ${d.name}，${d.value} 条用例`}
          >
            <span className="u246-rank">{i + 1}</span>
            <b title={d.name}>{d.name}</b>
            <span className="u246-track">
              <span
                className="u246-bar"
                style={{ width: `${(d.value / max) * BAR_MAX * 100}%`, minWidth: d.value > 0 ? 6 : 0 }}
              />
            </span>
            <span className="u246-v">{d.value}</span>
          </div>
        ))}
      </div>
    </div>
  );
}
