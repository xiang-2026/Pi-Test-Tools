// RAG 检索词构造：把「需求原文前 200 字」升级为高信号检索词。
//
// 依据：本项目的关键词通道按字符 bigram 余弦打分（knowledge.ts:keywordHits），
// 因此（1）不能拼入「测试用例/业务规则」这类通用填充词；（2）短需求直接保留原文比切词更准，
// 切词只在长文档需要压缩时使用；（3）长文档真正的缺陷是 slice(0,200) 只截到标题和套话，
// 应改用模块名/功能点名/小标题这些结构化信号。
// 参考 skills-V3.2 的 query_builder（模块名 + 接口 + 业务词 + 维度后缀 + 截断）。

const MAX_QUERY_LENGTH = 240;

/** 泛化词：出现在需求里但无法区分模块，进检索词只会稀释信号。 */
const GENERIC_TERMS = new Set([
  "功能", "需求", "系统", "页面", "用户", "操作", "支持", "实现", "测试", "用例",
  "验证", "场景", "模块", "业务", "流程", "数据", "信息", "内容", "结果", "问题",
  "相关", "对应", "进行", "需要", "可以", "应该", "以及", "并且", "如果", "然后",
  "同时", "例如", "包括", "通过", "点击", "进入", "展示", "显示", "返回", "提示",
  "本文", "文档", "说明", "概述", "背景", "目录", "附录", "版本", "修订",
]);

/** 指令型开头：这类首行是「让我写用例」的指令，不是模块名。 */
const INSTRUCTION_RE = /^(请|帮我|帮忙|编写|生成|设计|输出|梳理|整理|根据|基于|为|给)/;

/** 文档标题特征：是整份文档的名字，不是功能模块名。 */
const DOC_TITLE_RE = /需求规格|需求文档|产品需求|需求说明|说明书|PRD|技术方案|测试计划|设计文档|竞品分析/i;

/** 维度提示词：仅在原文命中线索时追加，避免给所有查询加同一批通用词。 */
const DIMENSION_HINTS: Array<[RegExp, string[]]> = [
  [/边界|上限|下限|范围|限制|最多|至少|不超过|不能超过|阈值/, ["边界"]],
  [/权限|角色|越权|可见范围|未登录|登录态/, ["权限"]],
  [/状态|流转|审批|待支付|已支付|已取消/, ["状态"]],
  [/超时|失败|异常|错误|重试|降级/, ["异常"]],
  [/金额|价格|支付|退款|余额|订单/, ["金额", "订单"]],
  [/并发|幂等|重复提交|库存/, ["并发", "库存"]],
  [/验证码|短信|登录|注册/, ["登录", "验证码"]],
];

export interface RagQueryInput {
  /** 需求原文（用户输入或项目 PRD）。 */
  requirementText: string;
  /** 已拆解的功能点：其模块名与名称是高信号词。 */
  features?: Array<{ module?: string; name?: string; description?: string; business_rules?: string[] }>;
  /** 已知模块名（如有则优先使用）。 */
  moduleName?: string;
  maxLength?: number;
}

export interface RagQueryResult {
  query: string;
  moduleName?: string;
  apiPaths: string[];
  keywords: string[];
  /** 命中的维度提示词。 */
  hints: string[];
  /** 生成策略，便于观测检索词是怎么来的。 */
  strategy: "features" | "module" | "text" | "compressed";
}

function normalizeText(text: string): string {
  return text
    .replace(/```[\s\S]*?```/g, " ") // 代码块不参与检索
    .replace(/\|?[-\s|:]{4,}\|?/g, " ") // 表格分隔线
    // 阶段产出的元信息标注（[待确认：…]、【待补充】）不是业务内容，进查询只会稀释 bigram 相似度
    .replace(/[【\[]\s*(待确认|待补充|待澄清|TODO)[^】\]]*[】\]]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/** 从需求文本中提取模块名：显式标签 → 首个标题 → 首行（排除指令型与套话）。 */
function extractModuleName(text: string): string | undefined {
  const labeled = text.match(/(?:模块|功能模块|所属模块)\s*[:：]\s*([^\n，,。；;]{2,24})/);
  if (labeled) return cleanCandidate(labeled[1]);
  const heading = text.match(/^#{1,3}\s+(.{2,40})$/m);
  const fromHeading = heading ? cleanCandidate(heading[1]) : undefined;
  if (fromHeading) return fromHeading;
  const firstLine = text.split("\n").map((l) => l.trim()).find(Boolean);
  if (!firstLine || firstLine.length > 24) return undefined;
  return cleanCandidate(firstLine);
}

function cleanCandidate(value: string): string | undefined {
  const cleaned = value.replace(/[#*`>【】\[\]()（）]/g, "").trim();
  if (cleaned.length < 2 || cleaned.length > 24) return undefined;
  if (INSTRUCTION_RE.test(cleaned)) return undefined;
  if (DOC_TITLE_RE.test(cleaned)) return undefined;
  if (GENERIC_TERMS.has(cleaned)) return undefined;
  return cleaned;
}

/** 提取接口路径（/api/xxx 形态），最多 3 条。 */
function extractApiPaths(text: string): string[] {
  const matches = text.match(/\/[A-Za-z0-9_{}.\-/]{3,60}/g) ?? [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of matches) {
    const path = raw.replace(/[.,;:]+$/, "");
    if (seen.has(path)) continue;
    if (path.split("/").filter(Boolean).length < 2 && !/api/i.test(path)) continue;
    seen.add(path);
    out.push(path);
    if (out.length >= 3) break;
  }
  return out;
}

/**
 * 从长文本提取中文业务关键词（仅用于压缩长文档）。
 * 只保留出现 ≥2 次的 2~4 字片段，避免「户提交订」这类一次性半词；
 * 被更长候选覆盖的片段降权，防止切词噪声占配额。
 */
function extractKeywords(text: string, limit = 6): string[] {
  const source = text.replace(/[A-Za-z0-9_]+/g, " ");
  const counts = new Map<string, number>();
  for (const run of source.match(/[\u4e00-\u9fa5]{2,}/g) ?? []) {
    for (const size of [4, 3, 2]) {
      for (let i = 0; i + size <= run.length; i++) {
        const word = run.slice(i, i + size);
        if (GENERIC_TERMS.has(word)) continue;
        counts.set(word, (counts.get(word) ?? 0) + 1);
      }
    }
  }
  const scored = [...counts.entries()]
    .filter(([, count]) => count >= 2)
    .map(([word, count]) => {
      const coveredByLonger = [...counts.entries()].some(
        ([other, otherCount]) => other.length > word.length && other.includes(word) && otherCount >= count,
      );
      return { word, score: (coveredByLonger ? count * 0.2 : count) * (1 + word.length * 0.35) };
    })
    .sort((a, b) => b.score - a.score || b.word.length - a.word.length);
  const picked: string[] = [];
  for (const { word } of scored) {
    if (picked.some((p) => p.includes(word))) continue;
    picked.push(word);
    if (picked.length >= limit) break;
  }
  return picked;
}

function extractHints(text: string): string[] {
  const hints: string[] = [];
  for (const [re, words] of DIMENSION_HINTS) {
    if (!re.test(text)) continue;
    for (const word of words) if (!hints.includes(word)) hints.push(word);
  }
  return hints.slice(0, 4);
}

/** 长文档压缩：取标题行 + 前若干条小标题/要点，跳过纯套话行。 */
function compressLongText(text: string, maxLength: number): string {
  const lines = text
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean)
    .filter((l) => !/^(目录|前言|背景|修订记录|文档信息|版本说明)/.test(l.replace(/^#+\s*/, "")));
  const picked: string[] = [];
  let length = 0;
  for (const line of lines) {
    const isHeading = /^#{1,4}\s/.test(line);
    const cleaned = line.replace(/^#{1,4}\s*/, "").trim();
    if (cleaned.length < 4) continue;
    // 优先收集标题行，其次收集首个正文段落，保证检索词既有主题又有业务描述
    if (!isHeading && picked.filter((p) => !/^#/.test(p)).length >= 2) continue;
    if (length + cleaned.length > maxLength) break;
    picked.push(isHeading ? `# ${cleaned}` : cleaned);
    length += cleaned.length + 1;
    if (picked.length >= 12) break;
  }
  return picked.join(" ").replace(/#\s/g, "").slice(0, maxLength);
}

/** 构造用于混合检索的高信号查询串。 */
export function buildRagQuery(input: RagQueryInput): RagQueryResult {
  const maxLength = input.maxLength ?? MAX_QUERY_LENGTH;
  const rawText = (input.requirementText ?? "").trim();
  const text = normalizeText(rawText);
  const hints = extractHints(text);
  const apiPaths = extractApiPaths(text);
  const moduleName = input.moduleName?.trim() || extractModuleName(rawText);
  const featureNames = [...new Set((input.features ?? []).map((f) => f.name).filter((n): n is string => Boolean(n)))].slice(0, 4);
  const featureModules = [...new Set((input.features ?? []).map((f) => f.module).filter((n): n is string => Boolean(n)))].slice(0, 2);

  // 组装：先放入高优先级的结构化词，再把文本片段里已覆盖的长词剔除，避免同一词占两份预算。
  const join = (parts: Array<string | undefined>, keywords: string[] = []): string => {
    const ordered = [...new Set([...parts, ...keywords].filter(Boolean).map((p) => String(p).trim()).filter(Boolean))];
    const kept: string[] = [];
    for (const part of ordered) {
      // 已被前面更长的片段完整包含（且不是同一串）就跳过
      if (kept.some((k) => k !== part && k.includes(part) && part.length <= 40)) continue;
      kept.push(part);
    }
    return kept.join(" ").slice(0, maxLength);
  };

  // 1) 已拆解出功能点：模块 + 功能点名是最贴主题的信号，不再拼需求全文；
  //    但用户短指令里的关注点（如「退款」）要保留，否则会丢掉本轮实际焦点。
  if (featureModules.length || featureNames.length) {
    const userFocus = text.length <= 60 ? text : "";
    const query = join([...featureModules, moduleName, ...featureNames, ...apiPaths, userFocus, ...hints]);
    if (query) return { query, moduleName, apiPaths, keywords: [], hints, strategy: "features" };
  }

  // 2) 短需求：原文本身就是最好的查询（bigram 相似度直接生效），只附加维度提示词。
  if (text.length <= maxLength - 40) {
    const query = join([moduleName, text, ...apiPaths, ...hints]);
    if (query) return { query, moduleName, apiPaths, keywords: [], hints, strategy: moduleName ? "module" : "text" };
  }

  // 3) 长文档：压缩为主题标题 + 业务关键词，避免只截到开头的套话。
  const compressed = compressLongText(rawText, Math.floor(maxLength * 0.7));
  const keywords = extractKeywords(text);
  const query = join([moduleName, compressed, ...apiPaths, ...hints], keywords);
  return { query, moduleName, apiPaths, keywords, hints, strategy: "compressed" };
}

/** 功能点级检索词：模块 + 功能点 + 首条业务规则 + 描述摘要（与逐功能点检索共用）。 */
export function buildFeatureQuery(feature: {
  module?: string;
  name?: string;
  description?: string;
  business_rules?: string[];
}): string {
  const head = [feature.module, feature.name, feature.business_rules?.[0], feature.description?.slice(0, 80)]
    .filter(Boolean)
    .join(" ");
  return normalizeText(head).slice(0, MAX_QUERY_LENGTH);
}
