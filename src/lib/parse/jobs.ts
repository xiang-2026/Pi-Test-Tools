// 文档解析任务表（进程内存）：上传入口先启动任务、再轮询状态，用于展示分阶段进度。
// 用 globalThis 持有 Map，避免 next dev 热更新重新实例化模块后丢失正在进行的任务。
// 任务完成后保留 TTL 供前端最后一次拉取结果，之后清理。

import { randomUUID } from "node:crypto";
import type { ParseProgress, ParseResult } from "./common";

export type ParseJobStatus = "running" | "done" | "error";

export interface ParseJobState extends ParseProgress {
  id: string;
  fileName: string;
  status: ParseJobStatus;
  startedAt: number;
  finishedAt?: number;
  result?: ParseResult;
  error?: string;
}

const TTL_MS = 10 * 60_000;

declare global {
  // eslint-disable-next-line no-var
  var __tcsParseJobs: Map<string, ParseJobState> | undefined;
}

function store(): Map<string, ParseJobState> {
  globalThis.__tcsParseJobs ??= new Map();
  return globalThis.__tcsParseJobs;
}

function purgeExpired(): void {
  const now = Date.now();
  for (const [id, job] of store()) {
    if (job.finishedAt && now - job.finishedAt > TTL_MS) store().delete(id);
    // 兜底：运行超过 30 分钟的任务视为失联
    else if (!job.finishedAt && now - job.startedAt > 30 * 60_000) store().delete(id);
  }
}

export function createParseJob(fileName: string): ParseJobState {
  purgeExpired();
  const job: ParseJobState = { id: randomUUID(), fileName, status: "running", phase: "准备解析", startedAt: Date.now() };
  store().set(job.id, job);
  return job;
}

export function updateParseJob(id: string, progress: ParseProgress): void {
  const job = store().get(id);
  if (!job || job.status !== "running") return;
  job.phase = progress.phase;
  job.detail = progress.detail;
  job.done = progress.done;
  job.total = progress.total;
}

export function finishParseJob(id: string, result: ParseResult): void {
  const job = store().get(id);
  if (!job) return;
  job.status = "done";
  job.result = result;
  job.phase = "解析完成";
  job.detail = undefined;
  job.finishedAt = Date.now();
}

export function failParseJob(id: string, error: string): void {
  const job = store().get(id);
  if (!job) return;
  job.status = "error";
  job.error = error;
  job.phase = "解析失败";
  job.finishedAt = Date.now();
}

export function getParseJob(id: string): ParseJobState | null {
  return store().get(id) ?? null;
}
