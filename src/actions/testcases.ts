"use server";

import { revalidatePath } from "next/cache";
import { deleteTestCase, getTestCase, listTestCaseIds, listTestCases, nextTestCaseId, saveTestCase, type CaseFilter } from "@/lib/queries";
import { ingestConfirmedCase } from "@/lib/knowledge";
import { addActivity } from "@/lib/queries";
import { EXPORT_FIELDS, toCsv, toExcelXml } from "@/lib/export";
import type { TestCaseRow } from "@/lib/types";
import type { TestCase } from "@/lib/types";

export async function fetchTestCasesAction(filter: CaseFilter) {
  return listTestCases(filter);
}

/** 「导出范围：全部用例」：按当前筛选条件返回全部用例 ID（不受分页限制）。 */
export async function fetchAllTestCaseIdsAction(filter: CaseFilter) {
  return listTestCaseIds(filter);
}

export async function getTestCaseAction(id: string) {
  return getTestCase(id);
}

/** 「新增用例」：取该项目下一个可用 ID。 */
export async function nextTestCaseIdAction(projectId: string): Promise<string> {
  if (!projectId) throw new Error("请先选择项目");
  return nextTestCaseId(projectId);
}

export async function saveTestCaseAction(tc: TestCase, projectId: string) {
  saveTestCase(tc, projectId);
  addActivity(projectId, "编辑测试用例", `修改测试用例「${tc.name}」`);
  revalidatePath("/test-cases");
  revalidatePath("/");
}

export async function deleteTestCaseAction(id: string) {
  const tc = getTestCase(id);
  deleteTestCase(id);
  if (tc) addActivity(tc.project_id, "删除测试用例", `删除测试用例「${tc.name}」`);
  revalidatePath("/test-cases");
  revalidatePath("/");
}

export async function confirmTestCasesAction(ids: string[], projectId: string) {
  for (const id of ids) {
    const tc = getTestCase(id);
    if (!tc) continue;
    const next: TestCase = { ...tc, status: "confirmed", version: tc.version + 1 };
    saveTestCase(next, tc.project_id);
    await ingestConfirmedCase(next, tc.project_id);
  }
  addActivity(projectId, "确认测试用例", `批量确认 ${ids.length} 条用例并回流知识库`);
  revalidatePath("/test-cases");
  revalidatePath("/production");
}

export interface ExportResult {
  filename: string;
  mime: string;
  content: string;
}

export async function exportTestCasesAction(ids: string[], fields: string[], format: "csv" | "xls"): Promise<ExportResult> {
  // getTestCase 返回 TestCaseRow（含 display_id），导出 ID 与列表展示保持一致
  const cases: TestCaseRow[] = [];
  for (const id of ids) {
    const tc = getTestCase(id);
    if (tc) cases.push(tc);
  }
  const validFields = fields.filter((f) => EXPORT_FIELDS.some((e) => e.key === f));
  if (format === "csv") {
    return { filename: "test-cases.csv", mime: "text/csv;charset=utf-8", content: toCsv(cases, validFields) };
  }
  return { filename: "test-cases.xls", mime: "application/vnd.ms-excel", content: toExcelXml(cases, validFields) };
}
