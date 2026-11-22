"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { getParseJobAction, startParseJobAction } from "@/actions/documents";
import type { ParseResult } from "@/lib/parse/common";
import type { ParseScopeId } from "@/lib/parse/scopes";

/** 上传入口展示用的解析进度。 */
export interface ParseProgressView {
  fileName: string;
  phase: string;
  detail?: string;
  done?: number;
  total?: number;
  startedAt: number;
}

const POLL_INTERVAL_MS = 600;
const MAX_WAIT_MS = 15 * 60_000;

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** 把进度拼成一行文案：阶段 · 详情 · N/M 页 · 已用时。 */
export function formatParseProgress(p: ParseProgressView, now: number): string {
  const parts = [p.phase];
  if (p.detail) parts.push(p.detail);
  if (p.done !== undefined && p.total) parts.push(`${p.done}/${p.total} 页`);
  parts.push(`${Math.max(0, Math.round((now - p.startedAt) / 1000))}s`);
  return parts.join(" · ");
}

/**
 * 文档解析（带进度）：启动服务端解析任务后轮询状态，期间通过 progress 暴露阶段文案。
 * 同一时刻只处理一个文件；组件卸载后停止轮询。
 */
export function useDocumentParse(scope: ParseScopeId) {
  const [progress, setProgress] = useState<ParseProgressView | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const alive = useRef(true);

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  // 解析期间每秒刷新一次「已用时」。依赖用布尔值而非 progress 对象：轮询每次都会换新对象，
  // 若以对象为依赖会不断重建计时器，导致 1 秒间隔永远到不了。
  const active = progress !== null;
  useEffect(() => {
    if (!active) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [active]);

  const parseFile = useCallback(
    async (file: File): Promise<ParseResult> => {
      const startedAt = Date.now();
      setNow(startedAt);
      setProgress({ fileName: file.name, phase: "上传文件", startedAt });
      try {
        const form = new FormData();
        form.append("file", file);
        const { jobId } = await startParseJobAction(form, scope);
        for (;;) {
          await sleep(POLL_INTERVAL_MS);
          if (!alive.current) throw new Error("页面已离开，解析已取消");
          const job = await getParseJobAction(jobId);
          if (!job) throw new Error("解析任务已失效，请重新上传");
          setNow(Date.now());
          setProgress({ fileName: file.name, phase: job.phase, detail: job.detail, done: job.done, total: job.total, startedAt });
          if (job.status === "done" && job.result) return job.result;
          if (job.status === "error") throw new Error(job.error || "解析失败");
          if (Date.now() - startedAt > MAX_WAIT_MS) throw new Error("解析等待超时，请重试或更换解析方式");
        }
      } finally {
        if (alive.current) setProgress(null);
      }
    },
    [scope],
  );

  return { progress, parsing: progress !== null, parseFile, progressText: progress ? formatParseProgress(progress, now) : "" };
}
