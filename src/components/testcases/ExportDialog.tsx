"use client";
import { Radio, RadioGroup } from "@headlessui/react";
import Checkbox from "@/components/ui/Checkbox";

import { useEffect, useState } from "react";
import Modal from "@/components/ui/Modal";
import { useToast } from "@/components/ui/Toast";
import { exportTestCasesAction } from "@/actions/testcases";
import { EXPORT_FIELDS } from "@/lib/export";

// 默认勾选：业务字段默认勾上；ID、关联项目、更新时间默认不勾
const DEFAULT_FIELDS = EXPORT_FIELDS.map((f) => f.key).filter(
  (k) => k !== "id" && k !== "project" && k !== "updated",
);

export default function ExportDialog({
  open,
  selectedIds,
  pageIds,
  total,
  loadAllIds,
  onClose,
}: {
  open: boolean;
  /** 列表中已勾选的用例（勾选优先于「当前页」）。 */
  selectedIds: string[];
  /** 当前页的全部用例 ID。 */
  pageIds: string[];
  /** 当前筛选条件下的用例总数。 */
  total: number;
  /** 拉取当前筛选条件下的全部用例 ID（选择「全部用例」时按需调用）。 */
  loadAllIds: () => Promise<string[]>;
  onClose: () => void;
}) {
  const toast = useToast();
  const [fields, setFields] = useState<string[]>(DEFAULT_FIELDS);
  const [format, setFormat] = useState<"xls" | "csv">("xls");
  const [scope, setScope] = useState<"page" | "all">("page");
  const [allIds, setAllIds] = useState<string[] | null>(null);
  const [busy, setBusy] = useState(false);

  // 每次打开重置范围，避免沿用上次「全部用例」的缓存结果
  useEffect(() => {
    if (!open) return;
    setScope("page");
  }, [open]);

  // 勾选优先：勾了就走勾选，否则按当前页
  const pageScopeIds = selectedIds.length ? selectedIds : pageIds;
  const ids = scope === "all" ? (allIds ?? []) : pageScopeIds;
  const loadingAll = scope === "all" && allIds === null;

  const pickScope = async (next: "page" | "all") => {
    setScope(next);
    if (next === "all" && allIds === null) {
      try {
        setAllIds(await loadAllIds());
      } catch (err) {
        setAllIds([]);
        toast((err as Error).message || "读取全部用例失败", "error");
      }
    }
  };

  const toggle = (key: string) =>
    setFields((f) => (f.includes(key) ? f.filter((x) => x !== key) : [...f, key]));

  const exportNow = async () => {
    if (loadingAll) return toast("正在读取全部用例，请稍候", "info");
    if (!ids.length) return toast("请先选择需要导出的用例", "error");
    if (!fields.length) return toast("请至少选择一个导出字段", "error");
    setBusy(true);
    try {
      const res = await exportTestCasesAction(ids, fields, format);
      const blob = new Blob([res.content], { type: res.mime });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = res.filename;
      a.click();
      URL.revokeObjectURL(url);
      toast(`已导出 ${ids.length} 条用例`, "success");
      onClose();
    } catch (err) {
      toast((err as Error).message || "导出失败", "error");
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal
      open={open}
      title="用例导出"
      onClose={onClose}
      width={620}
      footer={
        <>
          <button className="btn" onClick={onClose}>取消</button>
          <button className="btn primary" disabled={busy || loadingAll} onClick={exportNow}>
            {busy ? "导出中…" : loadingAll ? "读取中…" : "导出"}
          </button>
        </>
      }
    >
      <div className="field">
        <label>导出范围</label>
        <RadioGroup value={scope} onChange={(v) => void pickScope(v as "page" | "all")} className="inline" aria-label="导出范围">
          <Radio value="page" className="ui-radio">
            <span className="ui-radio-dot" aria-hidden="true" />
            当前页（{pageScopeIds.length} 条{selectedIds.length ? "，已勾选" : ""}）
          </Radio>
          <Radio value="all" className="ui-radio">
            <span className="ui-radio-dot" aria-hidden="true" />
            全部用例（{total} 条）
          </Radio>
        </RadioGroup>
      </div>

      <div className="field">
        <label>导出格式</label>
        <RadioGroup value={format} onChange={setFormat} className="inline" aria-label="导出格式">
          <Radio value="xls" className="ui-radio">
            <span className="ui-radio-dot" aria-hidden="true" />Excel
          </Radio>
          <Radio value="csv" className="ui-radio">
            <span className="ui-radio-dot" aria-hidden="true" />CSV
          </Radio>
        </RadioGroup>
      </div>

      <div className="field">
        <label>选择需要导出的字段</label>
        <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 8 }}>
          {EXPORT_FIELDS.map((f) => (
            <label key={f.key} className="ui-check-label">
              <Checkbox checked={fields.includes(f.key)} onChange={() => toggle(f.key)} ariaLabel={f.label} />
              <span>{f.label}</span>
            </label>
          ))}
        </div>
      </div>
    </Modal>
  );
}
