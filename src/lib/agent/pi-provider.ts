// Pi Coding Agent SDK 原生集成（AgentSession）。
// 启用方式：PI_AGENT=on。启用后阶段执行优先走 Pi Agent（原生 Skill 调用），
// 失败或未启用时由编排器回退到 HTTP LLM / 本地规则引擎。

import {
  createAgentSession,
  createCodemodeExtension,
  createMcpExtension,
  createToolSearchExtension,
  DefaultResourceLoader,
  getAgentDir,
  ModelRuntime,
  SessionManager,
  type AgentSession,
  type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { join } from "node:path";
import { getLlmConfig } from "./provider";
import { getSetting } from "../queries";
import { extendedSkillsRoot, stageSkillsRoot } from "./skill-loader";

export interface PiStatus {
  enabled: boolean;
  available: boolean;
  skills: string[];
  model: string | null;
  error?: string;
}

/** app_settings 中保存 Pi Agent 开关的键（设置页写入；未设置时回退 .env 的 PI_AGENT）。 */
export const PI_AGENT_SETTING_KEY = "pi_agent_enabled";

/**
 * Pi Agent 通道是否启用（默认开启）：设置页保存值优先（改完即生效，无需重启——编排器每次执行阶段时实时读取），
 * 未在设置页操作过时回退 .env 的 PI_AGENT；.env 也未显式配置为关闭时，默认开启。
 */
export function piEnabled(): boolean {
  try {
    const stored = getSetting(PI_AGENT_SETTING_KEY)?.trim().toLowerCase();
    if (stored === "on" || stored === "1" || stored === "true") return true;
    if (stored === "off" || stored === "0" || stored === "false") return false;
  } catch {
    // DB 未就绪（如构建期）时回退 env
  }
  const v = (process.env.PI_AGENT ?? "").trim().toLowerCase();
  // .env 显式声明关闭才关闭；未配置时默认开启
  if (v === "off" || v === "0" || v === "false") return false;
  return true;
}

/** 开关当前来源（排查用）：settings=设置页覆盖 / env=.env 默认 / default=默认开启。 */
export function piAgentSource(): "settings" | "env" | "default" {
  try {
    const stored = getSetting(PI_AGENT_SETTING_KEY)?.trim().toLowerCase();
    if (stored === "on" || stored === "off" || stored === "1" || stored === "0" || stored === "true" || stored === "false") return "settings";
  } catch {
    // DB 未就绪
  }
  return (process.env.PI_AGENT ?? "").trim() ? "env" : "default";
}

async function createLoader(cwd = process.cwd(), extraSkillPaths: string[] = []): Promise<DefaultResourceLoader> {
  // 用例生成阶段技能位于项目的 skills/ 目录（与 Web 侧 skill-loader 同源）；.pi/skills 与全局 agent 目录照常加载。
  // cwd 切换到知识库 Vault 时，项目 .pi/skills 不再位于 cwd 下，需要显式追加。
  // 拓展技能目录（skills-ext/）存在时同样交给资源加载器，用户新增的技能即可通过 /skill:<name> 调用。
  const paths = [stageSkillsRoot(), ...extraSkillPaths];
  const extended = extendedSkillsRoot();
  if (extended) paths.push(extended);
  // MCP 由 Pi 内置扩展提供：SDK 会话默认不加载内置扩展，必须显式注册。
  // codemode / tool_search 以「未激活」状态注册——只有 mcp.json 里 exposure 为 codemode / deferred
  // 的服务器接入时才会被自动激活，不影响现有的工具集。
  const loader = new DefaultResourceLoader({
    cwd,
    agentDir: getAgentDir(),
    additionalSkillPaths: paths,
    extensionFactories: [createMcpExtension(), createCodemodeExtension(), createToolSearchExtension()],
  });
  await loader.reload();
  return loader;
}

/** 发现 Pi 技能（来自 skills/、.pi/skills 与全局 agent 目录）。 */
export async function listPiSkills(): Promise<string[]> {
  const loader = await createLoader();
  const { skills } = loader.getSkills();
  return skills.map((s) => s.name);
}

/** 阶段会话的工具配置：仅生成阶段用到（受限知识库检索），其余阶段不传即保持原有工具集。 */
export interface PiSessionTools {
  customTools?: ToolDefinition[];
  /** allowlist：只启用这些工具（传了就等价于关闭其余工具）。 */
  tools?: string[];
}

async function withSession<T>(fn: (session: AgentSession) => Promise<T>, toolsConfig?: PiSessionTools): Promise<T> {
  const loader = await createLoader();
  const { session } = await createAgentSession({
    cwd: process.cwd(),
    resourceLoader: loader,
    sessionManager: SessionManager.inMemory(),
    ...(toolsConfig?.customTools?.length ? { customTools: toolsConfig.customTools } : {}),
    ...(toolsConfig?.tools?.length ? { tools: toolsConfig.tools } : {}),
  });
  // 触发 session_start：MCP 服务器在这一步连接（连接失败不阻塞主流程）。
  await session.bindExtensions({}).catch((err) => {
    console.warn("[pi] MCP/扩展绑定失败，继续以无 MCP 方式执行:", (err as Error).message);
  });
  try {
    return await fn(session);
  } finally {
    session.dispose();
  }
}

/**
 * 通过 Pi Agent 执行一次编排：以 `/skill:<name>` 原生调用技能，并附加上下文。
 * onDelta / onThinking 分别把正文与思考（thinking_delta）增量透传给 SSE 流。
 * toolsConfig 仅生成阶段使用（注入受限的 kb_search）；不传时行为与以往一致。
 */
export async function runPiSkill(
  skillName: string,
  contextText: string,
  onDelta?: (delta: string) => void,
  onThinking?: (delta: string) => void,
  toolsConfig?: PiSessionTools,
): Promise<{ text: string; model: string | null }> {
  return withSession(async (session) => {
    const unsubscribe = session.subscribe((event) => {
      if (event.type !== "message_update") return;
      const ae = event.assistantMessageEvent;
      if (!ae) return;
      if (ae.type === "text_delta") onDelta?.(ae.delta);
      else if (ae.type === "thinking_delta") onThinking?.((ae as { delta?: string }).delta ?? "");
    });
    try {
      // Pi 的 skill 命令以空格分隔参数；使用换行会导致 skill 名称匹配失败、不展开。
      await session.prompt(`/skill:${skillName} ${contextText}`);
      const text = session.getLastAssistantText() ?? "";
      const model = session.model ? (session.model.id ?? session.model.name ?? null) : null;
      return { text, model };
    } finally {
      unsubscribe();
    }
  }, toolsConfig);
}

/** 供「系统设置」展示的运行时状态。 */
export async function piStatus(): Promise<PiStatus> {
  const enabled = piEnabled();
  if (!enabled) return { enabled: false, available: false, skills: [], model: null };
  try {
    const skills = await listPiSkills();
    return await withSession(async (session) => ({
      enabled: true,
      available: true,
      skills,
      model: session.model ? (session.model.id ?? session.model.name ?? null) : null,
    }));
  } catch (err) {
    return { enabled: true, available: false, skills: [], model: null, error: (err as Error).message };
  }
}

// ---------- 知识库对话调试：Pi 原生 Agent ----------

const KB_CHAT_PROVIDER = "tcs-openai-compatible";

export interface ConfiguredPiSessionOptions {
  /** 会话工作目录；知识库技能传 Vault 根目录。 */
  cwd?: string;
  /** 自定义工具（知识库 kb_* 工具）。 */
  customTools?: ToolDefinition[];
  /** 允许启用的工具名；不传时沿用 noTools 的默认行为。 */
  tools?: string[];
  /** "all" 关闭全部默认工具，只保留显式启用的自定义工具。 */
  noTools?: "all" | "builtin";
  /** 思考档位（仅推理模型生效）：限制推理 token，避免烧满输出上限。 */
  thinkingLevel?: "low" | "medium" | "high";
}

/**
 * 用应用内激活的模型（OpenAI 兼容接口）构建 Pi AgentSession。
 * 默认不开放内置工具；知识库 Agent 通过 customTools 注入受沙箱约束的 kb_* 工具。
 */
export async function createConfiguredPiSession(
  options: ConfiguredPiSessionOptions = {},
): Promise<{ session: AgentSession; model: string }> {
  const cfg = getLlmConfig();
  if (!cfg.configured) throw new Error("未配置模型 API Key");

  const runtime = await ModelRuntime.create({ modelsPath: null, refreshOnCreate: false });
  // DeepSeek 系（api.deepseek.com）是推理模型：必须按 reasoning:true 注册，
  // SDK 才会下发思考控制参数（thinking / reasoning_effort）。按 reasoning:false 注册时
  // 模型默认开启深度思考，推理 token 会吃光 max_tokens（stopReason=length），
  // 表现为对话中途只剩半句、像「卡死」。思考档位 off 不可用（目录 off:null），用 low 限制推理量。
  const isDeepSeekFamily = /deepseek/i.test(cfg.model) || /deepseek/i.test(cfg.baseUrl);
  runtime.registerProvider(KB_CHAT_PROVIDER, {
    name: "Test Case Studio",
    baseUrl: cfg.baseUrl,
    apiKey: cfg.apiKey,
    api: "openai-completions",
    models: [
      {
        id: cfg.model,
        name: cfg.model,
        api: "openai-completions",
        type: "chat",
        input: ["text"],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        reasoning: isDeepSeekFamily,
        ...(isDeepSeekFamily
          ? { thinkingLevelMap: { off: null, low: "low", medium: null, high: "high", max: "max" } }
          : {}),
        contextWindow: Number(process.env.PI_CONTEXT_WINDOW ?? (isDeepSeekFamily ? 128000 : 32000)),
        maxTokens: Number(process.env.PI_MAX_TOKENS ?? 16384),
      },
    ],
  });
  const model = runtime.getModel(KB_CHAT_PROVIDER, cfg.model);
  if (!model) throw new Error(`模型 ${cfg.model} 注册失败`);

  const cwd = options.cwd ?? process.cwd();
  const extraSkillPaths = cwd === process.cwd() ? [] : [join(process.cwd(), ".pi", "skills")];
  const loader = await createLoader(cwd, extraSkillPaths);
  const { session } = await createAgentSession({
    cwd,
    resourceLoader: loader,
    sessionManager: SessionManager.inMemory(),
    modelRuntime: runtime,
    model,
    noTools: options.noTools ?? "all",
    ...(options.tools?.length ? { tools: options.tools } : {}),
    ...(options.customTools?.length ? { customTools: options.customTools } : {}),
    ...(options.thinkingLevel ? { thinkingLevel: options.thinkingLevel } : {}),
  });
  await session.bindExtensions({}).catch((err) => {
    console.warn("[pi] MCP/扩展绑定失败，继续以无 MCP 方式执行:", (err as Error).message);
  });
  return { session, model: cfg.model };
}

/**
 * 以 `/skill:<name>` 调起 Pi 原生 Agent，使用应用内激活模型流式返回；
 * onDelta / onThinking 分别透传正文与推理增量。失败时由调用方降级。
 */
export async function runPiSkillWithModel(
  skillName: string,
  contextText: string,
  onDelta?: (delta: string) => void,
  onThinking?: (delta: string) => void,
): Promise<{ text: string; model: string }> {
  const { session, model } = await createConfiguredPiSession();
  const unsubscribe = session.subscribe((event) => {
    if (event.type !== "message_update") return;
    const assistantEvent = event.assistantMessageEvent;
    if (!assistantEvent) return;
    if (assistantEvent.type === "text_delta") onDelta?.(assistantEvent.delta);
    else if (assistantEvent.type === "thinking_delta") {
      onThinking?.((assistantEvent as { delta?: string }).delta ?? "");
    }
  });
  try {
    await session.prompt(`/skill:${skillName} ${contextText}`);
    return { text: session.getLastAssistantText() ?? "", model };
  } finally {
    unsubscribe();
    session.dispose();
  }
}

/** 知识库对话调试：保留原入口，内部复用通用 Skill 调用。 */
export async function runPiKnowledgeChat(
  skillName: string,
  contextText: string,
  onDelta?: (delta: string) => void,
): Promise<{ text: string; model: string }> {
  return runPiSkillWithModel(skillName, contextText, onDelta);
}

/** 可用 Skill 及其描述（供对话页的 Skill 选择器展示）。 */
export async function listPiSkillDetails(): Promise<Array<{ name: string; description: string }>> {
  const loader = await createLoader();
  const { skills } = loader.getSkills();
  return skills.map((s) => ({ name: s.name, description: s.description }));
}
