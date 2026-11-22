"use client";

import { useEffect, useState } from "react";
import Modal from "@/components/ui/Modal";
import { useToast } from "@/components/ui/Toast";
import Select from "@/components/ui/Select";
import { saveTestCaseAction } from "@/actions/testcases";
import type { CaseStatus, Priority, TestCase, TestCaseStep } from "@/lib/types";
import NavIcon from "@/components/layout/NavIcon";

const PRIORITIES: Priority[] = ["P0", "P1", "P2", "P3"];
const STATUSES: Array<{ v: CaseStatus; label: string }> = [
  { v: "draft", label: "草稿" },
  { v: "reviewing", label: "评审中" },
  { v: "confirmed", label: "已确认" },
  { v: "published", label: "已发布" },
];

export default function CaseDialog({
  open,
  initial,
  mode = "edit",
  onClose,
  onSaved,
}: {
  open: boolean;
  initial: (TestCase & { project_id: string }) | null;
  /** create：新增用例（标题与按钮文案不同）；edit：编辑既有用例。 */
  mode?: "create" | "edit";
  onClose: () => void;
  onSaved: () => void;
}) {
  const toast = useToast();
  const [name, setName] = useState("");
  const [module, setModule] = useState("");
  const [priority, setPriority] = useState<Priority>("P1");
  const [status, setStatus] = useState<CaseStatus>("draft");
  const [preconditions, setPreconditions] = useState("");
  const [postconditions, setPostconditions] = useState("");
  const [steps, setSteps] = useState<TestCaseStep[]>([]);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (!open || !initial) return;
    setName(initial.name);
    setModule(initial.module);
    setPriority(initial.priority);
    setStatus(initial.status);
    setPreconditions(initial.preconditions.join("\n"));
    setPostconditions(initial.postconditions.join("\n"));
    setSteps(initial.steps.length ? initial.steps : [{ step: 1, action: "", expected: "" }]);
  }, [open, initial]);

  const updateStep = (i: number, patch: Partial<TestCaseStep>) =>
    setSteps((s) => s.map((row, idx) => (idx === i ? { ...row, ...patch } : row)));
  const addStep = () => setSteps((s) => [...s, { step: s.length + 1, action: "", expected: "" }]);
  const delStep = (i: number) => setSteps((s) => s.filter((_, idx) => idx !== i).map((row, idx) => ({ ...row, step: idx + 1 })));

  const submit = async () => {
    if (!initial) return;
    if (!name.trim()) return toast("用例描述为必填项", "error");
    setSaving(true);
    try {
      const next: TestCase = {
        ...initial,
        name: name.trim(),
        module,
        priority,
        status,
        preconditions: preconditions.split("\n").map((s) => s.trim()).filter(Boolean),
        postconditions: postconditions.split("\n").map((s) => s.trim()).filter(Boolean),
        steps: steps.filter((s) => s.action.trim() || s.expected.trim()),
      };
      await saveTestCaseAction(next, initial.project_id);
      toast("用例已保存", "success");
      onSaved();
      onClose();
    } catch (err) {
      toast((err as Error).message || "保存失败", "error");
    } finally {
      setSaving(false);
    }
  };

  return (
    <Modal
      open={open}
      title={mode === "create" ? "新增测试用例" : "编辑测试用例"}
      onClose={onClose}
      width={720}
      footer={
        <>
          <button className="btn" onClick={onClose}>取消</button>
          <button className="btn primary" disabled={saving} onClick={submit}>{saving ? "保存中…" : mode === "create" ? "新增" : "保存"}</button>
        </>
      }
    >
      <div className="inline" style={{ alignItems: "flex-end", gap: 12 }}>
        <div className="field" style={{ flex: 2 }}>
          <label className="req">用例描述</label>
          <input className="input" value={name} onChange={(e) => setName(e.target.value)} />
        </div>
        <div className="field" style={{ flex: 1 }}>
          <label>模块</label>
          <input className="input" value={module} onChange={(e) => setModule(e.target.value)} />
        </div>
      </div>
      <div className="inline" style={{ gap: 12 }}>
        <div className="field" style={{ flex: 1 }}>
          <label>用例级别</label>
          <Select
            value={priority}
            onChange={(v) => setPriority(v as Priority)}
            options={PRIORITIES.map((x) => ({ value: x, label: x }))}
            ariaLabel="用例级别"
          />
        </div>
        <div className="field" style={{ flex: 1 }}>
          <label>状态</label>
          <Select
            value={status}
            onChange={(v) => setStatus(v as CaseStatus)}
            options={STATUSES.map((s) => ({ value: s.v, label: s.label }))}
            ariaLabel="用例状态"
          />
        </div>
      </div>
      <div className="field">
        <label>前置条件（每行一条）</label>
        <textarea className="textarea" value={preconditions} onChange={(e) => setPreconditions(e.target.value)} />
      </div>
      <div className="field">
        <label>操作步骤与预期结果</label>
        <table className="data">
          <thead><tr><th style={{ width: 50 }}>步骤</th><th>操作</th><th>预期结果</th><th style={{ width: 50 }}></th></tr></thead>
          <tbody>
            {steps.map((s, i) => (
              <tr key={i}>
                <td>{i + 1}</td>
                <td><textarea className="textarea" style={{ minHeight: 40 }} value={s.action} onChange={(e) => updateStep(i, { action: e.target.value })} /></td>
                <td><textarea className="textarea" style={{ minHeight: 40 }} value={s.expected} onChange={(e) => updateStep(i, { expected: e.target.value })} /></td>
                <td><button className="icon-btn" onClick={() => delStep(i)}><NavIcon name="trash" size={14} /></button></td>
              </tr>
            ))}
          </tbody>
        </table>
        <button className="btn sm mt12" onClick={addStep}><NavIcon name="plus" size={12} /> 新增步骤</button>
      </div>
      <div className="field">
        <label>后置条件（每行一条）</label>
        <textarea className="textarea" value={postconditions} onChange={(e) => setPostconditions(e.target.value)} />
      </div>
    </Modal>
  );
}
