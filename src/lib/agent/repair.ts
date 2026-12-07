// 用例自动修复：把门禁/评审发现的问题回喂「生成测试用例」技能，按**变更集**迭代既有用例。
// 目的：评审不达标时不再要求用户手动改稿重跑，而是先自动完善一轮（最多 N 轮），
// 仍不达标或问题只能由人回答（业务口径缺失）时，再明确向人工问询。
// 输出有界化：模型只输出 updated/new/deprecated 变更集（复用 mergeCaseRevision 合并），
// 未被点名的用例由合并语义保证字节级不变——修复过程对覆盖度单调收敛，不存在全量重写
// 时「顺手丢用例/改坏存量」的回退风险（实测曾出现 57→84→130 条的膨胀震荡）。
// 约束：沿用 generate-testcase 的 SKILL.md 作为 system prompt，保证修复结果仍受同一套规范约束。

import type { GateFinding, GateResult } from "../quality-gate";
import { chatComplete, extractJson, getLlmConfig, getLlmConfigForModel } from "./provider";
import { SKILLS } from "./skills";
import { skillSystemPrompt } from "./skill-loader";
import { logSkillExecution } from "../queries";
import { mergeCaseRevision, type CaseRevisionLog, type CaseRevisionOutput } from "../case-revision";
import { nowIso } from "../db";
import type { ClarificationItem, TestCase, TestPoint } from "../types";

/** 一轮自动修复的输入（由编排层组装，避免本模块反向依赖 orchestrator）。 */
export interface RepairInput {
  /** 阶段原始输入（buildRepairBasePrompt 的结果）：需求/功能点投影 + 测试点 + 澄清口径。 */
  basePrompt: string;
  /** 当前全量用例（合并基底；不进 prompt，进 prompt 的只有变更要求）。 */
  cases: TestCase[];
  /** 需要修复的门禁问题。 */
  findings: GateFinding[];
  /** 测试点全集（用于提示未覆盖项）。 */
  testPoints: TestPoint[];
  /** 该阶段绑定的模型（可选）。 */
  modelId?: string | null;
  /** 归属项目（落执行日志用）。 */
  projectId?: string | null;
  /** 修复轮次（从 1 起，落执行日志用）。 */
  round?: number;
}

/** 单次自动修复的结果。 */
export interface RepairOutcome {
  /** 修复后的全量用例（失败时为 null）。 */
  cases: TestCase[] | null;
  /** 本轮实际修复的问题标题（写进修复记录）。 */
  addressed: string[];
  /** 本轮模型新登记/保留的待澄清项。 */
  clarifications: ClarificationItem[];
  /** 本轮变更集合并日志（updated/added/deprecated/越界忽略），随用例快照持久化可追溯。 */
  revisionLog?: CaseRevisionLog;
  via?: string;
  tokenUsage: number;
}

/** 值得自动修复的问题：阻断项 + 可量化补齐项（边界成套、类型分布）。 */
export function repairableFindings(gate: GateResult): GateFinding[] {
  return gate.findings.filter(
    (f) =>
      f.severity === "blocker" ||
      f.code === "boundary_trio_missing" ||
      f.code === "distribution_below_target",
  );
}

/** 把问题清单压缩成模型可执行的修复任务描述。 */
function formatFindings(findings: GateFinding[], maxItems = 40): string {
  const lines = findings.slice(0, maxItems).map((f, i) => {
    const scope = f.subject === "-" ? "全局" : f.subject;
    return `${i + 1}. [${f.severity === "blocker" ? "阻断" : "必改"}] ${scope} ${f.title}｜${f.detail}｜修复要求：${f.suggestion}`;
  });
  if (findings.length > maxItems) lines.push(`…另有 ${findings.length - maxItems} 项同类问题，按同样规则一并修复。`);
  return lines.join("\n");
}

/**
 * 执行一轮自动修复（增量变更集模式）。
 * @param ctx 阶段上下文（提供需求/测试点/知识库结论等原始输入）
 * @param cases 当前用例
 * @param findings 需要修复的问题
 * @param testPoints 测试点全集（用于告诉模型哪些点还没覆盖）
 */
export async function repairTestCases(input: RepairInput): Promise<RepairOutcome> {
  const { basePrompt, cases, findings, testPoints } = input;
  const cfg = input.modelId ? getLlmConfigForModel(input.modelId) : getLlmConfig();
  if (!cfg.configured) {
    // 未配置模型时不做自动修复（本地引擎无法按问题清单改写用例）。
    return { cases: null, addressed: [], clarifications: [], tokenUsage: 0 };
  }

  const uncovered = testPoints
    .map((tp) => tp.id)
    .filter((id) => !cases.some((c) => (c.linked_test_point_ids ?? []).includes(id)));

  const instruction = [
    "## 修复任务（增量变更集，不要输出全量用例）",
    "",
    "下面的用例没有通过质量门禁。请按问题清单逐条修复，**只输出变更集 JSON**：",
    "```json",
    '{ "updated_cases": [<被修改用例的完整新版本>], "new_cases": [<新增用例>], "deprecated_case_ids": ["TC-xxx"], "pending_clarifications": [] }',
    "```",
    "",
    "### 修复纪律",
    "1. 只改被点名的用例或全局问题涉及的部分；**未被点名的用例禁止出现在输出里**（保持原样即可，无需复述）。",
    "2. updated_cases 里的每条用例必须带原 ID 与完整字段（与生成阶段相同的用例 Schema）。",
    "3. 新增用例**不要自己编号**：id 留空或写 \"auto\"，由系统统一分配；不复用已废弃的 ID。",
    "4. 预期必须是可判定的具体断言，禁止「操作成功 / 符合预期 / 正常显示 / 系统支持 / 输入合法数据」。",
    "5. 边界值必须成套给出（边界-1 / 边界 / 边界+1），写在 test_data 的具体值里。",
    "6. 信息不足导致无法判定时，**不要编造**：登记 pending_clarifications（T-xx，注意沿用输入中已有的编号）。",
    "7. 修复后仍要保证每个测试点至少 1 条用例覆盖（新用例的 linked_test_point_ids 必须指向真实测试点）。",
    "8. 保留原用例的 source_knowledge（知识依据）：改写时不要丢弃，也不得新增「可用知识来源清单」之外的来源；该字段会被门禁核对。",
    "",
    unprotectedNote(uncovered),
    "### 门禁问题清单",
    formatFindings(findings),
    "",
    "### 全量用例名称索引（了解现状；禁止复述、禁止改动其中未点名条目）",
    cases.map((c) => `- ${c.id} ${c.name}`).join("\n"),
    "",
    "### 被点名需修复的用例原文",
    JSON.stringify(cases.filter((c) => findings.some((f) => f.subject === c.id))),
  ]
    .filter(Boolean)
    .join("\n");

  // 复用「生成测试用例」技能作为 system prompt：修复结果仍受同一套输出规范约束。
  const skill = SKILLS["generate-testcase"];
  const messages = [
    { role: "system" as const, content: skillSystemPrompt(skill) },
    { role: "user" as const, content: `${basePrompt}\n\n${instruction}` },
  ];
  try {
    const started = Date.now();
    const res = await chatComplete(messages, undefined, cfg);
    const durationMs = Date.now() - started;
    const data = extractJson<
      Partial<CaseRevisionOutput> & { test_cases?: TestCase[]; pending_clarifications?: ClarificationItem[] }
    >(res.text);
    const pending = Array.isArray(data.pending_clarifications) ? data.pending_clarifications : [];
    // 有 revision 字段 → 增量契约生效：合并变更集（relatedIds 传全量存量 ID，修复可点名任何存量用例）。
    // 模型未按契约输出 test_cases 全量 → 回退旧行为，保证修复链路不因输出格式漂移而中断。
    let repaired: TestCase[] | null = null;
    let revisionLog: CaseRevisionLog | undefined;
    if (
      Array.isArray(data.updated_cases) || Array.isArray(data.new_cases) || Array.isArray(data.deprecated_case_ids)
    ) {
      const merged = mergeCaseRevision(
        cases,
        data as CaseRevisionOutput,
        pending,
        `自动修复${input.round ? ` 第 ${input.round} 轮` : ""}`,
        new Set(cases.map((c) => c.id)),
        nowIso(),
      );
      repaired = merged.cases;
      revisionLog = merged.log;
    } else if (Array.isArray(data.test_cases)) {
      repaired = data.test_cases;
    }
    // 修复轮与普通阶段一样落执行日志（此前 150s 级的修复调用完全不可观测）
    const outcomeLine = revisionLog
      ? `变更集：改 ${revisionLog.updated.length} / 增 ${revisionLog.added.length} / 废 ${revisionLog.deprecated.length}${revisionLog.ignored_out_of_scope.length ? ` / 越界忽略 ${revisionLog.ignored_out_of_scope.length}` : ""}，合并后 ${repaired?.length ?? 0} 条`
      : repaired?.length
        ? `全量输出 ${repaired.length} 条（未走变更集契约）`
        : "未产出有效用例";
    logSkillExecution({
      project_id: input.projectId ?? null,
      skill_name: `generate-testcase:repair${input.round ? `#${input.round}` : ""}`,
      input_json: JSON.stringify({ findings: findings.length, cases: cases.length }),
      output_json: outcomeLine,
      duration_ms: durationMs,
      token_usage: res.tokenUsage,
    });
    if (!repaired?.length) {
      return { cases: null, addressed: [], clarifications: [], via: `llm:${cfg.model}`, tokenUsage: res.tokenUsage };
    }
    return {
      cases: repaired,
      addressed: findings.slice(0, 40).map((f) => f.title),
      clarifications: pending,
      revisionLog,
      via: `llm:${cfg.model}`,
      tokenUsage: res.tokenUsage,
    };
  } catch (err) {
    console.warn("[repair] 自动修复失败:", (err as Error).message);
    logSkillExecution({
      project_id: input.projectId ?? null,
      skill_name: `generate-testcase:repair${input.round ? `#${input.round}` : ""}`,
      input_json: JSON.stringify({ findings: findings.length, cases: cases.length }),
      output_json: `调用失败：${(err as Error).message.slice(0, 200)}`,
      duration_ms: 0,
      token_usage: 0,
    });
    return { cases: null, addressed: [], clarifications: [], tokenUsage: 0 };
  }
}

function unprotectedNote(uncovered: string[]): string {
  if (!uncovered.length) return "";
  return `### 未覆盖的测试点\n${uncovered.join("、")}\n（为它们补用例，作为 new_cases 输出；确实缺信息则登记待澄清项，不要编造。）\n`;
}
