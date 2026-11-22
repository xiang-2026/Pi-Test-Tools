import type { WorkflowStage } from "./types";

// 流式增量渲染：LLM / Pi 通道的原始输出是严格 JSON（可能带代码围栏），直接展示对用户不可读。
// 这里对「已流式到达」的部分 JSON 做增量解析——按括号配平提取已完成的数组项，逐项渲染为
// 可读文稿；尾部尚未完成的项提取 id / 名称先行占位。本地引擎的模拟流是成品 Markdown，原样透传。

const FENCE_RE = /^\s*```(?:json)?\s*/;

/** 各阶段流式内容中承载主体数据的数组键（按命中顺序取第一个）。知识库检索为多段结构，单独处理。 */
const STREAM_ARRAY_KEYS: Partial<Record<WorkflowStage, string[]>> = {
  "prd-analysis": ["requirements"],
  "prd-disassemble": ["features", "enhanced_requirements"],
  "generate-testpoint": ["test_points"],
  "generate-testcase": ["test_cases"],
  "testcase-review": ["review_results"],
};

interface ArrayScan {
  /** 已闭合（可独立 JSON.parse）的项原文：对象项或字符串项。 */
  items: string[];
  /** 最后一项未闭合部分的原文（可为空）。 */
  tail: string;
}

/**
 * 在可能不完整的 JSON 文本中定位 key 对应的数组，以字符串感知的括号配平
 * 提取其中已完成的顶层项（支持对象数组与字符串数组）。key 尚未出现时返回 null。
 */
function scanKey(raw: string, key: string): ArrayScan | null {
  const keyIdx = raw.indexOf(`"${key}"`);
  if (keyIdx < 0) return null;
  const start = raw.indexOf("[", keyIdx + key.length);
  if (start < 0) return { items: [], tail: "" };
  let depth = 0;
  let inStr = false;
  let esc = false;
  let itemStart = -1;
  const items: string[] = [];
  for (let i = start + 1; i < raw.length; i++) {
    const ch = raw[i];
    if (inStr) {
      if (esc) esc = false;
      else if (ch === "\\") esc = true;
      else if (ch === '"') {
        inStr = false;
        if (depth === 0 && itemStart >= 0) {
          items.push(raw.slice(itemStart, i + 1));
          itemStart = -1;
        }
      }
      continue;
    }
    if (ch === '"') {
      inStr = true;
      if (depth === 0 && itemStart < 0) itemStart = i;
    } else if (ch === "{" || ch === "[") {
      if (depth === 0) itemStart = i;
      depth++;
    } else if (ch === "}" || ch === "]") {
      if (depth === 0) break;
      depth--;
      if (depth === 0 && itemStart >= 0) {
        items.push(raw.slice(itemStart, i + 1));
        itemStart = -1;
      }
    }
  }
  return { items, tail: itemStart >= 0 ? raw.slice(itemStart) : "" };
}

/** 按 keys 顺序取第一个已出现的数组；全部未出现时返回 null（调用方据此判断是否为非 JSON 文本）。 */
function scanArray(raw: string, keys: string[]): ArrayScan | null {
  for (const key of keys) {
    const scan = scanKey(raw, key);
    if (scan) return scan;
  }
  return null;
}

function parseItem(item: string): unknown {
  try {
    return JSON.parse(item) as unknown;
  } catch {
    return undefined;
  }
}

/** 把可能是字符串 / 对象的列表项转成可读文本（模型偶尔把字符串数组项返回成对象）。 */
export function itemText(v: unknown): string {
  if (typeof v === "string" || typeof v === "number") return String(v);
  if (v && typeof v === "object" && !Array.isArray(v)) {
    return Object.values(v as Record<string, unknown>)
      .filter((x): x is string | number => typeof x === "string" || typeof x === "number")
      .map(String)
      .filter(Boolean)
      .join("：");
  }
  return v == null ? "" : JSON.stringify(v);
}

const s = (v: unknown): string => (typeof v === "string" || typeof v === "number" ? String(v) : "");
const list = (v: unknown): string[] =>
  Array.isArray(v) ? v.map((x) => s(x)).filter(Boolean) : [];

/** 各阶段单条数据的可读渲染（与阶段完成后的文稿风格一致，但更紧凑）。 */
const STREAM_RENDERERS: Partial<Record<WorkflowStage, (o: Record<string, unknown>) => string>> = {
  "prd-analysis": (o) => {
    const head = [s(o.id), [s(o.module), s(o.feature)].filter(Boolean).join(" / ")].filter(Boolean).join(" · ");
    return [head, s(o.description), o.priority ? `优先级：${s(o.priority)}` : ""].filter(Boolean).join("\n");
  },
  "prd-disassemble": (o) => {
    const head = [s(o.id), [s(o.module), s(o.name)].filter(Boolean).join(" / ")].filter(Boolean).join(" · ");
    const rules = list(o.business_rules);
    const exceptions = list(o.exceptions);
    return [
      head,
      s(o.description),
      rules.length ? `业务规则：${rules.join("；")}` : "",
      exceptions.length ? `异常场景：${exceptions.join("；")}` : "",
    ]
      .filter(Boolean)
      .join("\n");
  },
  "generate-testpoint": (o) => {
    const head = [s(o.id), s(o.feature_point)].filter(Boolean).join(" · ") + (o.priority ? ` [${s(o.priority)}]` : "");
    const meta = [s(o.module), s(o.dimension), s(o.method)].filter(Boolean).join(" · ");
    return [head, meta, s(o.description)].filter(Boolean).join("\n");
  },
  "generate-testcase": (o) => {
    const head = [s(o.id), s(o.name)].filter(Boolean).join(" · ") + (o.priority ? ` [${s(o.priority)}]` : "");
    const pre = list(o.preconditions);
    const lines = [head, pre.length ? `前置条件：${pre.join("；")}` : ""];
    for (const st of Array.isArray(o.steps) ? (o.steps as Array<Record<string, unknown>>) : []) {
      const action = s(st.action);
      const expected = s(st.expected);
      if (!action && !expected) continue;
      lines.push(`${st.step ? `${s(st.step)}. ` : ""}${action}${expected ? ` → ${expected}` : ""}`);
    }
    return lines.filter(Boolean).join("\n");
  },
  "testcase-review": (o) => {
    const head = [s(o.case_id), s(o.case_name)].filter(Boolean).join(" · ");
    const lines = [head];
    for (const iss of Array.isArray(o.issues) ? (o.issues as Array<Record<string, unknown>>) : []) {
      const severity = s(iss.severity);
      const description = s(iss.description);
      const suggestion = s(iss.suggestion);
      if (!description && !suggestion) continue;
      lines.push(`【${severity || "issue"}】${description}${suggestion ? ` → 建议：${suggestion}` : ""}`);
    }
    return lines.filter(Boolean).join("\n");
  },
};

/** 从未闭合的尾部项中提取已出现的 id / 名称，作为「生成中」占位行。 */
function renderPartialHint(tail: string): string {
  const pick = (keys: string[]) => {
    for (const k of keys) {
      const m = new RegExp(`"${k}"\\s*:\\s*"([^"]+)"`).exec(tail);
      if (m) return m[1];
    }
    return "";
  };
  const id = pick(["id", "case_id", "source"]);
  const name = pick(["name", "case_name", "feature_point"]);
  const head = [id, name].filter(Boolean).join(" · ");
  return head ? `${head}（生成中…）` : "";
}

/** 字符串数组段（风险提示 / 业务依赖）：已完成项渲染为列表，尾部未闭合项给出生成中提示。 */
function renderStringSection(title: string, scan: ArrayScan): string {
  const lines = [`**${title}**`];
  for (const item of scan.items) {
    const text = itemText(parseItem(item));
    if (text) lines.push(`- ${text}`);
  }
  if (scan.tail) lines.push("- （生成中…）");
  return lines.join("\n");
}

/**
 * 知识库检索阶段的流式预览：输出为多段结构（增强需求 / 检索到的知识 / 业务依赖 / 风险提示），
 * 各段独立增量解析，按最终文稿的段落顺序渲染；任何目标键都未出现时返回 null。
 */
function renderEnhancePreview(body: string): string | null {
  const enhanced = scanKey(body, "enhanced_requirements");
  const knowledge = scanKey(body, "retrieved_knowledge");
  const deps = scanKey(body, "business_dependencies");
  const risks = scanKey(body, "risk_hints");
  if (!enhanced && !knowledge && !deps && !risks) return null;

  const blocks: string[] = [];
  // 增强需求不进最终文稿，流式时只给进度反馈，避免模型先输出这一段时卡片长时间空白。
  if (enhanced && (enhanced.items.length || enhanced.tail)) {
    blocks.push(`增强需求：已处理 ${enhanced.items.length} 条${enhanced.tail ? "（生成中…）" : ""}`);
  }
  if (knowledge) {
    const lines = ["**检索到的知识**"];
    for (const item of knowledge.items) {
      const o = parseItem(item);
      if (!o || typeof o !== "object") continue;
      const k = o as Record<string, unknown>;
      const text = [s(k.source) ? `【${s(k.source)}】` : "", s(k.relevance) ? `相关度 ${s(k.relevance)}：` : "", s(k.content)]
        .join("")
        .trim();
      if (text) lines.push(`- ${text}`);
    }
    const partial = renderPartialHint(knowledge.tail);
    if (partial) lines.push(`- ${partial}`);
    else if (knowledge.tail || !knowledge.items.length) lines.push("- （生成中…）");
    blocks.push(lines.join("\n"));
  }
  if (risks) blocks.push(renderStringSection("风险提示", risks));
  if (deps) blocks.push(renderStringSection("业务依赖", deps));
  return blocks.join("\n\n");
}

/**
 * 用例阶段的增量修订流式预览：revision 变更集（updated/new/deprecated）逐段增量渲染；
 * 输出中未出现 "revision" 键时返回 null，走通用 test_cases 渲染路径。
 */
function renderTestCaseRevisionPreview(body: string): string | null {
  if (!body.includes('"revision"')) return null;
  const caseRenderer = STREAM_RENDERERS["generate-testcase"];
  const blocks: string[] = [];
  for (const [key, label] of [
    ["updated_cases", "更新"],
    ["new_cases", "新增"],
  ] as const) {
    const scan = scanKey(body, key);
    if (!scan || (!scan.items.length && !scan.tail)) continue;
    const lines = [`**${label}（已 ${scan.items.length} 条${scan.tail ? "，生成中…" : ""}）**`];
    for (const item of scan.items) {
      const o = parseItem(item);
      if (!o || typeof o !== "object" || !caseRenderer) continue;
      const text = caseRenderer(o as Record<string, unknown>);
      if (text) lines.push(text);
    }
    const partial = renderPartialHint(scan.tail);
    if (partial) lines.push(partial);
    blocks.push(lines.join("\n"));
  }
  const deprecated = scanKey(body, "deprecated_case_ids");
  if (deprecated?.items.length) {
    const ids = deprecated.items.map((i) => itemText(parseItem(i))).filter(Boolean);
    if (ids.length) blocks.push(`**废弃**：${ids.join("、")}`);
  }
  if (!blocks.length) return "增量修订生成中…";
  return blocks.join("\n\n");
}

/**
 * 把流式增量文本转换为卡片内可读展示：
 * - 本地引擎等模拟流本身是成品 Markdown：原样返回；
 * - JSON 流：增量解析已完成的项按阶段渲染，尾部项显示占位；目标数组尚未出现时返回空串（卡片继续显示加载态）。
 */
export function renderStreamPreview(stage: WorkflowStage, raw: string): string {
  if (!raw) return "";
  const body = raw.replace(FENCE_RE, "");
  if (stage === "prd-to-rag-enhance") {
    const preview = renderEnhancePreview(body);
    if (preview !== null) return preview;
  } else {
    if (stage === "generate-testcase") {
      const revision = renderTestCaseRevisionPreview(body);
      if (revision !== null) return revision;
    }
    const keys = STREAM_ARRAY_KEYS[stage];
    const scan = keys ? scanArray(body, keys) : null;
    if (scan) {
      const render = STREAM_RENDERERS[stage];
      const blocks: string[] = [];
      for (const item of scan.items) {
        if (!render) break;
        const obj = parseItem(item);
        if (!obj || typeof obj !== "object") continue;
        const text = render(obj as Record<string, unknown>);
        if (text) blocks.push(text);
      }
      if (render) {
        const partial = renderPartialHint(scan.tail);
        if (partial) blocks.push(partial);
      }
      return blocks.join("\n\n");
    }
  }
  const trimmed = body.trimStart();
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) return "";
  return raw;
}
