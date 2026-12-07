// 生成阶段的知识库补充检索工具（受限）。
//
// 背景：检索增强阶段的命中是一次性注入的（下游只带 RAG_TOP_K 条 + 内联进功能点的结论），
// 之后生成用例时模型无法回头查证——遇到「这条规则的真实入口在哪」「这个状态流转有没有历史坑」
// 只能凭摘要推测或写 [待确认]。这里给 Pi 通道一个受限的 kb_search，让模型按需取证据。
//
// 三条硬约束（防止变成开放式 Agent 漫游）：
// 1. 次数上限（默认 3 次）：每次都是一次向量 + 关键词检索，次数即成本与延迟；
// 2. 返回条数与正文长度封顶：结果直接进上下文，不做二次摘要；
// 3. 只读：不写库、不写文件。检索不到如实返回「无」，模型不得据此编造。
// 无工具调用能力的通道（HTTP LLM / 本地引擎）不注入该工具，保持原有一次性注入。

import { Type } from "typebox";
import { defineTool, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import { searchKnowledge } from "../knowledge";

export const STAGE_KB_SEARCH_TOOL = "kb_search";

export interface StageKbSearchToolset {
  tool: ToolDefinition;
  /**
   * 实际返回给模型的来源（RetrievedKnowledge.source 原文）。
   * 编排层把它并入阶段的可引用来源索引——模型既然看到了，门禁就必须认可，否则会被误判为编造。
   */
  usedSources: string[];
}

export interface StageKbSearchOptions {
  projectId: string;
  /** 检索次数上限（默认 3）。 */
  maxCalls?: number;
  /** 单次返回条数（默认 5）。 */
  topK?: number;
  /** 单条正文长度上限（默认 800 字，历史用例含操作步骤，比页面分块需要更长）。 */
  contentLimit?: number;
}

function textResult(text: string, details: Record<string, unknown> = {}) {
  return { content: [{ type: "text" as const, text }], details };
}

/**
 * 创建生成阶段使用的知识库检索工具。
 * 每个阶段的 Pi 会话独立创建，因此调用计数天然是「本阶段内」的。
 */
export function createStageKbSearchTool(options: StageKbSearchOptions): StageKbSearchToolset {
  const maxCalls = Math.max(1, options.maxCalls ?? 3);
  const topK = Math.max(1, options.topK ?? 5);
  const contentLimit = Math.max(200, options.contentLimit ?? 800);
  const usedSources: string[] = [];
  let calls = 0;

  const tool = defineTool({
    name: STAGE_KB_SEARCH_TOOL,
    label: "检索项目知识库",
    description:
      `检索本项目关联的知识库（历史用例的真实操作路径、业务规则、接口与字段说明、历史缺陷）。` +
      `当注入的知识不足以确定入口位置、字段约束、状态流转或异常提示时，用它补充查证。` +
      `最多调用 ${maxCalls} 次；检索结果为空表示知识库确实没有，不要据此编造，按 [待确认] 处理。`,
    parameters: Type.Object({
      query: Type.String({ description: "检索词：模块名 + 功能名 + 要查的具体规则/字段/状态，空格分隔" }),
    }),
    async execute(_id, params) {
      const query = String(params.query ?? "").trim();
      if (!query) {
        return textResult("检索词为空。请给出模块名、功能名或要查证的具体规则后再检索。", { count: 0 });
      }
      if (calls >= maxCalls) {
        return textResult(
          `本次阶段的检索次数已用尽（上限 ${maxCalls} 次）。请基于已有信息继续生成；缺依据的规则按 [待确认] 处理，不要编造。`,
          { count: 0, exhausted: true },
        );
      }
      calls += 1;
      let hits;
      try {
        hits = await searchKnowledge(options.projectId, query, topK, contentLimit);
      } catch (err) {
        return textResult(`知识库检索失败（${(err as Error).message}）。请按无依据处理，不要编造。`, { count: 0, error: true });
      }
      if (!hits.length) {
        return textResult(
          `未检索到与「${query}」相关的内容（已用 ${calls}/${maxCalls} 次）。可换用模块名、功能名或更短的关键词再试；仍无结果时按 [待确认] 处理。`,
          { count: 0, remaining: maxCalls - calls },
        );
      }
      for (const hit of hits) if (hit.source) usedSources.push(hit.source);
      const lines = hits.map((hit, i) => {
        const where = [hit.knowledge_base, hit.page, hit.heading_path?.join(" > ")].filter(Boolean).join(" · ");
        return [
          `${i + 1}. 来源：${hit.source}${hit.kind ? `（${hit.kind}）` : ""}${where ? `｜${where}` : ""}`,
          hit.content,
        ].join("\n");
      });
      return textResult(
        `检索到 ${hits.length} 条（已用 ${calls}/${maxCalls} 次）。来源可直接原样写进 source_knowledge：\n\n${lines.join("\n\n")}`,
        { count: hits.length, remaining: maxCalls - calls },
      );
    },
  });

  return { tool, usedSources };
}
