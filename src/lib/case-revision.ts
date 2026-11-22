// 用例集增量修订：召回（修改请求 → 相关旧例子集）与合并（模型变更集 → 新全量 + 修订日志）。
// 设计参考 AICodeRAG-Engine 的条目级增量合并协议（ID 主键比对、严禁整集覆盖、废弃不物理删除、
// 冲突交人工）与 skills-V3.2 的有界生成（独立增量输出、R- 临时编号），替代旧的
// 「迭代 = 旧例全量回喂 + 全量重写」模式——输入与输出都有界，存量 ID 天然稳固。

import type { ClarificationItem, TestCase, TestCaseCoverage, TestPoint } from "./types";

/** 与修改请求相关的旧例召回上限：超出按相关度截断，保证增量输入有界。 */
export const RELATED_CASES_LIMIT = 30;

/** 增量修订上下文（stage-runner 组装；relatedCases/caseIndex 进 prompt，allCases 仅供合并）。 */
export interface CaseRevisionContext {
  /** 用户的修改请求原文。 */
  request: string;
  /** 相关旧例子集（updated / deprecated 只允许点名其中的 ID）。 */
  relatedCases: TestCase[];
  /** 全量存量用例索引（ID + 名称），供模型避免重复造点、了解全集规模。 */
  caseIndex: Array<{ id: string; name: string }>;
  /** 全量旧例：不进 prompt，编排层合并时使用。 */
  allCases: TestCase[];
}

/** 模型增量修订输出（generate-testcase 输出 Schema 中的 revision 对象）。 */
export interface CaseRevisionOutput {
  updated_cases?: TestCase[];
  new_cases?: TestCase[];
  deprecated_case_ids?: string[];
  conflicts?: Array<{ case_id?: string; issue?: string; question?: string }>;
}

/** 随快照持久化的修订日志（可追溯：改了什么、废弃了什么、冲突转了哪些待澄清、有无越界改动）。 */
export interface CaseRevisionLog {
  at: string;
  request: string;
  updated: string[];
  added: string[];
  deprecated: Array<{ id: string; name: string }>;
  conflicts: Array<{ case_id: string; question: string }>;
  /** 本轮召回的相关旧例 ID（核对模型改动的边界）。 */
  related_ids: string[];
  /** 模型点名了召回子集之外的 ID：按协议忽略并留痕。 */
  ignored_out_of_scope: string[];
}

/** 召回分词时丢弃的泛化词：命中也不产生区分度。 */
const STOP_TOKENS = new Set([
  "修改", "调整", "改成", "改为", "变更", "更新", "统一", "所有", "全部", "以及", "并且", "或者",
  "如果", "然后", "同时", "需要", "应该", "必须", "不要", "不能", "可以", "进行", "一下", "这个",
  "那个", "用例", "测试", "要求", "之后", "之前", "现在", "如下", "补充", "说明",
]);

/** 把修改请求切成可匹配的词条（中文连续段 + 字母数字段）。 */
function tokenizeRequest(request: string): string[] {
  const tokens = request.match(/[\u4e00-\u9fa5]+|[A-Za-z]{2,}|\d+/g) ?? [];
  return tokens
    .map((t) => t.trim())
    .filter((t) => t.length >= 2 && !STOP_TOKENS.has(t));
}

/**
 * 召回与修改请求相关的旧例：请求词条 × 用例文本（名称/模块/步骤）+ 关联测试点（标题/描述/功能点）双路打分。
 * 召回为空时返回 null（调用方回退全新生成——比拿错子集做增量更安全）。
 */
export function selectRelatedCases(
  request: string,
  cases: TestCase[],
  testPoints: TestPoint[],
): TestCase[] | null {
  const tokens = tokenizeRequest(request);
  if (!tokens.length || !cases.length) return null;

  // 命中请求词条的测试点：其 linked 用例视为强相关
  const matchedTpIds = new Set<string>();
  for (const tp of testPoints) {
    const tpText = `${tp.title ?? ""}${tp.description ?? ""}${tp.feature_point ?? ""}${tp.dimension ?? ""}`;
    if (tokens.some((t) => tpText.includes(t))) matchedTpIds.add(tp.id);
  }

  const scored = cases.map((c) => {
    const nameModule = `${c.name ?? ""}${c.module ?? ""}`;
    const body = [
      ...(c.preconditions ?? []),
      ...(c.steps ?? []).map((s) => `${s.action ?? ""}${s.expected ?? ""}`),
      ...Object.keys(c.test_data ?? {}),
    ].join("\n");
    const linked = c.linked_test_point_ids ?? [];
    let score = 0;
    for (const t of tokens) {
      if (nameModule.includes(t)) score += 3;
      if (body.includes(t)) score += 1;
    }
    for (const tpId of linked) {
      if (matchedTpIds.has(tpId)) {
        score += 2;
        break; // 每条用例只计一次测试点强相关
      }
    }
    return { c, score };
  });

  const related = scored
    .filter((s) => s.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, RELATED_CASES_LIMIT)
    .map((s) => s.c);
  return related.length ? related : null;
}

function nextClarificationId(existing: ClarificationItem[]): string {
  let max = 0;
  for (const c of existing) {
    const n = Number(/^T-(\d+)$/i.exec(c.id ?? "")?.[1] ?? 0);
    if (Number.isFinite(n)) max = Math.max(max, n);
  }
  return `T-${String(max + 1).padStart(2, "0")}`;
}

/** R- 临时编号：新增用例统一改写为 R-01 起连续编号（人工确认后并入主编号体系）。 */
function renumberNewCases(cases: TestCase[], usedIds: Set<string>): TestCase[] {
  let seq = 0;
  return cases.map((c) => {
    if (/^R-\d+$/i.test(c.id ?? "") && !usedIds.has(c.id)) return { ...c, status: "draft", version: 1 };
    seq += 1;
    let id = `R-${String(seq).padStart(2, "0")}`;
    while (usedIds.has(id)) {
      seq += 1;
      id = `R-${String(seq).padStart(2, "0")}`;
    }
    usedIds.add(id);
    return { ...c, id, status: "draft", version: 1 };
  });
}

/**
 * 合并变更集：updated 按存量 ID 主键替换（版本 +1）、new 以 R- 编号追加、
 * deprecated 移出列表但记入日志（可追溯可恢复）、conflicts 转待澄清（T-xx，沿用既有编号续排）。
 * 子集之外的改动按协议忽略并留痕（ignored_out_of_scope）。
 */
export function mergeCaseRevision(
  all: TestCase[],
  revision: CaseRevisionOutput,
  modelPending: ClarificationItem[],
  request: string,
  relatedIds: Set<string>,
  nowIso: string,
): { cases: TestCase[]; log: CaseRevisionLog; pending: ClarificationItem[] } {
  const byId = new Map(all.map((c) => [c.id, c]));
  const updatedIds: string[] = [];
  const ignored: string[] = [];
  const conflicts: Array<{ case_id: string; question: string }> = [];
  const pending: ClarificationItem[] = [...modelPending];

  // 1) 更新：仅接受召回子集内的存量 ID
  for (const c of revision.updated_cases ?? []) {
    const id = String(c?.id ?? "");
    if (!id || !byId.has(id)) continue;
    if (!relatedIds.has(id)) {
      ignored.push(id);
      continue;
    }
    byId.set(id, { ...c, id, version: (byId.get(id)?.version ?? 1) + 1 });
    updatedIds.push(id);
  }

  // 2) 废弃：移出列表、记入日志（不物理删除语义：名称与 ID 留痕，上一版内容在历史消息流可查）
  const deprecatedIds = new Set<string>();
  const deprecatedLog: Array<{ id: string; name: string }> = [];
  for (const raw of revision.deprecated_case_ids ?? []) {
    const id = String(raw ?? "");
    const existed = byId.get(id);
    if (!existed) continue;
    if (!relatedIds.has(id)) {
      ignored.push(id);
      continue;
    }
    deprecatedIds.add(id);
    deprecatedLog.push({ id, name: existed.name ?? "" });
  }

  // 3) 新增：R- 临时编号追加
  const usedIds = new Set([...byId.keys()]);
  const newCases = renumberNewCases(revision.new_cases ?? [], usedIds);
  for (const c of newCases) usedIds.add(c.id);

  // 4) 冲突 → 待澄清（T-xx 续排；问题文本与模型已登记项重复的不重复登记）
  for (const raw of revision.conflicts ?? []) {
    const question = String(raw?.question ?? raw?.issue ?? "").trim();
    if (!question) continue;
    const caseId = String(raw?.case_id ?? "");
    if (pending.some((p) => (p.question ?? "").includes(question) || question.includes(p.question ?? ""))) continue;
    pending.push({
      id: nextClarificationId(pending),
      question,
      reason: `修改请求与存量用例${caseId ? ` ${caseId}` : ""}冲突，需人工决断`,
      related_ids: caseId ? [caseId] : [],
      severity: "normal",
    });
    conflicts.push({ case_id: caseId, question });
  }

  const cases = [
    ...[...byId.values()].filter((c) => !deprecatedIds.has(c.id)),
    ...newCases,
  ];
  const log: CaseRevisionLog = {
    at: nowIso,
    request,
    updated: updatedIds,
    added: newCases.map((c) => c.id),
    deprecated: deprecatedLog,
    conflicts,
    related_ids: [...relatedIds],
    ignored_out_of_scope: [...new Set(ignored)],
  };
  return { cases, log, pending };
}

/** 合并后按测试点全集重算覆盖摘要（存量+增量合并，不能沿用模型对子集的局部统计）。 */
export function recomputeCoverage(cases: TestCase[], testPoints: TestPoint[]): TestCaseCoverage {
  const covered = new Set<string>();
  for (const c of cases) for (const tpId of c.linked_test_point_ids ?? []) covered.add(tpId);
  // 分布口径对齐质量门禁：优先测试点维度，其次用例名称关键词
  const distribution = { positive: 0, negative: 0, boundary: 0, other: 0 };
  for (const c of cases) {
    const tp = testPoints.find((p) => (c.linked_test_point_ids ?? [])[0] === p.id);
    const dim = tp?.dimension ?? "";
    const name = c.name ?? "";
    if (/功能正确性/.test(dim) || /正向/.test(name)) distribution.positive += 1;
    else if (/异常/.test(dim) || /反向|异常/.test(name)) distribution.negative += 1;
    else if (/边界/.test(dim) || /边界/.test(name)) distribution.boundary += 1;
    else distribution.other += 1;
  }
  return {
    total_test_points: testPoints.length,
    covered_test_points: covered.size,
    uncovered_test_point_ids: testPoints.filter((p) => !covered.has(p.id)).map((p) => p.id),
    distribution,
  };
}
