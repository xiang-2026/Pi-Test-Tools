// 技能目录（服务端）：汇总技能并标注分类，供「系统设置 → 技能」的卡片目录展示。
// 分类对齐 Cherry Studio 技能页（all / system / builtin 三个 scope 的做法）：
// - 内置 · 工作流阶段：skills/<name>/SKILL.md（用例生产七个阶段，PRD §9.1）；
// - 内置 · 知识库：.pi/skills/<name>/SKILL.md（ai-knowledge-base / kb-chat / obsidian 等）；
// - 拓展：skills-ext/<name>/SKILL.md——用户新增技能的约定目录，格式与内置一致，
//   skill-loader 与 Pi 资源加载器都会加载该目录，因此拓展技能同样可以通过 /skill:<name> 调用。
// 描述一律优先取 SKILL.md frontmatter 的 description，缺失时回退到 skills.ts 的内置元数据。

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parseSkillFile } from "./skill-loader";
import { SKILLS, SKILL_LIST } from "./skills";

export type SkillCategory = "builtin" | "extended";
export type SkillGroup = "workflow" | "knowledge" | "extended";

export interface SkillCatalogEntry {
  name: string;
  description: string;
  /** Pi 原生调用方式（/skill:<name>）。 */
  invocation: string;
  category: SkillCategory;
  group: SkillGroup;
  groupLabel: string;
}

export interface SkillCatalog {
  workflow: SkillCatalogEntry[];
  knowledge: SkillCatalogEntry[];
  extended: SkillCatalogEntry[];
  /** 拓展技能目录的绝对路径（空态指引用）。 */
  extendedDir: string;
  /** 拓展技能目录是否已存在。 */
  extendedDirExists: boolean;
}

export const EXTENDED_SKILLS_DIR = "skills-ext";
const KNOWLEDGE_SKILLS_DIR = join(".pi", "skills");
const GROUP_LABELS: Record<SkillGroup, string> = {
  workflow: "工作流阶段",
  knowledge: "知识库",
  extended: "拓展",
};

function listSkillDirs(root: string): string[] {
  if (!existsSync(root)) return [];
  try {
    return readdirSync(root, { withFileTypes: true })
      .filter((e) => e.isDirectory())
      .map((e) => e.name)
      .sort();
  } catch {
    return [];
  }
}

function describe(root: string, name: string, fallback: string): string {
  const file = join(root, name, "SKILL.md");
  if (!existsSync(file)) return fallback;
  try {
    return parseSkillFile(readFileSync(file, "utf8")).description || fallback;
  } catch {
    return fallback;
  }
}

/** 汇总技能目录。纯文件系统读取（SQLite 本地库同级别开销），设置页进入技能分区时调用。 */
export function getSkillCatalog(): SkillCatalog {
  const cwd = process.cwd();
  const workflowRoot = join(cwd, "skills");
  const knowledgeRoot = join(cwd, KNOWLEDGE_SKILLS_DIR);
  const extendedRoot = join(cwd, EXTENDED_SKILLS_DIR);

  // confirm 是流程终态标记而非技能（无 SKILL.md），不进技能目录。
  const workflow: SkillCatalogEntry[] = SKILL_LIST.filter((skill) => skill.name !== "confirm").map((skill) => ({
    name: skill.name,
    description: describe(workflowRoot, skill.name, SKILLS[skill.stage].description),
    invocation: `/skill:${skill.name}`,
    category: "builtin",
    group: "workflow",
    groupLabel: GROUP_LABELS.workflow,
  }));

  const knowledge: SkillCatalogEntry[] = listSkillDirs(knowledgeRoot).map((name) => ({
    name,
    description: describe(knowledgeRoot, name, "知识库内置技能"),
    invocation: `/skill:${name}`,
    category: "builtin",
    group: "knowledge",
    groupLabel: GROUP_LABELS.knowledge,
  }));

  const extended: SkillCatalogEntry[] = listSkillDirs(extendedRoot).map((name) => ({
    name,
    description: describe(extendedRoot, name, "用户拓展技能"),
    invocation: `/skill:${name}`,
    category: "extended",
    group: "extended",
    groupLabel: GROUP_LABELS.extended,
  }));

  return {
    workflow,
    knowledge,
    extended,
    extendedDir: extendedRoot,
    extendedDirExists: existsSync(extendedRoot),
  };
}
