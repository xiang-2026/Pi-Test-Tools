import type { TestCase } from "./types";

export interface ExportField {
  key: string;
  label: string;
  /** 入参可能是 TestCase（生成阶段）或 TestCaseRow（列表，带 display_id）。 */
  get: (tc: TestCase & { display_id?: string }) => string;
}

// 用例导出可选字段（对应“用例导出详情弹窗”中的字段勾选）
export const EXPORT_FIELDS: ExportField[] = [
  { key: "id", label: "用例ID", get: (t) => t.display_id ?? t.id },
  { key: "name", label: "用例描述", get: (t) => t.name },
  { key: "module", label: "模块", get: (t) => t.module },
  { key: "priority", label: "用例级别", get: (t) => t.priority },
  {
    key: "preconditions",
    label: "前置条件",
    get: (t) => t.preconditions.map((p, i) => `${i + 1}.${p}`).join("\n"),
  },
  {
    key: "steps",
    label: "操作步骤",
    get: (t) => t.steps.map((s) => `${s.step}.${s.action}`).join("\n"),
  },
  {
    key: "expected",
    label: "预期结果",
    get: (t) => t.steps.map((s) => `${s.step}.${s.expected}`).join("\n"),
  },
  {
    key: "test_data",
    label: "测试数据",
    get: (t) => Object.entries(t.test_data).map(([k, v]) => `${k}:${String(v)}`).join("; "),
  },
  { key: "postconditions", label: "后置条件", get: (t) => t.postconditions.join("; ") },
  { key: "linked", label: "关联测试点", get: (t) => t.linked_test_point_ids.join(", ") },
  { key: "status", label: "状态", get: (t) => STATUS_LABEL[t.status] ?? t.status },
  { key: "version", label: "版本", get: (t) => `v${t.version}` },
];

export const STATUS_LABEL: Record<string, string> = {
  draft: "草稿",
  reviewing: "评审中",
  confirmed: "已确认",
  published: "已发布",
};

// 导出列宽（Excel 字符宽度单位），未指定的字段给默认值；导出时换算为磅。
const FIELD_WIDTH_CHARS: Record<string, number> = {
  id: 15,
  name: 45,
  module: 14,
  priority: 12,
  preconditions: 28,
  steps: 28,
  expected: 28,
  test_data: 20,
  postconditions: 20,
  linked: 16,
  status: 10,
  version: 8,
};

/** Excel 字符宽度 → 磅（默认字体约 7px/字符 + 5px 边距，px * 0.75 = pt）。 */
function colWidthPt(chars: number): number {
  return Math.round((chars * 7 + 5) * 0.75 * 10) / 10;
}

function csvCell(value: string): string {
  // 保留单元格内换行（与页面多步展示一致）；含引号/换行时按 CSV 规范加引号包裹
  const v = value.replace(/\r\n?/g, "\n");
  if (/[",\n]/.test(v)) return `"${v.replace(/"/g, '""')}"`;
  return v;
}

export function toCsv(cases: TestCase[], fields: string[]): string {
  const cols = EXPORT_FIELDS.filter((f) => fields.includes(f.key));
  const header = cols.map((c) => csvCell(c.label)).join(",");
  const body = cases.map((tc) => cols.map((c) => csvCell(c.get(tc))).join(","));
  return "\uFEFF" + [header, ...body].join("\r\n");
}

function xmlEscape(s: string): string {
  return s
    .replace(/\r\n?/g, "\n")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    // 换行用字符引用编码：XML 解析器会把元素内字面换行规范化为空格（WPS/Excel 均如此），
    // &#10; 不会被规范化，配合 WrapText 样式即可实现单元格内换行。
    .replace(/\n/g, "&#10;");
}

// 生成 Excel 可直接打开的 SpreadsheetML 2003 (.xls)，避免引入重型依赖。
// 表头行浅绿色底 + 加粗；内容单元格开启自动换行，保持与 Web 页面一致的多步展示。
export function toExcelXml(cases: TestCase[], fields: string[]): string {
  const cols = EXPORT_FIELDS.filter((f) => fields.includes(f.key));
  const cell = (value: string, style: string, type: "String" | "Number" = "String") =>
    `<Cell ss:StyleID="${style}"><Data ss:Type="${type}">${xmlEscape(value)}</Data></Cell>`;
  const header = `<Row>${cols.map((c) => cell(c.label, "hdr")).join("")}</Row>`;
  const rows = cases
    .map((tc) => `<Row>${cols.map((c) => cell(c.get(tc), "cell")).join("")}</Row>`)
    .join("");
  const colDefs = cols
    .map((c) => `<Column ss:AutoFitWidth="0" ss:Width="${colWidthPt(FIELD_WIDTH_CHARS[c.key] ?? 18)}"/>`)
    .join("");
  return `<?xml version="1.0"?>
<?mso-application progid="Excel.Sheet"?>
<Workbook xmlns="urn:schemas-microsoft-com:office:spreadsheet"
 xmlns:ss="urn:schemas-microsoft-com:office:spreadsheet">
 <Styles>
  <Style ss:ID="hdr">
   <Font ss:Bold="1"/>
   <Interior ss:Color="#E2EFDA" ss:Pattern="Solid"/>
   <Alignment ss:Vertical="Center"/>
  </Style>
  <Style ss:ID="cell">
   <Alignment ss:Vertical="Top" ss:WrapText="1"/>
  </Style>
 </Styles>
 <Worksheet ss:Name="测试用例">
  <Table>
   ${colDefs}${header}${rows}
  </Table>
 </Worksheet>
</Workbook>`;
}
