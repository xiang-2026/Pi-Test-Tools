// 知识库脚手架：CLAUDE.md（使用规则）与 README.md（知识总索引）的统一生成入口。
// 供 kb_propose_init 工具与「新建知识库」后台初始化共用，避免两处模板漂移。

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { writeVaultFile, type KbVault } from "./vault";

/** 平台生成标记：只有带此标记的 README 才允许在同步后自动刷新索引，避免覆盖用户手写内容。 */
export const KB_SCAFFOLD_MARKER = "<!-- generated-by: tcs-kb-scaffold -->";

export interface KbScaffoldPage {
  path: string;
  title: string;
}

export function buildKbRules(input: { name: string; projectName?: string | null }): string {
  const project = input.projectName?.trim() || "本项目";
  return `${KB_SCAFFOLD_MARKER}
# ${input.name} · 智能体使用规则

本文件约束所有在本知识库（Vault）中工作的会话。执行任何检索、问答、编写、分析任务前，先读本文件与 \`README.md\` 索引。

## 一、通用执行规则

- 执行前先定位主题所属模块，检索 \`Wiki/项目功能模块/\` 下对应笔记；缺失内容标注「未找到、需补充」，禁止编造。
- 回答基于库内事实，结论先行、事实与推断分开；关键结论附 \`[[页面]]\` 或文件路径来源。
- 本知识库服务 ${project} 的完整研发流程：需求澄清、方案设计、开发实现、测试验证、缺陷分析与经验沉淀。

## 二、编辑与新增规则

- 先查重再定「更新」或「新增」：既有笔记能承载就更新，确无承载才新建。
- 沉淀路由：
  - 模块相关 → \`Wiki/项目功能模块/<模块>.md\`
  - 跨模块通用规则 → \`Wiki/全局规则/<规则>.md\`
  - 项目级资料与环境 → \`Wiki/相关文档/<文档>.md\`（按需创建）
  - 测试资产 → \`Wiki/测试相关/<测试计划|测试用例>.md\`（按需创建）
  - 原始素材 → \`Raw/\`（只读，只进不出）
- 写入前必须通过 \`kb_propose_write\` 提交提案，展示目标路径、操作类型、完整正文与索引连带更新，经用户确认后才落盘。
- 任何新增 / 修改 / 删除后，必须同步更新 \`README.md\` 对应条目，禁止出现未登记的孤儿知识。
- 缺失信息用「待补充 / 待确认」标注，不补写未经证实的关键事实。

## 三、检索规则

- 定位主题所属模块，优先检索 \`Wiki/项目功能模块/<模块>.md\`。
- 结合 \`Wiki/全局规则/\` 补全上下文；\`Wiki/相关文档/\`、\`Wiki/测试相关/\` 存在时一并检索（均按需创建）。
- 检索命中后跟进双链关联，补全模块之间的业务依赖与上下游关系。
- 跨库问题分别读取各库规则，答案区分来源；本环境一次只服务一个知识库。

## 四、Obsidian 文件关联规则

- 笔记之间用 \`[[双链]]\` 关联，用 \`#标签\` 标注分类。
- 每条知识注明来源（需求文档名 / 缺陷单号 / 接口文档等）。
- 日期格式统一为 \`YYYY-MM-DD\`；结构化知识优先用表格。
- 遵循 Obsidian Flavored Markdown：双链、callout、frontmatter 属性、\`![[embed]]\`。

## 五、测试相关规则

- 测试计划、测试用例、测试环境等沉淀到 \`Wiki/测试相关/\` 对应笔记（该目录按需创建）。
- 输出测试文档（用例等）前，依次检索该模块笔记的：业务规则 → 操作路径 → 字段约束，并叠加适用的全局规则与既有测试用例，作为设计依据。
- 生成测试用例时必须同时补全功能场景之间的业务关联。

## 六、保护区域

- 默认不修改 \`.obsidian/\`、视图配置与插件配置。
- 不修改知识库之外的任何路径；\`Raw/\` 只读。
`;
}

/** 分类目录：页面路径首段 → 索引分组。根目录页面单独归入「根目录」。 */
function indexGroupOf(path: string): string {
  const segments = path.replace(/\\/g, "/").split("/").filter(Boolean);
  return segments.length > 1 ? segments[0] : "根目录";
}

function indexLink(page: KbScaffoldPage): string {
  const target = page.path.replace(/\.(md|markdown)$/i, "");
  return `[[${target}|${page.title || target}]]`;
}

export function buildKbIndex(input: {
  name: string;
  projectName?: string | null;
  description?: string | null;
  pages?: KbScaffoldPage[];
}): string {
  const project = input.projectName?.trim() || "本项目";
  const desc = input.description?.trim() || "暂无描述";
  const pages = (input.pages ?? []).filter((page) => {
    const path = page.path.replace(/\\/g, "/");
    if (!path || path.startsWith("_source/") || path.startsWith("Raw/")) return false;
    return !["README.md", "CLAUDE.md", "AGENTS.md"].includes(path);
  });

  const grouped = new Map<string, KbScaffoldPage[]>();
  for (const page of pages) {
    const group = indexGroupOf(page.path);
    const list = grouped.get(group);
    if (list) list.push(page);
    else grouped.set(group, [page]);
  }

  const indexRows = pages.length
    ? [...grouped.entries()]
        .sort(([a], [b]) => a.localeCompare(b))
        .flatMap(([group, list]) =>
          list
            .slice()
            .sort((a, b) => a.path.localeCompare(b.path))
            .map((page) => `| ${group} | ${indexLink(page)} | 已入库 | #${group === "根目录" ? "根目录" : group} |`),
        )
    : [
        "| 项目功能模块 | （待补充） | 待补充 | #模块 |",
        "| 全局规则 | （待补充） | 待补充 | #全局规则 |",
      ];

  return `${KB_SCAFFOLD_MARKER}
# ${input.name} · 知识总索引

## 一、项目定义与目录说明

- **项目定位**：${project}。${desc}
- **Raw/**：原始素材（需求文档 / PRD、接口文档、UI 设计稿、会议纪要、线上日志等），只读，只进不出。
- **Wiki/项目功能模块/**：各功能模块的业务知识，每个模块一个 md，包含业务规则、操作路径、字段约束。
- **Wiki/全局规则/**：跨模块通用的规则与规范（通用业务规则、字段规范、权限模型、命名规范等）。
- **Wiki/相关文档/**（按需创建）：项目级参考文档与环境信息（系统架构、技术方案、接口规范、各环境信息）。
- **Wiki/测试相关/**（按需创建）：测试资产（测试计划、测试用例、测试环境等）。

## 二、索引登记

| 分类 | 笔记 | 状态 | 标签 |
| --- | --- | --- | --- |
${indexRows.join("\n")}

> 新增或更新笔记后，必须在此登记 \`[[双链]]\` 并把状态改为「已入库」。

## 三、关联关系

- （待补充）用 \`[[双链]]\` 描述模块之间的依赖关系，以及全局规则适用于哪些模块。

## 四、新模块条目模板

\`\`\`markdown
### <模块名称>

- 路径：\`Wiki/项目功能模块/<模块>.md\`
- 状态：待补充 / 已入库
- 标签：#模块
- 关联：[[相关模块]]、[[相关规则]]
- 来源：<需求文档名 / 缺陷单号 / 接口文档>
\`\`\`
`;
}

export interface EnsureKbScaffoldResult {
  rulesFile: string | null;
  rulesCreated: boolean;
  indexCreated: boolean;
  indexRefreshed: boolean;
}

function readIfExists(abs: string): string | null {
  try {
    return existsSync(abs) ? readFileSync(abs, "utf8") : null;
  } catch {
    return null;
  }
}

/**
 * 确保规则文件与索引文件存在；索引仅在「缺失」或「平台生成」时刷新。
 * 用户手写 / 已由技能生成的 README（无平台标记）不会被覆盖。
 */
export function ensureKbScaffold(vault: KbVault, pages: KbScaffoldPage[] = []): EnsureKbScaffoldResult {
  let rulesFile: string | null = vault.rulesName;
  let rulesCreated = false;
  if (!rulesFile) {
    rulesFile = "CLAUDE.md";
    writeVaultFile(
      vault,
      rulesFile,
      buildKbRules({ name: vault.kb.name, projectName: vault.kb.project_name }),
    );
    rulesCreated = true;
  }

  const indexAbs = join(vault.root, "README.md");
  const existing = readIfExists(indexAbs);
  const generated = existing?.includes(KB_SCAFFOLD_MARKER) ?? false;
  let indexCreated = false;
  let indexRefreshed = false;
  if (!existing) {
    writeVaultFile(
      vault,
      "README.md",
      buildKbIndex({
        name: vault.kb.name,
        projectName: vault.kb.project_name,
        description: vault.kb.description,
        pages,
      }),
    );
    indexCreated = true;
  } else if (generated) {
    writeVaultFile(
      vault,
      "README.md",
      buildKbIndex({
        name: vault.kb.name,
        projectName: vault.kb.project_name,
        description: vault.kb.description,
        pages,
      }),
    );
    indexRefreshed = true;
  }

  return { rulesFile, rulesCreated, indexCreated, indexRefreshed };
}
