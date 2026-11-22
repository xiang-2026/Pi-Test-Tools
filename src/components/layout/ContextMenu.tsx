"use client";

import { useEffect, useRef } from "react";
import { createPortal } from "react-dom";

export interface ContextMenuItem {
  label: string;
  onClick: () => void;
  danger?: boolean;
  /** 在该项之前插入一条分隔线。 */
  separator?: boolean;
}

// 右键上下文菜单：定位到光标，超出视口时向内收。
// 点击外部 / Esc / 滚动 / 窗口尺寸变化时关闭，避免菜单与目标错位。
// 通过 portal 挂到 document.body：脱离触发位置所在的层叠上下文，
// 保证 fixed + z-index 始终与页面级浮层（吸顶栏、sticky 面板、遮罩）在同一层级比较，不被页面内容遮挡。
export default function ContextMenu({
  x,
  y,
  items,
  onClose,
}: {
  x: number;
  y: number;
  items: ContextMenuItem[];
  onClose: () => void;
}) {
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const onPointerDown = (e: MouseEvent) => {
      if (!ref.current?.contains(e.target as Node)) onClose();
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    document.addEventListener("mousedown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    window.addEventListener("resize", onClose);
    document.addEventListener("scroll", onClose, true);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("resize", onClose);
      document.removeEventListener("scroll", onClose, true);
    };
  }, [onClose]);

  const ITEM_H = 34;
  const MENU_W = 152;
  const height = items.reduce((h, it) => h + ITEM_H + (it.separator ? 7 : 0), 8);
  const left = Math.max(8, Math.min(x, window.innerWidth - MENU_W - 8));
  const top = Math.max(8, Math.min(y, window.innerHeight - height - 8));

  return createPortal(
    <div ref={ref} className="context-menu" style={{ left, top, width: MENU_W }} role="menu">
      {items.map((it, i) => (
        <div key={i}>
          {it.separator && <div className="context-menu-sep" />}
          <button
            type="button"
            role="menuitem"
            className={`context-menu-item${it.danger ? " danger" : ""}`}
            onClick={() => {
              onClose();
              it.onClick();
            }}
          >
            {it.label}
          </button>
        </div>
      ))}
    </div>,
    document.body,
  );
}
