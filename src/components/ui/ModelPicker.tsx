"use client";

import { useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import type { ClientModel } from "@/actions/models";

// 模型选择（对齐 ZCode ModelConfigSelect）：ghost 触发按钮「供应商/模型 + 下箭头」，
// 向上弹出的菜单按供应商分组、选中项右侧打勾，底部固定「管理模型」进入模型授权设置。
// 知识库对话与用例生成的输入框共用。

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

/** 按供应商（配置名）分组，保持配置顺序。 */
function groupByProvider(models: ClientModel[]): Array<{ provider: string; items: ClientModel[] }> {
  return models.reduce<Array<{ provider: string; items: ClientModel[] }>>((groups, m) => {
    const provider = m.name || "未命名供应商";
    const group = groups.find((g) => g.provider === provider);
    if (group) group.items.push(m);
    else groups.push({ provider, items: [m] });
    return groups;
  }, []);
}

export default function ModelPicker({
  models,
  onSwitch,
  className,
}: {
  models: ClientModel[];
  /** 切换激活模型；菜单在调用前关闭。 */
  onSwitch: (id: string) => void | Promise<void>;
  className?: string;
}) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const activeModel = models.find((m) => m.active) ?? models[0] ?? null;
  const groups = groupByProvider(models);

  // 点击菜单外部或 Esc 关闭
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

  const placeholder = models.length ? "选择模型" : "管理模型";
  return (
    <div className={`model-switch zc-model-switch${className ? ` ${className}` : ""}`} ref={rootRef}>
      <button
        type="button"
        className="zc-model-trigger"
        onClick={() => setOpen((v) => !v)}
        title={activeModel ? `${activeModel.name}/${activeModel.model}` : placeholder}
        aria-haspopup="menu"
        aria-expanded={open}
      >
        <span className="zc-model-label">
          {activeModel ? (
            <>
              {activeModel.name && activeModel.name !== activeModel.model && (
                <span className="zc-model-prefix">{activeModel.name}/</span>
              )}
              {activeModel.model || activeModel.name}
            </>
          ) : (
            placeholder
          )}
        </span>
        <svg className="zc-model-chevron" width="14" height="14" {...ICON_PROPS}>
          <path d="m6 9 6 6 6-6" />
        </svg>
      </button>
      {open && (
        <div className="zc-model-menu" role="menu" aria-label="选择模型">
          {groups.map((group) => (
            <div key={group.provider} className="zc-model-group" role="group" aria-label={group.provider}>
              <div className="zc-model-group-label">{group.provider}</div>
              {group.items.map((m) => (
                <button
                  key={m.id}
                  type="button"
                  role="menuitemradio"
                  aria-checked={m.active}
                  className="zc-model-item"
                  onClick={() => {
                    setOpen(false);
                    void onSwitch(m.id);
                  }}
                >
                  <span className="zc-model-item-name" title={m.model}>{m.model || m.name}</span>
                  {m.active && (
                    <svg className="zc-model-check" width="16" height="16" {...ICON_PROPS}>
                      <path d="M20 6 9 17l-5-5" />
                    </svg>
                  )}
                </button>
              ))}
            </div>
          ))}
          <div className="zc-model-footer">
            {models.length > 0 && <div className="zc-model-sep" />}
            <button
              type="button"
              role="menuitem"
              className="zc-model-item"
              data-model-footer-action="manage-models"
              onClick={() => {
                setOpen(false);
                router.push("/settings?section=model");
              }}
            >
              <span className="zc-model-item-name">管理模型</span>
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
