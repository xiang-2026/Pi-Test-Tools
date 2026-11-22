"use client";

import { Checkbox as HeadlessCheckbox } from "@headlessui/react";

// 基于 Headless UI Checkbox：支持 checked / indeterminate / disabled 与键盘操作，
// 视觉复用现有设计系统（.ui-check），通过 data-checked / data-indeterminate 联动。
export default function Checkbox({
  checked,
  onChange,
  indeterminate,
  ariaLabel,
  disabled,
}: {
  checked: boolean;
  onChange: (checked: boolean) => void;
  indeterminate?: boolean;
  ariaLabel?: string;
  disabled?: boolean;
}) {
  return (
    <HeadlessCheckbox
      checked={checked}
      onChange={onChange}
      indeterminate={indeterminate}
      disabled={disabled}
      aria-label={ariaLabel}
      className="ui-check"
    >
      <svg className="ui-check-mark" viewBox="0 0 16 16" aria-hidden="true">
        <path d="M3 8.5l3.2 3.2L13 4.8" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" />
      </svg>
      <svg className="ui-check-dash" viewBox="0 0 16 16" aria-hidden="true">
        <path d="M4 8h8" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" />
      </svg>
    </HeadlessCheckbox>
  );
}
