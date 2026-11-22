"use client";

import { Listbox, ListboxButton, ListboxOption, ListboxOptions } from "@headlessui/react";
import NavIcon from "@/components/layout/NavIcon";

export interface MultiSelectOption {
  value: string;
  label: string;
  description?: string;
}

// 基于 Headless UI Listbox 的多选下拉：选中项回填到输入框样式的字段中，
// 面板内逐项勾选，适合技能等数量有限的枚举型多选。
export default function MultiSelect({
  value,
  onChange,
  options,
  placeholder = "请选择",
  ariaLabel,
  className,
  style,
}: {
  value: string[];
  onChange: (value: string[]) => void;
  options: MultiSelectOption[];
  placeholder?: string;
  ariaLabel?: string;
  className?: string;
  style?: React.CSSProperties;
}) {
  const selectedLabels = options.filter((o) => value.includes(o.value)).map((o) => o.label);

  return (
    <Listbox multiple value={value} onChange={onChange}>
      <div className={`ui-select ui-multiselect${className ? ` ${className}` : ""}`} style={style}>
        <ListboxButton className="input ui-select-button ui-multiselect-button" aria-label={ariaLabel}>
          <span className={selectedLabels.length ? "ui-select-value" : "ui-select-value muted"}>
            {selectedLabels.length ? selectedLabels.join("、") : placeholder}
          </span>
          <span className="ui-select-caret" aria-hidden="true"><NavIcon name="chevron-down" size={14} /></span>
        </ListboxButton>
        <ListboxOptions transition anchor="bottom start" className="ui-select-options ui-multiselect-options">
          {options.map((o) => (
            <ListboxOption key={o.value} value={o.value} className="ui-select-option ui-multiselect-option">
              {({ selected }) => (
                <>
                  <span className="ui-multiselect-check" aria-hidden="true">{selected ? <NavIcon name="check" size={10} /> : null}</span>
                  <span className="ui-multiselect-text">
                    <span className="ui-multiselect-label">{o.label}</span>
                    {o.description && <span className="ui-multiselect-desc">{o.description}</span>}
                  </span>
                </>
              )}
            </ListboxOption>
          ))}
        </ListboxOptions>
      </div>
    </Listbox>
  );
}
