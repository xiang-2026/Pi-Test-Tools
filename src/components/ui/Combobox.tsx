"use client";

import { useEffect, useId, useRef, useState } from "react";
import { Combobox, ComboboxInput, ComboboxOption, ComboboxOptions } from "@headlessui/react";
import NavIcon from "@/components/layout/NavIcon";

// 同一时间只允许一个 ComboboxSelect 展开：
// 否则弹窗内多个下拉面板会同时显示、互相覆盖。
const comboListeners = new Set<(activeId: string) => void>();
let activeComboId: string | null = null;

function activateCombo(id: string) {
  activeComboId = id;
  for (const listener of comboListeners) listener(id);
}

function deactivateCombo(id: string) {
  if (activeComboId === id) activeComboId = null;
}

export interface ComboOption {
  value: string;
  label: string;
}

// 基于 Headless UI Combobox 的可输入检索下拉：适合项目/知识库等动态长列表。
// 视觉复用 .ui-select-options 选项样式，浮动定位（portal）避免被弹窗裁剪。
export default function ComboboxSelect({
  value,
  onChange,
  options,
  placeholder = "请选择",
  ariaLabel,
  className,
  style,
  emptyText = "无匹配项",
  freeText = false,
}: {
  value: string;
  onChange: (value: string) => void;
  options: ComboOption[];
  placeholder?: string;
  ariaLabel?: string;
  className?: string;
  style?: React.CSSProperties;
  emptyText?: string;
  /** 允许自由输入：键入的值（不在选项中时）作为首个可选项，回车/点选即采纳该文本。 */
  freeText?: boolean;
}) {
  const [query, setQuery] = useState("");
  const id = useId();
  const [resetKey, setResetKey] = useState(0);
  const openRef = useRef(false);

  useEffect(() => {
    const listener = (nextId: string) => {
      if (nextId !== id && openRef.current) {
        openRef.current = false;
        setResetKey((key) => key + 1);
      }
    };
    comboListeners.add(listener);
    return () => {
      comboListeners.delete(listener);
      deactivateCombo(id);
    };
  }, [id]);

  const activate = () => {
    openRef.current = true;
    activateCombo(id);
  };

  const ql = query.trim().toLowerCase();
  const filtered = ql === "" ? options : options.filter((o) => o.label.toLowerCase().includes(ql));
  // freeText：键入的原始文本（未命中任何选项时）置顶为可选项，保证自定义值可提交
  const q = query.trim();
  const rows =
    freeText && q !== "" && !filtered.some((o) => o.value === q)
      ? [{ value: q, label: q }, ...filtered]
      : filtered;

  return (
    <Combobox
      key={resetKey}
      value={value}
      onChange={(v: string | null) => {
        setQuery("");
        onChange(v ?? "");
      }}
      onClose={() => {
        openRef.current = false;
        deactivateCombo(id);
      }}
      immediate
    >
      <div className={`ui-combo${className ? ` ${className}` : ""}`} style={style}>
        <ComboboxInput
          className="input ui-combo-input"
          aria-label={ariaLabel}
          placeholder={placeholder}
          displayValue={(v: string) => options.find((o) => o.value === v)?.label ?? ""}
          onFocus={activate}
          onClick={activate}
          onChange={(e) => setQuery(e.target.value)}
        />
        <span className="ui-combo-caret" aria-hidden="true"><NavIcon name="chevron-down" size={14} /></span>
        {/* portal：面板挂到 body，避免锚定包装层参与弹窗 grid 布局导致弹窗跳动 */}
        <ComboboxOptions transition portal anchor="bottom start" modal={false} className="ui-select-options">
          {rows.length === 0 ? (
            <div className="ui-combo-empty">{emptyText}</div>
          ) : (
            rows.map((o) => (
              <ComboboxOption key={o.value} value={o.value} className="ui-select-option">
                {o.label}
              </ComboboxOption>
            ))
          )}
        </ComboboxOptions>
      </div>
    </Combobox>
  );
}
