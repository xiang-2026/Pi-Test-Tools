"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import {
  DEFAULT_PERMISSION,
  PERMISSION_MODE_LABELS,
  PERMISSION_MODES,
  type PermissionMode,
  type PermissionState,
} from "@/lib/permission-mode";

// 执行权限切换器（对齐 ZCode V4ComposerModeSwitch）：输入框左下角 ghost 按钮 + 向上弹出菜单。
// 两档权限单选（变更前确认 / 完全访问）；完全访问以琥珀色持续提示风险。
// 快捷键 Ctrl+Shift+M 在档位间切换。

const STORAGE_PREFIX = "tcs.perm";

function readPermission(key: string): PermissionState | null {
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<PermissionState>;
    return { mode: parsed.mode === "yolo" ? "yolo" : "build" };
  } catch {
    return null;
  }
}

function writePermission(key: string, value: PermissionState): void {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    /* 隐私模式等写入失败时只在内存生效 */
  }
}

/**
 * 按会话保存执行权限：会话键 tcs.perm.<feature>.<conversationId>；
 * 新会话（尚无 ID）沿用最近一次选择 tcs.perm.<feature>.recent（对齐 ZCode 新任务沿用 recent mode）。
 */
export function usePermissionMode(feature: string, conversationId: string | null | undefined) {
  const [value, setValue] = useState<PermissionState>(DEFAULT_PERMISSION);
  const valueRef = useRef(value);
  valueRef.current = value;
  const recentKey = `${STORAGE_PREFIX}.${feature}.recent`;
  const convKey = conversationId ? `${STORAGE_PREFIX}.${feature}.${conversationId}` : null;

  useEffect(() => {
    if (convKey) {
      const saved = readPermission(convKey);
      // 会话首次拿到 ID：把当前（草稿期）选择迁移到会话键下。
      if (saved) setValue(saved);
      else writePermission(convKey, valueRef.current);
      return;
    }
    setValue(readPermission(recentKey) ?? DEFAULT_PERMISSION);
  }, [convKey, recentKey]);

  const update = useCallback(
    (next: PermissionState) => {
      setValue(next);
      writePermission(recentKey, next);
      if (convKey) writePermission(convKey, next);
    },
    [convKey, recentKey],
  );

  return [value, update] as const;
}

export type PermissionModeDescriptions = Record<PermissionMode, string>;

const ICON_PROPS = {
  viewBox: "0 0 24 24",
  fill: "none",
  stroke: "currentColor",
  strokeWidth: 2,
  strokeLinecap: "round" as const,
  strokeLinejoin: "round" as const,
  "aria-hidden": true,
  focusable: false,
};

function HandIcon() {
  return (
    <svg width={16} height={16} {...ICON_PROPS}>
      <path d="M18 11V6a2 2 0 0 0-4 0v5" />
      <path d="M14 10V4a2 2 0 0 0-4 0v2" />
      <path d="M10 10.5V6a2 2 0 0 0-4 0v8" />
      <path d="M18 8a2 2 0 1 1 4 0v6a8 8 0 0 1-8 8h-2c-2.8 0-4.5-.86-5.99-2.34l-3.6-3.6a2 2 0 0 1 2.83-2.82L7 15" />
    </svg>
  );
}

function ShieldAlertIcon() {
  return (
    <svg width={16} height={16} {...ICON_PROPS}>
      <path d="M20 13c0 5-3.5 7.5-7.66 8.95a1 1 0 0 1-.67-.01C7.5 20.5 4 18 4 13V6a1 1 0 0 1 1-1c2 0 4.5-1.2 6.24-2.72a1.17 1.17 0 0 1 1.52 0C14.51 3.81 17 5 19 5a1 1 0 0 1 1 1z" />
      <path d="M12 8v4" />
      <path d="M12 16h.01" />
    </svg>
  );
}

function CheckIcon() {
  return (
    <svg width={16} height={16} {...ICON_PROPS}>
      <path d="M20 6 9 17l-5-5" />
    </svg>
  );
}

function ModeIcon({ mode }: { mode: PermissionMode }) {
  return mode === "yolo" ? <ShieldAlertIcon /> : <HandIcon />;
}

export default function PermissionModeSwitch({
  value,
  onChange,
  descriptions,
  disabled = false,
}: {
  value: PermissionState;
  onChange: (next: PermissionState) => void;
  descriptions: PermissionModeDescriptions;
  disabled?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (!rootRef.current?.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  // Ctrl+Shift+M：在权限档位间切换（对齐 ZCode cycleSessionMode）。
  useEffect(() => {
    if (disabled) return;
    const onKey = (e: KeyboardEvent) => {
      if (!e.ctrlKey || !e.shiftKey || e.altKey || e.metaKey || e.key.toLowerCase() !== "m") return;
      e.preventDefault();
      const idx = PERMISSION_MODES.indexOf(value.mode);
      onChange({ mode: PERMISSION_MODES[(idx + 1) % PERMISSION_MODES.length] });
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [disabled, value, onChange]);

  const label = PERMISSION_MODE_LABELS[value.mode];
  return (
    <div className="zc-mode" ref={rootRef}>
      <button
        type="button"
        className={`zc-mode-trigger${value.mode === "yolo" ? " is-high" : ""}`}
        onClick={() => setOpen((v) => !v)}
        disabled={disabled}
        title={`切换模式（Ctrl+Shift+M）：${label}`}
        aria-label={`执行权限：${label}`}
        aria-haspopup="menu"
        aria-expanded={open}
      >
        <ModeIcon mode={value.mode} />
        <span className="zc-mode-label">{label}</span>
        <svg className="zc-mode-chevron" width={14} height={14} {...ICON_PROPS}>
          <path d="m6 9 6 6 6-6" />
        </svg>
      </button>
      {open && (
        <div className="zc-mode-menu" role="menu" aria-label="切换模式">
          {PERMISSION_MODES.map((mode) => (
            <button
              key={mode}
              type="button"
              role="menuitemradio"
              aria-checked={value.mode === mode}
              className={`zc-mode-item${mode === "yolo" ? " is-high" : ""}`}
              onClick={() => {
                onChange({ mode });
                setOpen(false);
              }}
            >
              <span className="zc-mode-item-icon">
                <ModeIcon mode={mode} />
              </span>
              <span className="zc-mode-item-text">
                <span className="zc-mode-item-title">{PERMISSION_MODE_LABELS[mode]}</span>
                <span className="zc-mode-item-desc">{descriptions[mode]}</span>
              </span>
              {value.mode === mode && (
                <span className="zc-mode-item-check">
                  <CheckIcon />
                </span>
              )}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
