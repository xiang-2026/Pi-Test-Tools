"use client";

import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";

const PANEL_GAP = 8;
const VIEWPORT_PAD = 8;

interface CommonProps {
  title?: string;
  message: string;
  confirmText?: string;
  cancelText?: string;
  danger?: boolean;
  onConfirm: () => void;
}

type Props = CommonProps &
  (
    | {
        /** 受控模式：由外部控制开关并提供锚点元素（例如下拉菜单里的“操作”按钮）。 */
        open: boolean;
        anchorEl: HTMLElement | null;
        onOpenChange: (open: boolean) => void;
        triggerLabel?: never;
        children?: never;
      }
    | {
        /** 触发按钮模式：组件自带按钮，气泡贴着按钮弹出。 */
        open?: never;
        anchorEl?: never;
        onOpenChange?: never;
        triggerLabel: React.ReactNode;
        triggerClassName?: string;
        triggerAriaLabel?: string;
        triggerTitle?: string;
        children?: never;
      }
  );

// 气泡式二次确认：紧贴触发元素弹出，不铺全屏遮罩。
export default function Popconfirm(props: Props) {
  const { title, message, confirmText = "确认", cancelText = "取消", danger, onConfirm } = props;
  const controlled = props.open !== undefined && props.onOpenChange !== undefined;

  const [innerOpen, setInnerOpen] = useState(false);
  const open = controlled ? Boolean(props.open) : innerOpen;
  const setOpen = useCallback(
    (next: boolean) => (controlled ? props.onOpenChange?.(next) : setInnerOpen(next)),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [controlled, props.onOpenChange],
  );

  const triggerRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<{ top: number; left: number } | null>(null);

  const anchorEl = controlled ? props.anchorEl : triggerRef.current;

  const reposition = useCallback(() => {
    const anchor = (controlled ? props.anchorEl : triggerRef.current) ?? null;
    const panel = panelRef.current;
    if (!anchor || !panel) return;
    const a = anchor.getBoundingClientRect();
    const p = panel.getBoundingClientRect();
    let top = a.bottom + PANEL_GAP;
    if (top + p.height > window.innerHeight - VIEWPORT_PAD) {
      top = Math.max(VIEWPORT_PAD, a.top - PANEL_GAP - p.height);
    }
    let left = a.right - p.width;
    left = Math.min(Math.max(VIEWPORT_PAD, left), window.innerWidth - p.width - VIEWPORT_PAD);
    setPos({ top, left });
  }, [controlled, props.anchorEl]);

  useLayoutEffect(() => {
    if (!open) {
      setPos(null);
      return;
    }
    reposition();
  }, [open, reposition, message]);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      const t = e.target as Node;
      if (panelRef.current?.contains(t)) return;
      if (triggerRef.current?.contains(t)) return;
      if (anchorEl?.contains(t)) return;
      setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    const onScrollOrResize = () => reposition();
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    window.addEventListener("resize", onScrollOrResize);
    window.addEventListener("scroll", onScrollOrResize, true);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
      window.removeEventListener("resize", onScrollOrResize);
      window.removeEventListener("scroll", onScrollOrResize, true);
    };
  }, [open, anchorEl, reposition, setOpen]);

  const panel =
    open && typeof document !== "undefined"
      ? createPortal(
          <div
            ref={panelRef}
            className="popconfirm"
            role="dialog"
            aria-label={title ?? message}
            style={pos ? { top: pos.top, left: pos.left } : { top: -9999, left: -9999 }}
          >
            {title && <div className="popconfirm-title">{title}</div>}
            <div className="popconfirm-msg">{message}</div>
            <div className="popconfirm-actions">
              <button className="btn sm" onClick={() => setOpen(false)}>{cancelText}</button>
              <button
                className={`btn sm ${danger ? "danger" : "primary"}`}
                onClick={() => {
                  setOpen(false);
                  onConfirm();
                }}
              >
                {confirmText}
              </button>
            </div>
          </div>,
          document.body,
        )
      : null;

  return (
    <>
      {!controlled && (
        <button
          ref={triggerRef}
          className={props.triggerClassName ?? "link-btn"}
          aria-label={props.triggerAriaLabel}
          title={props.triggerTitle}
          onClick={() => setOpen(!open)}
        >
          {props.triggerLabel}
        </button>
      )}
      {panel}
    </>
  );
}
