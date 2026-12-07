"use client";

import { useEffect, useState } from "react";
import Modal from "@/components/ui/Modal";
import { useToast } from "@/components/ui/Toast";
import Select from "@/components/ui/Select";
import { saveTestCaseAction } from "@/actions/testcases";
import type { Priority, TestCase, TestCaseStep } from "@/lib/types";
import NavIcon from "@/components/layout/NavIcon";

const PRIORITIES: Priority[] = ["P0", "P1", "P2", "P3"];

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
  const [preconditions, setPreconditions] = useState("");
  const [steps, setSteps] = useState<TestCaseStep[]>([]);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (!open || !initial) return;
    setName(initial.name);
    setModule(initial.module);
    setPriority(initial.priority);
    setPreconditions(initial.preconditions.join("\n"));
    setSteps(initial.steps.length ? initial.steps : [{ step: 1, action: "", expected: "" }]);
  }, [open, initial]);

  const updateStep = (i: number, patch: Partial<TestCaseStep>) =>
    setSteps((s) => s.map((row, idx) => (idx === i ? { ...row, ...patch } : row)));
  const addStep = () => setSteps((s) => [...s, { step: s.length + 1, action: "", expected: "" }]);
  const delStep = (i: number) =>
    setSteps((s) => s.filter((_, idx) => idx !== i).map((row, idx) => ({ ...row, step: idx + 1 })));

  const submit = async () => {
    if (!initial) return;
    if (!name.trim()) return toast("用例描述为必填项", "error");
    setSaving(true);
    try {
      // 字段与用例管理列表对齐：只维护列表可见字段，状态 / 后置条件沿用原值不覆盖。
      const next: TestCase = {
        ...initial,
        name: name.trim(),
        module: module.trim(),
        priority,
        preconditions: preconditions.split("\n").map((s) => s.trim()).filter(Boolean),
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
      width={760}
      footer={
        <>
          <button className="btn" onClick={onClose}>取消</button>
          <button className="btn primary" disabled={saving} onClick={submit}>
            {saving ? "保存中…" : mode === "create" ? "新增" : "保存"}
          </button>
        </>
      }
    >
      <div className="case-form">
        <div className="field">
          <label className="req">用例描述</label>
          <input
            className="input"
            value={name}
            placeholder="一句话说明这条用例验证什么"
            onChange={(e) => setName(e.target.value)}
          />
        </div>

        <div className="case-form-row">
          <div className="field case-form-grow">
            <label>所属模块</label>
            <input
              className="input"
              value={module}
              placeholder="如：登录 / 支付"
              onChange={(e) => setModule(e.target.value)}
            />
          </div>
          <div className="field case-form-fixed">
            <label>等级</label>
            <Select
              value={priority}
              onChange={(v) => setPriority(v as Priority)}
              options={PRIORITIES.map((x) => ({ value: x, label: x }))}
              ariaLabel="等级"
            />
          </div>
        </div>

        <div className="field">
          <label>前置条件</label>
          <textarea
            className="textarea case-form-pre"
            value={preconditions}
            placeholder="每行一条前置条件"
            onChange={(e) => setPreconditions(e.target.value)}
          />
        </div>

        <div className="field">
          <label>操作步骤 / 预期结果</label>
          <div className="case-steps">
            <div className="case-steps-head" aria-hidden="true">
              <span>#</span>
              <span>操作步骤</span>
              <span>预期结果</span>
              <span />
            </div>
            {steps.map((s, i) => (
              <div className="case-steps-row" key={i}>
                <span className="case-steps-idx">{i + 1}</span>
                <textarea
                  className="textarea case-steps-input"
                  value={s.action}
                  placeholder="执行的操作用一句话描述"
                  aria-label={`第 ${i + 1} 步操作步骤`}
                  onChange={(e) => updateStep(i, { action: e.target.value })}
                />
                <textarea
                  className="textarea case-steps-input"
                  value={s.expected}
                  placeholder="该步骤应看到的结果"
                  aria-label={`第 ${i + 1} 步预期结果`}
                  onChange={(e) => updateStep(i, { expected: e.target.value })}
                />
                <button
                  type="button"
                  className="icon-btn case-steps-del"
                  aria-label={`删除第 ${i + 1} 步`}
                  title="删除该步骤"
                  onClick={() => delStep(i)}
                >
                  <NavIcon name="trash" size={14} />
                </button>
              </div>
            ))}
            <button type="button" className="case-steps-add" onClick={addStep}>
              <NavIcon name="plus" size={12} /> 新增步骤
            </button>
          </div>
        </div>
      </div>
    </Modal>
  );
}
