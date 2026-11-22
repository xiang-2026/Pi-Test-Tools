// 服务端专用：读取 skills/<name>/SKILL.md，把技能的执行指令与输出 Schema 作为模型的 system prompt，
// 使每个阶段都按对应 Skill 的思考逻辑执行。SKILL.md 是技能的唯一事实来源，Pi 通道通过 additionalSkillPaths 加载同一目录。
// 本模块依赖 node:fs，只能被服务端模块（编排器）引用；客户端组件请使用 ./skills 中的纯元数据。

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { SKILL_BASE_PROMPT, type SkillDefinition } from "./skills";

/** 用例生成阶段技能的根目录（相对项目根），每个技能一个子目录：skills/<name>/SKILL.md。 */
export const STAGE_SKILLS_DIR = "skills";

/** 拓展技能根目录（用户新增技能，格式与内置一致）：skills-ext/<name>/SKILL.md。 */
export const EXTENDED_SKILLS_DIR = "skills-ext";

/** 阶段技能根目录的绝对路径（供 Pi 资源加载器与文件读取共用）。 */
export function stageSkillsRoot(): string {
  return join(process.cwd(), STAGE_SKILLS_DIR);
}

/** 拓展技能根目录的绝对路径；目录不存在时返回 null（Pi 资源加载器可据此跳过）。 */
export function extendedSkillsRoot(): string | null {
  const dir = join(process.cwd(), EXTENDED_SKILLS_DIR);
  return existsSync(dir) ? dir : null;
}

export interface LoadedSkill {
  description?: string;
  /** 去掉 frontmatter 之后的正文（执行指令 + 输出 Schema + 约束）。 */
  body: string;
}

// 生产环境缓存解析结果；开发环境每次重读，便于编辑 SKILL.md 后无需重启即可生效。
const cache = new Map<string, LoadedSkill | null>();
const useCache = process.env.NODE_ENV === "production";

function skillFilePath(name: string): string {
  return join(stageSkillsRoot(), name, "SKILL.md");
}

/** 技能文件的查找顺序：内置阶段技能目录 → 拓展技能目录（同名时内置优先）。 */
function skillFileCandidates(name: string): string[] {
  const extendedRoot = extendedSkillsRoot();
  const files = [skillFilePath(name)];
  if (extendedRoot) files.push(join(extendedRoot, name, "SKILL.md"));
  return files;
}

/** 解析 SKILL.md：拆出 frontmatter（name / description）与正文。 */
export function parseSkillFile(raw: string): LoadedSkill {
  const text = raw.replace(/\r\n/g, "\n");
  const m = text.match(/^---\n([\s\S]*?)\n---\n?/);
  if (!m) return { body: text.trim() };
  const meta: Record<string, string> = {};
  for (const line of m[1].split("\n")) {
    const idx = line.indexOf(":");
    if (idx > 0) meta[line.slice(0, idx).trim()] = line.slice(idx + 1).trim();
  }
  return { description: meta.description || undefined, body: text.slice(m[0].length).trim() };
}

/** 读取并解析技能文件；不存在或读取失败返回 null（调用方回退内置提示词）。 */
export function loadSkillFile(name: string): LoadedSkill | null {
  if (useCache && cache.has(name)) return cache.get(name) ?? null;
  let loaded: LoadedSkill | null = null;
  try {
    for (const file of skillFileCandidates(name)) {
      if (!existsSync(file)) continue;
      const parsed = parseSkillFile(readFileSync(file, "utf8"));
      if (parsed.body) {
        loaded = parsed;
        break;
      }
    }
  } catch (err) {
    console.warn(`[skill-loader] 读取 ${name}/SKILL.md 失败，回退内置提示词:`, (err as Error).message);
  }
  if (useCache) cache.set(name, loaded);
  return loaded;
}

/**
 * 阶段技能的 system prompt：优先使用 SKILL.md 正文，约束模型按该技能的执行指令思考并按输出 Schema 返回；
 * 文件缺失时回退到 skills.ts 的内置提示词，保证主链路不中断。
 */
export function skillSystemPrompt(skill: SkillDefinition): string {
  const loaded = loadSkillFile(skill.name);
  if (!loaded) return skill.systemPrompt;
  return [
    SKILL_BASE_PROMPT,
    `当前执行技能：${skill.name}。请严格按照下面的「执行指令」逐步思考，只使用输入中给出的信息，最终仅按「输出 Schema」返回 JSON。`,
    loaded.body,
  ].join("\n\n");
}

/** 技能提示词来源（可观测性）：skill-file 表示来自 SKILL.md，inline 表示回退到内置定义。 */
export function skillPromptSource(skill: SkillDefinition): "skill-file" | "inline" {
  return loadSkillFile(skill.name) ? "skill-file" : "inline";
}
