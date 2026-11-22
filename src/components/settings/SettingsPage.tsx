"use client";

import { useCallback, useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import Modal from "@/components/ui/Modal";
import Popconfirm from "@/components/ui/Popconfirm";
import Select from "@/components/ui/Select";
import Switch from "@/components/ui/Switch";
import ComboboxSelect from "@/components/ui/Combobox";
import Checkbox from "@/components/ui/Checkbox";
import NavIcon, { type NavIconName } from "@/components/layout/NavIcon";
import { BigModelLogo, DeepSeekLogo, QwenLogo, SiliconFlowLogo } from "@/components/models/ProviderLogos";
import WorkflowStageConfigSection from "@/components/dashboard/WorkflowStageConfigSection";
import { useToast } from "@/components/ui/Toast";
import { getRuntimeConfigAction, getSkillCatalogAction, savePiAgentEnabledAction, type RuntimeConfig } from "@/actions/runtime";
import type { SkillCatalog, SkillCatalogEntry, SkillGroup } from "@/lib/agent/skill-catalog";
import { getMcpConfigAction, saveMcpConfigAction, validateMcpConfigAction } from "@/actions/mcp";
import { MCP_CONFIG_TEMPLATE, type McpConfigSnapshot , updateMcpServerEntry, type McpServerEntryInput, type McpServerView } from "@/lib/mcp-shared";
import {
  fetchKbOverviewDescAction,
  fetchKbSuggestionsAction,
  saveKbOverviewDescAction,
  saveKbSuggestionsAction,
} from "@/actions/knowledge";
import { fetchKbSettingsAction, saveKbVisionLimitAction, type KbSettings } from "@/actions/kb-settings";
import {
  clearMinerUTokenAction,
  detectMarkItDownAction,
  fetchParseSettingsAction,
  saveMinerUTokenAction,
  saveParseMethodAction,
  saveParseScopesAction,
  testMinerUTokenAction,
  type ParseSettings,
} from "@/actions/parse-settings";
import { MARKITDOWN_INSTALL_HINT, PARSE_METHODS, PARSE_SCOPES, type ParseMethod, type ParseScopeId } from "@/lib/parse/scopes";
import type { SettingsSectionId } from "@/lib/settings-sections";
import {
  deleteModelAction,
  fetchModelsAction,
  saveModelAction,
  setActiveModelAction,
  syncModelsAction,
  testModelAction,
  type ClientModel,
  type TestModelResult,
} from "@/actions/models";

// 系统设置整页（/settings）：对齐 ZCode 设置页——左侧独立导航（返回 + 分组菜单），
// 右侧居中内容列 + 分区大标题；行内「标签+说明」在左、值/控件右对齐，资源列表用圆角容器 + 行分隔。
type SectionId = SettingsSectionId;

const MINERU_TOKEN_URL = "https://mineru.net/apiManage/token";

// 解析方式下拉仅提供两种可选引擎；内置本地解析只作为失败回退，不单独可选。选中后按钮回显该项文案。
const PARSE_METHOD_OPTIONS: Array<{ value: ParseMethod; label: string }> = [
  { value: "markitdown", label: "MarkItDown（默认）" },
  { value: "mineru", label: "MinerU（三方）" },
];

// 文档处理左侧列表：只展示可选引擎（内置本地解析不可选——仅入口未启用时后台使用，不在列表中展示）
const PARSE_NAV_METHODS = PARSE_METHODS.filter((m) => m.id !== "local");

// 文档处理左侧列表项的小标签：MarkItDown 为内置兜底引擎，MinerU 为三方云服务
const PARSE_NAV_TAGS: Partial<Record<ParseMethod, string>> = {
  markitdown: "内置/兜底",
  mineru: "三方",
};

// 知识库主从布局：左栏条目与 detail 头卡信息
const KB_VIEWS: Array<{ id: "vision" | "desc" | "sugg"; group: string; label: string; icon: NavIconName; sub: string }> = [
  { id: "vision", group: "检索", label: "检索图片上限", icon: "image", sub: "用例生成·知识库检索阶段" },
  { id: "desc", group: "界面文案", label: "知识库概览描述", icon: "text", sub: "知识库详情页·概览面板" },
  { id: "sugg", group: "界面文案", label: "对话预置提示词", icon: "message", sub: "知识库问答·输入框下方" },
];

// Pi Agent 主从布局：左栏条目与 detail 头卡信息
const AGENT_VIEWS: Array<{ id: "channel" | "compare"; group: string; label: string; icon: NavIconName; sub: string }> = [
  { id: "channel", group: "通道", label: "Agent 通道", icon: "bot", sub: "阶段执行三级降级的优先通道（Pi SDK）" },
  { id: "compare", group: "说明", label: "通道对比", icon: "book", sub: "未开启 / 开启的能力差异" },
];

// Skills 主从布局：左栏分类条目的图标与 detail 头卡信息（左栏只列分类，技能卡片在右侧网格展示）
const SKILL_GROUP_ICONS: Record<SkillGroup, NavIconName> = { workflow: "production", knowledge: "knowledge", extended: "puzzle" };
const SKILL_GROUP_LABELS: Record<SkillGroup, string> = { workflow: "工作流阶段", knowledge: "知识库", extended: "拓展" };
const SKILL_GROUP_SUBS: Record<SkillGroup, string> = {
  workflow: "内置 · 用例生产七阶段技能（skills/）",
  knowledge: "内置 · 知识库技能（.pi/skills/）",
  extended: "用户新增技能（skills-ext/），格式与内置一致",
};

// 文档处理主从布局：左侧列表每项的图标（local 项仅为类型完整性，不会展示）
const PARSE_VIEW_ICONS: Record<ParseMethod, NavIconName> = {
  markitdown: "file",
  mineru: "flask",
  local: "wrench",
};

// 文档处理主从布局：detail 头卡副标题（一句话定位，详细描述在卡片正文中；local 项仅为类型完整性）
const PARSE_VIEW_SUBS: Record<ParseMethod, string> = {
  markitdown: "微软开源 · 本机 Python 运行",
  mineru: "OpenDataLab 云端 API",
  local: "pdfjs + mammoth · 无外部依赖",
};

const NAV_GROUPS: Array<{ title: string; items: Array<{ id: SectionId; label: string; icon: NavIconName }> }> = [
  {
    title: "基础",
    items: [
      { id: "model", label: "模型服务", icon: "models" },
      { id: "workflow", label: "用例 Flow 设置", icon: "production" },
    ],
  },
  {
    title: "工具",
    items: [
      { id: "parse", label: "文档处理", icon: "paperclip" },
      { id: "knowledge", label: "知识库", icon: "knowledge" },
      { id: "agent", label: "Pi Agent", icon: "production" },
      { id: "skills", label: "Skills 技能", icon: "testcases" },
      { id: "mcp", label: "MCP 服务器", icon: "knowledge" },
    ],
  },
];

interface ModelForm {
  id: string | null;
  name: string;
  model: string;
  baseUrl: string;
  apiKey: string;
  presetId: string;
}

// MCP 服务器表单（添加 / 编辑共用）：transport=stdio 用 command+args，http 用 url。
interface McpServerForm {
  originalName: string | null;
  name: string;
  transport: "stdio" | "http";
  command: string;
  url: string;
  argsText: string;
  exposure: string;
  enabled: boolean;
}

// 选中模型的行内编辑草稿：apiKeyInput 只承载「新输入的 Key」，留空=沿用已保存值（服务端语义）。
interface ModelDraft {
  id: string;
  name: string;
  model: string;
  baseUrl: string;
  apiKeyInput: string;
  presetId: string;
}

const EMPTY_MODEL_FORM: ModelForm = {
  id: null,
  name: "",
  model: "",
  baseUrl: "",
  apiKey: "",
  presetId: "custom",
};

// 内置模型供应商预设：在「供应商」下拉中选择后自动填充名称、默认模型与 OpenAI 兼容接口地址。
interface ModelProviderPreset {
  id: string;
  name: string;
  model: string;
  models: string[];
  baseUrl: string;
  docsUrl: string;
  apiKeyUrl?: string;
  apiKeyHint: string;
}

const MODEL_PROVIDER_PRESETS: ModelProviderPreset[] = [
  {
    id: "deepseek",
    name: "DeepSeek",
    model: "deepseek-flash",
    models: ["deepseek-flash", "deepseek-v4-pro", "deepseek-chat"],
    baseUrl: "https://api.deepseek.com",
    docsUrl: "https://api-docs.deepseek.com/zh-cn/",
    apiKeyUrl: "https://platform.deepseek.com/api_keys",
    apiKeyHint: "sk-...（在 DeepSeek 平台创建）",
  },
  {
    id: "qwen",
    name: "千问 Qwen",
    model: "qwen3.8-max",
    models: ["qwen3.8-max"],
    baseUrl: "https://maas.qianwenaiapi.com/compatible-mode/v1",
    docsUrl: "https://platform.qianwenai.com/docs/developer-guides/getting-started/first-api-call",
    apiKeyHint: "sk-ws-...（在千问AI平台创建）",
  },
  {
    id: "siliconflow",
    name: "硅基流动 SiliconFlow",
    model: "deepseek-ai/DeepSeek-V4-Flash",
    models: ["deepseek-ai/DeepSeek-V4-Flash", "moonshotai/Kimi-K2.7-Code"],
    baseUrl: "https://api.siliconflow.cn/v1",
    docsUrl: "https://docs.siliconflow.cn/",
    apiKeyUrl: "https://cloud.siliconflow.cn/me/account/ak",
    apiKeyHint: "sk-...（在硅基流动平台创建）",
  },
  {
    id: "bigmodel",
    name: "智谱 BigModel",
    model: "GLM-5.3",
    models: ["GLM-5.3", "GLM-5.3-Flash", "GLM-5", "GLM-4.7-Flash"],
    baseUrl: "https://open.bigmodel.cn/api/paas/v4",
    docsUrl: "https://docs.bigmodel.cn/cn/guide/start/model-overview",
    apiKeyUrl: "https://bigmodel.cn/usercenter/proj-mgmt/apikeys",
    apiKeyHint: "api_key.secret（在智谱开放平台创建）",
  },
];

/** 按接口地址匹配内置供应商（含 /v1 等路径前缀），用于回填表单与展示供应商 Logo。 */
function presetForBaseUrl(baseUrl: string): ModelProviderPreset | undefined {
  if (!baseUrl) return undefined;
  return MODEL_PROVIDER_PRESETS.find(
    (p) => baseUrl === p.baseUrl || baseUrl.startsWith(`${p.baseUrl}/`),
  );
}

/** 内置供应商 Logo；未匹配到预设时回退通用模型图标。 */
function providerLogo(presetId: string | undefined, size: number) {
  if (presetId === "deepseek") return <DeepSeekLogo size={size} />;
  if (presetId === "qwen") return <QwenLogo size={size} />;
  if (presetId === "siliconflow") return <SiliconFlowLogo size={size} />;
  if (presetId === "bigmodel") return <BigModelLogo size={size} />;
  return <NavIcon name="models" size={size} />;
}

// 状态点：绿色=正常，灰色=未启用/未配置
function StatusDot({ ok }: { ok: boolean }) {
  return <span className={`settings-dot${ok ? " ok" : ""}`} aria-hidden />;
}

// 技能卡片（Cherry 技能目录的卡片样式）：图标 + 名称 + 分类标签 + 描述 + 调用方式。
function renderSkillCard(entry: SkillCatalogEntry) {
  return (
    <div key={entry.name} className="skill-card" title={entry.description}>
      <div className="skill-card-head">
        <span className="skill-card-ico"><NavIcon name="sparkles" size={14} /></span>
        <span className="skill-card-name">{entry.name}</span>
        <span className={`skill-card-tag${entry.category === "extended" ? " ext" : ""}`}>{entry.groupLabel}</span>
      </div>
      <div className="skill-card-desc">{entry.description}</div>
      <code className="skill-card-inv">{entry.invocation}</code>
    </div>
  );
}

function Row({
  label,
  desc,
  children,
}: {
  label: string;
  desc?: string;
  children: React.ReactNode;
}) {
  return (
    <div className="settings-row">
      <div className="settings-row-main">
        <div className="settings-row-label">{label}</div>
        {desc && <div className="settings-row-desc">{desc}</div>}
      </div>
      <div className="settings-row-value">{children}</div>
    </div>
  );
}

// 系统设置整页。配置在挂载时拉取；初始分区来自 URL（?section=），切换分区时同步回 URL 以便直达与刷新保持。
export default function SettingsPage({ initialSection = "model" }: { initialSection?: SectionId }) {
  const toast = useToast();
  const router = useRouter();
  const [config, setConfig] = useState<RuntimeConfig | null>(null);
  // MCP 配置：全局 mcp.json 的原始文本 + 解析出的服务器清单
  const [mcp, setMcp] = useState<McpConfigSnapshot | null>(null);
  const [mcpDraft, setMcpDraft] = useState("");
  const [mcpError, setMcpError] = useState<string | null>(null);
  const [mcpSaving, setMcpSaving] = useState(false);
  // 主从布局选中的 MCP 服务器（cherry MCP 页模式：左列表 + 右详情/编辑）
  const [selectedMcpServerName, setSelectedMcpServerName] = useState<string | null>(null);
  // 添加/编辑服务器表单（cherry AddMcpServerModal）：提交即写入草稿并自动保存
  const [mcpForm, setMcpForm] = useState<McpServerForm | null>(null);
  // MCP 三分类视图（cherry 左侧子菜单的等价物）：服务器 / 内置服务器（预留）/ 市场
  const [mcpTab, setMcpTab] = useState<"servers" | "builtin" | "market">("servers");
  const [githubToken, setGithubToken] = useState("");
  const [githubModalOpen, setGithubModalOpen] = useState(false);
  // Pi Agent 开关：保存中状态 + 保存后的生效说明弹窗（是否需要重启）
  const [piAgentSaving, setPiAgentSaving] = useState(false);
  const [piAgentModal, setPiAgentModal] = useState<{ enabled: boolean } | null>(null);
  const [models, setModels] = useState<ClientModel[] | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const [section, setSectionState] = useState<SectionId>(initialSection);
  const [form, setForm] = useState<ModelForm | null>(null);
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<TestModelResult | null>(null);
  const [selectedModelId, setSelectedModelId] = useState<string | null>(null);
  // 选中模型的行内编辑草稿（Cherry Provider 页模式：失焦自动保存）；apiKeyInput 留空表示沿用已保存的 Key
  const [draft, setDraft] = useState<ModelDraft | null>(null);
  const [draftSaving, setDraftSaving] = useState(false);
  const [showKey, setShowKey] = useState(false);
  // 「同步模型」拉取的远端模型 ID：按模型缓存（内存 + localStorage），同步一次后下拉可反复手动选择
  const [remoteModelsById, setRemoteModelsById] = useState<Record<string, string[]>>(() => {
    if (typeof window === "undefined") return {};
    try {
      return JSON.parse(window.localStorage.getItem("tcs-remote-models") ?? "{}") as Record<string, string[]>;
    } catch {
      return {};
    }
  });
  const [syncing, setSyncing] = useState(false);
  // 技能目录（内置=工作流阶段/知识库，拓展=skills-ext/ 用户新增），进入技能分区时加载
  const [skillCatalog, setSkillCatalog] = useState<SkillCatalog | null>(null);
  // Skills 主从布局：当前查看的分类（左栏只列分类，右侧展示该分类下的技能卡片）
  const [skillCat, setSkillCat] = useState<SkillGroup>("workflow");
  // 文档解析：解析方式 / 应用范围 / MarkItDown 检测 / MinerU（Token 仅回传掩码；输入框留空表示不修改）
  const [parse, setParse] = useState<ParseSettings | null>(null);
  const [kbSettings, setKbSettings] = useState<KbSettings | null>(null);
  const [kbLimitSaving, setKbLimitSaving] = useState(false);
  // 界面文案：知识库概览描述（kbDesc 为服务端当前值，draft 为编辑草稿）
  const [kbDesc, setKbDesc] = useState("");
  const [kbDescDraft, setKbDescDraft] = useState("");
  // 界面文案：对话预置提示词（textarea 每行一条）
  const [kbSugg, setKbSugg] = useState("");
  const [kbSuggDraft, setKbSuggDraft] = useState("");
  const [kbDescSaving, setKbDescSaving] = useState(false);
  const [methodSaving, setMethodSaving] = useState(false);
  const [scopesSaving, setScopesSaving] = useState(false);
  const [detecting, setDetecting] = useState(false);
  const [mineruToken, setMineruToken] = useState("");
  const [mineruSaving, setMineruSaving] = useState(false);
  const [mineruTesting, setMineruTesting] = useState(false);
  const [mineruTest, setMineruTest] = useState<TestModelResult | null>(null);
  // 文档处理主从布局：当前查看的解析方式（"scopes" = 应用范围视图）；null = 跟随当前启用方式。
  // 内置本地解析不在列表展示（不可选）：DB 若残留 local 则归一到 markitdown 视图。
  const [parseView, setParseView] = useState<ParseMethod | "scopes" | null>(null);
  const activeParseView: ParseMethod | "scopes" =
    parseView ?? (parse?.method === "mineru" ? "mineru" : "markitdown");
  // 知识库主从布局：当前查看的配置项（null = 默认「检索图片上限」）
  const [kbView, setKbView] = useState<"vision" | "desc" | "sugg">("vision");
  // Pi Agent 主从布局：当前查看的视图（通道开关 / 通道对比）
  const [agentView, setAgentView] = useState<"channel" | "compare">("channel");
  // 当前查看的解析方式元信息（scopes 视图时为 undefined）
  const activeMethodMeta = activeParseView !== "scopes" ? PARSE_METHODS.find((m) => m.id === activeParseView) : undefined;
  const mineru = parse?.mineru ?? null;
  const modelList = models ?? [];

  const selectedModel = modelList.find((m) => m.id === selectedModelId) ?? null;
  const activePreset =
    form && form.presetId !== "custom"
      ? MODEL_PROVIDER_PRESETS.find((p) => p.id === form.presetId)
      : undefined;
  const draftPreset =
    draft && draft.presetId !== "custom"
      ? MODEL_PROVIDER_PRESETS.find((p) => p.id === draft.presetId)
      : undefined;
  // 模型 ID 下拉选项：预设模型 + 已同步的远端模型 在前；当前值（自定义 ID）不在其中时补入，保证回显
  const buildModelOptions = (presetModels: string[], remote: string[], current: string) => {
    const seen = new Set<string>();
    const opts: Array<{ value: string; label: string }> = [];
    for (const id of [...presetModels, ...remote]) {
      if (id && !seen.has(id)) {
        seen.add(id);
        opts.push({ value: id, label: id });
      }
    }
    if (current && !seen.has(current)) opts.unshift({ value: current, label: current });
    return opts;
  };
  const draftRemoteModels = draft ? remoteModelsById[draft.id] ?? [] : [];
  const draftModelOptions = buildModelOptions(draftPreset?.models ?? [], draftRemoteModels, draft?.model ?? "");

  // 同步远端模型列表：已保存模型优先用服务端存储的 Key（明文不出服务端），行内新输入的 Key 显式传入
  const syncModels = async (input: { modelId?: string; baseUrl?: string; apiKey?: string }) => {
    if (syncing) return;
    setSyncing(true);
    try {
      const res = await syncModelsAction(input);
      if (!res.ok) {
        toast(res.message ?? "同步失败", "error");
        return;
      }
      const targetId = input.modelId ?? selectedModel?.id ?? "draft-new";
      const next = { ...remoteModelsById, [targetId]: res.modelIds };
      setRemoteModelsById(next);
      try {
        window.localStorage.setItem("tcs-remote-models", JSON.stringify(next));
      } catch {
        // localStorage 不可用（隐私模式等）时仅保留会话内缓存
      }
      toast(`已同步 ${res.modelIds.length} 个模型，可在「模型 ID」下拉中选择`, "success");
    } catch (err) {
      toast((err as Error).message || "同步失败", "error");
    } finally {
      setSyncing(false);
    }
  };

  // 服务端未带回 MarkItDown 检测结果（null）时保留已知状态，避免界面闪回「检测中」。
  const applyParse = useCallback((next: ParseSettings) => {
    setParse((prev) => ({ ...next, markitdown: next.markitdown ?? prev?.markitdown ?? null }));
  }, []);

  const refresh = useCallback(async () => {
    const [cfg, list, parseSettings, kbDescText, kbSuggList, kbSet] = await Promise.all([
      getRuntimeConfigAction(),
      fetchModelsAction(),
      fetchParseSettingsAction(),
      fetchKbOverviewDescAction(),
      fetchKbSuggestionsAction(),
      fetchKbSettingsAction(),
    ]);
    setKbSettings(kbSet);
    setConfig(cfg);
    // MCP 配置单独拉取：读取失败不影响其他设置项
    getMcpConfigAction()
      .then((snapshot) => {
        setMcp(snapshot);
        setMcpDraft(snapshot.globalRaw);
        setMcpError(snapshot.error ?? null);
      })
      .catch(() => setMcp(null));
    setModels(list);
    applyParse(parseSettings);
    setKbDesc(kbDescText);
    setKbDescDraft(kbDescText);
    setKbSugg(kbSuggList.join("\n"));
    setKbSuggDraft(kbSuggList.join("\n"));
    setLoadFailed(false);
    setSelectedModelId((prev) => {
      if (prev && list.some((m) => m.id === prev)) return prev;
      return list.find((m) => m.active)?.id ?? list[0]?.id ?? null;
    });
  }, [applyParse]);

  // 挂载即拉取全部设置；只有从未加载成功时才会出现加载失败提示。
  useEffect(() => {
    refresh().catch((err) => {
      setLoadFailed(true);
      toast((err as Error).message || "设置加载失败", "error");
    });
  }, [refresh, toast]);

  // 切换分区：同步到 URL（replaceState 不新增历史记录，也不触发服务端重新渲染）。
  const setSection = useCallback((next: SectionId) => {
    setSectionState(next);
    const url = next === "model" ? "/settings" : `/settings?section=${next}`;
    window.history.replaceState(window.history.state, "", url);
  }, []);

  // 关闭设置页：回到最近一次停留的业务页（无记录时回首页）；不用 history.back()，
  // 避免落回浏览器历史里残留的其他 /settings 地址。
  const goBack = useCallback(() => {
    const from = sessionStorage.getItem("tcs-last-app-path");
    router.push(from && !from.startsWith("/settings") ? from : "/");
  }, [router]);

  const saveMcp = async (override?: string) => {
    setMcpSaving(true);
    setMcpError(null);
    const draft = override ?? mcpDraft;
    try {
      const check = await validateMcpConfigAction(draft);
      if (!check.ok) {
        setMcpError(check.error ?? "配置校验失败");
        return;
      }
      const res = await saveMcpConfigAction(draft);
      if (!res.ok) {
        setMcpError(res.error ?? "保存失败");
        return;
      }
      const snapshot = await getMcpConfigAction();
      setMcp(snapshot);
      setMcpDraft(snapshot.globalRaw);
      toast("MCP 配置已保存，新会话生效", "success");
    } catch (err) {
      setMcpError((err as Error).message || "保存失败");
    } finally {
      setMcpSaving(false);
    }
  };

  // 进入「文档解析」页且尚无检测结果时，异步检测 MarkItDown（可能拉起 uvx，约 1 秒），不阻塞页面展示。
  useEffect(() => {
    if (section !== "parse" || !parse || parse.markitdown || detecting) return;
    setDetecting(true);
    detectMarkItDownAction()
      .then((status) => setParse((p) => (p ? { ...p, markitdown: status } : p)))
      .catch(() => {})
      .finally(() => setDetecting(false));
  }, [section, parse, detecting]);

  const buildDraft = (m: ClientModel): ModelDraft => ({
    id: m.id,
    name: m.name,
    model: m.model,
    baseUrl: m.baseUrl,
    apiKeyInput: "",
    // 接口地址与内置预设一致（含 /v1 等路径前缀）时自动高亮对应供应商
    presetId: presetForBaseUrl(m.baseUrl)?.id ?? "custom",
  });

  // 草稿与选中项保持同步：选中变化（含首次加载）时重建；仍在编辑同一模型时保留输入内容。新建表单打开时不干预。
  useEffect(() => {
    if (form) return;
    const m = selectedModelId ? modelList.find((x) => x.id === selectedModelId) : undefined;
    setDraft((d) => (d && d.id === selectedModelId ? d : m ? buildDraft(m) : null));
  }, [form, selectedModelId, modelList]);

  // 进入技能分区时拉取技能目录（读取本地文件，开销很小）；置空 catalog 可触发重新扫描
  useEffect(() => {
    if (section !== "skills" || skillCatalog) return;
    let alive = true;
    getSkillCatalogAction()
      .then((c) => {
        if (alive) setSkillCatalog(c);
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [section, skillCatalog]);

  const startCreate = () => {
    setSelectedModelId(null);
    setTestResult(null);
    setShowKey(false);
    setDraft(null);
    setForm(EMPTY_MODEL_FORM);
  };
  const applyPresetToForm = (preset: ModelProviderPreset) => {
    setTestResult(null);
    setForm((f) =>
      f
        ? {
            ...f,
            presetId: preset.id,
            name: preset.name,
            model: preset.model,
            baseUrl: preset.baseUrl,
          }
        : f,
    );
  };

  const applyPresetToDraft = (preset: ModelProviderPreset) => {
    setTestResult(null);
    setDraft((d) => (d ? { ...d, presetId: preset.id, model: preset.model, baseUrl: preset.baseUrl } : d));
  };

  const cancelForm = () => {
    setForm(null);
    setTestResult(null);
    setShowKey(false);
    setSelectedModelId((prev) => prev ?? modelList.find((m) => m.active)?.id ?? modelList[0]?.id ?? null);
    // 草稿由同步 effect 依据选中项重建
  };

  const selectModel = (id: string) => {
    setSelectedModelId(id);
    setForm(null);
    setTestResult(null);
    setShowKey(false);
    // 草稿由同步 effect 依据选中项重建
  };

  // 行内编辑失焦保存（Cherry blur-commit）：值未变化或 Key 留空时不打接口；必填项缺失时提示且不提交。
  // patch 用于下拉点选等「同步修改并保存」的场景，绕过 state 尚未提交的时序问题。
  const commitDraft = async (patch?: Partial<ModelDraft>) => {
    if (!draft || !selectedModel || draftSaving) return;
    const next: ModelDraft = { ...draft, ...patch };
    const unchanged =
      next.name === selectedModel.name &&
      next.model === selectedModel.model &&
      next.baseUrl === selectedModel.baseUrl &&
      !next.apiKeyInput.trim();
    if (unchanged) return;
    if (!next.name.trim() || !next.model.trim()) {
      toast("模型名称与模型 ID 为必填项", "error");
      return;
    }
    setDraftSaving(true);
    try {
      await saveModelAction(selectedModel.id, {
        name: next.name,
        model: next.model,
        baseUrl: next.baseUrl,
        apiKey: next.apiKeyInput.trim() || undefined,
      });
      await refresh();
      window.dispatchEvent(new Event("tcs:models-changed"));
      setDraft((d) => (d ? { ...d, ...patch, apiKeyInput: "" } : d));
    } catch (err) {
      toast((err as Error).message || "保存失败", "error");
    } finally {
      setDraftSaving(false);
    }
  };

  const saveModel = async () => {
    if (!form || saving) return;
    if (!form.name.trim()) return toast("请输入模型名称", "error");
    if (!form.model.trim()) return toast("请输入模型 ID", "error");
    if (!form.apiKey.trim()) return toast("请输入 API Key", "error");
    setSaving(true);
    try {
      const savedId = await saveModelAction(form.id, {
        name: form.name,
        model: form.model,
        baseUrl: form.baseUrl,
        apiKey: form.apiKey.trim(),
      });
      await refresh();
      setSelectedModelId(savedId);
      setForm(null);
      setShowKey(false);
      window.dispatchEvent(new Event("tcs:models-changed"));
      toast("模型已创建", "success");
    } catch (err) {
      toast((err as Error).message || "保存失败", "error");
    } finally {
      setSaving(false);
    }
  };

  const useModel = async (id: string) => {
    try {
      await setActiveModelAction(id);
      await refresh();
      setSelectedModelId(id);
      window.dispatchEvent(new Event("tcs:models-changed"));
      toast("已切换为当前模型", "success");
    } catch (err) {
      toast((err as Error).message || "切换失败", "error");
    }
  };

  const testModel = async () => {
    if (!form || testing) return;
    if (!form.name.trim()) return toast("请输入模型名称", "error");
    if (!form.model.trim()) return toast("请输入模型 ID", "error");
    if (!form.apiKey.trim()) return toast("请输入 API Key", "error");
    setTesting(true);
    setTestResult(null);
    try {
      const res = await testModelAction({
        model: form.model.trim(),
        baseUrl: form.baseUrl,
        apiKey: form.apiKey.trim(),
      });
      setTestResult(res);
      toast(res.ok ? "连接成功" : "连接失败", res.ok ? "success" : "error");
    } catch (err) {
      const message = (err as Error).message || "验证失败";
      setTestResult({ ok: false, message, latencyMs: 0 });
      toast("验证失败", "error");
    } finally {
      setTesting(false);
    }
  };

  // 行内编辑的连接验证：已保存的 Key 不可回读，必须输入新 Key 才能发起测试。
  const testDraft = async () => {
    if (!draft || !selectedModel || testing) return;
    if (!draft.model.trim()) return toast("请输入模型 ID", "error");
    if (!draft.apiKeyInput.trim()) return toast("请输入 API Key 后再验证（已保存的 Key 不可读取）", "error");
    setTesting(true);
    setTestResult(null);
    try {
      const res = await testModelAction({
        model: draft.model.trim(),
        baseUrl: draft.baseUrl,
        apiKey: draft.apiKeyInput.trim(),
      });
      setTestResult(res);
      toast(res.ok ? "连接成功" : "连接失败", res.ok ? "success" : "error");
    } catch (err) {
      const message = (err as Error).message || "验证失败";
      setTestResult({ ok: false, message, latencyMs: 0 });
      toast("验证失败", "error");
    } finally {
      setTesting(false);
    }
  };

  const copyTestResult = async () => {
    if (!testResult) return;
    const text = testResult.ok
      ? `连接成功 · ${testResult.latencyMs}ms`
      : testResult.message;
    const execCopy = () => {
      const ta = document.createElement("textarea");
      ta.value = text;
      ta.style.position = "fixed";
      ta.style.opacity = "0";
      document.body.appendChild(ta);
      ta.focus();
      ta.select();
      let ok = false;
      try {
        ok = document.execCommand("copy");
      } catch {
        ok = false;
      }
      ta.remove();
      return ok;
    };
    try {
      if (navigator.clipboard?.writeText) {
        try {
          await navigator.clipboard.writeText(text);
          toast("已复制", "success");
          return;
        } catch {
          // 剪贴板 API 被拒绝（如非安全上下文）时回退 execCommand
        }
      }
      const ok = execCopy();
      toast(ok ? "已复制" : "复制失败", ok ? "success" : "error");
    } catch {
      toast("复制失败", "error");
    }
  };

  const removeModel = async (id: string) => {
    try {
      await deleteModelAction(id);
      setForm((f) => (f?.id === id ? null : f));
      if (selectedModelId === id) setDraft(null);
      await refresh();
      window.dispatchEvent(new Event("tcs:models-changed"));
      toast("模型已删除", "success");
    } catch (err) {
      toast((err as Error).message || "删除失败", "error");
    }
  };

  // ---------- 文档解析 ----------

  // 跳转到使用说明的「文档解析」页，并按当前解析方式定位到对应小节（锚点 id 由 lib/markdown 的 slug 规则生成）。
  const openParseHelp = () => {
    const anchor = parse?.method === "markitdown" ? "h-markitdown" : parse?.method === "mineru" ? "h-mineru-三方" : "";
    router.push(`/help?page=doc-parse${anchor ? `#${anchor}` : ""}`);
  };

  const changeKbVisionLimit = async (value: string) => {
    if (!kbSettings || value === kbSettings.visionImageLimit || kbLimitSaving) return;
    setKbLimitSaving(true);
    try {
      setKbSettings(await saveKbVisionLimitAction(value));
      const label = value === "unlimited" ? "不限制" : `${value} 张`;
      toast(`检索图片上限已设为 ${label}，下一次知识库检索生效`, "success");
    } catch (err) {
      toast((err as Error).message || "保存失败", "error");
    } finally {
      setKbLimitSaving(false);
    }
  };

  const changeParseMethod = async (method: string) => {
    if (!parse || method === parse.method || methodSaving) return;
    setMethodSaving(true);
    try {
      applyParse(await saveParseMethodAction(method));
      setMineruTest(null);
      toast(`解析方式已切换为 ${PARSE_METHOD_OPTIONS.find((m) => m.value === method)?.label ?? method}`, "success");
    } catch (err) {
      toast((err as Error).message || "切换失败", "error");
    } finally {
      setMethodSaving(false);
    }
  };

  const toggleParseScope = async (id: ParseScopeId, checked: boolean) => {
    if (!parse || scopesSaving) return;
    const next = checked ? Array.from(new Set([...parse.enabledScopes, id])) : parse.enabledScopes.filter((s) => s !== id);
    setScopesSaving(true);
    try {
      applyParse(await saveParseScopesAction(next));
    } catch (err) {
      toast((err as Error).message || "保存失败", "error");
    } finally {
      setScopesSaving(false);
    }
  };

  const redetectMarkItDown = async () => {
    if (detecting) return;
    setDetecting(true);
    try {
      const status = await detectMarkItDownAction();
      setParse((p) => (p ? { ...p, markitdown: status } : p));
      toast(status.available ? `MarkItDown 可用 · ${status.version ?? ""}`.trim() : "未检测到 MarkItDown", status.available ? "success" : "error");
    } catch (err) {
      toast((err as Error).message || "检测失败", "error");
    } finally {
      setDetecting(false);
    }
  };

  const saveMinerUToken = async () => {
    const value = mineruToken.trim();
    if (!value || mineruSaving) return;
    setMineruSaving(true);
    try {
      const next = await saveMinerUTokenAction(value);
      setParse((p) => (p ? { ...p, mineru: next } : p));
      setMineruToken("");
      setMineruTest(null);
      toast("MinerU Token 已保存", "success");
    } catch (err) {
      toast((err as Error).message || "保存失败", "error");
    } finally {
      setMineruSaving(false);
    }
  };

  const clearMinerUToken = async () => {
    try {
      const next = await clearMinerUTokenAction();
      setParse((p) => (p ? { ...p, mineru: next } : p));
      setMineruToken("");
      setMineruTest(null);
      toast("已清除设置中的 Token", "success");
    } catch (err) {
      toast((err as Error).message || "清除失败", "error");
    }
  };

  // 输入框有值则验证输入值，否则验证当前生效的 Token（设置或 .env）
  const testMinerUToken = async () => {
    if (mineruTesting) return;
    const value = mineruToken.trim();
    if (!value && !mineru?.configured) return toast("请先输入 Token", "error");
    setMineruTesting(true);
    setMineruTest(null);
    try {
      const res = await testMinerUTokenAction(value || undefined);
      setMineruTest(res);
      toast(res.ok ? "Token 有效" : "验证失败", res.ok ? "success" : "error");
    } catch (err) {
      setMineruTest({ ok: false, message: (err as Error).message || "验证失败", latencyMs: 0 });
      toast("验证失败", "error");
    } finally {
      setMineruTesting(false);
    }
  };

  // 「界面文案」保存（并入知识库分区后按字段独立保存）：仅提交有变更的项
  const descChanged = kbDescDraft.trim() !== kbDesc.trim();
  const suggChanged = kbSuggDraft.trim() !== kbSugg.trim();
  const saveKbDesc = async () => {
    if (kbDescSaving || !descChanged) return;
    setKbDescSaving(true);
    try {
      await saveKbOverviewDescAction(kbDescDraft);
      await refresh();
      router.refresh();
      toast("知识库概览描述已保存", "success");
    } catch (err) {
      toast((err as Error).message || "保存失败", "error");
    } finally {
      setKbDescSaving(false);
    }
  };
  const saveKbSugg = async () => {
    if (kbDescSaving || !suggChanged) return;
    setKbDescSaving(true);
    try {
      await saveKbSuggestionsAction(kbSuggDraft);
      await refresh();
      router.refresh();
      toast("对话预置提示词已保存", "success");
    } catch (err) {
      toast((err as Error).message || "保存失败", "error");
    } finally {
      setKbDescSaving(false);
    }
  };

  const mcpServers = mcp?.servers ?? [];
  const selectedMcpServer = mcpServers.find((srv) => srv.name === selectedMcpServerName) ?? mcpServers[0] ?? null;
  const EXPOSURE_LABELS: Record<string, string> = {
    codemode: "脚本内调用（工具以代码形式交给模型编排）",
    deferred: "按需检索（模型需要时再检索工具定义）",
    direct: "直接给模型（全部工具定义常驻上下文）",
    hidden: "对模型隐藏（仅内部使用）",
  };

  // 启用开关（cherry：卡片 Switch 即时生效）：写入草稿并自动保存；项目作用域只读
  const toggleMcpServer = async (name: string, enabled: boolean) => {
    const server = mcpServers.find((srv) => srv.name === name);
    if (!server || mcpSaving) return;
    const res = updateMcpServerEntry(mcpDraft, {
      originalName: server.name,
      name: server.name,
      transport: server.transport,
      command: server.transport === "stdio" ? server.target : "",
      url: server.transport === "http" ? server.target : "",
      args: server.args,
      exposure: server.exposure,
      enabled,
    }, server.name);
    if (!res.ok || !res.text) {
      setMcpError(res.error ?? "更新失败");
      toast(res.error ?? "更新失败", "error");
      return;
    }
    setMcpDraft(res.text);
    await saveMcp(res.text);
  };

  // 删除服务器（写入草稿并自动保存）；删除后选中项回退到第一个
  const removeMcpServer = async (server: McpServerView) => {
    if (mcpSaving) return;
    const res = updateMcpServerEntry(mcpDraft, null, server.name);
    if (!res.ok || !res.text) {
      setMcpError(res.error ?? "删除失败");
      toast(res.error ?? "删除失败", "error");
      return;
    }
    setMcpDraft(res.text);
    setSelectedMcpServerName(null);
    await saveMcp(res.text);
    toast(`服务器「${server.name}」已删除`, "success");
  };

  const openMcpAdd = () =>
    setMcpForm({ originalName: null, name: "", transport: "stdio", command: "", url: "", argsText: "", exposure: "direct", enabled: true });

  const openMcpEdit = (server: McpServerView) =>
    setMcpForm({
      originalName: server.name,
      name: server.name,
      transport: server.transport,
      command: server.transport === "stdio" ? server.target : "",
      url: server.transport === "http" ? server.target : "",
      argsText: server.args.join(" "),
      exposure: server.exposure,
      enabled: server.enabled,
    });

  // 表单提交：写入草稿并自动保存（cherry 的即时生效语义）
  const submitMcpForm = async () => {
    if (!mcpForm || mcpSaving) return;
    const name = mcpForm.name.trim();
    if (!name) return toast("请输入服务器名称", "error");
    const command = mcpForm.command.trim();
    const url = mcpForm.url.trim();
    if (mcpForm.transport === "stdio" && !command) return toast("请输入启动命令", "error");
    if (mcpForm.transport === "http" && !/^https?:\/\//.test(url)) return toast("URL 需以 http(s):// 开头", "error");
    const res = updateMcpServerEntry(
      mcpDraft,
      {
        originalName: mcpForm.originalName,
        name,
        transport: mcpForm.transport,
        command,
        url,
        args: mcpForm.argsText.trim() ? mcpForm.argsText.trim().split(/\s+/) : [],
        exposure: mcpForm.exposure,
        enabled: mcpForm.enabled,
      },
      mcpForm.originalName,
    );
    if (!res.ok || !res.text) {
      toast(res.error ?? "更新失败", "error");
      return;
    }
    setMcpDraft(res.text);
    setMcpForm(null);
    setSelectedMcpServerName(name);
    await saveMcp(res.text);
    toast(`服务器「${name}」已保存`, "success");
  };

  // 市场一键安装：写入草稿并自动保存，随后切到服务器视图并选中新服务器
  const installMarketServer = async (entry: McpServerEntryInput) => {
    if (mcpSaving) return;
    const res = updateMcpServerEntry(mcpDraft, entry, null);
    if (!res.ok || !res.text) {
      toast(res.error ?? "安装失败", "error");
      return;
    }
    setMcpDraft(res.text);
    setSelectedMcpServerName(entry.name);
    setMcpTab("servers");
    await saveMcp(res.text);
    toast(`已从市场添加「${entry.name}」`, "success");
  };

  // Pi Agent 开关：保存后弹窗说明生效方式（立即生效，无需重启服务）
  const togglePiAgent = async (enabled: boolean) => {
    if (piAgentSaving) return;
    setPiAgentSaving(true);
    try {
      await savePiAgentEnabledAction(enabled);
      await refresh();
      setPiAgentModal({ enabled });
    } catch (err) {
      toast((err as Error).message || "保存失败", "error");
    } finally {
      setPiAgentSaving(false);
    }
  };

  const mineruStatusText = !mineru    ? "加载中…"
    : !mineru.configured
      ? mineru.mode === "agent"
        ? "未配置 · 使用轻量解析"
        : "未配置 · 使用本地解析"
      : mineru.tokenSource === "settings"
        ? "已配置 · 来自设置"
        : "已配置 · 来自 .env";

  return (
    <div className="settings-page">
      <aside className="settings-page-side">
        {/* 侧栏顶部「返回工作区」：对齐 ZCode 设置页，点击即关闭设置页回到来源页 */}
        <button type="button" className="settings-page-back" onClick={goBack} title="返回工作区" aria-label="返回工作区">
          <span className="nav-ico"><NavIcon name="chevron-left" size={16} /></span>
          <span className="settings-page-back-label">返回工作区</span>
        </button>

        <nav className="settings-nav" aria-label="设置导航">
          {NAV_GROUPS.map((group) => (
            <div key={group.title} className="settings-nav-group" role="group" aria-label={group.title}>
              <div className="settings-nav-title">{group.title}</div>
              {group.items.map((item) => (
                <button
                  key={item.id}
                  type="button"
                  className={`settings-nav-item${section === item.id ? " active" : ""}`}
                  aria-current={section === item.id ? "page" : undefined}
                  title={item.label}
                  onClick={() => setSection(item.id)}
                >
                  <span className="nav-ico"><NavIcon name={item.icon} size={15} /></span>
                  <span className="settings-nav-label">{item.label}</span>
                </button>
              ))}
            </div>
          ))}
        </nav>

        <div className="settings-page-side-foot">Pi Test Tools v0.1</div>
      </aside>

      <main className="settings-page-body">
        {/* 模型服务 / MCP / 用例 Flow / 文档处理 / 知识库 / Pi Agent / Skills 是 cherry 式主从布局，需要横跨整个内容区；其余分区保持居中限宽列 */}
        <div className={`settings-page-content${section === "model" || section === "mcp" || section === "workflow" || section === "parse" || section === "knowledge" || section === "agent" || section === "skills" ? " is-wide" : ""}`}>
          {loadFailed && !config ? (
            <div className="empty"><div className="big"><NavIcon name="alert" size={26} /></div>设置加载失败，请刷新页面重试。</div>
          ) : (
            <div className="settings-content">
              {section === "model" && (
                <section className="settings-model-section">
                  <div className="settings-split">
                    <nav className="settings-split-nav" aria-label="模型列表">
                      <div className="settings-split-group-title">
                        已配置模型
                        <div className="settings-split-title-actions">
                          <button
                            type="button"
                            className="settings-add-btn compact"
                            onClick={startCreate}
                            disabled={models === null}
                          >
                            <NavIcon name="plus" size={12} />
                            新建模型
                          </button>
                        </div>
                      </div>
                      {modelList.map((m) => (
                        <button
                          key={m.id}
                          type="button"
                          className={`settings-split-item${selectedModelId === m.id ? " active" : ""}`}
                          aria-current={selectedModelId === m.id ? "true" : undefined}
                          onClick={() => selectModel(m.id)}
                        >
                          <span className="nav-ico">
                            {providerLogo(presetForBaseUrl(m.baseUrl)?.id, 15)}
                          </span>
                          <span className="settings-split-item-name">{m.name}</span>
                          {m.active && (
                            <span className="settings-split-dot ok" title="当前使用" aria-label="当前使用" />
                          )}
                        </button>
                      ))}
                      {models === null && <div className="settings-split-empty">加载中…</div>}
                      {models !== null && !models.length && (
                        <div className="settings-split-empty">
                          暂无模型
                          <button
                            type="button"
                            className="settings-add-btn"
                            onClick={startCreate}
                          >
                            <NavIcon name="plus" size={14} />
                            新建模型
                          </button>
                        </div>
                      )}
                    </nav>

                    <div className="settings-split-detail">
                      {models === null ? (
                        <div className="settings-detail-empty">
                          <div className="hint">加载中…</div>
                        </div>
                      ) : form ? (
                        <div className="settings-detail">
                          <section className="settings-card">
                            <div className="settings-card-title">{form.id ? "编辑模型" : "新建模型"}</div>
                            <div className="settings-form-fields">
                            {!form.id && (
                              <div className="field">
                                <label>供应商</label>
                                <Select
                                  value={form.presetId}
                                  onChange={(value) => {
                                    const preset = MODEL_PROVIDER_PRESETS.find((p) => p.id === value);
                                    if (preset) applyPresetToForm(preset);
                                    else setForm((f) => (f ? { ...f, presetId: "custom" } : f));
                                  }}
                                  options={[
                                    { value: "custom", label: "自定义" },
                                    ...MODEL_PROVIDER_PRESETS.map((p) => ({
                                      value: p.id,
                                      label: p.name,
                                    })),
                                  ]}
                                  ariaLabel="选择模型供应商"
                                />
                                {activePreset && (
                                  <div className="settings-provider-links">
                                    <a href={activePreset.docsUrl} target="_blank" rel="noreferrer">官方文档</a>
                                    {activePreset.apiKeyUrl && (
                                      <a href={activePreset.apiKeyUrl} target="_blank" rel="noreferrer">获取 API Key</a>
                                    )}
                                  </div>
                                )}
                              </div>
                            )}
                            <div className="field">
                              <label className="req">模型名称</label>
                              <input
                                className="input"
                                autoFocus
                                value={form.name}
                                onChange={(e) => setForm((f) => (f ? { ...f, name: e.target.value } : f))}
                                placeholder="如：GPT-4o mini"
                              />
                            </div>
                            <div className="field">
                              <label className="req">模型 ID</label>
                              <ComboboxSelect
                                value={form.model}
                                onChange={(value) => setForm((f) => (f ? { ...f, model: value } : f))}
                                options={buildModelOptions(activePreset?.models ?? [], remoteModelsById["draft-new"] ?? [], form.model)}
                                freeText
                                placeholder="填写 API Key 后可点「同步模型」拉取可选列表"
                                ariaLabel="模型 ID"
                                emptyText="无匹配项，回车使用输入的模型 ID"
                              />
                            </div>
                            <div className="field">
                              <label>接口地址（base_url）</label>
                              <input
                                className="input"
                                value={form.baseUrl}
                                onChange={(e) => setForm((f) => (f ? { ...f, baseUrl: e.target.value } : f))}
                                placeholder="https://api.openai.com/v1（留空使用 .env 默认）"
                              />
                            </div>
                            <div className="field">
                              <label className="req">API Key</label>
                              <input
                                className="input"
                                type="password"
                                value={form.apiKey}
                                onChange={(e) => setForm((f) => (f ? { ...f, apiKey: e.target.value } : f))}
                                placeholder={
                                  activePreset?.apiKeyHint ?? "请输入 API Key"
                                }
                              />
                            </div>
                          </div>
                          <div className="settings-detail-actions-bottom">
                            <div className="settings-form-actions-left">
                              <button
                                className="btn"
                                disabled={testing || saving}
                                onClick={() => void testModel()}
                              >
                                {testing ? "验证中…" : "验证连接"}
                              </button>
                              <button
                                className="btn"
                                disabled={syncing || saving || testing || !form.apiKey.trim()}
                                title="按已填写的接口地址与 API Key 拉取可用模型列表"
                                onClick={() => void syncModels({ baseUrl: form.baseUrl, apiKey: form.apiKey.trim() })}
                              >
                                {syncing ? "同步中…" : "同步模型"}
                              </button>
                            </div>
                            <div className="settings-form-actions-right">
                              <button className="btn" onClick={cancelForm} disabled={saving || testing}>取消</button>
                              <button className="btn primary" disabled={saving || testing} onClick={() => void saveModel()}>
                                {saving ? "保存中…" : "保存"}
                              </button>
                            </div>
                          </div>
                          {testResult && (
                            <div className={`settings-test-detail${testResult.ok ? " ok" : " fail"}`}>
                              <span className="settings-test-detail-msg">
                                {testResult.ok
                                  ? `连接成功 · ${testResult.latencyMs}ms`
                                  : testResult.message}
                              </span>
                              <button
                                className="settings-copy-btn"
                                onClick={() => void copyTestResult()}
                              >
                                复制
                              </button>
                            </div>
                          )}
                          </section>
                        </div>
                      ) : selectedModel && draft ? (
                        <div className="settings-detail">
                          <div className="settings-detail-head">
                            <div className="settings-detail-title-wrap">
                              <span className="settings-detail-logo">
                                {providerLogo(presetForBaseUrl(selectedModel.baseUrl)?.id, 18)}
                              </span>
                              <div className="settings-detail-title-main">
                                <div className="settings-detail-title">
                                  <span className="settings-detail-name">{selectedModel.name}</span>
                                  {selectedModel.active && <span className="settings-active-badge">当前使用</span>}
                                </div>
                                <div className="settings-detail-sub">{selectedModel.model}</div>
                              </div>
                            </div>
                            <div className="settings-detail-actions">
                              {!selectedModel.active && (
                                <button className="btn sm" onClick={() => void useModel(selectedModel.id)}>设为当前</button>
                              )}
                              <Popconfirm
                                triggerLabel="删除"
                                triggerClassName="btn sm"
                                triggerAriaLabel={`删除模型 ${selectedModel.name}`}
                                title="删除模型"
                                message={`将删除模型「${selectedModel.name}」，确认删除吗？`}
                                danger
                                confirmText="删除"
                                onConfirm={() => void removeModel(selectedModel.id)}
                              />
                            </div>
                          </div>

                          <section className="settings-card">
                            <div className="settings-card-title">
                              连接配置
                              <span className="settings-hint-inline">
                                {draftSaving ? "保存中…" : "修改后失焦自动保存"}
                              </span>
                            </div>
                            <Row label="供应商" desc="内置预设自动填充接口地址与常用模型，可随时切换为自定义">
                              <Select
                                value={draft.presetId}
                                onChange={(value) => {
                                  const preset = MODEL_PROVIDER_PRESETS.find((p) => p.id === value);
                                  if (preset) applyPresetToDraft(preset);
                                  else setDraft((d) => (d ? { ...d, presetId: "custom" } : d));
                                }}
                                options={[
                                  { value: "custom", label: "自定义" },
                                  ...MODEL_PROVIDER_PRESETS.map((p) => ({
                                    value: p.id,
                                    label: p.name,
                                  })),
                                ]}
                                ariaLabel="选择模型供应商"
                                style={{ minWidth: 220 }}
                              />
                            </Row>
                            {draftPreset && (
                              <Row label="官方链接" desc={draftPreset.name}>
                                <div className="settings-provider-links">
                                  <a href={draftPreset.docsUrl} target="_blank" rel="noreferrer">官方文档</a>
                                  {draftPreset.apiKeyUrl && (
                                    <a href={draftPreset.apiKeyUrl} target="_blank" rel="noreferrer">获取 API Key</a>
                                  )}
                                </div>
                              </Row>
                            )}
                            <Row label="模型名称" desc="展示在模型切换菜单中的名称">
                              <input
                                className="settings-inline-input"
                                value={draft.name}
                                onChange={(e) => setDraft((d) => (d ? { ...d, name: e.target.value } : d))}
                                onBlur={() => void commitDraft()}
                                placeholder="如：GPT-4o mini"
                                aria-label="模型名称"
                              />
                            </Row>
                            <Row label="模型 ID" desc="填写 API Key 后点「同步模型」拉取远端列表，下拉手动选择；也可直接输入自定义 ID，点选后自动保存">
                              <ComboboxSelect
                                className="settings-inline-combo"
                                value={draft.model}
                                onChange={(value) => {
                                  setDraft((d) => (d ? { ...d, model: value } : d));
                                  void commitDraft({ model: value });
                                }}
                                options={draftModelOptions}
                                freeText
                                placeholder="如：gpt-4o-mini"
                                ariaLabel="模型 ID"
                                emptyText="无匹配项，回车使用输入的模型 ID"
                              />
                            </Row>
                            <Row label="接口地址" desc="OpenAI 兼容 API 的 base_url，留空使用 .env 默认">
                              <input
                                className="settings-inline-input"
                                value={draft.baseUrl}
                                onChange={(e) => setDraft((d) => (d ? { ...d, baseUrl: e.target.value } : d))}
                                onBlur={() => void commitDraft()}
                                placeholder="https://api.openai.com/v1"
                                aria-label="接口地址"
                              />
                            </Row>
                            <Row
                              label="API Key"
                              desc={selectedModel.hasApiKey ? "已保存 · 留空保持不变" : "留空时沿用 .env 的 LLM_API_KEY"}
                            >
                              <div className="settings-input-group">
                                <input
                                  className="settings-inline-input"
                                  type={showKey ? "text" : "password"}
                                  value={draft.apiKeyInput}
                                  onChange={(e) => setDraft((d) => (d ? { ...d, apiKeyInput: e.target.value } : d))}
                                  onBlur={() => void commitDraft()}
                                  placeholder={selectedModel.hasApiKey ? "••••••••••••（输入新 Key 以替换）" : draftPreset?.apiKeyHint ?? "请输入 API Key"}
                                  aria-label="API Key"
                                />
                                <button
                                  type="button"
                                  className="settings-input-eye"
                                  onClick={() => setShowKey((v) => !v)}
                                  aria-label={showKey ? "隐藏 API Key" : "显示 API Key"}
                                  title={showKey ? "隐藏" : "显示"}
                                >
                                  {showKey ? "隐藏" : "显示"}
                                </button>
                              </div>
                            </Row>
                            <div className="settings-detail-actions-bottom">
                              <div className="settings-form-actions-left">
                                <button
                                  className="btn"
                                  disabled={testing || draftSaving}
                                  onClick={() => void testDraft()}
                                >
                                  {testing ? "验证中…" : "验证连接"}
                                </button>
                                <button
                                  className="btn"
                                  disabled={syncing || draftSaving || testing}
                                  title="从供应商接口拉取可用模型列表（需已填写 API Key）"
                                  onClick={() =>
                                    void syncModels({
                                      modelId: selectedModel.id,
                                      baseUrl: draft.baseUrl,
                                      apiKey: draft.apiKeyInput.trim() || undefined,
                                    })
                                  }
                                >
                                  {syncing ? "同步中…" : "同步模型"}
                                </button>
                              </div>
                              <span className="settings-status">
                                <StatusDot ok={selectedModel.hasApiKey} />
                                {selectedModel.hasApiKey ? "API Key 已配置" : "未配置 API Key"}
                              </span>
                            </div>
                            {testResult && (
                              <div className={`settings-test-detail${testResult.ok ? " ok" : " fail"}`}>
                                <span className="settings-test-detail-msg">
                                  {testResult.ok
                                    ? `连接成功 · ${testResult.latencyMs}ms`
                                    : testResult.message}
                                </span>
                                <button
                                  className="settings-copy-btn"
                                  onClick={() => void copyTestResult()}
                                >
                                  复制
                                </button>
                              </div>
                            )}
                          </section>
                        </div>
                      ) : (
                        <div className="settings-detail-empty">
                          <div className="big"><NavIcon name="bot" size={26} /></div>
                          <div>暂无选中模型</div>
                          <div className="hint">点击左侧「新建模型」添加一个 OpenAI 兼容接口模型。</div>
                        </div>
                      )}
                    </div>
                  </div>
                </section>
              )}

              {section === "knowledge" && (
                <section className="settings-model-section">
                  <div className="settings-split">
                    {/* 左侧：知识库配置列表（分组：检索 / 界面文案），并入原「界面文案」分区的两项 */}
                    <nav className="settings-split-nav" aria-label="知识库配置">
                      {["检索", "界面文案"].map((group) => (
                        <div key={group}>
                          <div className={`settings-split-group-title${group === "检索" ? "" : " spacing"}`}>{group}</div>
                          {KB_VIEWS.filter((v) => v.group === group).map((v) => (
                            <button
                              key={v.id}
                              type="button"
                              className={`settings-split-item${kbView === v.id ? " active" : ""}`}
                              aria-current={kbView === v.id ? "true" : undefined}
                              onClick={() => setKbView(v.id)}
                            >
                              <span className="nav-ico"><NavIcon name={v.icon} size={15} /></span>
                              <span className="settings-split-item-name">{v.label}</span>
                            </button>
                          ))}
                        </div>
                      ))}
                    </nav>

                    {/* 右侧：选中项的具体配置（对齐模型服务页 detail 头卡 + 表单卡） */}
                    <div className="settings-split-detail">
                      {kbSettings === null ? (
                        <div className="settings-detail-empty">
                          <div className="big"><NavIcon name="knowledge" size={26} /></div>
                          <div>加载中…</div>
                        </div>
                      ) : (
                        <div className="settings-detail">
                          <div className="settings-detail-head">
                            <div className="settings-detail-title-wrap">
                              <span className="settings-detail-logo">
                                <NavIcon name={KB_VIEWS.find((v) => v.id === kbView)!.icon} size={16} />
                              </span>
                              <div className="settings-detail-title-main">
                                <div className="settings-detail-title">
                                  <span className="settings-detail-name">{KB_VIEWS.find((v) => v.id === kbView)!.label}</span>
                                  {kbView === "vision" && (
                                    <span className="settings-split-tag">
                                      {kbSettings.visionImageLimit === "unlimited" ? "不限制" : `${kbSettings.visionImageLimit} 张`}
                                    </span>
                                  )}
                                </div>
                                <div className="settings-detail-sub">{KB_VIEWS.find((v) => v.id === kbView)!.sub}</div>
                              </div>
                            </div>
                          </div>

                          {kbView === "vision" && (
                            <section className="settings-card">
                              <Row
                                label="检索图片上限"
                                desc="用例生成「知识库检索」阶段传给模型识别的图片数量上限；图片越多需求增强越充分，视觉 token 消耗也越大"
                              >
                                <Select
                                  value={kbSettings.visionImageLimit}
                                  onChange={(v) => void changeKbVisionLimit(v)}
                                  options={[
                                    { value: "3", label: "3 张" },
                                    { value: "5", label: "5 张" },
                                    { value: "10", label: "10 张" },
                                    { value: "unlimited", label: "不限制" },
                                  ]}
                                  disabled={kbLimitSaving}
                                  ariaLabel="选择检索图片上限"
                                  style={{ minWidth: 200 }}
                                />
                              </Row>
                              <Row label="生效时机" desc="图片来自知识库图片索引；未生成图片描述或检索未命中时自动跳过，纯文本检索不受影响">
                                <span className="settings-status">命中不足时自动补检图片描述分块</span>
                              </Row>
                            </section>
                          )}

                          {kbView === "desc" && (
                            <section className="settings-card">
                              <div className="settings-form-fields">
                                <div className="field">
                                  <label>概览描述文案</label>
                                  <input
                                    className="input"
                                    value={kbDescDraft}
                                    onChange={(e) => setKbDescDraft(e.target.value)}
                                    placeholder="暂无描述"
                                    aria-label="知识库概览描述文案"
                                  />
                                  <div className="hint">
                                    展示在知识库详情页概览面板顶部；知识库自身已填写描述时优先展示知识库描述，留空恢复默认「暂无描述」。
                                  </div>
                                </div>
                              </div>
                              <div className="settings-detail-actions-bottom">
                                <span />
                                <div className="settings-form-actions-right">
                                  <button
                                    className="btn primary"
                                    disabled={kbDescSaving || !descChanged}
                                    onClick={() => void saveKbDesc()}
                                  >
                                    {kbDescSaving ? "保存中…" : "保存"}
                                  </button>
                                </div>
                              </div>
                            </section>
                          )}

                          {kbView === "sugg" && (
                            <section className="settings-card">
                              <div className="settings-form-fields">
                                <div className="field">
                                  <label>预置提示词列表</label>
                                  <textarea
                                    className="textarea"
                                    rows={6}
                                    value={kbSuggDraft}
                                    onChange={(e) => setKbSuggDraft(e.target.value)}
                                    placeholder={"这个知识库包含哪些内容？\n有哪些历史缺陷和根因？"}
                                    aria-label="对话预置提示词"
                                  />
                                  <div className="hint">
                                    展示在对话输入框下方，点击填入输入框；每行一条，最多 10 条，全部清空恢复默认。
                                  </div>
                                </div>
                              </div>
                              <div className="settings-detail-actions-bottom">
                                <span />
                                <div className="settings-form-actions-right">
                                  <button
                                    className="btn primary"
                                    disabled={kbDescSaving || !suggChanged}
                                    onClick={() => void saveKbSugg()}
                                  >
                                    {kbDescSaving ? "保存中…" : "保存"}
                                  </button>
                                </div>
                              </div>
                            </section>
                          )}
                        </div>
                      )}
                    </div>
                  </div>
                </section>
              )}

              {section === "parse" && (
                <section className="settings-model-section">
                  <div className="settings-split">
                    {/* 左侧：解析方式列表（对齐模型服务页 provider 列表）——绿点 = 当前启用的解析方式 */}
                    <nav className="settings-split-nav" aria-label="文档解析配置">
                      <div className="settings-split-group-title">
                        解析方式
                        <div className="settings-split-title-actions">
                          <button
                            type="button"
                            className="settings-icon-btn"
                            title="使用说明"
                            aria-label="查看文档处理使用说明"
                            onClick={openParseHelp}
                          >
                            <NavIcon name="help" size={14} />
                          </button>
                        </div>
                      </div>
                      {PARSE_NAV_METHODS.map((m) => (
                        <button
                          key={m.id}
                          type="button"
                          className={`settings-split-item${activeParseView === m.id ? " active" : ""}`}
                          aria-current={activeParseView === m.id ? "true" : undefined}
                          title={m.label}
                          onClick={() => setParseView(m.id)}
                        >
                          <span className="nav-ico"><NavIcon name={PARSE_VIEW_ICONS[m.id]} size={15} /></span>
                          <span className="settings-split-item-name">{m.label}</span>
                          {PARSE_NAV_TAGS[m.id] && <span className="settings-split-tag">{PARSE_NAV_TAGS[m.id]}</span>}
                          {parse?.method === m.id && (
                            <span className="settings-split-dot ok" title="当前使用" aria-label="当前使用" />
                          )}
                        </button>
                      ))}
                      <div className="settings-split-group-title spacing">通用</div>
                      <button
                        type="button"
                        className={`settings-split-item${activeParseView === "scopes" ? " active" : ""}`}
                        aria-current={activeParseView === "scopes" ? "true" : undefined}
                        onClick={() => setParseView("scopes")}
                      >
                        <span className="nav-ico"><NavIcon name="check" size={15} /></span>
                        <span className="settings-split-item-name">应用范围</span>
                      </button>
                    </nav>

                    {/* 右侧：选中项的具体配置（对齐模型服务页 detail 头卡 + 表单卡） */}
                    <div className="settings-split-detail">
                      {parse === null ? (
                        <div className="settings-detail-empty">
                          <div className="empty"><div className="big"><NavIcon name="settings" size={26} /></div>加载中…</div>
                        </div>
                      ) : (
                        <div className="settings-detail">
                          {activeParseView === "scopes" ? (
                            <>
                              <div className="settings-detail-head">
                                <div className="settings-detail-title-wrap">
                                  <span className="settings-detail-logo"><NavIcon name="check" size={16} /></span>
                                  <div className="settings-detail-title-main">
                                    <div className="settings-detail-title">
                                      <span className="settings-detail-name">应用范围</span>
                                    </div>
                                    <div className="settings-detail-sub">
                                      {parse.enabledScopes.length} / {PARSE_SCOPES.length} 个入口已启用
                                    </div>
                                  </div>
                                </div>
                              </div>
                              <section className="settings-card">
                                {/* 生效逻辑：随当前解析方式展示回退链 */}
                                <div className="settings-logic">
                                  <div className="settings-logic-title"><NavIcon name="help" size={13} /> 生效逻辑（当前：{parse?.method === "mineru" ? "MinerU 精准解析" : "MarkItDown"}）</div>
                                  {parse?.method === "mineru" ? (
                                    <>
                                      <div className="settings-logic-rule">
                                        <span className="num">1</span>
                                        <span className="settings-logic-node">MinerU 精准解析</span>
                                        未使用或解析失败
                                        <span className="settings-logic-arrow">→</span>
                                        <span className="settings-logic-node primary">MarkItDown 默认解析</span>
                                      </div>
                                      <div className="settings-logic-rule">
                                        <span className="num">2</span>
                                        <span className="settings-logic-node primary">MarkItDown</span>
                                        全局生效，作为兜底解析
                                      </div>
                                    </>
                                  ) : (
                                    <>
                                      <div className="settings-logic-rule">
                                        <span className="num">1</span>
                                        <span className="settings-logic-node primary">MarkItDown 默认解析</span>
                                        全局生效，作为兜底解析
                                      </div>
                                      <div className="settings-logic-rule">
                                        <span className="num">2</span>
                                        执行失败自动重试 2 次
                                        <span className="settings-logic-arrow">→</span>
                                        仍失败则转人工校正
                                      </div>
                                    </>
                                  )}
                                </div>
                                <p className="settings-resource-desc">勾选的入口使用当前解析方式；未勾选的入口使用内置本地解析。</p>
                                <div className="settings-detail-rows">
                                  {PARSE_SCOPES.map((scope) => {
                                    const checked = parse.enabledScopes.includes(scope.id);
                                    return (
                                      <Row key={scope.id} label={scope.label} desc={scope.desc}>
                                        <Checkbox
                                          checked={checked}
                                          onChange={(v) => void toggleParseScope(scope.id, v)}
                                          disabled={scopesSaving}
                                          ariaLabel={`${checked ? "停用" : "启用"}${scope.label}的文档处理`}
                                        />
                                      </Row>
                                    );
                                  })}
                                </div>
                              </section>
                            </>
                          ) : (
                            <>
                              <div className="settings-detail-head">
                                <div className="settings-detail-title-wrap">
                                  <span className="settings-detail-logo">
                                    <NavIcon name={PARSE_VIEW_ICONS[activeParseView]} size={16} />
                                  </span>
                                  <div className="settings-detail-title-main">
                                    <div className="settings-detail-title">
                                      <span className="settings-detail-name">{activeMethodMeta?.label}</span>
                                      {parse.method === activeParseView && <span className="settings-active-badge">当前使用</span>}
                                    </div>
                                    <div className="settings-detail-sub">{PARSE_VIEW_SUBS[activeParseView]}</div>
                                  </div>
                                </div>
                                <div className="settings-detail-actions">
                                  {parse.method !== activeParseView && (
                                    <button
                                      className="btn sm"
                                      disabled={methodSaving}
                                      onClick={() => void changeParseMethod(activeParseView)}
                                    >
                                      {methodSaving ? "切换中…" : "设为当前"}
                                    </button>
                                  )}
                                </div>
                              </div>
                              <section className="settings-card">
                                <p className="settings-resource-desc">{activeMethodMeta?.desc}</p>
                                {activeMethodMeta?.url && (
                                  <div className="settings-provider-links">
                                    <a href={activeMethodMeta.url} target="_blank" rel="noreferrer">官方文档</a>
                                  </div>
                                )}

                                {activeParseView === "markitdown" && (
                                  <>
                                    <Row label="运行状态" desc="本机通过 markitdown 命令行执行；瞬时失败自动重试（最多 2 次），仍失败进入人工校正">
                                      <span className="settings-status">
                                        {parse.markitdown ? (
                                          <>
                                            <StatusDot ok={parse.markitdown.available} />
                                            {parse.markitdown.available
                                              ? `已就绪 · markitdown ${parse.markitdown.version ?? ""}`.trim()
                                              : "未检测到"}
                                          </>
                                        ) : (
                                          <>
                                            <span className="settings-spinner" aria-hidden />
                                            检测中…
                                          </>
                                        )}
                                      </span>
                                      <button
                                        type="button"
                                        className="settings-icon-btn"
                                        title="重新检测"
                                        aria-label="重新检测 MarkItDown"
                                        disabled={detecting || !parse.markitdown}
                                        onClick={() => void redetectMarkItDown()}
                                      >
                                        {detecting ? <span className="settings-spinner" aria-hidden /> : <NavIcon name="refresh" size={16} />}
                                      </button>
                                    </Row>
                                    {parse.markitdown?.command && (
                                      <Row
                                        label="执行命令"
                                        desc={
                                          parse.markitdown.via === "uvx"
                                            ? "通过 uv 隔离环境运行（首次执行会自动下载依赖）"
                                            : parse.markitdown.via === "env"
                                              ? "来自环境变量 MARKITDOWN_BIN"
                                              : "来自 PATH 中的 markitdown"
                                        }
                                      >
                                        <span className="settings-badge settings-badge-ellipsis">{parse.markitdown.command}</span>
                                      </Row>
                                    )}
                                    {parse.markitdown && !parse.markitdown.available && (
                                      <Row label="安装方式" desc={parse.markitdown.error ?? "未找到可执行文件"}>
                                        <span className="settings-badge settings-badge-ellipsis">{MARKITDOWN_INSTALL_HINT}</span>
                                      </Row>
                                    )}
                                  </>
                                )}

                                {activeParseView === "mineru" && mineru && (
                                  <>
                                    <Row
                                      label="解析模式"
                                      desc={
                                        mineru.mode === "precise"
                                          ? "精准解析 API：版面与表格还原、扫描件 OCR、公式识别，≤200MB / ≤200 页，输出含图片"
                                          : mineru.mode === "agent"
                                            ? "Agent 轻量解析 API：无需 Token，按 IP 限频；≤10MB / ≤20 页 / 单文件，仅输出 Markdown。配置 Token 后自动切换为精准解析"
                                            : "已禁用轻量解析（MINERU_ALLOW_AGENT=false），且未配置 Token，上传文档将回退 MarkItDown 解析（带失败重试，仍失败则进入人工校正）"
                                      }
                                    >
                                      <span className="settings-status">
                                        <StatusDot ok={mineru.mode !== "none"} />
                                        {mineru.mode === "precise" ? "精准解析" : mineru.mode === "agent" ? "Agent 轻量解析" : "不可用"}
                                      </span>
                                    </Row>
                                    <Row
                                      label="Token 状态"
                                      desc="精准解析需要 Token；留空则使用 Agent 轻量解析"
                                    >
                                      <span className="settings-status">
                                        <StatusDot ok={mineru.configured} />
                                        {mineruStatusText}
                                      </span>
                                    </Row>
                                    {mineru.mode === "precise" && (
                                      <Row label="解析模型" desc="由环境变量 MINERU_MODEL_VERSION 指定（pipeline / vlm）">
                                        <span className="settings-badge">{mineru.modelVersion}</span>
                                      </Row>
                                    )}
                                    {mineru.tokenSource === "settings" && mineru.updatedAt && (
                                      <Row label="更新时间" desc="Token 最后一次在设置中保存的时间">
                                        <span className="settings-badge">{mineru.updatedAt}</span>
                                      </Row>
                                    )}

                                    <div className="settings-section-label">API Token</div>
                                    <div className="settings-form-fields">
                                      <div className="field">
                                        <label className="req">MinerU API Token</label>
                                        <input
                                          className="input"
                                          type="password"
                                          value={mineruToken}
                                          onChange={(e) => {
                                            setMineruToken(e.target.value);
                                            setMineruTest(null);
                                          }}
                                          placeholder={
                                            mineru.tokenMasked
                                              ? `当前 ${mineru.tokenMasked}，输入新 Token 以替换`
                                              : "在 MinerU 控制台创建 Token 后粘贴到此处"
                                          }
                                          aria-label="MinerU API Token"
                                        />
                                        <div className="settings-provider-links">
                                          <a href={MINERU_TOKEN_URL} target="_blank" rel="noreferrer">获取 Token</a>
                                        </div>
                                      </div>
                                    </div>
                                    <div className="settings-detail-actions-bottom">
                                      <button
                                        className="btn"
                                        disabled={mineruTesting || mineruSaving || (!mineruToken.trim() && !mineru.configured)}
                                        onClick={() => void testMinerUToken()}
                                      >
                                        {mineruTesting ? "验证中…" : "验证 Token"}
                                      </button>
                                      <div className="settings-form-actions-right">
                                        {mineru.tokenSource === "settings" && (
                                          <Popconfirm
                                            triggerLabel="清除"
                                            triggerClassName="btn"
                                            triggerAriaLabel="清除设置中的 MinerU Token"
                                            title="清除 Token"
                                            message="将清除设置中保存的 MinerU Token；若 .env 配置了 MINERU_API_TOKEN 则回退使用它，否则改用 Agent 轻量解析（≤10MB / ≤20 页）。"
                                            danger
                                            confirmText="清除"
                                            onConfirm={() => void clearMinerUToken()}
                                          />
                                        )}
                                        <button
                                          className="btn primary"
                                          disabled={mineruSaving || mineruTesting || !mineruToken.trim()}
                                          onClick={() => void saveMinerUToken()}
                                        >
                                          {mineruSaving ? "保存中…" : "保存"}
                                        </button>
                                      </div>
                                    </div>
                                    {mineruTest && (
                                      <div className={`settings-test-detail${mineruTest.ok ? " ok" : " fail"}`}>
                                        <span className="settings-test-detail-msg">
                                          {mineruTest.ok ? `Token 有效 · ${mineruTest.latencyMs}ms` : mineruTest.message}
                                        </span>
                                      </div>
                                    )}
                                  </>
                                )}
                              </section>
                            </>
                          )}
                        </div>
                      )}
                    </div>
                  </div>
                </section>
              )}

              {section === "workflow" && <WorkflowStageConfigSection />}

              {section === "agent" && !config && (
                <section className="settings-model-section">
                  <div className="settings-split-empty">加载中…</div>
                </section>
              )}

              {section === "agent" && config && (
                <section className="settings-model-section">
                  <div className="settings-split">
                    {/* 左侧：Pi Agent 配置列表（分组：通道 / 说明）——Agent 通道项的状态标签显示当前开闭 */}
                    <nav className="settings-split-nav" aria-label="Pi Agent 配置">
                      {AGENT_VIEWS.map((v) => (
                        <div key={v.id}>
                          <div className={`settings-split-group-title${v.group === "通道" ? "" : " spacing"}`}>{v.group}</div>
                          <button
                            type="button"
                            className={`settings-split-item${agentView === v.id ? " active" : ""}`}
                            aria-current={agentView === v.id ? "true" : undefined}
                            onClick={() => setAgentView(v.id)}
                          >
                            <span className="nav-ico"><NavIcon name={v.icon} size={15} /></span>
                            <span className="settings-split-item-name">{v.label}</span>
                            {v.id === "channel" && (
                              <span className={`settings-split-tag${config.piAgentEnabled ? " ok" : ""}`}>
                                {config.piAgentEnabled ? "已开启" : "已关闭"}
                              </span>
                            )}
                          </button>
                        </div>
                      ))}
                    </nav>

                    {/* 右侧：选中项的详情（对齐模型服务页 detail 头卡 + 表单卡） */}
                    <div className="settings-split-detail">
                      <div className="settings-detail">
                        <div className="settings-detail-head">
                          <div className="settings-detail-title-wrap">
                            <span className="settings-detail-logo">
                              <NavIcon name={AGENT_VIEWS.find((v) => v.id === agentView)!.icon} size={16} />
                            </span>
                            <div className="settings-detail-title-main">
                              <div className="settings-detail-title">
                                <span className="settings-detail-name">{AGENT_VIEWS.find((v) => v.id === agentView)!.label}</span>
                                {agentView === "channel" && (
                                  <span className={`settings-split-tag${config.piAgentEnabled ? " ok" : ""}`}>
                                    {config.piAgentEnabled ? "已开启" : "已关闭"}
                                  </span>
                                )}
                              </div>
                              <div className="settings-detail-sub">{AGENT_VIEWS.find((v) => v.id === agentView)!.sub}</div>
                            </div>
                          </div>
                        </div>

                        {agentView === "channel" && (
                          <section className="settings-card">
                            <Row
                              label="启用 Pi Agent 通道（AgentSession）"
                              desc={
                                config.piAgentEnabled
                                  ? "阶段执行优先走 Pi Agent 原生 Skill 调用（/skill:name），MCP 服务器随之接入会话"
                                  : "阶段执行走 LLM 通道（直接调用模型 API），关闭不影响用例生成主链路"
                              }
                            >
                              <Switch
                                checked={config.piAgentEnabled}
                                disabled={piAgentSaving}
                                onChange={(v) => void togglePiAgent(v)}
                                ariaLabel="启用 Pi Agent 通道"
                              />
                            </Row>
                            {config.piSdkPath && (
                              <Row label="SDK 源码路径" desc="指向本地 pi-main 源码目录">
                                <span className="settings-badge settings-badge-ellipsis">{config.piSdkPath}</span>
                              </Row>
                            )}
                            <p className="settings-resource-desc">
                              切换立即生效、无需重启服务：编排器每次执行阶段时实时读取开关；正在执行的阶段按原通道完成。此处设置优先于 .env 的 PI_AGENT 环境变量默认值。
                            </p>
                          </section>
                        )}

                        {agentView === "compare" && (
                          <section className="settings-card">
                            <div className="pi-compare-wrap">
                              <table className="pi-compare">
                                <thead>
                                  <tr>
                                    <th>维度</th>
                                    <th>未开启</th>
                                    <th className="on">开启</th>
                                  </tr>
                                </thead>
                                <tbody>
                                  <tr>
                                    <td>阶段执行通道</td>
                                    <td>LLM 通道：直接调用模型 API，SKILL.md 作为提示词</td>
                                    <td>Pi Agent 原生通道：AgentSession 按 /skill:技能名 调用</td>
                                  </tr>
                                  <tr>
                                    <td>MCP 工具</td>
                                    <td>不接入会话（mcp.json 中的服务器不生效）</td>
                                    <td>自动接入，Agent 可调用已启用的服务器工具</td>
                                  </tr>
                                  <tr>
                                    <td>/skill: 原生调用</td>
                                    <td>不可用（含 skills-ext 拓展技能）</td>
                                    <td>可用，会话中可直接调用内置与拓展技能</td>
                                  </tr>
                                  <tr>
                                    <td>用例生成主链路</td>
                                    <td className="same">正常（七阶段 + 质量门禁完整）</td>
                                    <td className="same">正常（与未开启无产出差异）</td>
                                  </tr>
                                  <tr>
                                    <td>知识库问答</td>
                                    <td className="same">正常（不受开关影响）</td>
                                    <td className="same">正常（不受开关影响）</td>
                                  </tr>
                                </tbody>
                              </table>
                              <div className="pi-compare-note">
                                两种通道下用例生成主链路与产出质量保证一致；差异集中在 Agent 的工具调用能力上。
                                需要让 Agent 结合外部工具（读仓库代码、查测试平台数据等）时再开启即可。
                              </div>
                            </div>
                          </section>
                        )}
                      </div>
                    </div>
                  </div>

                  {piAgentModal && (
                    <Modal
                      open
                      title={piAgentModal.enabled ? "Pi Agent 已启用" : "Pi Agent 已关闭"}
                      width={480}
                      onClose={() => setPiAgentModal(null)}
                      footer={
                        <button className="btn primary" onClick={() => setPiAgentModal(null)}>知道了</button>
                      }
                    >
                      <div className="settings-form-fields">
                        <div className="hint">
                          设置已保存并<strong>立即生效，无需重启服务</strong>：编排器在每次执行阶段时实时读取开关。
                        </div>
                        <div className="hint">
                          {piAgentModal.enabled
                            ? "从下一阶段开始走 Pi Agent 原生通道（/skill:技能名），MCP 服务器随之接入会话；正在执行的阶段按原通道完成。"
                            : "从下一阶段开始走 LLM 通道（直接调用模型 API），用例生成主链路不受影响；正在执行的阶段按原通道完成。"}
                        </div>
                        <div className="hint">此处设置优先于 .env 的 PI_AGENT 环境变量默认值。</div>
                      </div>
                    </Modal>
                  )}
                </section>
              )}

              {section === "mcp" && (
                <section className="settings-model-section">
                  <div className="settings-mcp-layout">
                    {/* 二级纵向菜单（cherry MCP 页左侧子菜单）：MCP 服务器 + 发现（内置/市场） */}
                    <nav className="mcp-subnav" aria-label="MCP 分类">
                      <div className="settings-nav-group" role="group" aria-label="MCP">
                        <div className="settings-nav-title">MCP</div>
                        <button
                          type="button"
                          className={`settings-nav-item${mcpTab === "servers" ? " active" : ""}`}
                          aria-current={mcpTab === "servers" ? "page" : undefined}
                          onClick={() => setMcpTab("servers")}
                        >
                          <span className="nav-ico"><NavIcon name="knowledge" size={15} /></span>
                          <span className="settings-nav-label">MCP 服务器</span>
                          {mcpServers.length > 0 && <span className="settings-tab-count">{mcpServers.length}</span>}
                        </button>
                      </div>
                      <div className="settings-nav-group" role="group" aria-label="发现">
                        <div className="settings-nav-title">发现</div>
                        <button
                          type="button"
                          className={`settings-nav-item${mcpTab === "builtin" ? " active" : ""}`}
                          aria-current={mcpTab === "builtin" ? "page" : undefined}
                          onClick={() => setMcpTab("builtin")}
                        >
                          <span className="nav-ico"><NavIcon name="folder" size={15} /></span>
                          <span className="settings-nav-label">内置服务器</span>
                        </button>
                        <button
                          type="button"
                          className={`settings-nav-item${mcpTab === "market" ? " active" : ""}`}
                          aria-current={mcpTab === "market" ? "page" : undefined}
                          onClick={() => setMcpTab("market")}
                        >
                          <span className="nav-ico"><NavIcon name="sparkles" size={15} /></span>
                          <span className="settings-nav-label">市场</span>
                        </button>
                      </div>
                    </nav>

                    <div className="mcp-view">

                  {mcpTab === "builtin" && (
                    <section className="settings-card">
                      <div className="settings-card-title">内置服务器</div>
                      <div className="skill-empty">
                        <div className="big"><NavIcon name="wrench" size={26} /></div>
                        <div>内置服务器为预留分区</div>
                        <div className="hint">
                          后续开发的平台工具服务（如需求检索、用例质量分析、文档后处理等）将在此统一配置与展示，
                          随应用内置提供、无需手动添加；当前可先使用「服务器」与「市场」。
                        </div>
                      </div>
                    </section>
                  )}

                  {mcpTab === "market" && (
                    <section className="settings-card">
                      <div className="settings-card-title">
                        市场
                        <span className="settings-hint-inline">精选 MCP 服务器，一键写入全局 mcp.json（自动保存，新会话生效）</span>
                      </div>
                      <div className="market-list">
                        <div className="market-row">
                          <span className="market-ico">GH</span>
                          <div className="market-row-main">
                            <div className="market-row-name">
                              github-mcp
                              <span className="skill-card-tag">官方 · 需要令牌</span>
                              {mcpServers.some((srv) => srv.name === "github-mcp") && (
                                <span className="settings-active-badge">已添加</span>
                              )}
                            </div>
                            <div className="market-row-desc">
                              GitHub 官方 MCP 服务器：仓库、Issue、Pull Request、代码检索等能力。安装后写入
                              GITHUB_PERSONAL_ACCESS_TOKEN 环境变量（令牌可留空，稍后在 mcp.json 中填写）。
                            </div>
                          </div>
                          <div className="market-row-actions">
                            <code className="skill-card-inv">codemode</code>
                            {mcpServers.some((srv) => srv.name === "github-mcp") ? null : (
                              <button type="button" className="btn sm" onClick={() => setGithubModalOpen(true)}>添加</button>
                            )}
                            <a
                              className="market-link"
                              href="https://github.com/github/github-mcp-server"
                              target="_blank"
                              rel="noreferrer"
                              title="打开 GitHub 仓库"
                              aria-label="打开 github-mcp 仓库"
                            >
                              <NavIcon name="external" size={15} />
                            </a>
                          </div>
                        </div>

                        <div className="market-row">
                          <span className="market-ico">PW</span>
                          <div className="market-row-main">
                            <div className="market-row-name">
                              playwright-mcp
                              <span className="skill-card-tag">官方</span>
                              {mcpServers.some((srv) => srv.name === "playwright-mcp") && (
                                <span className="settings-active-badge">已添加</span>
                              )}
                            </div>
                            <div className="market-row-desc">
                              Playwright 官方 MCP 服务器：浏览器自动化（页面导航、点击填表、截图与可访问性快照），无需额外凭证。
                            </div>
                          </div>
                          <div className="market-row-actions">
                            <code className="skill-card-inv">direct</code>
                            {mcpServers.some((srv) => srv.name === "playwright-mcp") ? null : (
                              <button
                                type="button"
                                className="btn sm"
                                onClick={() =>
                                  void installMarketServer({
                                    originalName: null,
                                    name: "playwright-mcp",
                                    transport: "stdio",
                                    command: "npx",
                                    url: "",
                                    args: ["-y", "@playwright/mcp@latest"],
                                    exposure: "direct",
                                    enabled: true,
                                  })
                                }
                              >
                                添加
                              </button>
                            )}
                            <a
                              className="market-link"
                              href="https://github.com/microsoft/playwright-mcp"
                              target="_blank"
                              rel="noreferrer"
                              title="打开 GitHub 仓库"
                              aria-label="打开 playwright-mcp 仓库"
                            >
                              <NavIcon name="external" size={15} />
                            </a>
                          </div>
                        </div>
                      </div>

                      {githubModalOpen && (
                        <Modal
                          open
                          title="添加 github-mcp"
                          width={480}
                          onClose={() => setGithubModalOpen(false)}
                          footer={
                            <>
                              <button className="btn" onClick={() => setGithubModalOpen(false)}>取消</button>
                              <button
                                className="btn primary"
                                onClick={() => {
                                  void installMarketServer({
                                    originalName: null,
                                    name: "github-mcp",
                                    transport: "stdio",
                                    command: "npx",
                                    url: "",
                                    args: ["-y", "@modelcontextprotocol/server-github"],
                                    exposure: "codemode",
                                    enabled: true,
                                    env: { GITHUB_PERSONAL_ACCESS_TOKEN: githubToken.trim() },
                                  });
                                  setGithubToken("");
                                  setGithubModalOpen(false);
                                }}
                              >
                                添加
                              </button>
                            </>
                          }
                        >
                          <div className="settings-form-fields">
                            <div className="field">
                              <label>GitHub Personal Access Token</label>
                              <input
                                className="input"
                                type="password"
                                value={githubToken}
                                onChange={(e) => setGithubToken(e.target.value)}
                                placeholder="ghp_…（可留空，稍后在 mcp.json 中填写）"
                                aria-label="GitHub Personal Access Token"
                              />
                              <div className="hint">
                                用于访问 GitHub API。创建入口：GitHub → Settings → Developer settings → Personal access tokens。
                              </div>
                            </div>
                            <div className="hint">点击「添加」后写入全局 mcp.json 并自动保存，新会话生效。</div>
                          </div>
                        </Modal>
                      )}
                    </section>
                  )}

                  {mcpTab === "servers" && (
                  <div className="settings-split">
                    <nav className="settings-split-nav" aria-label="MCP 服务器列表">
                      <div className="settings-split-group-title">
                        已配置服务器
                        <span className="settings-count">{mcp?.servers.length ?? 0}</span>
                      </div>
                      <div className="settings-split-footer">
                        <button type="button" className="settings-add-btn" onClick={openMcpAdd}>
                          <NavIcon name="plus" size={14} />
                          添加服务器
                        </button>
                      </div>
                      {mcpServers.map((server) => (
                        <button
                          key={`${server.scope}-${server.name}`}
                          type="button"
                          className={`settings-split-item${selectedMcpServer?.name === server.name ? " active" : ""}`}
                          aria-current={selectedMcpServer?.name === server.name ? "true" : undefined}
                          title={server.name}
                          onClick={() => setSelectedMcpServerName(server.name)}
                        >
                          <span className="nav-ico"><NavIcon name="knowledge" size={14} /></span>
                          <span className="settings-split-item-name">{server.name}</span>
                          <span className={`settings-split-dot${server.enabled ? " ok" : ""}`} title={server.enabled ? "已启用" : "已禁用"} />
                        </button>
                      ))}
                      {mcp === null && <div className="settings-split-empty">加载中…</div>}
                      {mcp !== null && !mcpServers.length && (
                        <div className="settings-split-empty">
                          暂无服务器
                          <div className="hint">在右侧 mcp.json 中添加，例如文件系统、数据库或内部工具服务。</div>
                        </div>
                      )}
                    </nav>

                    <div className="settings-split-detail">
                      {selectedMcpServer ? (
                        <section className="settings-card">
                          <div className="settings-card-title">
                            {selectedMcpServer.name}
                            {!selectedMcpServer.enabled && <span className="settings-badge is-muted">已禁用</span>}
                            {selectedMcpServer.scope === "global" && (
                              <span className="settings-title-actions">
                                <button type="button" className="btn sm" onClick={() => openMcpEdit(selectedMcpServer)}>编辑</button>
                                <Popconfirm
                                  triggerLabel="删除"
                                  triggerClassName="btn sm"
                                  triggerAriaLabel={`删除服务器 ${selectedMcpServer.name}`}
                                  title="删除 MCP 服务器"
                                  message={`将从全局 mcp.json 移除「${selectedMcpServer.name}」并立即保存，确认删除吗？`}
                                  danger
                                  confirmText="删除"
                                  onConfirm={() => void removeMcpServer(selectedMcpServer)}
                                />
                              </span>
                            )}
                          </div>
                          <Row label="传输方式" desc="stdio 为本地子进程（命令行），http 为远程服务端点">
                            <span className="settings-badge">{selectedMcpServer.transport}</span>
                          </Row>
                          <Row label={selectedMcpServer.transport === "stdio" ? "启动命令" : "服务端点"}>
                            <span className="settings-badge settings-badge-ellipsis">{selectedMcpServer.target}</span>
                          </Row>
                          {selectedMcpServer.transport === "stdio" && selectedMcpServer.args.length > 0 && (
                            <Row label="启动参数" desc="追加到启动命令后的参数">
                              <span className="settings-badge settings-badge-ellipsis">{selectedMcpServer.args.join(" ")}</span>
                            </Row>
                          )}
                          <Row label="作用域" desc="全局配置所有项目共享；项目配置来自仓库内 .pi/mcp.json（只读）">
                            <span className="settings-badge">{selectedMcpServer.scope === "project" ? "项目" : "全局"}</span>
                          </Row>
                          <Row label="暴露方式（exposure）" desc={EXPOSURE_LABELS[selectedMcpServer.exposure] ?? "工具暴露给模型的方式"}>
                            <span className="settings-badge">{selectedMcpServer.exposure}</span>
                          </Row>
                          {selectedMcpServer.envKeys?.length ? (
                            <Row label="环境变量" desc="写入 mcp.json 的环境变量键（值不展示，可在 mcp.json 中修改）">
                              <span className="settings-badge settings-badge-ellipsis">{selectedMcpServer.envKeys.join(", ")}</span>
                            </Row>
                          ) : null}
                          <Row
                            label="启用状态"
                            desc={
                              selectedMcpServer.scope === "global"
                                ? "关闭后工具不会接入 Agent 会话；切换自动保存"
                                : "项目作用域只读，可在项目内 .pi/mcp.json 中覆盖"
                            }
                          >
                            <Switch
                              checked={selectedMcpServer.enabled}
                              disabled={selectedMcpServer.scope !== "global" || mcpSaving}
                              onChange={(v) => void toggleMcpServer(selectedMcpServer.name, v)}
                              ariaLabel={`${selectedMcpServer.enabled ? "禁用" : "启用"}服务器 ${selectedMcpServer.name}`}
                            />
                          </Row>
                        </section>
                      ) : (
                        <section className="settings-card">
                          <div className="settings-empty">
                            尚未配置 MCP 服务器。在下方 mcp.json 中添加即可，例如文件系统、数据库或内部工具服务。
                          </div>
                        </section>
                      )}

                      <section className="settings-card">
                        <div className="settings-card-title">配置文件</div>
                        <Row
                          label="生效范围"
                          desc="MCP 由 Pi 内置扩展提供，知识库问答与用例生成的全部 Agent 会话共用同一套配置"
                        >
                          <span className={`settings-badge${config?.piAgentEnabled ? "" : " is-muted"}`}>
                            {config?.piAgentEnabled ? "Pi 通道已启用" : "Pi 通道未启用（需 PI_AGENT=on）"}
                          </span>
                        </Row>
                        <Row label="全局配置" desc="用户级配置，所有项目共享；保存后对新会话生效">
                          <code className="mcp-path">{mcp?.globalPath ?? "—"}</code>
                        </Row>
                        {mcp?.projectExists ? (
                          <Row label="项目配置" desc="仓库内 .pi/mcp.json（只读展示，Pi 在项目受信任后读取）">
                            <code className="mcp-path">{mcp.projectPath}</code>
                          </Row>
                        ) : null}
                      </section>

                      <section className="settings-card">
                        <div className="settings-card-title">
                          mcp.json
                          <span className="settings-hint-inline">
                            服务器列表的来源；exposure：codemode / deferred / direct / hidden
                          </span>
                        </div>
                        <textarea
                          className="textarea mcp-editor"
                          spellCheck={false}
                          value={mcpDraft}
                          onChange={(e) => {
                            setMcpDraft(e.target.value);
                            setMcpError(null);
                          }}
                          placeholder={MCP_CONFIG_TEMPLATE}
                          rows={12}
                        />
                        {mcpError ? <div className="mcp-error">{mcpError}</div> : null}
                        <div className="mcp-actions">
                          <button
                            type="button"
                            className="btn sm"
                            disabled={mcpSaving}
                            onClick={() => {
                              setMcpDraft(MCP_CONFIG_TEMPLATE);
                              setMcpError(null);
                            }}
                          >
                            填入模板
                          </button>
                          <button type="button" className="btn primary sm" disabled={mcpSaving} onClick={() => void saveMcp()}>
                            {mcpSaving ? "保存中…" : "保存配置"}
                          </button>
                        </div>
                      </section>
                    </div>
                  </div>
                  )}

                    </div>
                  </div>

                  {mcpForm && (
                    <Modal
                      open
                      title={mcpForm.originalName ? `编辑服务器 · ${mcpForm.originalName}` : "添加 MCP 服务器"}
                      width={520}
                      onClose={() => setMcpForm(null)}
                      footer={
                        <>
                          <button className="btn" onClick={() => setMcpForm(null)} disabled={mcpSaving}>取消</button>
                          <button className="btn primary" disabled={mcpSaving} onClick={() => void submitMcpForm()}>
                            {mcpSaving ? "保存中…" : "保存"}
                          </button>
                        </>
                      }
                    >
                      <div className="settings-form-fields">
                        <div className="field">
                          <label className="req">名称</label>
                          <input
                            className="input"
                            value={mcpForm.name}
                            onChange={(e) => setMcpForm((f) => (f ? { ...f, name: e.target.value } : f))}
                            placeholder="如：filesystem"
                            autoFocus
                          />
                        </div>
                        <div className="field">
                          <label className="req">类型</label>
                          <Select
                            value={mcpForm.transport}
                            onChange={(v) => setMcpForm((f) => (f ? { ...f, transport: v as "stdio" | "http" } : f))}
                            options={[
                              { value: "stdio", label: "stdio（本地子进程）" },
                              { value: "http", label: "http（远程服务端点）" },
                            ]}
                            ariaLabel="选择传输类型"
                          />
                        </div>
                        {mcpForm.transport === "stdio" ? (
                          <>
                            <div className="field">
                              <label className="req">启动命令</label>
                              <input
                                className="input"
                                value={mcpForm.command}
                                onChange={(e) => setMcpForm((f) => (f ? { ...f, command: e.target.value } : f))}
                                placeholder="如：npx"
                              />
                            </div>
                            <div className="field">
                              <label>启动参数</label>
                              <input
                                className="input"
                                value={mcpForm.argsText}
                                onChange={(e) => setMcpForm((f) => (f ? { ...f, argsText: e.target.value } : f))}
                                placeholder="空格分隔，如：-y @modelcontextprotocol/server-filesystem ."
                              />
                            </div>
                          </>
                        ) : (
                          <div className="field">
                            <label className="req">服务端点 URL</label>
                            <input
                              className="input"
                              value={mcpForm.url}
                              onChange={(e) => setMcpForm((f) => (f ? { ...f, url: e.target.value } : f))}
                              placeholder="https://example.com/mcp"
                            />
                          </div>
                        )}
                        <div className="field">
                          <label>暴露方式（exposure）</label>
                          <Select
                            value={mcpForm.exposure}
                            onChange={(v) => setMcpForm((f) => (f ? { ...f, exposure: v } : f))}
                            options={[
                              { value: "codemode", label: "codemode · 脚本内调用" },
                              { value: "deferred", label: "deferred · 按需检索" },
                              { value: "direct", label: "direct · 直接给模型" },
                              { value: "hidden", label: "hidden · 对模型隐藏" },
                            ]}
                            ariaLabel="选择暴露方式"
                          />
                        </div>
                        <div className="field">
                          <label className="inline-flex items-center gap-2">
                            <Switch
                              checked={mcpForm.enabled}
                              onChange={(v) => setMcpForm((f) => (f ? { ...f, enabled: v } : f))}
                              ariaLabel="启用该服务器"
                            />
                            <span>保存后立即启用（关闭则写入 enabled: false）</span>
                          </label>
                        </div>
                        <div className="hint">保存后写入全局 mcp.json 并立即生效（新会话加载）。</div>
                      </div>
                    </Modal>
                  )}
                </section>
              )}

              {section === "skills" && (
                <section className="settings-model-section">
                  <div className="settings-split">
                    {/* 左侧：技能分类（不枚举技能；右侧展示该分类下的技能卡片）——拓展组标题右侧「重新扫描」 */}
                    <nav className="settings-split-nav" aria-label="技能分类">
                      <div className="settings-split-group-title">内置</div>
                      {(["workflow", "knowledge"] as const).map((group) => (
                        <button
                          key={group}
                          type="button"
                          className={`settings-split-item${skillCat === group ? " active" : ""}`}
                          aria-current={skillCat === group ? "true" : undefined}
                          onClick={() => setSkillCat(group)}
                        >
                          <span className="nav-ico"><NavIcon name={SKILL_GROUP_ICONS[group]} size={15} /></span>
                          <span className="settings-split-item-name">{SKILL_GROUP_LABELS[group]}</span>
                          <span className="settings-split-tag">{skillCatalog?.[group].length ?? 0}</span>
                        </button>
                      ))}
                      <div className="settings-split-group-title spacing">
                        拓展
                        <div className="settings-split-title-actions">
                          <button
                            type="button"
                            className="settings-icon-btn"
                            title="重新扫描"
                            aria-label="重新扫描技能目录"
                            onClick={() => setSkillCatalog(null)}
                          >
                            <NavIcon name="refresh" size={14} />
                          </button>
                        </div>
                      </div>
                      <button
                        type="button"
                        className={`settings-split-item${skillCat === "extended" ? " active" : ""}`}
                        aria-current={skillCat === "extended" ? "true" : undefined}
                        onClick={() => setSkillCat("extended")}
                      >
                        <span className="nav-ico"><NavIcon name="puzzle" size={15} /></span>
                        <span className="settings-split-item-name">拓展技能</span>
                        <span className="settings-split-tag">{skillCatalog?.extended.length ?? 0}</span>
                      </button>
                    </nav>

                    {/* 右侧：选中分类下的技能卡片（对齐模型服务页 detail 头卡 + 内容卡） */}
                    <div className="settings-split-detail">
                      {skillCatalog === null ? (
                        <div className="settings-detail-empty">
                          <div className="big"><NavIcon name="puzzle" size={26} /></div>
                          <div>加载中…</div>
                        </div>
                      ) : (
                        <div className="settings-detail">
                          <div className="settings-detail-head">
                            <div className="settings-detail-title-wrap">
                              <span className="settings-detail-logo">
                                <NavIcon name={SKILL_GROUP_ICONS[skillCat]} size={16} />
                              </span>
                              <div className="settings-detail-title-main">
                                <div className="settings-detail-title">
                                  <span className="settings-detail-name">{SKILL_GROUP_LABELS[skillCat]}技能</span>
                                  <span className={`settings-split-tag${skillCat === "extended" ? " ext" : ""}`}>
                                    {skillCatalog[skillCat].length} 个
                                  </span>
                                </div>
                                <div className="settings-detail-sub">{SKILL_GROUP_SUBS[skillCat]}</div>
                              </div>
                            </div>
                          </div>

                          {skillCat === "extended" && (
                            <p className="settings-resource-desc" style={{ marginBottom: 10 }}>
                              把新技能放入 <code>{skillCatalog.extendedDir}</code>
                              （每个技能一个子目录，含 SKILL.md，格式与内置一致），保存后点左侧「重新扫描」，即可通过 /skill:&lt;名称&gt; 调用。
                            </p>
                          )}

                          {skillCatalog[skillCat].length ? (
                            <div className="skill-cards">{skillCatalog[skillCat].map(renderSkillCard)}</div>
                          ) : (
                            <section className="settings-card">
                              <div className="skill-empty">
                                <div className="big"><NavIcon name="puzzle" size={26} /></div>
                                <div>暂无{SKILL_GROUP_LABELS[skillCat]}技能</div>
                              </div>
                            </section>
                          )}
                        </div>
                      )}
                    </div>
                  </div>
                </section>
              )}
            </div>
          )}
        </div>
      </main>
    </div>
  );
}
