// Lucian UX/UI Prompt #011 · Radial floating button · MIT License (c) 2026 Seokwoeee · https://lucianlabs.dev/uxui-prompt/#011
// 移植适配（上传附件 FAB）：加号旋转成关闭、文件入口呈扇形弹出、选中后菜单折叠并直接打开文件选择器。
// 与 demo 的差异：
// - demo 的 FAB 悬浮在 320×300 画布中央、展开时整体下移 60px（--dy）；本组件锚定在输入卡底栏，
//   没有下移空间，--dy 置 0，扇形改为向输入框方向展开；
// - 尺寸按输入卡上下文等比缩放（FAB 68→28、扇项 54→28），动效值（时长/曲线/延迟）原样保留；
// - 呼吸光环由 ::after 伪元素改为真实 <span>（避免与 ui-tooltip 的 ::after 冲突，FAB 可继续挂 data-tip）；
// - demo 选中后的浮签提示（data-done / .u011-note）按产品要求去除：选中即折叠并触发 onPick；
// - 扇形坐标按入口数量选布局（FAN_LAYOUTS），入口用项目真实数据（accept 预过滤）。
"use client";

import { useEffect, useRef, useState } from "react";
import NavIcon, { type NavIconName } from "@/components/layout/NavIcon";

export interface RadialAttachAction {
  key: string;
  /** 扇形项标签（图标下方） */
  label: string;
  icon: NavIconName;
  /** 该入口对应的文件选择器 accept 过滤 */
  accept: string;
  /** 扇形项渐变底色（demo 的内联 --c） */
  tone: string;
}

interface Props {
  actions: RadialAttachAction[];
  disabled?: boolean;
  /** 选中某个入口后的真实动作：由调用方打开文件选择器 */
  onPick: (accept: string) => void;
  /** FAB 的 hover 提示文案（data-tip），不传则不显示气泡 */
  tip?: string;
  fabLabel?: string;
  closeLabel?: string;
}

/** 扇形坐标表（按入口数量选择布局，均相对 FAB 中心，标签在图标上方）：
    2 项 → 对称上方双钮；3 项 → 等角均匀扇形（半径统一 64px，间距 50°）；
    4 项 → 弧形四分（侧翼上移避开输入卡底栏相邻控件） */
const FAN_LAYOUTS: Record<number, { x: string; y: string }[]> = {
  2: [
    { x: "-40px", y: "-70px" },
    { x: "40px", y: "-70px" },
  ],
  3: [
    { x: "-48px", y: "-42px" },
    { x: "0px", y: "-64px" },
    { x: "48px", y: "-42px" },
  ],
  4: [
    { x: "-64px", y: "-44px" },
    { x: "-36px", y: "-80px" },
    { x: "36px", y: "-80px" },
    { x: "64px", y: "-44px" },
  ],
};

export default function RadialAttachFab({
  actions,
  disabled = false,
  onPick,
  tip,
  fabLabel = "上传文件",
  closeLabel = "收起上传菜单",
}: Props) {
  const rootRef = useRef<HTMLDivElement>(null);
  const fabRef = useRef<HTMLButtonElement>(null);
  const itemRefs = useRef<(HTMLButtonElement | null)[]>([]);
  const timersRef = useRef<number[]>([]);
  const [open, setOpen] = useState(false);

  // 卸载时清掉所有挂起的定时器（菜单折叠）
  useEffect(() => () => { timersRef.current.forEach((t) => window.clearTimeout(t)); }, []);

  // 点击组件外部：收起菜单（对齐 demo 的 document pointerdown）
  useEffect(() => {
    if (!open) return;
    const onDocDown = (e: PointerEvent) => {
      const root = rootRef.current;
      if (root && !root.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener("pointerdown", onDocDown);
    return () => document.removeEventListener("pointerdown", onDocDown);
  }, [open]);

  const onFabClick = () => {
    setOpen(!open);
  };

  const onItemPick = (e: React.MouseEvent<HTMLButtonElement>, action: RadialAttachAction) => {
    // 重放选中脉冲（demo：移除类 → 强制回流 → 重新加类；React className 不含该类，重渲染不会清掉）
    const btn = e.currentTarget;
    btn.classList.remove("is-picked");
    void btn.offsetWidth;
    btn.classList.add("is-picked");

    timersRef.current.forEach((t) => window.clearTimeout(t));
    timersRef.current = [];
    const rm = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    timersRef.current.push(
      window.setTimeout(
        () => {
          setOpen(false);
          onPick(action.accept);
          fabRef.current?.focus({ preventScroll: true });
        },
        rm ? 0 : 260,
      ),
    );
  };

  const onItemKeyDown = (e: React.KeyboardEvent, idx: number) => {
    const d = e.key === "ArrowRight" || e.key === "ArrowDown" ? 1 : e.key === "ArrowLeft" || e.key === "ArrowUp" ? -1 : 0;
    if (d) {
      e.preventDefault();
      const n = actions.length;
      itemRefs.current[(idx + d + n) % n]?.focus();
    }
  };

  const onRootKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === "Escape" && open) {
      e.preventDefault();
      setOpen(false);
      fabRef.current?.focus({ preventScroll: true });
    }
  };

  return (
    <div ref={rootRef} className={`ux u011${open ? " is-open" : ""}`} onKeyDown={onRootKeyDown}>
      <span className="u011-halo" aria-hidden="true" />
      {actions.map((action, i) => (
        <button
          key={action.key}
          ref={(el) => { itemRefs.current[i] = el; }}
          type="button"
          className="u011-it"
          style={{ "--i": i, "--x": FAN_LAYOUTS[actions.length]?.[i]?.x ?? FAN_LAYOUTS[4][i].x, "--y": FAN_LAYOUTS[actions.length]?.[i]?.y ?? FAN_LAYOUTS[4][i].y, "--c": action.tone } as React.CSSProperties}
          tabIndex={open ? 0 : -1}
          aria-label={`上传${action.label}`}
          onClick={(e) => onItemPick(e, action)}
          onKeyDown={(e) => onItemKeyDown(e, i)}
        >
          <i aria-hidden="true"><NavIcon name={action.icon} size={14} /></i>
          <span>{action.label}</span>
        </button>
      ))}
      <button
        ref={fabRef}
        type="button"
        className="u011-fab"
        aria-expanded={open}
        aria-label={open ? closeLabel : fabLabel}
        data-tip={tip}
        disabled={disabled}
        onClick={onFabClick}
      >
        <span className="u011-ring" aria-hidden="true" />
        <svg width="16" height="16" viewBox="0 0 28 28" fill="none" stroke="currentColor" strokeWidth="2.6" strokeLinecap="round" aria-hidden="true" focusable="false">
          <path d="M14 6v16M6 14h16" />
        </svg>
      </button>
    </div>
  );
}
