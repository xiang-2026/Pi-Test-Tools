// 文档解析的方式与应用范围定义（纯常量，客户端与服务端共用；不含 fs / db 依赖）。

/** 解析方式：MarkItDown（默认）/ MinerU 精准解析 / 内置本地解析。 */
export type ParseMethod = "markitdown" | "mineru" | "local";

export const DEFAULT_PARSE_METHOD: ParseMethod = "markitdown";

export interface ParseMethodMeta {
  id: ParseMethod;
  label: string;
  desc: string;
  url?: string;
}

export const PARSE_METHODS: ParseMethodMeta[] = [
  {
    id: "markitdown",
    label: "MarkItDown",
    desc: "微软开源（MIT），本机 Python 运行；支持 PDF / Word / PPT / Excel / HTML / 图片元数据，保留标题、列表、表格与文档内嵌图片",
    url: "https://github.com/microsoft/markitdown",
  },
  {
    id: "mineru",
    label: "MinerU 精准解析",
    desc: "OpenDataLab 云端 API；配置 Token 走精准解析（版面与表格还原、扫描件 OCR、公式识别、保留图片），无 Token 自动走 Agent 轻量解析（≤10MB、≤20 页、仅 Markdown）。MinerU 未使用或解析失败时自动回退 MarkItDown（带失败重试），仍失败则进入人工校正",
    url: "https://mineru.net/apiManage/docs",
  },
  {
    id: "local",
    label: "内置本地解析",
    desc: "pdfjs 文本层 + mammoth，无外部依赖；仅用于「应用范围」中未启用的入口（不参与失败兜底），不保留表格与图片",
  },
];

export function isParseMethod(value: unknown): value is ParseMethod {
  return PARSE_METHODS.some((m) => m.id === value);
}

export const MARKITDOWN_INSTALL_HINT = "pip install 'markitdown[all]'（需 Python ≥ 3.10），或安装 uv 后自动通过 uvx 运行";

/** 需要文档解析的入口（应用范围）。未勾选的入口使用内置本地解析。 */
export type ParseScopeId = "production-upload" | "project-doc" | "kb-import";

export interface ParseScopeMeta {
  id: ParseScopeId;
  label: string;
  desc: string;
}

export const PARSE_SCOPES: ParseScopeMeta[] = [
  {
    id: "production-upload",
    label: "用例生成 · 上传需求附件",
    desc: "新建任务时上传的需求文档，解析结果随首条消息进入需求解析阶段",
  },
  {
    id: "project-doc",
    label: "项目管理 · 需求文档（PRD）导入",
    desc: "新建 / 编辑项目时上传 PRD，解析为 Markdown 存为项目需求文档",
  },
  {
    id: "kb-import",
    label: "知识库 · 内容导入",
    desc: "知识库抽屉上传文件，解析为 Markdown 后按段落分块入库供检索",
  },
];

export const ALL_PARSE_SCOPES: ParseScopeId[] = PARSE_SCOPES.map((s) => s.id);

export function isParseScope(value: unknown): value is ParseScopeId {
  return PARSE_SCOPES.some((s) => s.id === value);
}

/** 上传入口共用的文件类型与大小限制（与 next.config 的 serverActions.bodySizeLimit 对齐）。 */
export const UPLOAD_MAX_BYTES = 16 * 1024 * 1024;
export const UPLOAD_ACCEPT =
  ".pdf,.doc,.docx,.ppt,.pptx,.xls,.xlsx,.png,.jpg,.jpeg,.webp,.md,.markdown,.txt,.csv,.json,.html,.htm,.yaml,.yml";
