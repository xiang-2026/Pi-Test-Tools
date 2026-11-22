"use client";

import { useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import Modal from "@/components/ui/Modal";
import Markdown from "@/components/Markdown";
import ModelPicker from "@/components/ui/ModelPicker";
import PermissionModeSwitch, { usePermissionMode } from "@/components/ui/PermissionModeSwitch";
import NavIcon from "@/components/layout/NavIcon";
import RadialAttachFab, { type RadialAttachAction } from "@/components/ui/RadialAttachFab";
import ComboboxSelect from "@/components/ui/Combobox";
import { useToast } from "@/components/ui/Toast";
import { createConversationAction, createTaskAction, fetchTasksAction, updateTaskAction } from "@/actions/tasks";
import { useDocumentParse } from "@/components/upload/useDocumentParse";
import { fetchAllProjectsAction } from "@/actions/projects";
import { fetchModelsAction, setActiveModelAction, type ClientModel } from "@/actions/models";
import { UPLOAD_ACCEPT, UPLOAD_MAX_BYTES } from "@/lib/parse/scopes";
import { markCollapseSidebarOnEnter } from "@/lib/ui-signals";
import type { Project } from "@/lib/types";
import type { TaskRow } from "@/lib/queries";

export const PENDING_MESSAGE_KEY = "tcs.pendingMessage";

// 上传限制与可选文件类型由解析层统一定义（随解析方式支持的格式同步，如 PPT / Excel / 图片）。
const MAX_FILE_SIZE = UPLOAD_MAX_BYTES;
const ACCEPT_FILE = UPLOAD_ACCEPT;

/** Lucian #011 径向上传菜单的两个入口：图片 / 文件（文件保留原回形针按钮不过滤的行为）。
    生成用例页为单文件（解析后作为需求附件随首条消息发送）。 */
const PROD_ATTACH_ACTIONS: RadialAttachAction[] = [
  { key: "image", label: "图片", icon: "image", accept: ".png,.jpg,.jpeg,.webp", tone: "linear-gradient(140deg,#ffb066,#ff7a45)" },
  { key: "file", label: "文件", icon: "file", accept: UPLOAD_ACCEPT, tone: "linear-gradient(140deg,#a794f7,#6a56d6)" },
];

interface Attachment {
  name: string;
  content: string;
  warnings: string[];
}

// 用例生成的初始对话页：可绑定左侧选中的任务，也可以不关联任何任务（点击「用例生成」tab 直接进入）。
// 发送首条消息时才创建对话记录；未关联任务时先要求选择任务，避免需求无处落库。
// 顶部任务信息可点击查看/编辑任务配置；模型标签可切换模型并打开系统设置。
export default function WelcomeView({ task: initialTask }: { task: TaskRow | null }) {
  const router = useRouter();
  const toast = useToast();

  // 任务选择只在本地生效：不写 URL、不重挂载组件，因此用户已输入的正文与附件不会丢失；
  // 发送时才用选中的任务创建对话。
  const [task, setTask] = useState<TaskRow | null>(initialTask);
  const [taskPickerOpen, setTaskPickerOpen] = useState(false);
  const [allTasks, setAllTasks] = useState<TaskRow[]>([]);
  const [pickTaskName, setPickTaskName] = useState("");
  const [pickTaskProjectId, setPickTaskProjectId] = useState("");
  const [creatingTask, setCreatingTask] = useState(false);

  const [text, setText] = useState("");
  const [models, setModels] = useState<ClientModel[]>([]);
  const [busy, setBusy] = useState(false);
  // 执行权限：欢迎页尚无会话，选择写入 recent，进入对话页后由会话继承。
  const [permission, setPermission] = usePermissionMode("production", null);
  const [attachment, setAttachment] = useState<Attachment | null>(null);
  // 中文输入法组合态：组合期间的 Enter 是确认候选词，不能触发发送（对齐 ZCode prompt-input）。
  // 部分平台 nativeEvent.isComposing 会过早变回 false，本地 composition 状态做兜底。
  const [isComposing, setIsComposing] = useState(false);
  // 附件预览弹窗（附件条上的「查看」）。
  const [previewAttach, setPreviewAttach] = useState<Attachment | null>(null);
  // 文档解析带阶段进度（上传 → 引擎解析 → 整理），进度文案显示在附件区
  const { parsing, parseFile, progress, progressText } = useDocumentParse("production-upload");
  const fileRef = useRef<HTMLInputElement>(null);

  // 任务配置弹窗（查看 + 编辑）
  const [projects, setProjects] = useState<Project[]>([]);
  const [taskDialogOpen, setTaskDialogOpen] = useState(false);
  const [taskName, setTaskName] = useState(initialTask?.name ?? "");
  const [taskProjectId, setTaskProjectId] = useState(initialTask?.project_id ?? "");
  const [savingTask, setSavingTask] = useState(false);

  useEffect(() => {
    fetchModelsAction().then(setModels).catch(() => setModels([]));
    fetchAllProjectsAction().then(setProjects).catch(() => setProjects([]));
  }, []);

  // 系统设置里切换/增删模型后同步下拉列表
  useEffect(() => {
    const handler = () => fetchModelsAction().then(setModels).catch(() => {});
    window.addEventListener("tcs:models-changed", handler);
    return () => window.removeEventListener("tcs:models-changed", handler);
  }, []);

  // 在初始页再次点击侧边栏「用例生成」tab 时，组件不会重挂载，需要显式清掉本地选择的任务，
  // 回到「不关联任何信息」的初始态。
  useEffect(() => {
    const reset = () => {
      setTask(initialTask);
      setTaskPickerOpen(false);
    };
    window.addEventListener("tcs:production-reset", reset);
    return () => window.removeEventListener("tcs:production-reset", reset);
  }, [initialTask]);

  const openTaskDialog = () => {
    if (!task) {
      // 未关联任务：直接打开「任务名称 + 关联项目」表单（名称可选已有任务，也可直接输入新名称）
      setPickTaskName("");
      setPickTaskProjectId("");
      setTaskPickerOpen(true);
      fetchTasksAction().then(setAllTasks).catch(() => setAllTasks([]));
      return;
    }
    setTaskName(task.name);
    setTaskProjectId(task.project_id ?? "");
    setTaskDialogOpen(true);
  };

  /** 名称命中已有任务时，自动带出它当前关联的项目（用户仍可改）。 */
  const onPickName = (value: string) => {
    setPickTaskName(value);
    const hit = allTasks.find((t) => t.name === value.trim());
    if (hit) setPickTaskProjectId(hit.project_id ?? "");
  };

  // 提交：名称命中已有任务则直接关联（项目有变则一并更新），否则新建任务。
  const submitTaskPick = async () => {
    if (creatingTask) return;
    const name = pickTaskName.trim();
    if (!name) return toast("请输入任务名称", "error");
    setCreatingTask(true);
    try {
      const existing = allTasks.find((t) => t.name === name);
      let id = existing?.id ?? "";
      if (existing) {
        if ((existing.project_id ?? "") !== pickTaskProjectId) {
          await updateTaskAction(existing.id, name, pickTaskProjectId || null);
        }
      } else {
        id = await createTaskAction(pickTaskProjectId || null, name);
      }
      const list = await fetchTasksAction();
      setAllTasks(list);
      const picked = list.find((t) => t.id === id) ?? null;
      if (picked) {
        setTask(picked);
        setTaskPickerOpen(false);
        toast(existing ? `已关联任务「${picked.name}」` : `已创建并关联任务「${picked.name}」`, "success");
      }
      window.dispatchEvent(new Event("tcs:tasks-changed"));
    } catch (err) {
      toast((err as Error).message || "创建任务失败", "error");
    } finally {
      setCreatingTask(false);
    }
  };


  const saveTask = async () => {
    if (savingTask || !task) return;
    if (!taskName.trim()) return toast("请输入任务名称", "error");
    setSavingTask(true);
    try {
      await updateTaskAction(task.id, taskName, taskProjectId || null);
      setTaskDialogOpen(false);
      window.dispatchEvent(new Event("tcs:tasks-changed"));
      router.refresh();
      toast("任务配置已更新", "success");
    } catch (err) {
      toast((err as Error).message || "保存失败", "error");
    } finally {
      setSavingTask(false);
    }
  };

  const switchModel = async (id: string) => {
    try {
      await setActiveModelAction(id);
      setModels(await fetchModelsAction());
      toast("模型已切换", "success");
    } catch (err) {
      toast((err as Error).message || "切换失败", "error");
    }
  };

  // 上传需求文件：按「系统设置 → 文档解析」的方式解析（带进度），解析结果作为需求附件随首条消息发送。
  const onFile = async (file: File | undefined) => {
    if (!file) return;
    if (file.size > MAX_FILE_SIZE) {
      toast("文件大小不能超过 16MB", "error");
      return;
    }
    try {
      const res = await parseFile(file);
      if (!res.markdown.trim()) {
        setAttachment(null);
        toast(res.warnings[0] ?? "未能从文件中解析出文本", "error");
        return;
      }
      setAttachment({ name: file.name, content: res.markdown, warnings: res.warnings });
      if (res.warnings.length) toast(res.warnings[0], "info");
      else toast(`已添加「${file.name}」`, "success");
    } catch (err) {
      setAttachment(null);
      toast((err as Error).message || "文件解析失败", "error");
    } finally {
      // 允许再次选择同一个文件
      if (fileRef.current) fileRef.current.value = "";
    }
  };

  const send = async () => {
    if (busy || parsing) return;
    // 校验：必须先关联任务（任务决定用例落库的项目），未选择时不放行发送，直接把任务表单推到用户面前
    if (!task) {
      openTaskDialog();
      toast("请先选择任务后再发送", "error");
      return;
    }
    const textPart = text.trim();
    // 校验：只上传文件、未输入任何信息时拦截——需求澄清阶段需要文字输入来做需求理解
    if (!textPart && attachment) {
      toast("请补充输入用例说明，仅上传文件无法开始生成", "error");
      return;
    }
    const attachmentPart = attachment ? `## 上传文件：${attachment.name}\n\n${attachment.content}` : "";
    // 文字与附件二选一或同时使用；都没有时回退到任务关联的项目 PRD
    const content =
      [textPart, attachmentPart].filter(Boolean).join("\n\n") ||
      (task.project_id ? `请基于项目《${task.project_name ?? ""}》的需求文档生成测试用例` : "");
    if (!content) return toast("请先输入用例说明或上传需求文件", "error");
    const titleSource = textPart || attachment?.name || content;
    setBusy(true);
    try {
      const convId = await createConversationAction(task.id, titleSource.split("\n")[0].slice(0, 16));
      sessionStorage.setItem(PENDING_MESSAGE_KEY, content);
      // 发送首条需求进入对话页：让侧边栏收起一次（手动点击历史会话进入时不收起）。
      markCollapseSidebarOnEnter();
      window.dispatchEvent(new Event("tcs:tasks-changed"));
      router.push(`/production?conversation=${convId}`);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="welcome production-welcome">
      {/* 标题对齐 WorkBuddy 对话首页：单一字号的品牌渐变大标题，居中 */}
      <h2 className="welcome-title welcome-title-with-logo">
        <span className="welcome-title-text">Pi TestTools，<span className="welcome-title-tight">生成用例</span></span>
      </h2>

      <div className="welcome-inner">
        {/* 结构对齐 ZCode：上方浅灰任务条 + 下方白色输入卡（圆角卡片叠在灰条下沿） */}
        <div className="welcome-shell">
          <div className="welcome-box-head">
            <button
              type="button"
              className={`welcome-task${task ? "" : " is-unbound"}`}
              onClick={openTaskDialog}
              title={
                task
                  ? task.project_name
                    ? `关联项目：${task.project_name} · 点击编辑任务配置`
                    : "未关联项目 · 点击编辑任务配置"
                  : "尚未关联任务 · 点击选择或新建"
              }
            >
              {/* 左侧文件夹图标 + 任务名称（关联项目时追加以区分），不带「当前任务：」前缀；
                  未关联任务时只显示中性的「选择任务」，不预填任何任务/项目信息 */}
              <NavIcon name="projects" size={16} />
              <span className="welcome-task-name">
                {task ? `${task.name}${task.project_name ? ` · ${task.project_name}` : ""}` : "选择任务"}
              </span>
              {!task && <NavIcon name="chevron-down" size={14} />}
            </button>

          </div>
          <div className="welcome-box">
            {/* 附件条（对齐 ZCode 文件 chip）：图标盒 + 文件名/状态 + 查看 / 移除 */}
            {(progress || attachment) && (
              <div className="kb-attach-bar" role="status" aria-live="polite">
                {progress ? (
                  <span className="kb-att-chip is-parsing" title={progressText}>
                    <span className="welcome-chip-spinner" aria-hidden />
                    <span className="kb-att-info">
                      <span className="kb-att-name">{progress.fileName}</span>
                      <span className="kb-att-status">解析中…</span>
                    </span>
                  </span>
                ) : (
                  attachment && (
                    <span
                      className={`kb-att-chip${attachment.warnings.length ? " has-warning" : ""}`}
                      title={attachment.warnings.join("\n") || attachment.name}
                    >
                      {/* 整块可点：点击查看解析后的全文（不单独占「查看」按钮） */}
                      <button
                        type="button"
                        className="kb-att-main"
                        aria-label={`查看附件 ${attachment.name}`}
                        onClick={() => setPreviewAttach(attachment)}
                      >
                        <span className="kb-att-info">
                          <span className="kb-att-name">{attachment.name}</span>
                          <span className="kb-att-status">
                            {attachment.warnings.length ? "已解析（有提醒）" : "解析完成"}
                          </span>
                        </span>
                      </button>
                      <button
                        type="button"
                        className="kb-att-remove"
                        aria-label="移除附件"
                        title="移除附件"
                        onClick={() => setAttachment(null)}
                      >
                        <svg width="9" height="9" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="3" strokeLinecap="round" aria-hidden="true" focusable="false">
                          <path d="M18 6 6 18M6 6l12 12" />
                        </svg>
                      </button>
                    </span>
                  )
                )}
              </div>
            )}
            <textarea
              className="welcome-input"
              placeholder="输入你的测试需求，AI为你智能、高效生成测试用例"
              value={text}
              onChange={(e) => setText(e.target.value)}
              onCompositionStart={() => setIsComposing(true)}
              onCompositionEnd={() => setIsComposing(false)}
              onKeyDown={(e) => {
                // 对齐 ZCode：Enter 发送、Shift+Enter 换行；输入法组合中的 Enter 仅确认候选词
                if (e.key === "Enter") {
                  if (isComposing || e.nativeEvent.isComposing) return;
                  if (e.shiftKey) return;
                  e.preventDefault();
                  void send();
                  return;
                }
                // 对齐 ZCode：输入为空时 Backspace 移除附件，避免还要移动鼠标去点 chip 上的 ×
                if (e.key === "Backspace" && !text && attachment && !parsing && !busy) {
                  e.preventDefault();
                  setAttachment(null);
                }
              }}
            />
            <div className="welcome-box-foot has-attach">
              <div className="welcome-foot-left">
              {/* Lucian #011 径向上传菜单：四类入口预过滤 accept，选中即打开对应文件选择器。
                  解析进度由附件条 chip 展示（含转圈），FAB 仅置灰，避免出现两个加载动画 */}
              <RadialAttachFab
                actions={PROD_ATTACH_ACTIONS}
                disabled={busy || parsing}
                tip="上传需求文件（PDF / Word / PPT / Excel / 图片 / 文本）"
                onPick={(accept) => {
                  // 按入口同步改写隐藏 input 的 accept 再触发点击
                  const input = fileRef.current;
                  if (!input) return;
                  input.accept = accept;
                  input.click();
                }}
              />
              <input
                ref={fileRef}
                type="file"
                hidden
                accept={ACCEPT_FILE}
                onChange={(e) => void onFile(e.target.files?.[0])}
              />
                <PermissionModeSwitch
                  value={permission}
                  onChange={setPermission}
                  disabled={busy}
                  descriptions={{
                    build: "每个阶段确认后再推进，落库需手动操作。",
                    yolo: "自动确认各阶段，门禁通过后自动落库。",
                  }}
                />
              </div>
              <div className="welcome-foot-right">
                {/* 模型选择（对齐 ZCode ModelConfigSelect），与知识库对话输入框共用 */}
                <ModelPicker models={models} onSwitch={switchModel} />
                <button
                  className="welcome-send"
                  aria-label="发送"
                  title={attachment && !text.trim() ? "请补充输入用例说明后再发送" : "发送"}
                  disabled={busy || parsing || Boolean(attachment && !text.trim())}
                  onClick={() => void send()}
                >
                  <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
                    <path d="M12 19V5" />
                    <path d="m5 12 7-7 7 7" />
                  </svg>
                </button>
              </div>
            </div>
          </div>
        </div>
      </div>

      {/* 附件预览：查看解析后的 Markdown 全文（发送前核对内容） */}
      <Modal
        open={Boolean(previewAttach)}
        title={`附件预览 · ${previewAttach?.name ?? ""}`}
        onClose={() => setPreviewAttach(null)}
        width={720}
        footer={<button className="btn" onClick={() => setPreviewAttach(null)}>关闭</button>}
      >
        {previewAttach?.warnings.length ? (
          <div className="kb-attach-warnings">
            {previewAttach.warnings.map((w) => (
              <div key={w} className="kb-attach-warning-item"><NavIcon name="alert" size={13} /> {w}</div>
            ))}
          </div>
        ) : null}
        <div className="kb-attach-preview">
          <Markdown source={previewAttach?.content ?? ""} />
        </div>
      </Modal>

      <Modal
        open={taskDialogOpen}
        title="任务配置"
        onClose={() => setTaskDialogOpen(false)}
        width={420}
        footer={
          <>
            <button className="btn" onClick={() => setTaskDialogOpen(false)}>取消</button>
            <button className="btn primary" disabled={savingTask} onClick={() => void saveTask()}>{savingTask ? "保存中…" : "确认"}</button>
          </>
        }
      >
        <div className="field">
          <label className="req">任务名称</label>
          <input
            className="input"
            autoFocus
            value={taskName}
            onChange={(e) => setTaskName(e.target.value)}
            onKeyDown={(e) => { if (e.key === "Enter") void saveTask(); }}
            placeholder="请输入任务名称"
          />
        </div>
        <div className="field">
          <label>关联项目</label>
          <ComboboxSelect
            value={taskProjectId}
            onChange={setTaskProjectId}
            options={projects.map((p) => ({ value: p.id, label: p.name }))}
            placeholder="下拉选择要关联的项目"
            ariaLabel="关联项目"
          />
          <div className="hint">非必填；关联项目后，产出的用例才能落库到「用例管理」。</div>
        </div>
      </Modal>

      {/* 选择任务（未关联任务时的入口）：一张表单同时支持「选已有任务名称」与「输入新名称」，
          名称命中已有任务时自动带出它当前关联的项目；确认即关联（新名称则创建）。 */}
      <Modal
        open={taskPickerOpen}
        title="选择任务"
        onClose={() => setTaskPickerOpen(false)}
        width={520}
        footer={
          <>
            <button className="btn" onClick={() => setTaskPickerOpen(false)}>取消</button>
            <button className="btn primary" disabled={creatingTask} onClick={() => void submitTaskPick()}>
              {creatingTask ? "创建中…" : "创建任务"}
            </button>
          </>
        }
      >
        <div className="field">
          <label className="req">任务名称</label>
          {/* 纯文本输入框：值随输入实时写入 state；输入的名称与已有任务完全一致时，
              自动带出该任务的关联项目（不使用下拉，避免输入被选项遮挡或丢失）。 */}
          <input
            className="input"
            autoFocus
            value={pickTaskName}
            onChange={(e) => onPickName(e.target.value)}
            onKeyDown={(e) => { if (e.key === "Enter") void submitTaskPick(); }}
            placeholder="输入任务名称"
            aria-label="任务名称"
          />
          <div className="hint">输入新名称将创建任务；输入已有任务名称则直接关联该任务。</div>
        </div>
        <div className="field">
          <label>关联项目</label>
          <ComboboxSelect
            value={pickTaskProjectId}
            onChange={setPickTaskProjectId}
            options={projects.map((p) => ({ value: p.id, label: p.name }))}
            placeholder="下拉选择要关联的项目"
            ariaLabel="关联项目"
          />
          <div className="hint">非必填；关联项目后，产出的用例才能落库到「用例管理」。</div>
        </div>
      </Modal>
    </div>
  );
}
