"use client";

import { useEffect, useState } from "react";
import Modal from "@/components/ui/Modal";
import NavIcon from "@/components/layout/NavIcon";
import Popconfirm from "@/components/ui/Popconfirm";
import { useToast } from "@/components/ui/Toast";
import Select from "@/components/ui/Select";
import { createProjectAction, updateProjectAction } from "@/actions/projects";
import type { Project, ProjectMember } from "@/lib/types";

const ROLES = ["产品", "开发", "测试", "运维", "设计"];

export default function ProjectDialog({
  open,
  initial,
  onClose,
  onSaved,
}: {
  open: boolean;
  initial: Project | null;
  onClose: () => void;
  onSaved: () => void;
}) {
  const toast = useToast();
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [members, setMembers] = useState<ProjectMember[]>([{ role: "产品", name: "" }]);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (!open) return;
    if (initial) {
      setName(initial.name);
      setDescription(initial.description ?? "");
      setMembers(initial.members.length ? initial.members : [{ role: "产品", name: "" }]);
    } else {
      setName("");
      setDescription("");
      setMembers([{ role: "产品", name: "" }]);
    }
  }, [open, initial]);

  const addMember = () => setMembers((m) => [...m, { role: "测试", name: "" }]);
  const updateMember = (i: number, patch: Partial<ProjectMember>) =>
    setMembers((m) => m.map((row, idx) => (idx === i ? { ...row, ...patch } : row)));

  const submit = async () => {
    if (!name.trim()) return toast("项目名称为必填项", "error");
    setSaving(true);
    try {
      const payload = {
        name: name.trim(),
        description,
        members: members.filter((m) => m.name.trim()),
      };
      if (initial) {
        await updateProjectAction(initial.id, payload);
        toast("项目已更新", "success");
      } else {
        await createProjectAction(payload);
        toast("项目已创建", "success");
      }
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
      title={initial ? "编辑项目" : "新建项目"}
      onClose={onClose}
      width={620}
      footer={
        <>
          <button className="btn" onClick={onClose}>取消</button>
          <button className="btn primary" disabled={saving} onClick={submit}>{saving ? "保存中…" : "确认"}</button>
        </>
      }
    >
      <div className="field">
        <label className="req">项目名称</label>
        <input className="input" value={name} onChange={(e) => setName(e.target.value)} placeholder="请输入项目名称" />
      </div>

      <div className="field">
        <label>项目负责人（支持多角色）</label>
        {members.map((m, i) => (
          <div className="member-row" key={i}>
            <Select
              value={m.role}
              onChange={(v) => updateMember(i, { role: v })}
              options={ROLES.map((r) => ({ value: r, label: r }))}
              ariaLabel="负责人角色"
            />
            <input className="input" value={m.name} onChange={(e) => updateMember(i, { name: e.target.value })} placeholder="负责人姓名" />
            <button className="icon-btn" title="新增一行" onClick={addMember}><NavIcon name="plus" size={15} /></button>
            {members.length > 1 && (
              <Popconfirm
                triggerLabel={<NavIcon name="trash" size={14} />}
                triggerClassName="icon-btn"
                triggerAriaLabel="删除本行"
                triggerTitle="删除本行"
                title="删除负责人"
                message="确认删除该负责人行吗？"
                danger
                confirmText="删除"
                onConfirm={() => setMembers((m) => m.filter((_, idx) => idx !== i))}
              />
            )}
          </div>
        ))}
      </div>

      <div className="field">
        <label>项目描述</label>
        <textarea className="textarea" value={description} onChange={(e) => setDescription(e.target.value)} placeholder="选填" />
      </div>
    </Modal>
  );
}
