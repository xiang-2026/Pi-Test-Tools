"use client";

import { Dialog, DialogBackdrop, DialogPanel, DialogTitle } from "@headlessui/react";
import NavIcon from "../layout/NavIcon";

// 使用 Headless UI 的 Dialog 提供：焦点陷阱、ESC 关闭、点击遮罩关闭、
// 滚动锁定、aria 语义。视觉仍沿用现有 .overlay / .modal 设计系统。
export default function Modal({
  open,
  title,
  onClose,
  children,
  footer,
  width,
  className,
}: {
  open: boolean;
  title: string;
  onClose: () => void;
  children: React.ReactNode;
  footer?: React.ReactNode;
  width?: number;
  className?: string;
}) {
  return (
    <Dialog open={open} onClose={onClose} className="overlay">
      <DialogBackdrop transition className="overlay-backdrop" />
      <DialogPanel
        transition
        className={`modal${className ? ` ${className}` : ""}`}
        style={width ? { maxWidth: width } : undefined}
      >
        <div className="modal-head">
          <DialogTitle className="modal-title">{title}</DialogTitle>
          <button className="icon-btn" onClick={onClose} aria-label="关闭"><NavIcon name="x" size={16} /></button>
        </div>
        <div className="modal-body">{children}</div>
        {footer && <div className="modal-foot">{footer}</div>}
      </DialogPanel>
    </Dialog>
  );
}
