"use client";

import { useEffect, useRef, useState } from "react";
import Modal from "@/components/ui/Modal";
import NavIcon from "@/components/layout/NavIcon";
import Popconfirm from "@/components/ui/Popconfirm";
import { useToast } from "@/components/ui/Toast";
import Select from "@/components/ui/Select";
import { createProjectAction, updateProjectAction } from "@/actions/projects";
import { useDocumentParse } from "@/components/upload/useDocumentParse";
import { UPLOAD_ACCEPT, UPLOAD_MAX_BYTES } from "@/lib/parse/scopes";
import type { Project, ProjectMember } from "@/lib/types";

const ROLES = ["产品", "开发", "测试", "运维", "设计"];

/** 本次对话框中上传并解析完成的需求文档（提交时随项目保存为新版本）。 */
interface ParsedDoc {
  name: string;
  content: string;
  warnings: string[];
}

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
  const [doc, setDoc] = useState<ParsedDoc | null>(null);
  const { parsing, parseFile, progressText } = useDocumentParse("project-doc");
  const [saving, setSaving] = useState(false);
  const fileRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!open) return;
    setDoc(null);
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

  // 上传需求文档：按「系统设置 → 文档处理」的方式解析（入口 project-doc），解析结果随项目保存。
  const onFile = async (file: File | undefined) => {
    if (!file) return;
    if (file.size > UPLOAD_MAX_BYTES) {
      toast("文件大小不能超过 16MB", "error");
      return;
    }
    try {
      const res = await parseFile(file);
      if (!res.markdown.trim()) {
        setDoc(null);
        toast(res.warnings[0] ?? "未能从文件中解析出文本", "error");
        return;
      }
      setDoc({ name: file.name, content: res.markdown, warnings: res.warnings });
      if (res.warnings.length) toast(res.warnings[0], "info");
      else toast(`已解析「${file.name}」`, "success");
    } catch (err) {
      setDoc(null);
      toast((err as Error).message || "文件解析失败", "error");
    } finally {
      if (fileRef.current) fileRef.current.value = "";
    }
  };

  const submit = async () => {
    if (!name.trim()) return toast("项目名称为必填项", "error");
    if (parsing) return toast("文档正在解析，请稍候", "info");
    setSaving(true);
    try {
      const payload = {
        name: name.trim(),
        description,
        members: members.filter((m) => m.name.trim()),
        ...(doc ? { docName: doc.name, docContent: doc.content } : {}),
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

      <div className="field">
        <label>需求文档（PRD）</label>
        <div className="member-row">
          <input
            ref={fileRef}
            type="file"
            accept={UPLOAD_ACCEPT}
            style={{ display: "none" }}
            onChange={(e) => void onFile(e.target.files?.[0])}
          />
          <button type="button" className="btn" disabled={parsing || saving} onClick={() => fileRef.current?.click()}>
            <NavIcon name="paperclip" size={14} />
            {parsing ? "解析中…" : doc ? "重新上传" : "上传并解析"}
          </button>
          <span
            className="hint"
            title={parsing ? progressText : undefined}
            style={{ flex: 1, minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}
          >
            {parsing
              ? "正在解析，请稍候…"
              : doc
              ? `已解析「${doc.name}」，确认后保存为${initial?.doc_name ? "新版本" : "项目需求文档"}`
              : initial?.doc_name
                ? `当前：${initial.doc_name}（上传新文件将保存为新版本）`
                : "支持 PDF / Word / PPT / Excel / 图片 / 文本，按「系统设置 → 文档处理」的方式解析"}
          </span>
        </div>
      </div>
    </Modal>
  );
}
