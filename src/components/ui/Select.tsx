"use client";

import { Listbox, ListboxButton, ListboxOption, ListboxOptions } from "@headlessui/react";
import NavIcon from "@/components/layout/NavIcon";

export interface SelectOption {
  value: string;
  label: string;
  disabled?: boolean;
}

// 基于 Headless UI Listbox 的下拉选择：键盘导航、类型检索、aria 语义、
// 浮动定位（自动 portal 到 body，避免被弹窗/抽屉的 overflow 裁剪）。
export default function Select({
  value,
  onChange,
  options,
  placeholder = "请选择",
  disabled,
  className,
  style,
  ariaLabel,
}: {
  value: string;
  onChange: (value: string) => void;
  options: SelectOption[];
  placeholder?: string;
  disabled?: boolean;
  className?: string;
  style?: React.CSSProperties;
  ariaLabel?: string;
}) {
  const current = options.find((o) => o.value === value);
  return (
    <Listbox value={value} onChange={onChange} disabled={disabled}>
      <div className={`ui-select${className ? ` ${className}` : ""}`} style={style}>
        <ListboxButton className="input ui-select-button" aria-label={ariaLabel}>
          <span className={current ? "ui-select-value" : "ui-select-value muted"}>{current?.label ?? placeholder}</span>
          <span className="ui-select-caret" aria-hidden="true"><NavIcon name="chevron-down" size={14} /></span>
        </ListboxButton>
        <ListboxOptions transition anchor="bottom start" className="ui-select-options">
          {options.map((o) => (
            <ListboxOption key={o.value} value={o.value} disabled={o.disabled} className="ui-select-option">
              {o.label}
            </ListboxOption>
          ))}
        </ListboxOptions>
      </div>
    </Listbox>
  );
}
