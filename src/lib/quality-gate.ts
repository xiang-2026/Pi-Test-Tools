// 用例质量门禁：对「生成测试用例 → 用例评审」的产出做程序化校验。
// 背景：评审阶段由模型输出报告，数字可能算错、也无法阻止把不合格用例落库；
// 这里用确定性规则复算覆盖率与格式问题，作为落库前的硬闸门（对齐 skills-V3.2 的 step6_validator 思路）。
// 与评审报告的分工：评审负责「发现得更多」，门禁负责「拦住不能放行的」。

import type { ClarificationItem, Priority, TestCase, TestPoint } from "./types";

/** blocker 阻断落库；major 需修复但可先存草稿；minor 建议优化。 */
export type GateSeverity = "blocker" | "major" | "minor";

export interface GateFinding {
  /** 稳定标识，便于统计与前端分组。 */
  code: string;
  severity: GateSeverity;
  /** 关联对象 ID：用例 TC-xxx 或测试点 TP-xxx；"-" 表示全局。 */
  subject: string;
  title: string;
  detail: string;
  /** 可执行的修复建议。 */
  suggestion: string;
}

export interface GateDistribution {
  positive: number;
  negative: number;
  boundary: number;
  status: number;
  permission: number;
  combination: number;
  scenario: number;
  security: number;
  compatibility: number;
  performance: number;
  data: number;
  other: number;
}

export interface GateResult {
  /** 无 blocker 即通过；major 不阻断但会在落库前提示。 */
  passed: boolean;
  blockerCount: number;
  majorCount: number;
  minorCount: number;
  findings: GateFinding[];
  /** 待澄清清单（T-xx）：已声明的信息缺口，随门禁结果一起下发。 */
  pendingClarifications: ClarificationItem[];
  stats: {
    totalCases: number;
    totalTestPoints: number;
    coveredTestPoints: number;
    testPointRate: number;
    distribution: GateDistribution;
    distributionRates: Record<keyof GateDistribution, number>;
    boundariesWithoutTrio: string[];
    /** 未被任何用例覆盖的测试点 ID（供评审稿/UI 展示）。 */
    uncoveredTestPointIds: string[];
    requirementCoverage?: { total: number; covered: number; uncoveredIds: string[] };
  };
}

/** 测试点维度 → 用例类型（按测试点归类，比按名称猜测稳定）。 */
const DIMENSION_TYPE: Array<[RegExp, keyof GateDistribution]> = [
  [/边界/, "boundary"],
  [/异常/, "negative"],
  [/等价类/, "negative"],
  [/功能正确/, "positive"],
  [/状态/, "status"],
  [/权限/, "permission"],
  [/组合/, "combination"],
  [/场景|业务流程/, "scenario"],
  [/安全/, "security"],
  [/兼容/, "compatibility"],
  [/性能|可靠性/, "performance"],
  [/数据一致性/, "data"],
];

/** 用例名称里的类型关键词（测试点维度缺失时兜底）。 */
const NAME_TYPE: Array<[RegExp, keyof GateDistribution]> = [
  [/边界|临界|上下限/, "boundary"],
  [/反向|异常|失败|拒绝|校验/, "negative"],
  [/正向|成功|正常/, "positive"],
  [/状态|流转/, "status"],
  [/权限|越权|角色/, "permission"],
  [/组合|决策表/, "combination"],
  [/场景|流程|端到端/, "scenario"],
  [/安全|注入|XSS|脱敏/, "security"],
  [/兼容/, "compatibility"],
  [/性能|并发|响应时间/, "performance"],
  [/一致|对账/, "data"],
];

/** 不可判定的预期/动作：这些词出现即视为「正确的废话」。 */
const VAGUE_TERMS = [
  "操作成功",
  "提交成功",
  "符合预期",
  "正常显示",
  "正常处理",
  "处理正确",
  "异常处理正确",
  "功能正常",
  "系统支持",
  "输入合法数据",
  "操作失败",
  "显示正常",
];

/** 类型分布目标（与 testcase-review 技能中的公式保持一致）。评审稿与门禁共用这一份，避免两处口径漂移。 */
export const DISTRIBUTION_TARGET: Partial<Record<keyof GateDistribution, number>> = {
  positive: 0.4,
  negative: 0.2,
  boundary: 0.15,
  status: 0.05,
};

/**
 * 用例数目标：生成技能的设计是「1 个测试点 → 1 条用例」，必要时拆成 2 条，
 * 因此基准 = 测试点数、理想 = ×1.3（不是 ×1.5~×2，那会诱导凑数）。
 */
export const CASE_COUNT_IDEAL_RATIO = 1.3;
export function caseCountTarget(testPointCount: number): { min: number; ideal: number } {
  return { min: testPointCount, ideal: Math.ceil(testPointCount * CASE_COUNT_IDEAL_RATIO) };
}

/** 边界维度测试点至少应有的一组用例数（boundary-1 / boundary / boundary+1）。 */
const BOUNDARY_TRIO_SIZE = 3;

const MAX_FINDINGS = 200;

function emptyDistribution(): GateDistribution {
  return {
    positive: 0,
    negative: 0,
    boundary: 0,
    status: 0,
    permission: 0,
    combination: 0,
    scenario: 0,
    security: 0,
    compatibility: 0,
    performance: 0,
    data: 0,
    other: 0,
  };
}

function classifyCase(tc: TestCase, testPoints: TestPoint[]): keyof GateDistribution {
  // 优先用关联测试点的维度（语义最准），其次看用例名称关键词。
  for (const tpId of tc.linked_test_point_ids ?? []) {
    const tp = testPoints.find((p) => p.id === tpId);
    if (!tp?.dimension) continue;
    for (const [re, type] of DIMENSION_TYPE) {
      if (re.test(tp.dimension)) return type;
    }
  }
  const name = tc.name ?? "";
  for (const [re, type] of NAME_TYPE) {
    if (re.test(name)) return type;
  }
  return "other";
}

/** 含模糊词的文案检测：返回命中的词（空数组表示通过）。 */
function findVagueTerms(text: string): string[] {
  const value = (text ?? "").trim();
  if (!value) return [];
  return VAGUE_TERMS.filter((term) => value.includes(term));
}

/** 用例去重签名：步骤动作 + 预期归一化后拼接。 */
function caseSignature(tc: TestCase): string {
  return (tc.steps ?? [])
    .map((s) => `${(s.action ?? "").replace(/\s+/g, "")}|${(s.expected ?? "").replace(/\s+/g, "")}`)
    .join("→");
}

/**
 * 执行质量门禁。
 * @param testCases 待落库的用例（generate-testcase 产出）
 * @param testPoints 测试点全集（generate-testpoint 产出）
 * @param requirements 需求 ID 全集（可选，用于需求覆盖核对）
 */
export function runQualityGate(
  testCases: TestCase[],
  testPoints: TestPoint[],
  requirements?: Array<{ id: string }>,
  clarifications?: ClarificationItem[],
  allowedSources?: string[],
): GateResult {
  const findings: GateFinding[] = [];
  const push = (f: GateFinding) => {
    if (findings.length < MAX_FINDINGS) findings.push(f);
  };

  const cases = Array.isArray(testCases) ? testCases : [];
  const points = Array.isArray(testPoints) ? testPoints : [];

  // ---------- 全局：用例集不能为空 ----------
  if (!cases.length) {
    push({
      code: "empty_case_set",
      severity: "blocker",
      subject: "-",
      title: "用例集为空",
      detail: "未生成任何用例，无法落库。",
      suggestion: "重新执行「生成测试用例」阶段，或检查测试点是否已生成。",
    });
  }

  // ---------- 每条用例的格式与可判定性 ----------
  const seenIds = new Map<string, number>();
  const seenSignatures = new Map<string, string>();
  const coveredPoints = new Set<string>();
  const pointIds = new Set(points.map((p) => p.id));

  for (const tc of cases) {
    const id = tc.id || "(无 ID)";
    seenIds.set(tc.id, (seenIds.get(tc.id) ?? 0) + 1);

    // 重复 ID
    if ((seenIds.get(tc.id) ?? 0) === 2) {
      push({
        code: "duplicate_case_id",
        severity: "blocker",
        subject: id,
        title: "用例 ID 重复",
        detail: `用例 ID「${id}」出现多次，落库会相互覆盖。`,
        suggestion: "重新编号，保证 ID 全局唯一。",
      });
    }

    // 关联测试点
    const links = (tc.linked_test_point_ids ?? []).filter(Boolean);
    if (!links.length) {
      push({
        code: "invalid_link",
        severity: "blocker",
        subject: id,
        title: "未关联测试点",
        detail: "用例缺少 linked_test_point_ids，无法追溯来源，也无法核对覆盖度。",
        suggestion: "补填该用例实际覆盖的测试点 ID（如 TP-012）。",
      });
    }
    for (const link of links) {
      if (!pointIds.has(link)) {
        push({
          code: "invalid_link",
          severity: "blocker",
          subject: id,
          title: "关联了不存在的测试点",
          detail: `linked_test_point_ids 中的「${link}」不在测试点列表中。`,
          suggestion: "改为真实存在的测试点 ID，或删掉该引用。",
        });
      } else {
        coveredPoints.add(link);
      }
    }

    // 步骤数
    const steps = (tc.steps ?? []).filter((s) => (s.action ?? "").trim() || (s.expected ?? "").trim());
    if (steps.length < 3) {
      push({
        code: "steps_too_few",
        severity: "blocker",
        subject: id,
        title: "步骤少于 3 步",
        detail: `当前 ${steps.length} 步，无法体现「准备 → 执行 → 校验」。`,
        suggestion: "补齐准备步、执行步与校验步，每步一个动作对应一个可观察预期。",
      });
    }

    // 每步预期：空/模糊
    for (const step of steps) {
      const no = step.step ?? 0;
      const expected = (step.expected ?? "").trim();
      if (!expected) {
        push({
          code: "empty_expected",
          severity: "blocker",
          subject: id,
          title: `第 ${no} 步缺少预期结果`,
          detail: "步骤没有预期结果，执行人无法判断通过与否。",
          suggestion: "补写可观察的结果（页面跳转、字段值、提示文案、数据变化）。",
        });
        continue;
      }
      const vague = findVagueTerms(expected);
      if (vague.length) {
        push({
          code: "vague_expected",
          severity: "blocker",
          subject: id,
          title: `第 ${no} 步预期不可判定`,
          detail: `预期命中模糊表述「${vague.join("、")}」，无法判定通过/失败。`,
          suggestion: "改写为可观察的具体断言：写明提示文案原文、页面落点或数据变化（例如「输入框下方出现『手机号格式不正确』，页面不跳转」）。",
        });
      }
    }

    // 动作模糊（只提示，不阻断）
    const vagueActions = steps.flatMap((s) => findVagueTerms(s.action ?? ""));
    if (vagueActions.length) {
      push({
        code: "vague_action",
        severity: "major",
        subject: id,
        title: "步骤动作不具体",
        detail: `动作命中模糊表述「${[...new Set(vagueActions)].join("、")}」，缺少具体控件与输入值。`,
        suggestion: "写明点哪个按钮、填什么值，例如「在手机号输入框填写 13812341234」。",
      });
    }

    // 边界/异常类用例必须给具体测试数据
    const type = classifyCase(tc, points);
    const hasData = Object.keys(tc.test_data ?? {}).length > 0;
    if ((type === "boundary" || type === "negative") && !hasData) {
      push({
        code: "missing_test_data",
        severity: "major",
        subject: id,
        title: "边界/异常用例缺少测试数据",
        detail: "这类用例必须给出能触发场景的具体值，否则无法执行。",
        suggestion: "在 test_data 中补具体值，例如 {\"手机号\":\"13812341234\",\"数量\":6}。",
      });
    }

    // 名称过短（概括不出一件事）
    if ((tc.name ?? "").trim().length < 6) {
      push({
        code: "name_unclear",
        severity: "minor",
        subject: id,
        title: "用例名称过于笼统",
        detail: `名称「${tc.name ?? ""}」看不出条件与预期。`,
        suggestion: "改为「条件下做什么，预期什么」，如「边界：验证码第 5 分 01 秒提交被拒绝」。",
      });
    }

    // 实质重复
    const sig = caseSignature(tc);
    if (sig) {
      const dupOf = seenSignatures.get(sig);
      if (dupOf) {
        push({
          code: "duplicate_case",
          severity: "major",
          subject: id,
          title: "疑似重复用例",
          detail: `与 ${dupOf} 的步骤与预期完全一致。`,
          suggestion: "合并或删除其中一条，避免重复执行与统计失真。",
        });
      } else {
        seenSignatures.set(sig, id);
      }
    }
  }

  // ---------- 测试点覆盖（区分「已声明待澄清」与「静默丢弃」） ----------
  const pending = Array.isArray(clarifications) ? clarifications.filter((c) => c && c.question) : [];
  const declaredPointIds = new Set<string>();
  for (const item of pending) {
    for (const id of item.related_ids ?? []) declaredPointIds.add(id);
  }
  const uncoveredPoints = points.filter((p) => !coveredPoints.has(p.id)).map((p) => p.id);
  const undeclaredPoints = uncoveredPoints.filter((id) => !declaredPointIds.has(id));
  const declaredUncovered = uncoveredPoints.filter((id) => declaredPointIds.has(id));
  if (undeclaredPoints.length) {
    // 没写用例、也没登记待澄清 = 静默丢弃，必须阻断。
    push({
      code: "uncovered_test_point",
      severity: "blocker",
      subject: "-",
      title: `${undeclaredPoints.length} 个测试点既无用例也无待澄清登记`,
      detail: `未覆盖且未声明：${undeclaredPoints.slice(0, 20).join("、")}${undeclaredPoints.length > 20 ? " 等" : ""}`,
      suggestion: "补用例；确实无法成例的，登记成待澄清项（T-xx）并在 related_ids 里标注对应测试点。",
    });
  }
  if (declaredUncovered.length) {
    // 已按约定登记待澄清：不阻断落库，但要在交付物里显式可见。
    push({
      code: "uncovered_test_point_declared",
      severity: "major",
      subject: "-",
      title: `${declaredUncovered.length} 个测试点因待澄清暂未成例`,
      detail: `已登记待澄清：${declaredUncovered.slice(0, 20).join("、")}`,
      suggestion: "跟进待澄清清单；澄清后回到「生成测试点」补齐这些测试点与用例。",
    });
  }
  if (pending.length) {
    const blocking = pending.filter((c) => c.severity === "blocking");
    push({
      code: "pending_clarification",
      severity: "minor",
      subject: "-",
      title: `待澄清 ${pending.length} 项${blocking.length ? `（其中 ${blocking.length} 项阻断相关用例执行）` : ""}`,
      detail: pending.slice(0, 10).map((c) => `${c.id} ${c.question}`).join("；"),
      suggestion: "在评审阶段与业务方确认后，把结论补进需求并重跑对应阶段。",
    });
  }

  // ---------- 需求覆盖 ----------
  let requirementCoverage: { total: number; covered: number; uncoveredIds: string[] } | undefined;
  if (requirements?.length) {
    const coveredReq = new Set<string>();
    for (const tp of points) {
      if (!coveredPoints.has(tp.id)) continue;
      for (const reqId of tp.source_requirement_ids ?? []) coveredReq.add(reqId);
    }
    const uncoveredReq = requirements.filter((r) => !coveredReq.has(r.id)).map((r) => r.id);
    requirementCoverage = {
      total: requirements.length,
      covered: requirements.length - uncoveredReq.length,
      uncoveredIds: uncoveredReq,
    };
    if (uncoveredReq.length) {
      push({
        code: "uncovered_requirement",
        severity: "major",
        subject: "-",
        title: `${uncoveredReq.length} 条需求没有测试点覆盖`,
        detail: `未覆盖：${uncoveredReq.slice(0, 20).join("、")}`,
        suggestion: "回到「生成测试点」阶段补齐这些需求的测试点，再重新生成用例。",
      });
    }
  }

  // ---------- 边界值 trio ----------
  // 关键是「同一个限制规则有边界-1 / 边界 / 边界+1 三条」，而不是每个测试点三条用例：
  // 实践中 trio 常被拆成 3 个测试点、各对应 1 条用例，因此按「模块 + 功能点」分组统计。
  const boundaryGroups = new Map<string, string[]>();
  for (const tp of points) {
    if (!/边界/.test(tp.dimension ?? "")) continue;
    const key = `${tp.module ?? ""}｜${tp.feature_point ?? ""}`;
    const linked = cases.filter((c) => (c.linked_test_point_ids ?? []).includes(tp.id)).map((c) => c.id);
    boundaryGroups.set(key, [...(boundaryGroups.get(key) ?? []), ...linked]);
  }
  const boundariesWithoutTrio: string[] = [];
  for (const [key, linkedCases] of boundaryGroups) {
    if (new Set(linkedCases).size < BOUNDARY_TRIO_SIZE) boundariesWithoutTrio.push(key.replace("｜", " / "));
  }
  if (boundariesWithoutTrio.length) {
    push({
      code: "boundary_trio_missing",
      severity: "major",
      subject: "-",
      title: `${boundariesWithoutTrio.length} 组边界规则不足 3 条用例`,
      detail: `边界值应成套（边界-1 / 边界 / 边界+1），以下规则未凑齐三态：${boundariesWithoutTrio.slice(0, 10).join("、")}`,
      suggestion: "为每组边界规则补齐「边界-1、边界本身、边界+1」三条用例，或在一条用例的 test_data 中给出这三个值。",
    });
  }

  // ---------- 类型分布 ----------
  const distribution = emptyDistribution();
  for (const tc of cases) distribution[classifyCase(tc, points)] += 1;
  const total = cases.length || 1;
  const distributionRates = Object.fromEntries(
    Object.entries(distribution).map(([k, v]) => [k, v / total]),
  ) as Record<keyof GateDistribution, number>;
  for (const [key, target] of Object.entries(DISTRIBUTION_TARGET) as Array<[keyof GateDistribution, number]>) {
    const rate = distributionRates[key];
    if (rate + 1e-9 < target) {
      push({
        code: "distribution_below_target",
        severity: "major",
        subject: "-",
        title: `${gateTypeLabel(key)}用例占比不足`,
        detail: `当前 ${distribution[key]} 条（${Math.round(rate * 100)}%），目标 ≥ ${Math.round(target * 100)}%。`,
        suggestion: `补充约 ${Math.max(1, Math.ceil((target * total - distribution[key]) / (1 - target)))} 条${gateTypeLabel(key)}用例。`,
      });
    }
  }

  // ---------- 用例总数（提示项） ----------
  // 生成技能的设计是「1 个测试点 → 1 条用例」，因此数量基准取测试点数（覆盖率已由覆盖检查兜底）；
  // 仅当明显少于基准（例如多条测试点被合并）时提示，不再用 ×1.5 这种会诱导凑数的下限。
  const targetMin = points.length;
  if (points.length && cases.length < targetMin) {
    push({
      code: "case_count_below_target",
      severity: "minor",
      subject: "-",
      title: "用例总数少于测试点数",
      detail: `当前 ${cases.length} 条，测试点 ${points.length} 个——存在多测试点共用一条用例的情况。`,
      suggestion: "确认被合并的测试点是否各自需要独立断言；需要拆分的补成独立用例。",
    });
  }

  // ---------- P0 泛滥 ----------
  const p0 = cases.filter((c) => (c.priority as Priority) === "P0").length;
  if (cases.length >= 10 && p0 / cases.length > 0.4) {
    push({
      code: "p0_overused",
      severity: "minor",
      subject: "-",
      title: "P0 优先级泛滥",
      detail: `${p0}/${cases.length} 条为 P0（${Math.round((p0 / cases.length) * 100)}%），削弱优先级区分度。`,
      suggestion: "仅主流程、资金、权限、数据正确性保留 P0，其余下调。",
    });
  }

  // ---------- 知识来源可核对（防编造引用）----------
  // 传 undefined 表示本次没有可核对的检索集合（未关联项目 / 未执行检索），跳过校验；
  // 传空数组表示「检索过但零命中」——此时任何来源标注都属于编造，必须报出来。
  if (allowedSources) {
    const allowed = new Set(allowedSources.map((s) => String(s).trim()).filter(Boolean));
    for (const tc of cases) {
      const cited = [...new Set((tc.source_knowledge ?? []).map((s) => String(s).trim()).filter(Boolean))];
      for (const src of cited) {
        if (allowed.has(src)) continue;
        push({
          code: "unknown_source",
          severity: "major",
          subject: tc.id,
          title: "引用了本次检索结果之外的来源",
          detail: `来源「${src}」不在本次知识库命中列表中${allowed.size ? `（本次可用来源 ${allowed.size} 条）` : "（本次检索零命中）"}。`,
          suggestion: "删除该来源标注，或改为「可用来源清单」里真实存在的 source；本次检索无命中时不要标注任何来源。",
        });
      }
    }
  }

  const blockerCount = findings.filter((f) => f.severity === "blocker").length;
  const majorCount = findings.filter((f) => f.severity === "major").length;
  const minorCount = findings.filter((f) => f.severity === "minor").length;

  return {
    passed: blockerCount === 0,
    blockerCount,
    majorCount,
    minorCount,
    findings,
    pendingClarifications: pending,
    stats: {
      totalCases: cases.length,
      totalTestPoints: points.length,
      coveredTestPoints: coveredPoints.size,
      testPointRate: points.length ? coveredPoints.size / points.length : 1,
      distribution,
      distributionRates,
      boundariesWithoutTrio,
      uncoveredTestPointIds: uncoveredPoints,
      ...(requirementCoverage ? { requirementCoverage } : {}),
    },
  };
}

const GATE_TYPE_LABEL: Record<keyof GateDistribution, string> = {
  positive: "正向",
  negative: "反向",
  boundary: "边界",
  status: "状态",
  permission: "权限",
  combination: "组合",
  scenario: "场景",
  security: "安全",
  compatibility: "兼容性",
  performance: "性能",
  data: "数据一致性",
  other: "其他",
};

export function gateTypeLabel(type: keyof GateDistribution): string {
  return GATE_TYPE_LABEL[type];
}

/** 门禁结论的一句话摘要（用于卡片徽标与提示）。 */
export function gateSummary(result: GateResult): string {
  if (result.passed) {
    return result.majorCount
      ? `质量门禁通过（${result.majorCount} 项待优化）`
      : "质量门禁通过";
  }
  return `质量门禁未通过：${result.blockerCount} 项阻断`;
}

/** 把门禁结果渲染为 Markdown 章节，追加到评审报告末尾。 */
export function renderGateMarkdown(result: GateResult): string {
  const lines = [
    "## 质量门禁（程序化校验）",
    "",
    `结论：**${result.passed ? "通过" : "未通过"}** · 阻断 ${result.blockerCount} · 必改 ${result.majorCount} · 优化 ${result.minorCount}`,
    "",
    `- 测试点覆盖：${result.stats.coveredTestPoints}/${result.stats.totalTestPoints}（${Math.round(result.stats.testPointRate * 100)}%）`,
    `- 用例总数：${result.stats.totalCases} 条`,
    "",
  ];
  if (result.pendingClarifications.length) {
    lines.push(`### 待澄清清单（${result.pendingClarifications.length}）`, "");
    for (const item of result.pendingClarifications) {
      const scope = item.related_ids?.length ? `（关联：${item.related_ids.join("、")}）` : "";
      lines.push(`- **${item.id}**${scope}${item.severity === "blocking" ? "【阻断执行】" : ""} ${item.question}${item.reason ? ` — ${item.reason}` : ""}`);
    }
    lines.push("");
  }
  if (result.findings.length) {
    const order: GateSeverity[] = ["blocker", "major", "minor"];
    const SEVERITY_LABEL: Record<GateSeverity, string> = { blocker: "阻断", major: "必改", minor: "优化" };
    for (const sev of order) {
      const group = result.findings.filter((f) => f.severity === sev);
      if (!group.length) continue;
      lines.push(`### ${SEVERITY_LABEL[sev]}（${group.length}）`, "");
      for (const f of group) {
        lines.push(`- **${f.subject}** ${f.title}：${f.detail} → 建议：${f.suggestion}`);
      }
      lines.push("");
    }
  } else {
    lines.push("未发现问题。", "");
  }
  return lines.join("\n");
}
