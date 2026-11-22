"use server";

import { parseDocument, type ParseResult } from "@/lib/parse";
import { createParseJob, failParseJob, finishParseJob, getParseJob, updateParseJob, type ParseJobState } from "@/lib/parse/jobs";
import { isParseScope, type ParseScopeId } from "@/lib/parse/scopes";

function fileFrom(formData: FormData): File {
  const file = formData.get("file");
  if (!(file instanceof File)) throw new Error("未收到上传文件");
  return file;
}

/**
 * 上传即解析（同步返回）：按「系统设置 → 文档解析」中选择的方式执行。
 * scope 标识触发入口（默认用例生成上传）；入口在设置中未启用时使用内置本地解析。
 */
export async function parseDocumentAction(formData: FormData, scope: ParseScopeId = "production-upload"): Promise<ParseResult> {
  const file = fileFrom(formData);
  if (!isParseScope(scope)) throw new Error("未知的解析入口");
  const bytes = new Uint8Array(await file.arrayBuffer());
  return parseDocument(file.name, bytes, scope);
}

/**
 * 启动解析任务并立即返回任务 id；解析在服务端后台继续，各引擎的阶段进度写入任务表，
 * 前端用 getParseJobAction 轮询展示（MinerU 云端解析可达数十秒，需要分阶段反馈）。
 */
export async function startParseJobAction(formData: FormData, scope: ParseScopeId = "production-upload"): Promise<{ jobId: string }> {
  const file = fileFrom(formData);
  if (!isParseScope(scope)) throw new Error("未知的解析入口");
  const bytes = new Uint8Array(await file.arrayBuffer());
  const job = createParseJob(file.name);
  // 不 await：响应先返回，解析在本进程内继续，进度通过任务表透出。
  void parseDocument(file.name, bytes, scope, (p) => updateParseJob(job.id, p))
    .then((result) => finishParseJob(job.id, result))
    .catch((err) => failParseJob(job.id, (err as Error).message || "解析失败"));
  return { jobId: job.id };
}

/** 轮询任务状态；完成时附带解析结果，失败时附带原因。任务不存在（已过期）返回 null。 */
export async function getParseJobAction(jobId: string): Promise<ParseJobState | null> {
  return getParseJob(jobId);
}
