// 测试点三段式格式化：把「前置条件：… 操作：… 预期结果：… [待确认：…]」长描述拆成
// 结构化片段（XMind 视图的子节点）、由子节点重组描述（编辑态回写），并派生短标题。
// 解析只依赖文本模式，旧快照 / 本地引擎 / 「→」串联格式都能降级处理，不要求 LLM 重新生成。

import type { TestPoint } from "./types";

/** 三段式片段：任一片段可缺省（旧数据 / 描述不规范时回退 unlabeled 整段展示）。 */
export interface PointSegments {
  precondition: string;
  steps: string;
  expected: string;
  /** 待确认内容（不含「待确认」字样与方括号）。 */
  pending: string;
  /** 描述里没有任何可识别标签时的整段原文。 */
  unlabeled: string;
}

/** 导图子节点使用的前缀（treeToPoints 按前缀识别片段，双击编辑时保留前缀）。 */
export const SEG_PREFIX = {
  precondition: "前置条件：",
  steps: "操作步骤：",
  expected: "预期结果：",
  pending: "⚠ 待确认：",
  unlabeled: "描述：",
} as const;

/** 匹配描述内嵌的 [待确认：…] / [待确认] 标注。 */
const PENDING_RE = /\[待确认[：:]?\s*([^\]]*)\]/;

// 交替顺序保证长标签优先匹配（「前置条件」先于「前置」，「预期结果」先于「预期」）
const LABEL_RE = /(前置条件|操作步骤|预期结果|前置|操作|步骤|预期)/;

/** 各标签写法归一到规范片段名。 */
function canonicalLabel(label: string): keyof Pick<PointSegments, "precondition" | "steps" | "expected"> | null {
  if (/^前置/.test(label)) return "precondition";
  if (/^(操作|步骤)/.test(label)) return "steps";
  if (/^预期/.test(label)) return "expected";
  return null;
}

const clean = (s: string) => s.replace(/\s*\n\s*/g, " ").trim().replace(/[。；;\s]+$/, "");

/** 解析测试点描述：先摘出 [待确认]，再按标签拆三段；无标签时尝试「→」串联，仍不行落 unlabeled。 */
export function parsePointDescription(raw: string): PointSegments {
  const text = (raw ?? "").replace(/\s*\n\s*/g, " ").trim();
  const seg: PointSegments = { precondition: "", steps: "", expected: "", pending: "", unlabeled: "" };
  const pendingMatch = text.match(PENDING_RE);
  if (pendingMatch) seg.pending = pendingMatch[1].trim();
  const body = clean(text.replace(PENDING_RE, ""));
  if (!body) return seg;

  // 逐标签扫描切分：如「前置条件：A。操作：B。预期结果：C」（容忍「。操作：」连写与重复标签）
  const labeled = scanLabeled(body);
  if (labeled) {
    seg.precondition = labeled.precondition;
    seg.steps = labeled.steps;
    seg.expected = labeled.expected;
    if (labeled.leading) seg.unlabeled = labeled.leading;
    return seg;
  }

  // 「→」串联格式：3 段 = 前置/操作/预期；2 段 = 操作/预期
  if (body.includes("→")) {
    const arrowParts = body.split("→").map(clean).filter(Boolean);
    if (arrowParts.length >= 3) {
      seg.precondition = arrowParts[0];
      seg.steps = arrowParts.slice(1, -1).join(" → ");
      seg.expected = arrowParts[arrowParts.length - 1];
      return seg;
    }
    if (arrowParts.length === 2) {
      seg.steps = arrowParts[0];
      seg.expected = arrowParts[1];
      return seg;
    }
  }
  seg.unlabeled = body;
  return seg;
}

/** 逐个扫描「标签：」出现位置，取标签后的内容直到下一个标签（跨标签嵌套安全，容忍「。操作：」这类连写）。 */
function scanLabeled(body: string):
  | { precondition: string; steps: string; expected: string; leading: string }
  | null {
  const re = new RegExp(`${LABEL_RE.source}[：:]`, "gu");
  const hits: Array<{ key: "precondition" | "steps" | "expected"; start: number; end: number }> = [];
  for (let m = re.exec(body); m; m = re.exec(body)) {
    const key = canonicalLabel(m[1]);
    if (key) hits.push({ key, start: m.index, end: m.index + m[0].length });
  }
  if (!hits.length) return null;
  const out = { precondition: "", steps: "", expected: "", leading: clean(body.slice(0, hits[0].start)) };
  hits.forEach((hit, i) => {
    const next = hits[i + 1];
    const value = clean(body.slice(hit.end, next ? next.start : undefined));
    if (value) out[hit.key] = out[hit.key] ? `${out[hit.key]}。${value}` : value;
  });
  return out;
}

/** 由片段重组描述（编辑态回写、保持技能约定的三段式标签与句末句号，尽量与原文逐字一致）。 */
export function buildPointDescription(seg: PointSegments): string {
  const parts: string[] = [];
  if (seg.precondition) parts.push(`前置条件：${seg.precondition}`);
  if (seg.steps) parts.push(`操作：${seg.steps}`);
  if (seg.expected) parts.push(`预期结果：${seg.expected}`);
  // 解析时 clean() 会剥掉句末句号，重组时补回（生成侧的描述以句号结尾）
  let desc = parts.length ? `${parts.join("。")}。` : "";
  if (!desc && seg.unlabeled) desc = seg.unlabeled;
  if (seg.pending) desc = `${desc}[待确认：${seg.pending}]`;
  return desc;
}

/** 导图子节点文本 → 片段；前缀不识别时返回 null（按自由文本处理）。 */
export function parseSegmentChild(text: string): { key: keyof PointSegments; value: string } | null {
  const flat = (text ?? "").replace(/\s*\n\s*/g, " ").trim();
  for (const [key, prefix] of Object.entries(SEG_PREFIX) as Array<[keyof PointSegments, string]>) {
    if (flat.startsWith(prefix)) return { key, value: flat.slice(prefix.length).trim() };
  }
  // 容忍用户手写变体（「前置：」「操作：」「预期：」「待确认：」）
  const m = /^(前置条件|操作步骤|预期结果|前置|操作|步骤|预期|待确认|描述)[：:](.*)$/u.exec(flat);
  if (m) {
    const label = m[1];
    const value = m[2].trim();
    if (/^前置/.test(label)) return { key: "precondition", value };
    if (/^(操作|步骤)/.test(label)) return { key: "steps", value };
    if (/^预期/.test(label)) return { key: "expected", value };
    if (label === "待确认") return { key: "pending", value };
    return { key: "unlabeled", value };
  }
  return null;
}

/** 短标题截断：优先在标点处断句，避免生硬的「…」截断。 */
function clipTitle(text: string): string {
  const t = text.trim();
  if (t.length <= 24) return t;
  const head = t.slice(0, 24);
  const lastPunct = Math.max(head.lastIndexOf("。"), head.lastIndexOf("；"), head.lastIndexOf("，"), head.lastIndexOf("、"));
  if (lastPunct >= 10) return head.slice(0, lastPunct);
  return `${head.slice(0, 22)}…`;
}

/** 测试点短标题：优先取显式 title；缺失时从描述派生（预期结果最接近「验证点」语义）。 */
export function pointTitle(p: Pick<TestPoint, "title" | "description">): string {
  const explicit = p.title?.trim();
  if (explicit) return clipTitle(explicit);
  const seg = parsePointDescription(p.description ?? "");
  const base = seg.expected || seg.unlabeled || seg.steps || seg.precondition;
  return clipTitle(base || "");
}

/** 导图子节点文案（含前缀），供 buildPointTree 组装。 */
export function segmentChildTexts(p: Pick<TestPoint, "description">): Array<{ key: keyof PointSegments; text: string }> {
  const seg = parsePointDescription(p.description ?? "");
  const out: Array<{ key: keyof PointSegments; text: string }> = [];
  if (seg.unlabeled) out.push({ key: "unlabeled", text: `${SEG_PREFIX.unlabeled}${seg.unlabeled}` });
  if (seg.precondition) out.push({ key: "precondition", text: `${SEG_PREFIX.precondition}${seg.precondition}` });
  if (seg.steps) out.push({ key: "steps", text: `${SEG_PREFIX.steps}${seg.steps}` });
  if (seg.expected) out.push({ key: "expected", text: `${SEG_PREFIX.expected}${seg.expected}` });
  if (seg.pending) out.push({ key: "pending", text: `${SEG_PREFIX.pending}${seg.pending}` });
  return out;
}
