"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { getParseJobAction, startParseJobAction } from "@/actions/documents";
import type { ParseScopeId } from "@/lib/parse/scopes";

// 知识库对话的多附件管理（对齐 ZCode useComposerAttachments 的交互形态）：
// - 一次最多 8 个文件，每个文件独立走服务端解析任务（阶段进度轮询）；
// - 状态机 parsing → ready | failed；失败可重试；解析中/失败都会阻止发送；
// - 图片保留 objectURL 供输入框缩略图与预览；解析结果为 Markdown 正文。

export interface KbAttachment {
  id: string;
  name: string;
  size: number;
  mime: string;
  /** 图片预览地址（仅 image/*，组件卸载时统一回收）。 */
  objectUrl?: string;
  status: "parsing" | "ready" | "failed";
  /** 解析阶段进度文案（解析中展示于 tooltip）。 */
  progressText?: string;
  error?: string;
  /** 解析出的 Markdown（ready 后存在）。 */
  content?: string;
  warnings: string[];
}

export const MAX_KB_ATTACHMENTS = 20;

const POLL_INTERVAL_MS = 600;
const MAX_WAIT_MS = 15 * 60_000;

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

let attachSeq = 0;
const nextId = () => `kba_${Date.now().toString(36)}_${++attachSeq}`;

export function useKbAttachments(scope: ParseScopeId, onLimit?: (max: number) => void) {
  const [items, setItems] = useState<KbAttachment[]>([]);
  // 组件卸载后停止轮询；objectURL 统一回收。
  const aliveRef = useRef(true);
  const urlsRef = useRef<string[]>([]);
  // 原始 File 保留在 ref 中供失败重试；条目移除时清理。
  const pendingFilesRef = useRef(new Map<string, File>());

  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
      for (const url of urlsRef.current) URL.revokeObjectURL(url);
    };
  }, []);

  const patch = useCallback((id: string, next: Partial<KbAttachment>) => {
    setItems((list) => list.map((item) => (item.id === id ? { ...item, ...next } : item)));
  }, []);

  /** 单文件解析：启动服务端任务并轮询阶段进度，结果写回条目。 */
  const parse = useCallback(
    async (id: string, file: File) => {
      const startedAt = Date.now();
      patch(id, { status: "parsing", progressText: "上传文件", error: undefined });
      try {
        const form = new FormData();
        form.append("file", file);
        const { jobId } = await startParseJobAction(form, scope);
        for (;;) {
          await sleep(POLL_INTERVAL_MS);
          if (!aliveRef.current) throw new Error("页面已离开，解析已取消");
          const job = await getParseJobAction(jobId);
          if (!job) throw new Error("解析任务已失效，请重试");
          const parts = [job.phase, job.detail].filter(Boolean).join(" · ");
          const secs = Math.max(0, Math.round((Date.now() - startedAt) / 1000));
          patch(id, { progressText: `${parts}${parts ? " · " : ""}${secs}s` });
          if (job.status === "done" && job.result) {
            patch(id, {
              status: "ready",
              content: job.result.markdown,
              warnings: job.result.warnings ?? [],
              progressText: undefined,
            });
            return;
          }
          if (job.status === "error") throw new Error(job.error || "解析失败");
          if (Date.now() - startedAt > MAX_WAIT_MS) throw new Error("解析等待超时，请重试或更换解析方式");
        }
      } catch (err) {
        patch(id, { status: "failed", error: (err as Error).message || "解析失败", progressText: undefined });
      }
    },
    [patch, scope],
  );

  // items 的镜像：在事件回调中读取当前列表并计算新列表，避免把副作用放进 setItems 的
  // updater（updater 在渲染阶段执行，其中调用 server action 会触发 Router 的 setState，
  // 报「Cannot update a component while rendering a different component」）。
  const itemsRef = useRef<KbAttachment[]>([]);
  useEffect(() => {
    itemsRef.current = items;
  }, [items]);

  const addFiles = useCallback(
    (files: File[] | FileList, displayNames?: string[]) => {
      const incoming = [...files];
      if (!incoming.length) return;
      const current = itemsRef.current;
      const room = MAX_KB_ATTACHMENTS - current.length;
      if (room <= 0) {
        onLimit?.(MAX_KB_ATTACHMENTS);
        return;
      }
      const accepted = incoming.slice(0, room);
      if (accepted.length < incoming.length) onLimit?.(MAX_KB_ATTACHMENTS);
      const created: Array<{ item: KbAttachment; file: File }> = [];
      accepted.forEach((file, index) => {
        const id = nextId();
        pendingFilesRef.current.set(id, file);
        const objectUrl = file.type.startsWith("image/") ? URL.createObjectURL(file) : undefined;
        if (objectUrl) urlsRef.current.push(objectUrl);
        // 目录选择时展示相对路径（目录/子目录/文件名），单文件保持原名
        const name = displayNames?.[index]?.trim() || file.name;
        created.push({
          file,
          item: { id, name, size: file.size, mime: file.type || "application/octet-stream", objectUrl, status: "parsing", warnings: [] },
        });
      });
      // 先提交纯数据更新，再在事件上下文里启动解析任务（副作用在渲染之外）。
      setItems([...current, ...created.map((c) => c.item)]);
      for (const { item, file } of created) void parse(item.id, file);
    },
    [onLimit, parse],
  );

  const remove = useCallback((id: string) => {
    setItems((list) => list.filter((item) => item.id !== id));
  }, []);

  const retry = useCallback(
    (item: KbAttachment) => {
      // 重试需要原始 File：输入框未刷新期间保留在 pendingFiles 中。
      const file = pendingFilesRef.current.get(item.id);
      if (file) void parse(item.id, file);
      else patch(item.id, { status: "failed", error: "原始文件已失效，请重新添加" });
    },
    [parse, patch],
  );

  // 条目移除时清理对应的原始 File 引用。
  useEffect(() => {
    const map = pendingFilesRef.current;
    for (const id of [...map.keys()]) {
      if (!items.some((item) => item.id === id)) map.delete(id);
    }
  }, [items]);

  const clearAll = useCallback(() => setItems([]), []);

  /** 发送门控：所有附件必须 ready（解析中 / 失败均阻止发送，对齐 ZCode attachmentsReady）。 */
  const allReady = items.every((item) => item.status === "ready");
  const blocked = items.length > 0 && !allReady;

  return { items, addFiles, remove, retry, clearAll, allReady, blocked };
}
