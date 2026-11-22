"use client";
import { Radio, RadioGroup } from "@headlessui/react";
import Checkbox from "@/components/ui/Checkbox";

import { useState } from "react";
import Modal from "@/components/ui/Modal";
import { useToast } from "@/components/ui/Toast";
import { exportTestCasesAction } from "@/actions/testcases";
import { EXPORT_FIELDS } from "@/lib/export";

const DEFAULT_FIELDS = ["id", "name", "module", "priority", "preconditions", "steps", "expected"];

export default function ExportDialog({
  open,
  ids,
  onClose,
}: {
  open: boolean;
  ids: string[];
  onClose: () => void;
}) {
  const toast = useToast();
  const [fields, setFields] = useState<string[]>(DEFAULT_FIELDS);
  const [format, setFormat] = useState<"xls" | "csv">("xls");
  const [busy, setBusy] = useState(false);

  const toggle = (key: string) =>
    setFields((f) => (f.includes(key) ? f.filter((x) => x !== key) : [...f, key]));

  const exportNow = async () => {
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
      title="用例导出详情"
      onClose={onClose}
      width={620}
      footer={
        <>
          <button className="btn" onClick={onClose}>取消</button>
          <button className="btn primary" disabled={busy} onClick={exportNow}>{busy ? "导出中…" : `导出 (${ids.length} 条)`}</button>
        </>
      }
    >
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
