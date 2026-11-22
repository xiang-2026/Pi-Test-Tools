// 本地规则引擎 —— 未配置 LLM 时驱动完整工作流 (MVP1 无增强 fallback)。
// 生产环境配置 API Key 后由 LLM 生成，本引擎仅作离线降级与结构化兜底。
import type {
  CaseReview,
  ClarifyQuestion,
  Feature,
  ParsedRequirement,
  Priority,
  ReviewIssue,
  ReviewReport,
  TestCase,
  TestPoint,
} from "../types";

const PRIORITIES: Priority[] = ["P0", "P1", "P2", "P3"];

function pickPriority(index: number): Priority {
  return PRIORITIES[index % 2];
}

interface Section {
  module: string;
  items: string[];
}

/** 将需求文本按标题切分为“模块 + 条目”，作为最基础的语义单元。 */
export function splitSections(text: string): Section[] {
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  const sections: Section[] = [];
  let current: Section = { module: "通用模块", items: [] };
  for (const raw of lines) {
    const line = raw.trim();
    if (!line) continue;
    const h = line.match(/^#{1,6}\s+(.+)$/);
    if (h) {
      if (current.items.length) sections.push(current);
      current = { module: h[1].trim(), items: [] };
      continue;
    }
    const bullet = line.match(/^(?:[-*+]|\d+[.)])\s+(.+)$/);
    if (bullet) {
      current.items.push(bullet[1].trim());
      continue;
    }
    // 普通句子作为条目（去掉常见连接前缀）
    if (line.length >= 4) current.items.push(line.replace(/^[。；;、\s]+/, ""));
  }
  if (current.items.length) sections.push(current);
  if (!sections.length) sections.push({ module: "通用模块", items: ["实现需求描述中的核心功能"] });
  return sections;
}

export function localParseRequirements(text: string): ParsedRequirement[] {
  const sections = splitSections(text);
  const reqs: ParsedRequirement[] = [];
  let n = 0;
  for (const sec of sections) {
    for (const item of sec.items) {
      n++;
      const id = `REQ-${String(n).padStart(3, "0")}`;
      const hasRule = /(?:需|应|必须|不得|支持|禁止|校验|限制)/.test(item);
      const hasConstraint = /(?:仅|只能|不超过|最多|至少|权限|登录)/.test(item);
      reqs.push({
        id,
        module: sec.module,
        feature: item.slice(0, 24),
        description: item,
        business_rules: hasRule ? [item] : [],
        constraints: hasConstraint ? [item] : [],
        priority: pickPriority(n - 1),
        related_ids: n > 1 ? [`REQ-${String(n - 1).padStart(3, "0")}`] : [],
        confidence: {
          description: 0.95,
          business_rules: hasRule ? 0.82 : 0.6,
          constraints: hasConstraint ? 0.85 : 0.5,
        },
      });
    }
  }
  return reqs;
}

const THRESHOLD = 0.8;

// 降级通道的相关性启发式：主链路由模型判断输入是否可测，本地引擎只能按「功能词 + 长度」近似，
// 目的是拦住寒暄与完全无关的短句，而不是精确分类。
const FEATURE_WORDS =
  /(登录|登出|注册|下单|订单|支付|退款|结算|购物车|商品|库存|优惠|搜索|查询|列表|详情|新增|编辑|删除|导入|导出|上传|下载|提交|审批|审核|权限|角色|账号|密码|校验|验证|绑定|解绑|通知|消息|推送|报表|统计|积分|会员|兑换|预约|签到|接口|api|页面|按钮|表单|流程|规则|字段|状态|异常|超时|并发|性能|埋点)/i;
const GREETING = /^(你好|您好|hi|hello|hey|在吗|在不在|谢谢|thanks|thx|ok|好的|测试一下)\s*[!！。.,，?？~]*$/i;

/**
 * 本地相关性判定（仅降级通道使用）。
 * - 命中功能词 → 相关（置信度中等，避免界面误报高把握）；
 * - 寒暄 / 空输入 → 无关（高置信）；
 * - 无功能词但篇幅较长（多为文档解析结果）→ 相关（低置信）；
 * - 其余极短且无功能词 → 无关，交由用户补充。
 */
export function localRelevance(text: string): { relevant: boolean; confidence: number } {
  const raw = text.replace(/\s+/g, " ").trim();
  if (!raw) return { relevant: false, confidence: 0.95 };
  if (GREETING.test(raw)) return { relevant: false, confidence: 0.9 };
  if (FEATURE_WORDS.test(raw)) return { relevant: true, confidence: 0.65 };
  if (raw.replace(/[\s\p{P}]/gu, "").length >= 24) return { relevant: true, confidence: 0.55 };
  return { relevant: false, confidence: 0.6 };
}

export function localClarify(requirements: ParsedRequirement[]): ClarifyQuestion[] {
  const qs: ClarifyQuestion[] = [];
  for (const r of requirements) {
    for (const [field, conf] of Object.entries(r.confidence)) {
      if (conf < THRESHOLD) {
        qs.push({
          field: `${r.id}.${field}`,
          question: `关于「${r.feature}」的${labelOf(field)}，请补充说明。`,
          priority: conf < 0.6 ? "high" : "medium",
        });
      }
    }
  }
  return qs.slice(0, 3);
}

function labelOf(field: string): string {
  return ({ description: "功能描述", business_rules: "业务规则", constraints: "约束条件" } as Record<string, string>)[field] ?? field;
}

export function localDisassemble(requirements: ParsedRequirement[]): Feature[] {
  return requirements.map((r, i) => ({
    id: `FT-${String(i + 1).padStart(3, "0")}`,
    module: r.module,
    name: r.feature,
    description: r.description,
    inputs: [`${r.feature}相关入参`],
    outputs: [`${r.feature}处理结果`],
    business_rules: r.business_rules.length ? r.business_rules : ["按需求描述执行"],
    exceptions: ["输入非法", "服务异常"],
    dependencies: ["用户登录", "基础服务"],
    source_requirement_ids: [r.id],
  }));
}

export function localTestPoints(features: Feature[]): { test_points: TestPoint[]; coverage_summary: { total_requirements: number; covered_requirements: number; uncovered: string[] } } {
  const points: TestPoint[] = [];
  const dimensions: Array<{ dimension: string; method: string; suffix: string }> = [
    { dimension: "功能", method: "等价类划分", suffix: "正常流程" },
    { dimension: "功能", method: "边界值分析", suffix: "边界值" },
    { dimension: "功能", method: "场景法", suffix: "异常场景" },
    { dimension: "兼容", method: "等价类划分", suffix: "兼容性" },
  ];
  let n = 0;
  for (const f of features) {
    dimensions.forEach((d, idx) => {
      n++;
      points.push({
        id: `TP-${String(n).padStart(3, "0")}`,
        module: f.module,
        feature_point: f.name,
        dimension: d.dimension,
        method: d.method,
        description: `验证「${f.name}」的${d.suffix}是否满足预期`,
        source_requirement_ids: f.source_requirement_ids,
        priority: idx === 0 ? "P0" : pickPriority(idx),
      });
    });
  }
  const covered = new Set(points.flatMap((p) => p.source_requirement_ids));
  const all = new Set(features.flatMap((f) => f.source_requirement_ids));
  const uncovered = [...all].filter((id) => !covered.has(id));
  return {
    test_points: points,
    coverage_summary: { total_requirements: all.size, covered_requirements: covered.size, uncovered },
  };
}

export function localTestCases(points: TestPoint[]): TestCase[] {
  const counters: Record<string, number> = {};
  return points.map((p) => {
    const mod = p.module;
    counters[mod] = (counters[mod] ?? 0) + 1;
    const id = `TC-${String(counters[mod]).padStart(3, "0")}`;
    return {
      id,
      name: `${p.description}`,
      module: mod,
      linked_test_point_ids: [p.id],
      priority: p.priority,
      preconditions: ["系统可访问", "具备对应用户权限"],
      steps: [
        { step: 1, action: `准备「${p.feature_point}」的测试数据`, expected: "数据准备成功" },
        { step: 2, action: `执行「${p.description}」`, expected: "接口/页面返回符合业务规则" },
        { step: 3, action: "校验结果与数据一致性", expected: "结果与预期一致" },
      ],
      test_data: {},
      postconditions: ["记录测试结果", "清理测试数据"],
      status: "draft",
      version: 1,
    };
  });
}

export function localReview(cases: TestCase[], points: TestPoint[]): ReviewReport {
  const linked = new Set(cases.flatMap((c) => c.linked_test_point_ids));
  const uncoveredPoints = points.filter((p) => !linked.has(p.id));
  const results: CaseReview[] = cases.map((c) => {
    const issues: ReviewIssue[] = [];
    if (c.steps.length < 3) {
      issues.push({ type: "steps_not_executable", severity: "medium", description: "操作步骤少于 3 步，可能不够可执行", suggestion: "补充准备、执行与校验步骤" });
    }
    if (c.steps.some((s) => !s.expected?.trim())) {
      issues.push({ type: "expected_unclear", severity: "high", description: "存在缺少预期结果的步骤", suggestion: "为每一步补充可验证的预期结果" });
    }
    if (!c.preconditions.length) {
      issues.push({ type: "missing_precondition", severity: "low", description: "未声明前置条件", suggestion: "补充前置条件" });
    }
    return { case_id: c.id, case_name: c.name, issues };
  });
  if (uncoveredPoints.length) {
    results.push({
      case_id: "-",
      case_name: "覆盖缺口",
      issues: [{ type: "coverage_gap", severity: "high", description: `有 ${uncoveredPoints.length} 个测试点未覆盖`, suggestion: `为 ${uncoveredPoints.map((p) => p.id).join(", ")} 补充用例` }],
    });
  }
  const caseResults = results.filter((r) => r.case_id !== "-");
  const needFix = caseResults.filter((r) => r.issues.length).length;
  const passed = cases.length - needFix;
  return {
    review_results: results,
    summary: { total_cases: cases.length, passed, need_fix: needFix },
  };
}
