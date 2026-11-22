"use client";

import { useEffect, useId, useState } from "react";

// 极简开关：role="switch" + 键盘可切换，视觉对齐现有中性色设计系统（选中为主色轨道）。
// 受控组件：checked / onChange 由调用方管理（如 MCP 服务器的启用状态，变更即自动保存）。
export default function Switch({
  checked,
  onChange,
  disabled,
  ariaLabel,
}: {
  checked: boolean;
  onChange: (checked: boolean) => void;
  disabled?: boolean;
  ariaLabel?: string;
}) {
  const [pressed, setPressed] = useState(false);
  const id = useId();

  // 防止键盘空格触发 click 后又触发 keyup 的重复切换（pressed 仅用于视觉，不参与状态）
  useEffect(() => setPressed(false), [checked]);

  return (
    <button
      type="button"
      id={id}
      role="switch"
      aria-checked={checked}
      aria-label={ariaLabel}
      disabled={disabled}
      className={`ui-switch${checked ? " checked" : ""}${pressed ? " pressed" : ""}`}
      onKeyDown={(e) => {
        if (e.key === " " || e.key === "Enter") {
          e.preventDefault();
          setPressed(true);
          onChange(!checked);
        }
      }}
      onClick={() => onChange(!checked)}
    >
      <span className="ui-switch-knob" />
    </button>
  );
}
