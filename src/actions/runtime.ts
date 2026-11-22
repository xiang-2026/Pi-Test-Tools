"use server";

import { getLlmConfig } from "@/lib/agent/provider";
import { listPiSkillDetails, piEnabled } from "@/lib/agent/pi-provider";
import { SKILL_LIST } from "@/lib/agent/skills";
import { getSkillCatalog, type SkillCatalog } from "@/lib/agent/skill-catalog";
import { PI_AGENT_SETTING_KEY, piAgentSource } from "@/lib/agent/pi-provider";
import { setSetting } from "@/lib/queries";

export interface RuntimeConfig {
  provider: string;
  model: string;
  baseUrl: string;
  configured: boolean;
  /** 当前模型来自「模型管理」的激活模型（而非 .env 默认值）。 */
  fromModelRegistry: boolean;
  piSdkPath?: string;
  piAgentEnabled: boolean;
  /** 开关来源：settings=设置页覆盖 / env=.env 默认 / default=默认开启。 */
  piAgentSource: "settings" | "env" | "default";
  skills: string[];
}

// 「系统设置」展示用的运行时信息，打开弹窗时按需加载。
export async function getRuntimeConfigAction(): Promise<RuntimeConfig> {
  const cfg = getLlmConfig();
  return {
    provider: cfg.provider,
    model: cfg.model,
    baseUrl: cfg.baseUrl,
    configured: cfg.configured,
    fromModelRegistry: Boolean(cfg.fromModelRegistry),
    piSdkPath: cfg.piSdkPath,
    piAgentEnabled: piEnabled(),
    piAgentSource: piAgentSource(),
    skills: SKILL_LIST.map((s) => s.name),
  };
}

/**
 * 保存 Pi Agent 开关（设置页 Switch）。写入 app_settings 后立即生效：
 * 编排器每次执行阶段时实时读取 piEnabled()，无需重启服务。
 */
export async function savePiAgentEnabledAction(enabled: boolean): Promise<void> {
  setSetting(PI_AGENT_SETTING_KEY, enabled ? "on" : "off");
}

export interface PiSkillOption {
  name: string;
  description: string;
}

/** Pi 资源加载器发现的 Skill（供知识库对话页的引用选择器使用）。 */
export async function fetchPiSkillsAction(): Promise<PiSkillOption[]> {
  return listPiSkillDetails();
}

/** 技能目录（内置=工作流阶段/知识库，拓展=skills-ext/ 用户新增），供设置页卡片目录展示。 */
export async function getSkillCatalogAction(): Promise<SkillCatalog> {
  return getSkillCatalog();
}
