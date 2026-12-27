"use client";

// 知识图谱视图：力导向布局 + Canvas 渲染，零第三方依赖。
// 双主题：默认浅色「珠光」风（参考 lucian-uxui 的干净浅色卡片美学：白底、珠子节点、柔和阴影），
// 可切换深空暗色（点阵网格 + 星云 + 辉光）；弧形有向边、选中流向粒子、玻璃拟态浮层两种主题共用。
// 交互对齐 Obsidian 图谱视图：悬停高亮邻居并弱化其余节点、拖拽节点、拖背景平移、
// 滚轮缩放、双击复位、右上角设置面板（主题/中心力/排斥力/链接力/链接距离/文字淡出）。
// 入场：先把力导向布局同步预跑到收敛（不渲染），再从度数最大的枢纽节点开始按 BFS 顺序
// 「冒泡」弹出（easeOutBack 回弹缩放），边在两端节点弹出后沿曲线生长，一个 → 多个 → 串联成片。
// 预跑 + 单步限速保证气泡都冒在稳定位置上，不会边冒泡边被排斥力甩动。

import { useEffect, useMemo, useRef, useState } from "react";

export interface GraphViewNode {
  id: string;
  name: string;
  type: string;
  wikiPath?: string | null;
  /** 一句话描述（HUD 第二行）。 */
  description?: string | null;
  /** 锚点小节标题（与 wikiPath 同页时有效）：点击标签定位正文。 */
  anchorTitle?: string | null;
}

export interface GraphViewEdge {
  id: string;
  from: string;
  to: string;
  relation: string;
  /** 原文短句证据（选中节点时在 HUD 展示）。 */
  evidence?: string | null;
}

export interface GraphViewData {
  nodes: GraphViewNode[];
  edges: GraphViewEdge[];
  truncated: boolean;
  totalNodes: number;
  totalEdges: number;
}

/** 实体类型配色：两种主题共用（中等饱和度，深浅底均可辨识）。 */
const TYPE_COLORS: Record<string, string> = {
  模块: "#4f8ef7",
  功能: "#34d399",
  页面: "#a78bfa",
  角色: "#fbbf24",
  状态: "#22d3ee",
  接口: "#fb7185",
  数据实体: "#2dd4bf",
  业务规则: "#f472b6",
  异常: "#f87171",
  外部系统: "#94a3b8",
  其他: "#8b93a7",
};

const FALLBACK_COLOR = "#8b93a7";

type GraphThemeName = "light" | "dark";

/** 画布内绘制用的主题调色板（浮层样式在 globals.css 里按 .kg-light 覆盖）。 */
interface GraphTheme {
  bgTop: string;
  bgBottom: string;
  nebula1: string;
  nebula2: string;
  gridDot: string;
  edgeIdle: string;
  edgeDim: string;
  arrow: string;
  /** 焦点边 / 选中环 / 脉冲环 */
  accent: string;
  /** 焦点边渐变末端 / 流向粒子 */
  flow: string;
  /** 辉光贴图芯部 / 中部 alpha（浅底下要弱很多，否则会糊成一片色块） */
  glowCore: number;
  glowMid: number;
  label: string;
  labelShadow: string;
  ringHover: string;
  hudBg: string;
  hudBorder: string;
  hudText: string;
}

const THEMES: Record<GraphThemeName, GraphTheme> = {
  // 浅色：参考 lucian-uxui 206-force-network —— 近白底、淡紫/淡蓝星云、墨灰边与标签
  light: {
    bgTop: "#fcfdff",
    bgBottom: "#eef2f9",
    nebula1: "rgba(106, 87, 242, 0.07)",
    nebula2: "rgba(47, 143, 224, 0.06)",
    gridDot: "rgba(100, 116, 139, 0.12)",
    edgeIdle: "rgba(100, 116, 139, 0.34)",
    edgeDim: "rgba(100, 116, 139, 0.1)",
    arrow: "rgba(100, 116, 139, 0.55)",
    accent: "#4f8ef7",
    flow: "#2f8fe0",
    glowCore: 0.3,
    glowMid: 0.1,
    label: "#3f4a63",
    labelShadow: "rgba(255, 255, 255, 0.9)",
    ringHover: "rgba(51, 65, 92, 0.5)",
    hudBg: "rgba(255, 255, 255, 0.88)",
    hudBorder: "rgba(100, 116, 139, 0.25)",
    hudText: "#3c465e",
  },
  // 深色：深空底 + 高亮辉光
  dark: {
    bgTop: "#0a0f1f",
    bgBottom: "#0b1528",
    nebula1: "rgba(59, 130, 246, 0.1)",
    nebula2: "rgba(34, 211, 238, 0.07)",
    gridDot: "rgba(148, 163, 184, 0.09)",
    edgeIdle: "rgba(152, 170, 200, 0.32)",
    edgeDim: "rgba(126, 140, 166, 0.09)",
    arrow: "rgba(160, 178, 208, 0.68)",
    accent: "#5ea2ff",
    flow: "#7dd3fc",
    glowCore: 0.55,
    glowMid: 0.16,
    label: "#cbd6ec",
    labelShadow: "rgba(5, 8, 16, 0.9)",
    ringHover: "rgba(226, 232, 240, 0.85)",
    hudBg: "rgba(10, 15, 28, 0.8)",
    hudBorder: "rgba(148, 163, 184, 0.28)",
    hudText: "#dbe4f8",
  },
};
/** 流向粒子：匀速期速度（世界像素/秒）与选中后的缓入时长/淡入时长 */
const FLOW_SPEED = 24;
const FLOW_RAMP_MS = 700;
const FLOW_FADE_MS = 450;

const STORAGE_KEY = "kb-graph-view-settings";

interface GraphSettings {
  /** 布局模式：自适应（按节点规模自动选档）/ 手动（用户滑杆值） */
  auto: boolean;
  /** 主题：浅色（默认，对齐 lucian 浅色卡片美学）/ 深色（深空） */
  theme: GraphThemeName;
  /** 中心引力 0~1 */
  center: number;
  /** 排斥力 0~2 */
  repel: number;
  /** 链接力 0~2 */
  linkForce: number;
  /** 链接目标距离 40~240 */
  linkDistance: number;
  /** 文字淡出阈值：缩放低于该值时隐藏标签 0.2~2 */
  textFade: number;
}

const DEFAULT_SETTINGS: GraphSettings = {
  auto: true,
  theme: "light",
  center: 0.06,
  repel: 1,
  linkForce: 1,
  linkDistance: 110,
  // 默认在 100% 缩放下隐藏大部分标签，避免大图密集重叠；悬停/选中/邻居始终显示，放大后逐渐浮现
  textFade: 1.05,
};

type GraphSizeTier = "small" | "mid" | "large";

/** 规模档位：≤60 小图（舒展、标签常显）、61~120 中图、>120 大图（紧凑、放大才浮现标签）。 */
function tierFor(n: number): GraphSizeTier {
  return n <= 60 ? "small" : n <= 120 ? "mid" : "large";
}

/** 自适应档位参数：以实测观感校准——标签常显（textFade 低）、中强中心引力聚拢、低排斥保持簇状。 */
const ADAPTIVE_TIERS: Record<GraphSizeTier, Pick<GraphSettings, "center" | "repel" | "linkForce" | "linkDistance" | "textFade">> = {
  small: { center: 0.22, repel: 0.45, linkForce: 1, linkDistance: 120, textFade: 0.4 },
  mid: { center: 0.25, repel: 0.4, linkForce: 1, linkDistance: 115, textFade: 0.45 },
  large: { center: 0.28, repel: 0.35, linkForce: 1, linkDistance: 110, textFade: 0.5 },
};

/** 节点半径按规模收缩：大图同半径会连成一片。 */
const RADIUS_SCALE: Record<GraphSizeTier, number> = { small: 1, mid: 0.85, large: 0.75 };

/** 自适应开启时按节点数覆盖力参数；手动模式原样返回。 */
function effectiveSettings(s: GraphSettings, nodeCount: number): GraphSettings {
  if (!s.auto) return s;
  return { ...s, ...ADAPTIVE_TIERS[tierFor(nodeCount)] };
}

function loadSettings(): GraphSettings {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return DEFAULT_SETTINGS;
    const parsed = JSON.parse(raw) as Partial<GraphSettings>;
    return {
      auto: parsed.auto !== false,
      theme: parsed.theme === "dark" ? "dark" : "light",
      center: clampNumber(parsed.center, 0, 1, DEFAULT_SETTINGS.center),
      repel: clampNumber(parsed.repel, 0, 2, DEFAULT_SETTINGS.repel),
      linkForce: clampNumber(parsed.linkForce, 0, 2, DEFAULT_SETTINGS.linkForce),
      linkDistance: clampNumber(parsed.linkDistance, 40, 240, DEFAULT_SETTINGS.linkDistance),
      textFade: clampNumber(parsed.textFade, 0.2, 2, DEFAULT_SETTINGS.textFade),
    };
  } catch {
    return DEFAULT_SETTINGS;
  }
}

function clampNumber(value: unknown, min: number, max: number, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? Math.min(max, Math.max(min, value)) : fallback;
}

function hexA(hex: string, alpha: number): string {
  const n = parseInt(hex.slice(1), 16);
  return `rgba(${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255}, ${alpha})`;
}

/** 节点辉光贴图：每种颜色 × 每种主题强度渲染一次径向渐变，主循环 drawImage 复用，避免每帧 shadowBlur。 */
const glowSprites = new Map<string, HTMLCanvasElement>();
function glowSprite(color: string, theme: GraphTheme): HTMLCanvasElement {
  const key = `${theme.glowCore}:${color}`;
  let sprite = glowSprites.get(key);
  if (!sprite) {
    const size = 128;
    sprite = document.createElement("canvas");
    sprite.width = size;
    sprite.height = size;
    const g = sprite.getContext("2d");
    if (g) {
      const grad = g.createRadialGradient(size / 2, size / 2, 0, size / 2, size / 2, size / 2);
      grad.addColorStop(0, hexA(color, theme.glowCore));
      grad.addColorStop(0.35, hexA(color, theme.glowMid));
      grad.addColorStop(1, hexA(color, 0));
      g.fillStyle = grad;
      g.fillRect(0, 0, size, size);
    }
    glowSprites.set(key, sprite);
  }
  return sprite;
}

interface SimNode {
  id: string;
  name: string;
  type: string;
  color: string;
  wikiPath: string | null;
  /** 锚点小节标题（与 wikiPath 同页时有效）：点击标签定位正文 */
  anchorTitle?: string | null;
  /** 一句话描述（HUD 第二行） */
  description?: string | null;
  x: number;
  y: number;
  vx: number;
  vy: number;
  r: number;
  deg: number;
}

interface SimEdge {
  id: string;
  from: number;
  to: number;
  /** 原文短句证据（选中节点 HUD 展示） */
  evidence?: string | null;
  relation: string;
}

/** 单步速度上限（世界像素/帧）：抑制初始排斥造成的节点甩飞 */
const MAX_SPEED = 42;

/** 力导向单步迭代：中心引力 + 两两排斥 + 链接弹簧 + 阻尼积分。
 *  抽成模块级函数，渲染主循环与「入场前的布局预跑」共用同一份物理。 */
function stepPhysics(nodes: SimNode[], edges: SimEdge[], cfg: GraphSettings, alpha: number, dragIndex: number) {
  // 中心引力
  for (const node of nodes) {
    node.vx += -node.x * cfg.center * 0.02 * alpha;
    node.vy += -node.y * cfg.center * 0.02 * alpha;
  }
  // 两两排斥（O(n²)，节点规模 ≤150 足够）
  for (let i = 0; i < nodes.length; i++) {
    const a = nodes[i];
    for (let j = i + 1; j < nodes.length; j++) {
      const b = nodes[j];
      let dx = b.x - a.x;
      let dy = b.y - a.y;
      let d2 = dx * dx + dy * dy;
      if (d2 < 1) {
        dx = (Math.random() - 0.5) * 2;
        dy = (Math.random() - 0.5) * 2;
        d2 = dx * dx + dy * dy;
      }
      const force = (cfg.repel * 2600 * alpha) / d2;
      const d = Math.sqrt(d2);
      const fx = (dx / d) * force;
      const fy = (dy / d) * force;
      a.vx -= fx;
      a.vy -= fy;
      b.vx += fx;
      b.vy += fy;
    }
  }
  // 链接弹簧
  for (const edge of edges) {
    const a = nodes[edge.from];
    const b = nodes[edge.to];
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const d = Math.sqrt(dx * dx + dy * dy) || 1;
    const force = (d - cfg.linkDistance) * 0.01 * cfg.linkForce * alpha;
    const fx = (dx / d) * force;
    const fy = (dy / d) * force;
    a.vx += fx;
    a.vy += fy;
    b.vx -= fx;
    b.vy -= fy;
  }
  // 积分 + 阻尼（被拖拽的节点位置由指针直接控制）
  for (let i = 0; i < nodes.length; i++) {
    const node = nodes[i];
    node.vx *= 0.86;
    node.vy *= 0.86;
    // 速度上限：初始强排斥会把个别节点瞬间甩到几千像素外，成为离群点，
    // 既让布局发散也让 fit-to-view 失效；限速后布局紧凑、入场无飞点。
    const speed = Math.hypot(node.vx, node.vy);
    if (speed > MAX_SPEED) {
      const k = MAX_SPEED / speed;
      node.vx *= k;
      node.vy *= k;
    }
    if (i === dragIndex) continue;
    node.x += node.vx;
    node.y += node.vy;
  }
}

/** 无第三方依赖的图谱视图：力导向 + Canvas，支持悬停高亮、拖拽、平移缩放、类型过滤、参数设置与标签跳转 Wiki。 */
export default function GraphPreview({
  data,
  onOpenWiki,
}: {
  data: GraphViewData;
  /** 点击可跳转节点的标签文案时回调：路径 + 锚点小节标题（有则定位到该小节） */
  onOpenWiki?: (path: string, anchor?: string) => void;
}) {
  const wrapRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [settings, setSettings] = useState<GraphSettings>(DEFAULT_SETTINGS);
  // 有效参数 = 自适应档位（按节点数）或手动滑杆值；物理与 UI 都消费这份
  const nodeCount = data.nodes.length;
  const effective = useMemo(() => effectiveSettings(settings, nodeCount), [settings, nodeCount]);
  const settingsRef = useRef(settings);
  settingsRef.current = effective;
  const [scalePct, setScalePct] = useState(100);

  // 图例过滤：点击类型隐藏/显示对应节点（模拟与缓存不变，仅渲染与命中检测跳过）
  const [hiddenTypes, setHiddenTypes] = useState<Set<string>>(new Set());
  // 类型过滤面板：默认收起到右侧，点击漏斗按钮展开
  const [legendOpen, setLegendOpen] = useState(false);
  // 最大化：画布 fixed 覆盖视口，Esc 或再次点击还原
  const [maximized, setMaximized] = useState(false);
  const maximizedRef = useRef(maximized);
  maximizedRef.current = maximized;
  const hiddenRef = useRef(hiddenTypes);
  hiddenRef.current = hiddenTypes;

  const hoveredRef = useRef<number>(-1);
  // 点击选中的节点：从它向关联点播放流向动画；再次点击同一节点或点击空白取消
  const selectedRef = useRef<number>(-1);
  // 选中时刻：流向粒子由此缓入加速，避免点击瞬间全速突进
  const selectedAtRef = useRef(0);
  const downPosRef = useRef({ x: 0, y: 0 });
  const transformRef = useRef({ x: 0, y: 0, scale: 1 });
  // 入场动画起点：数据变化时重播「冒泡」入场
  const introRef = useRef(0);
  // 入场顺序：从度数最大的枢纽节点 BFS 向外扩散（一个 → 多个 → 串联成片）
  const introOrderRef = useRef<number[]>([]);

  const simRef = useRef<{ nodes: SimNode[]; edges: SimEdge[]; neighbors: Set<number>[] }>({
    nodes: [],
    edges: [],
    neighbors: [],
  });
  const dragRef = useRef<{ mode: "none" | "node" | "pan"; node: number; lastX: number; lastY: number }>({
    mode: "none",
    node: -1,
    lastX: 0,
    lastY: 0,
  });
  const alphaRef = useRef(1);
  // 标签像素宽度（绘制时测量），供标签命中检测使用
  const labelWidthsRef = useRef<Map<number, number>>(new Map());

  // 类型图例（含数量）
  const legend = useMemo(() => {
    const counts = new Map<string, number>();
    for (const node of data.nodes) counts.set(node.type, (counts.get(node.type) ?? 0) + 1);
    return [...counts.entries()].sort((a, b) => b[1] - a[1]);
  }, [data.nodes]);

  const typeById = useMemo(() => new Map(data.nodes.map((node) => [node.id, node.type])), [data.nodes]);
  const visibleNodes = useMemo(
    () => data.nodes.filter((node) => !hiddenTypes.has(node.type)).length,
    [data.nodes, hiddenTypes],
  );
  const visibleEdges = useMemo(
    () =>
      data.edges.filter((edge) => {
        const fromType = typeById.get(edge.from);
        const toType = typeById.get(edge.to);
        return !!fromType && !!toType && !hiddenTypes.has(fromType) && !hiddenTypes.has(toType);
      }).length,
    [data.edges, typeById, hiddenTypes],
  );

  // 视野适配：把当前模拟里的整图缩放居中到画布内（初始入场与双击/按钮复位共用）
  const fitView = () => {
    const wrap = wrapRef.current;
    const { nodes } = simRef.current;
    if (!wrap || nodes.length === 0) {
      transformRef.current = { x: 0, y: 0, scale: 1 };
      setScalePct(100);
      return;
    }
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (const n of nodes) {
      minX = Math.min(minX, n.x - n.r);
      maxX = Math.max(maxX, n.x + n.r);
      minY = Math.min(minY, n.y - n.r);
      maxY = Math.max(maxY, n.y + n.r);
    }
    const bw = Math.max(1, maxX - minX);
    const bh = Math.max(1, maxY - minY);
    const fit = Math.min(1, (wrap.clientWidth * 0.86) / bw, (wrap.clientHeight * 0.86) / bh);
    // 缩放下限 0.7：大图整图适配会把节点缩成小点，宁可裁掉外围让人拖动查看
    const scale = Math.max(0.7, fit);
    transformRef.current = {
      scale,
      x: (-(minX + maxX) / 2) * scale,
      y: (-(minY + maxY) / 2) * scale,
    };
    setScalePct(Math.round(scale * 100));
  };

  // 初始化模拟数据：按连接度决定半径，圆形布局 + 抖动作为初始位置
  useEffect(() => {
    const degree = new Map<string, number>();
    for (const edge of data.edges) {
      degree.set(edge.from, (degree.get(edge.from) ?? 0) + 1);
      degree.set(edge.to, (degree.get(edge.to) ?? 0) + 1);
    }
    const nodes: SimNode[] = data.nodes.map((node, index) => {
      const angle = (2 * Math.PI * index) / Math.max(1, data.nodes.length) - Math.PI / 2;
      const radius = 120 + Math.random() * 60;
      const deg = degree.get(node.id) ?? 0;
      return {
        id: node.id,
        name: node.name,
        type: node.type,
        color: TYPE_COLORS[node.type] ?? FALLBACK_COLOR,
        wikiPath: node.wikiPath ?? null,
        anchorTitle: node.anchorTitle ?? null,
        description: node.description ?? null,
        x: Math.cos(angle) * radius + (Math.random() - 0.5) * 40,
        y: Math.sin(angle) * radius + (Math.random() - 0.5) * 40,
        vx: 0,
        vy: 0,
        deg,
        // 大图节点半径按档位收缩，避免密集图连成一片
        r: (4 + Math.sqrt(deg) * 3) * RADIUS_SCALE[tierFor(data.nodes.length)],
      };
    });
    const indexById = new Map(nodes.map((node, i) => [node.id, i]));
    const edges: SimEdge[] = data.edges
      .map((edge) => ({
        id: edge.id,
        from: indexById.get(edge.from) ?? -1,
        to: indexById.get(edge.to) ?? -1,
        relation: edge.relation,
        evidence: edge.evidence ?? null,
      }))
      .filter((edge) => edge.from >= 0 && edge.to >= 0);
    const neighbors: Set<number>[] = nodes.map(() => new Set<number>());
    for (const edge of edges) {
      neighbors[edge.from].add(edge.to);
      neighbors[edge.to].add(edge.from);
    }
    simRef.current = { nodes, edges, neighbors };
    // BFS 入场顺序：从度数最大的枢纽节点出发逐层扩散；未连通的节点按度数补在最后
    const order = new Array<number>(nodes.length).fill(0);
    const visited = new Array<boolean>(nodes.length).fill(false);
    const byDeg = nodes.map((_, i) => i).sort((a, b) => nodes[b].deg - nodes[a].deg);
    let seq = 0;
    for (const seed of byDeg) {
      if (visited[seed]) continue;
      visited[seed] = true;
      const queue = [seed];
      for (let head = 0; head < queue.length; head++) {
        const cur = queue[head];
        order[cur] = seq++;
        for (const nb of neighbors[cur]) {
          if (!visited[nb]) {
            visited[nb] = true;
            queue.push(nb);
          }
        }
      }
    }
    introOrderRef.current = order;
    // 布局预跑：同步迭代到收敛后再播入场动画——气泡在稳定位置上冒出，
    // 避免「边冒泡边被排斥力甩动」的乱跳感（对齐 Obsidian 图谱的生长观感）。
    // 420 次迭代 ≈ 7 秒实时模拟（168 节点规模耗时约 20~50ms，一次性可接受）；
    // 预跑消费「有效参数」——自适应档位同样作用于初始收敛，超大图减少迭代控制一次性开销。
    const settleCfg = effectiveSettings(loadSettings(), nodes.length);
    let settleAlpha = 1;
    const settleIterations = nodes.length > 300 ? 320 : 420;
    for (let k = 0; k < settleIterations; k++) {
      stepPhysics(nodes, edges, settleCfg, settleAlpha, -1);
      settleAlpha = Math.max(0.02, settleAlpha * 0.992);
    }
    alphaRef.current = 0.02; // 已收敛，主循环不再大动作重排
    // 初始视野适配：把收敛后的整图缩放居中到画布内（fit-to-view），入场全程可见
    fitView();
    introRef.current = performance.now();
  }, [data]);

  // 设置持久化
  useEffect(() => {
    setSettings(loadSettings());
  }, []);

  const updateSettings = (patch: Partial<GraphSettings>) => {
    setSettings((prev) => {
      const next = { ...prev, ...patch };
      settingsRef.current = next;
      try {
        localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
      } catch {
        /* 存储不可用时仅本次会话生效 */
      }
      return next;
    });
    alphaRef.current = Math.max(alphaRef.current, 0.4);
  };

  // 渲染与物理主循环
  useEffect(() => {
    const canvas = canvasRef.current;
    const wrap = wrapRef.current;
    if (!canvas || !wrap) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    const reduceMotion = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false;

    let width = 0;
    let height = 0;
    let raf = 0;
    let dpr = Math.min(2, window.devicePixelRatio || 1);

    const resize = () => {
      width = wrap.clientWidth;
      height = wrap.clientHeight;
      dpr = Math.min(2, window.devicePixelRatio || 1);
      canvas.width = Math.max(1, Math.round(width * dpr));
      canvas.height = Math.max(1, Math.round(height * dpr));
      canvas.style.width = `${width}px`;
      canvas.style.height = `${height}px`;
    };
    resize();
    const observer = new ResizeObserver(resize);
    observer.observe(wrap);

    const step = () => {
      const { nodes, edges } = simRef.current;
      const drag = dragRef.current;
      stepPhysics(nodes, edges, settingsRef.current, alphaRef.current, drag.mode === "node" ? drag.node : -1);
      alphaRef.current = Math.max(0.02, alphaRef.current * 0.992);
    };

    /** 屏幕空间柔光：为深空背景加两团若隐若现的星云色。 */
    const nebula = (x: number, y: number, r: number, color: string) => {
      const g = ctx.createRadialGradient(x, y, 0, x, y, r);
      g.addColorStop(0, color);
      g.addColorStop(1, "rgba(0,0,0,0)");
      ctx.fillStyle = g;
      ctx.fillRect(x - r, y - r, r * 2, r * 2);
    };

    /** 二次贝塞尔曲线上的点：q(t) = (1-t)²P0 + 2(1-t)tC + t²P1。 */
    const curvePoint = (t01: number, ax: number, ay: number, cx: number, cy: number, bx: number, by: number) => ({
      x: (1 - t01) * (1 - t01) * ax + 2 * (1 - t01) * t01 * cx + t01 * t01 * bx,
      y: (1 - t01) * (1 - t01) * ay + 2 * (1 - t01) * t01 * cy + t01 * t01 * by,
    });

    const draw = () => {
      const { nodes, edges, neighbors } = simRef.current;
      const cfg = settingsRef.current;
      const th = THEMES[cfg.theme];
      const t = transformRef.current;
      const hovered = hoveredRef.current;
      const now = performance.now();
      // 气泡入场：按 BFS 顺序错峰「冒泡」——节点 scale 0 → 过冲 → 回稳（easeOutBack），
      // 透明度在前 35% 快速淡入；边在两端节点都弹出后沿曲线生长（respect 减少动效偏好）
      const POP_MS = 520;
      const stepMs = Math.min(1600 / Math.max(1, nodes.length), 55);
      const elapsed = now - introRef.current;
      const popDelay = (i: number) => (introOrderRef.current[i] ?? i) * stepMs;
      const popT = (i: number) =>
        reduceMotion ? 1 : Math.min(1, Math.max(0, (elapsed - popDelay(i)) / POP_MS));
      /** easeOutBack：c1 控制过冲量，1.9 时峰值约 1.12，气泡感适中不浮夸 */
      const backOut = (x: number) => {
        const c1 = 1.9;
        const c3 = c1 + 1;
        return 1 + c3 * (x - 1) ** 3 + c1 * (x - 1) ** 2;
      };

      // ---------- 背景（屏幕空间）：清屏后画纵向渐变 + 两团星云，再进世界坐标画点阵网格 ----------
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, width, height);
      const bg = ctx.createLinearGradient(0, 0, 0, height);
      bg.addColorStop(0, th.bgTop);
      bg.addColorStop(1, th.bgBottom);
      ctx.fillStyle = bg;
      ctx.fillRect(0, 0, width, height);
      nebula(width * 0.16, height * 0.18, Math.max(width, height) * 0.5, th.nebula1);
      nebula(width * 0.88, height * 0.88, Math.max(width, height) * 0.45, th.nebula2);
      ctx.save();
      ctx.translate(width / 2 + t.x, height / 2 + t.y);
      ctx.scale(t.scale, t.scale);

      const active = selectedRef.current >= 0 ? selectedRef.current : hovered;
      const focus = active >= 0;
      const focusNeighbors = focus ? neighbors[active] : null;
      const selected = selectedRef.current >= 0;
      const hidden = hiddenRef.current;
      const isVisible = (i: number) => !hidden.has(nodes[i].type);

      // 点阵网格：屏幕恒定间距，随平移缩放流动，营造空间感
      const gap = 34 / t.scale;
      const worldLeft = (-width / 2 - t.x) / t.scale;
      const worldRight = (width / 2 - t.x) / t.scale;
      const worldTop = (-height / 2 - t.y) / t.scale;
      const worldBottom = (height / 2 - t.y) / t.scale;
      const dotR = 1.1 / t.scale;
      ctx.beginPath();
      for (let gx = Math.ceil(worldLeft / gap) * gap; gx <= worldRight; gx += gap) {
        for (let gy = Math.ceil(worldTop / gap) * gap; gy <= worldBottom; gy += gap) {
          ctx.moveTo(gx + dotR, gy);
          ctx.arc(gx, gy, dotR, 0, Math.PI * 2);
        }
      }
      ctx.fillStyle = th.gridDot;
      ctx.fill();

      // ---------- 边：弧形有向线；悬停/选中时强调关联边，其余弱化 ----------
      for (const edge of edges) {
        const a = nodes[edge.from];
        const b = nodes[edge.to];
        if (!isVisible(edge.from) || !isVisible(edge.to)) continue;
        // 边生长：两端节点都弹出后，从先弹出的端点向另一端沿曲线画出来
        const bornAt = Math.max(popDelay(edge.from), popDelay(edge.to)) + POP_MS + 60;
        const edgeT = reduceMotion ? 1 : Math.min(1, Math.max(0, (elapsed - bornAt) / 360));
        if (edgeT <= 0) continue;
        const edgeAlpha = Math.min(1, edgeT * 1.6);
        const growForward = popDelay(edge.from) <= popDelay(edge.to);
        const isFocusEdge = focus && (edge.from === active || edge.to === active);

        // 弧线控制点：垂直偏移，方向按边 id 交替，避免双向边重叠
        const dx = b.x - a.x;
        const dy = b.y - a.y;
        const d = Math.hypot(dx, dy) || 1;
        const bend = Math.min(34, Math.max(14, d * 0.14)) * (edge.id.charCodeAt(edge.id.length - 1) % 2 === 0 ? 1 : -1);
        const cx = (a.x + b.x) / 2 + (-dy / d) * bend;
        const cy = (a.y + b.y) / 2 + (dx / d) * bend;

        if (isFocusEdge) {
          const grad = ctx.createLinearGradient(a.x, a.y, b.x, b.y);
          grad.addColorStop(0, hexA(th.accent, 0.85));
          grad.addColorStop(1, hexA(th.flow, 0.85));
          ctx.strokeStyle = grad;
          ctx.lineWidth = 1.8 / t.scale;
          ctx.globalAlpha = edgeAlpha;
          ctx.shadowColor = hexA(th.accent, 0.5);
          ctx.shadowBlur = 6;
        } else {
          ctx.strokeStyle = focus ? th.edgeDim : th.edgeIdle;
          ctx.lineWidth = 1.1 / t.scale;
          ctx.globalAlpha = edgeAlpha;
          ctx.shadowBlur = 0;
        }
        ctx.beginPath();
        if (edgeT >= 1) {
          ctx.moveTo(a.x, a.y);
          ctx.quadraticCurveTo(cx, cy, b.x, b.y);
        } else {
          // 生长中：沿贝塞尔曲线采样画出前 edgeT 段（从先弹出的端点出发）
          const SEG = 20;
          const p0 = growForward ? a : b;
          ctx.moveTo(p0.x, p0.y);
          for (let s = 1; s <= SEG; s++) {
            const tt = growForward ? (edgeT * s) / SEG : 1 - (edgeT * s) / SEG;
            const p = curvePoint(tt, a.x, a.y, cx, cy, b.x, b.y);
            ctx.lineTo(p.x, p.y);
          }
        }
        ctx.stroke();
        ctx.shadowBlur = 0;

        // 箭头：沿曲线末端切线方向，指向 to
        const ux = b.x - cx;
        const uy = b.y - cy;
        const ul = Math.hypot(ux, uy) || 1;
        const tx = ux / ul;
        const ty = uy / ul;
        const tipR = b.r + 4;
        const tipX = b.x - tx * tipR;
        const tipY = b.y - ty * tipR;
        const size = 5;
        const px = -ty;
        const py = tx;
        // 箭头在生长接近完成时淡入，避免生长中途出现悬空箭头
        if (edgeT > 0.7) {
          ctx.globalAlpha = ((edgeT - 0.7) / 0.3) * edgeAlpha;
          ctx.fillStyle = isFocusEdge ? th.flow : th.arrow;
          ctx.beginPath();
          ctx.moveTo(tipX, tipY);
          ctx.lineTo(tipX - tx * size + px * size * 0.5, tipY - ty * size + py * size * 0.5);
          ctx.lineTo(tipX - tx * size - px * size * 0.5, tipY - ty * size - py * size * 0.5);
          ctx.closePath();
          ctx.fill();
        }
      }
      ctx.globalAlpha = 1;

      // ---------- 选中态流向动画：辉光粒子沿曲线从选中点流向关联点 ----------
      if (selected) {
        const srcIndex = selectedRef.current;
        // 缓入时间线：选中后前 FLOW_RAMP_MS 内由静止平滑加速到 FLOW_SPEED（位移取 smoothstep 的积分），粒子同时淡入，消除点击瞬间的突进感
        const selMs = Math.max(0, now - selectedAtRef.current);
        const rampU = Math.min(1, selMs / FLOW_RAMP_MS);
        const easedMs =
          selMs <= FLOW_RAMP_MS
            ? FLOW_RAMP_MS * (rampU ** 3 - (rampU ** 4) / 2)
            : selMs - FLOW_RAMP_MS / 2;
        const flowDist = (FLOW_SPEED * easedMs) / 1000;
        const flowFade = Math.min(1, selMs / FLOW_FADE_MS);
        for (const edge of edges) {
          let src: SimNode | null = null;
          let dst: SimNode | null = null;
          if (edge.from === srcIndex) {
            src = nodes[edge.from];
            dst = nodes[edge.to];
          } else if (edge.to === srcIndex) {
            src = nodes[edge.to];
            dst = nodes[edge.from];
          }
          if (!src || !dst || !isVisible(edge.from) || !isVisible(edge.to)) continue;
          const dx = dst.x - src.x;
          const dy = dst.y - src.y;
          const len = Math.hypot(dx, dy) || 1;
          // 曲线几何与绘制边保持一致（始终按 from→to 计算控制点）
          const ex = nodes[edge.from];
          const ey = nodes[edge.to];
          const edx = ey.x - ex.x;
          const edy = ey.y - ex.y;
          const ed = Math.hypot(edx, edy) || 1;
          const bend = Math.min(34, Math.max(14, ed * 0.14)) * (edge.id.charCodeAt(edge.id.length - 1) % 2 === 0 ? 1 : -1);
          const ccx = (ex.x + ey.x) / 2 + (-edy / ed) * bend;
          const ccy = (ex.y + ey.y) / 2 + (edx / ed) * bend;
          const reverse = edge.to === srcIndex; // 选中点为 to 时粒子沿曲线反向流动
          const sprite = glowSprite(th.flow, th);
          const pr = 2.8 / t.scale;
          const dir = reverse ? -1 : 1; // 粒子在曲线参数上的行进方向
          const phase = (edge.id.length * 37 + edge.id.charCodeAt(0)) % 53;
          /** 彗星样式：头部位辉光光芯（带脉动），身后 7 段渐隐尾迹；fade 为选中后的整体淡入。 */
          const drawComet = (t01: number, tailOn: boolean, fade: number) => {
            if (tailOn) {
              for (let s = 7; s >= 1; s--) {
                const tt = t01 - dir * s * 0.03;
                if (tt <= 0 || tt >= 1) continue;
                const p = curvePoint(tt, ex.x, ex.y, ccx, ccy, ey.x, ey.y);
                const falloff = 1 - s / 8;
                const r = pr * (0.4 + 0.6 * falloff);
                ctx.globalAlpha = 0.5 * falloff * falloff * fade;
                ctx.drawImage(sprite, p.x - r * 3, p.y - r * 3, r * 6, r * 6);
                ctx.fillStyle = th.flow;
                ctx.beginPath();
                ctx.arc(p.x, p.y, r * 0.7, 0, Math.PI * 2);
                ctx.fill();
              }
            }
            const head = curvePoint(t01, ex.x, ex.y, ccx, ccy, ey.x, ey.y);
            const hr = pr * (1 + 0.18 * Math.sin(now / 160 + phase));
            ctx.globalAlpha = 0.95 * fade;
            ctx.drawImage(sprite, head.x - hr * 3, head.y - hr * 3, hr * 6, hr * 6);
            ctx.globalAlpha = fade;
            ctx.fillStyle = th.flow;
            ctx.beginPath();
            ctx.arc(head.x, head.y, hr * 0.9, 0, Math.PI * 2);
            ctx.fill();
            ctx.fillStyle = "rgba(234, 246, 255, 0.95)";
            ctx.beginPath();
            ctx.arc(head.x, head.y, hr * 0.4, 0, Math.PI * 2);
            ctx.fill();
          };
          if (reduceMotion) {
            drawComet(reverse ? 0.45 : 0.55, true, 1);
            continue;
          }
          const count = Math.max(2, Math.floor(len / 70));
          for (let k = 0; k < count; k++) {
            let tPos = (flowDist + phase + (k * len) / count) % len / len;
            if (reverse) tPos = 1 - tPos;
            drawComet(tPos, true, flowFade);
          }
        }
        ctx.globalAlpha = 1;
      }

      // ---------- 节点：辉光贴图 + 实心圆 + 内芯高光；选中节点脉冲光环；入场冒泡缩放 ----------
      for (let i = 0; i < nodes.length; i++) {
        const node = nodes[i];
        if (!isVisible(i)) continue;
        const pt = popT(i);
        if (pt <= 0) continue; // 还没轮到它冒泡
        const nodeAlpha = Math.min(1, pt / 0.35);
        const r = node.r * (reduceMotion ? 1 : backOut(pt));
        const isSelected = i === selectedRef.current;
        const dimmed = focus && !isSelected && i !== hovered && !focusNeighbors?.has(i);

        // 辉光（弱化节点保留微弱辉光，避免整片死黑）
        const glowR = r * 3.2;
        ctx.globalAlpha = nodeAlpha * (dimmed ? 0.3 : 0.9);
        ctx.drawImage(glowSprite(node.color, th), node.x - glowR, node.y - glowR, glowR * 2, glowR * 2);

        ctx.globalAlpha = nodeAlpha * (dimmed ? 0.14 : 1);
        ctx.fillStyle = node.color;
        ctx.beginPath();
        ctx.arc(node.x, node.y, r, 0, Math.PI * 2);
        ctx.fill();
        // 内芯高光：让色点看起来像发光珠
        ctx.globalAlpha = nodeAlpha * (dimmed ? 0.06 : 0.28);
        ctx.fillStyle = "#ffffff";
        ctx.beginPath();
        ctx.arc(node.x - r * 0.18, node.y - r * 0.22, r * 0.45, 0, Math.PI * 2);
        ctx.fill();

        // 冒泡涟漪：出现瞬间圈出一层向外扩散的淡环，强化「气泡」语义
        if (!reduceMotion && pt < 1) {
          ctx.globalAlpha = 0.26 * (1 - pt);
          ctx.strokeStyle = node.color;
          ctx.lineWidth = 1.2 / t.scale;
          ctx.beginPath();
          ctx.arc(node.x, node.y, r + 2 + pt * node.r * 1.9, 0, Math.PI * 2);
          ctx.stroke();
        }

        // 悬停环 / 选中环
        if (i === hovered || isSelected) {
          ctx.globalAlpha = nodeAlpha;
          ctx.strokeStyle = isSelected ? th.accent : th.ringHover;
          ctx.lineWidth = (isSelected ? 2.2 : 1.8) / t.scale;
          ctx.beginPath();
          ctx.arc(node.x, node.y, r + 2.5 / t.scale, 0, Math.PI * 2);
          ctx.stroke();
        }
        // 选中节点脉冲光环（呼吸扩散）
        if (isSelected && !reduceMotion) {
          ctx.globalAlpha = nodeAlpha * 0.45;
          ctx.strokeStyle = th.accent;
          ctx.lineWidth = 1.4 / t.scale;
          ctx.beginPath();
          ctx.arc(node.x, node.y, r + 5 + Math.sin(now / 260) * 2, 0, Math.PI * 2);
          ctx.stroke();
        }

        // 标签：按文字淡出阈值随缩放渐隐；选中节点、悬停节点/邻居始终显示
        const labelAlpha =
          i === hovered || isSelected || (focus && focusNeighbors?.has(i))
            ? 1
            : Math.min(1, Math.max(0, (t.scale - cfg.textFade) / 0.3));
        if (labelAlpha > 0.02) {
          ctx.globalAlpha = labelAlpha * nodeAlpha * (dimmed ? 0.25 : 1);
          ctx.fillStyle = th.label;
          ctx.shadowColor = th.labelShadow;
          ctx.shadowBlur = 4;
          ctx.font = '10.5px Inter, -apple-system, "PingFang SC", sans-serif';
          ctx.textBaseline = "middle";
          const name = node.name.length > 16 ? `${node.name.slice(0, 16)}…` : node.name;
          labelWidthsRef.current.set(i, ctx.measureText(name).width);
          ctx.fillText(name, node.x + r + 4, node.y);
          ctx.shadowBlur = 0;
        }
      }
      ctx.globalAlpha = 1;
      ctx.restore();

      // ---------- 左上角信息 HUD：悬停或选中的节点详情（玻璃芯片）；最大化时给标题让位下移 ----------
      const hudIndex = hovered >= 0 ? hovered : selectedRef.current;
      if (hudIndex >= 0) {
        const node = nodes[hudIndex];
        ctx.font = "12px Inter, -apple-system, 'PingFang SC', sans-serif";
        // 多行 HUD：基本信息 + 描述 + 选中节点的关系原文证据（可核对）
        const lines = [
          `${node.name} · ${node.type} · ${node.deg} 条关系${hudIndex === selectedRef.current ? " · 已选中" : ""}${node.wikiPath ? " · 点击标签打开 Wiki" : ""}`,
        ];
        if (node.description) {
          const d = node.description;
          lines.push(d.length > 56 ? `${d.slice(0, 56)}…` : d);
        }
        if (hudIndex === selectedRef.current) {
          let shown = 0;
          for (const edge of edges) {
            if (shown >= 3) break;
            if (edge.from !== hudIndex && edge.to !== hudIndex) continue;
            const other = nodes[edge.from === hudIndex ? edge.to : edge.from];
            const evidence = edge.evidence ? `：${edge.evidence.length > 42 ? `${edge.evidence.slice(0, 42)}…` : edge.evidence}` : "";
            lines.push(`${edge.relation} → ${other.name}${evidence}`);
            shown += 1;
          }
        }
        const w = Math.max(...lines.map((t) => ctx.measureText(t).width)) + 44;
        const hudY = maximizedRef.current ? 52 : 12;
        const hudH = lines.length * 18 + 12;
        ctx.beginPath();
        ctx.roundRect(12, hudY, w, hudH, 9);
        ctx.fillStyle = th.hudBg;
        ctx.fill();
        ctx.strokeStyle = th.hudBorder;
        ctx.lineWidth = 1;
        ctx.stroke();
        ctx.fillStyle = node.color;
        ctx.beginPath();
        ctx.arc(26, hudY + 15, 3.5, 0, Math.PI * 2);
        ctx.fill();
        ctx.fillStyle = th.hudText;
        ctx.textBaseline = "middle";
        lines.forEach((text, idx) => ctx.fillText(text, 36, hudY + 15 + idx * 18));
      }
    };

    const loop = () => {
      step();
      draw();
      raf = requestAnimationFrame(loop);
    };
    raf = requestAnimationFrame(loop);
    return () => {
      cancelAnimationFrame(raf);
      observer.disconnect();
    };
  }, []);

  // 屏幕坐标 → 世界坐标
  const toWorld = (clientX: number, clientY: number) => {
    const wrap = wrapRef.current;
    const t = transformRef.current;
    if (!wrap) return { x: 0, y: 0 };
    const rect = wrap.getBoundingClientRect();
    return {
      x: (clientX - rect.left - rect.width / 2 - t.x) / t.scale,
      y: (clientY - rect.top - rect.height / 2 - t.y) / t.scale,
    };
  };

  // 悬停检测：找最近的、命中半径内的节点（隐藏类型不参与命中）
  const hitTest = (clientX: number, clientY: number): number => {
    const { nodes } = simRef.current;
    const world = toWorld(clientX, clientY);
    let best = -1;
    let bestDist = Infinity;
    for (let i = 0; i < nodes.length; i++) {
      const node = nodes[i];
      if (hiddenRef.current.has(node.type)) continue;
      const dx = world.x - node.x;
      const dy = world.y - node.y;
      const dist = Math.sqrt(dx * dx + dy * dy);
      const hitR = Math.max(node.r + 8 / transformRef.current.scale, 10 / transformRef.current.scale);
      if (dist < hitR && dist < bestDist) {
        best = i;
        bestDist = dist;
      }
    }
    return best;
  };

  // 标签命中检测：节点右侧文字矩形（宽度来自绘制时测量）；仅标签在当前缩放下可见时生效
  const hitTestLabel = (clientX: number, clientY: number): number => {
    const { nodes } = simRef.current;
    const t = transformRef.current;
    if (t.scale < settingsRef.current.textFade * 0.9) return -1;
    if (!onOpenWiki) return -1;
    const world = toWorld(clientX, clientY);
    for (let i = 0; i < nodes.length; i++) {
      const node = nodes[i];
      if (hiddenRef.current.has(node.type) || !node.wikiPath) continue;
      const w = labelWidthsRef.current.get(i);
      if (!w) continue;
      const x0 = node.x + node.r + 2;
      if (world.x >= x0 && world.x <= x0 + w + 6 && Math.abs(world.y - node.y) <= 8) return i;
    }
    return -1;
  };

  // 指针交互：拖节点 / 拖背景平移（mouse 事件 + window 级拖拽监听，桌面场景稳定可靠）
  const onMouseDown = (e: React.MouseEvent<HTMLCanvasElement>) => {
    const hit = hitTest(e.clientX, e.clientY);
    downPosRef.current = { x: e.clientX, y: e.clientY };
    dragRef.current = { mode: hit >= 0 ? "node" : "pan", node: hit, lastX: e.clientX, lastY: e.clientY };
    if (hit >= 0) {
      hoveredRef.current = hit;
      alphaRef.current = Math.max(alphaRef.current, 0.3);
    }
    const onMove = (ev: MouseEvent) => {
      const drag = dragRef.current;
      const { nodes } = simRef.current;
      if (drag.mode === "node") {
        const node = nodes[drag.node];
        if (node) {
          const world = toWorld(ev.clientX, ev.clientY);
          node.x = world.x;
          node.y = world.y;
          node.vx = 0;
          node.vy = 0;
          alphaRef.current = Math.max(alphaRef.current, 0.3);
        }
        return;
      }
      if (drag.mode === "pan") {
        transformRef.current.x += ev.clientX - drag.lastX;
        transformRef.current.y += ev.clientY - drag.lastY;
        drag.lastX = ev.clientX;
        drag.lastY = ev.clientY;
      }
    };
    const onUp = () => {
      dragRef.current = { mode: "none", node: -1, lastX: 0, lastY: 0 };
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
    };
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
  };

  // 非拖拽状态：悬停命中检测（节点圆或可跳转标签 → 高亮邻居 + HUD + 指针形态）
  const onMouseMove = (e: React.MouseEvent<HTMLCanvasElement>) => {
    if (dragRef.current.mode !== "none") return;
    const hit = hitTest(e.clientX, e.clientY);
    const labelHit = hit < 0 ? hitTestLabel(e.clientX, e.clientY) : -1;
    hoveredRef.current = hit >= 0 ? hit : labelHit;
    const canvas = canvasRef.current;
    if (canvas) canvas.style.cursor = hit >= 0 || labelHit >= 0 ? "pointer" : "grab";
  };

  const onMouseUp = (e: React.MouseEvent<HTMLCanvasElement>) => {
    // 位移小于 4px 视为点击：节点圆 → 选中播放流向；标签文案 → 跳转 Wiki；空白 → 取消选中
    if (Math.hypot(e.clientX - downPosRef.current.x, e.clientY - downPosRef.current.y) < 4) {
      const hit = hitTest(e.clientX, e.clientY);
      if (hit >= 0) {
        selectedRef.current = selectedRef.current === hit ? -1 : hit;
        if (selectedRef.current >= 0) selectedAtRef.current = performance.now();
      } else {
        const labelHit = hitTestLabel(e.clientX, e.clientY);
        const labelNode = labelHit >= 0 ? simRef.current.nodes[labelHit] : null;
        if (labelNode?.wikiPath && onOpenWiki) {
          selectedRef.current = -1;
          onOpenWiki(labelNode.wikiPath, labelNode.anchorTitle ?? undefined);
        } else if (labelHit >= 0) {
          selectedRef.current = selectedRef.current === labelHit ? -1 : labelHit;
        } else {
          selectedRef.current = -1;
        }
      }
    }
    dragRef.current = { mode: "none", node: -1, lastX: 0, lastY: 0 };
  };

  // 滚轮缩放（以指针为锚点），需原生监听以阻止页面滚动
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const t = transformRef.current;
      const factor = Math.exp(-e.deltaY * 0.0015);
      const nextScale = Math.min(4, Math.max(0.15, t.scale * factor));
      const wrap = wrapRef.current;
      if (wrap) {
        const rect = wrap.getBoundingClientRect();
        const px = e.clientX - rect.left - rect.width / 2;
        const py = e.clientY - rect.top - rect.height / 2;
        t.x = px - ((px - t.x) * nextScale) / t.scale;
        t.y = py - ((py - t.y) * nextScale) / t.scale;
      }
      t.scale = nextScale;
      setScalePct((prev) => {
        const next = Math.round(nextScale * 100);
        return next === prev ? prev : next;
      });
    };
    canvas.addEventListener("wheel", onWheel, { passive: false });
    return () => canvas.removeEventListener("wheel", onWheel);
  }, []);

  /** 重放入场动画：复位气泡时间线（节点按 BFS 顺序重新冒泡）+ 视野适配 + 轻微重排能量。 */
  const replayEntrance = () => {
    introRef.current = performance.now();
    fitView();
    alphaRef.current = 0.4;
  };

  const toggleType = (type: string) => {
    setHiddenTypes((prev) => {
      const next = new Set(prev);
      if (next.has(type)) next.delete(type);
      else next.add(type);
      return next;
    });
  };

  // 最大化期间：Esc 退出并锁定背景滚动
  useEffect(() => {
    if (!maximized) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setMaximized(false);
    };
    window.addEventListener("keydown", onKey);
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      window.removeEventListener("keydown", onKey);
      document.body.style.overflow = prevOverflow;
    };
  }, [maximized]);

  const toggleMaximize = () => {
    setMaximized((v) => !v);
    // 画布尺寸变化后轻推模拟，让布局在新画幅下自然舒展
    alphaRef.current = Math.max(alphaRef.current, 0.3);
  };

  if (!data.nodes.length) {
    return <div className="hint">暂无图谱节点，请先同步目录并构建图谱。</div>;
  }

  return (
      <div className="kg-mount">
      <div className={`kg-wrap${maximized ? " kg-max" : ""}${settings.theme === "light" ? " kg-light" : ""}`} ref={wrapRef}>
        <canvas
          ref={canvasRef}
          className="kg-canvas"
          role="img"
          aria-label="知识图谱视图"
          onMouseDown={onMouseDown}
          onMouseMove={onMouseMove}
          onMouseUp={onMouseUp}
          onMouseLeave={() => {
            if (dragRef.current.mode === "none") hoveredRef.current = -1;
          }}
          onDoubleClick={replayEntrance}
        />
        {maximized && <div className="kg-max-title">知识库图谱</div>}
        <div className="kg-toolbar">
          <button type="button" className="kg-tool-btn" title="重放加载（气泡入场，双击画布同效）" aria-label="重放加载" onClick={replayEntrance}>
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="M3 12a9 9 0 1 0 3-6.7" />
              <path d="M3 4v5h5" />
            </svg>
          </button>
          <button
            type="button"
            className={`kg-tool-btn${settingsOpen ? " active" : ""}`}
            title="图谱设置"
            aria-label="图谱设置"
            aria-expanded={settingsOpen}
            onClick={() => setSettingsOpen((v) => !v)}
          >
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true">
              <line x1="4" y1="6" x2="20" y2="6" />
              <circle cx="9" cy="6" r="2" />
              <line x1="4" y1="12" x2="20" y2="12" />
              <circle cx="15" cy="12" r="2" />
              <line x1="4" y1="18" x2="20" y2="18" />
              <circle cx="7" cy="18" r="2" />
            </svg>
          </button>
          <button
            type="button"
            className={`kg-tool-btn${maximized ? " active" : ""}`}
            title={maximized ? "还原图谱（Esc）" : "最大化图谱"}
            aria-label={maximized ? "还原图谱" : "最大化图谱"}
            aria-pressed={maximized}
            onClick={toggleMaximize}
          >
            {maximized ? (
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <polyline points="4 14 10 14 10 20" />
                <polyline points="20 10 14 10 14 4" />
                <line x1="14" y1="10" x2="21" y2="3" />
                <line x1="3" y1="21" x2="10" y2="14" />
              </svg>
            ) : (
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <polyline points="15 3 21 3 21 9" />
                <polyline points="9 21 3 21 3 15" />
                <line x1="21" y1="3" x2="14" y2="10" />
                <line x1="3" y1="21" x2="10" y2="14" />
              </svg>
            )}
          </button>
        </div>
        {settingsOpen && (
          <div className="kg-settings" role="group" aria-label="图谱设置">
            <div className="kg-settings-title">图谱设置</div>
            <div className="kg-settings-row">
              <span>布局</span>
              <div className="kg-seg" role="group" aria-label="参数适配模式">
                <button
                  type="button"
                  className={`kg-seg-btn${settings.auto ? " on" : ""}`}
                  aria-pressed={settings.auto}
                  title="按节点规模自动选择力参数与标签阈值"
                  onClick={() => updateSettings({ auto: true })}
                >
                  自适应
                </button>
                <button
                  type="button"
                  className={`kg-seg-btn${!settings.auto ? " on" : ""}`}
                  aria-pressed={!settings.auto}
                  onClick={() => updateSettings({ auto: false })}
                >
                  手动
                </button>
              </div>
            </div>
            <div className="kg-settings-row">
              <span>主题</span>
              <div className="kg-seg" role="group" aria-label="图谱主题">
                <button
                  type="button"
                  className={`kg-seg-btn${settings.theme === "light" ? " on" : ""}`}
                  aria-pressed={settings.theme === "light"}
                  onClick={() => updateSettings({ theme: "light", auto: false })}
                >
                  浅色
                </button>
                <button
                  type="button"
                  className={`kg-seg-btn${settings.theme === "dark" ? " on" : ""}`}
                  aria-pressed={settings.theme === "dark"}
                  onClick={() => updateSettings({ theme: "dark", auto: false })}
                >
                  深色
                </button>
              </div>
            </div>
            <label className="kg-settings-row">
              <span>中心引力</span>
              <input type="range" min={0} max={1} step={0.02} value={effective.center} onChange={(e) => updateSettings({ center: Number(e.target.value), auto: false })} />
            </label>
            <label className="kg-settings-row">
              <span>排斥力</span>
              <input type="range" min={0} max={2} step={0.05} value={effective.repel} onChange={(e) => updateSettings({ repel: Number(e.target.value), auto: false })} />
            </label>
            <label className="kg-settings-row">
              <span>链接力</span>
              <input type="range" min={0} max={2} step={0.05} value={effective.linkForce} onChange={(e) => updateSettings({ linkForce: Number(e.target.value), auto: false })} />
            </label>
            <label className="kg-settings-row">
              <span>链接距离</span>
              <input type="range" min={40} max={240} step={5} value={effective.linkDistance} onChange={(e) => updateSettings({ linkDistance: Number(e.target.value), auto: false })} />
            </label>
            <label className="kg-settings-row">
              <span>文字淡出</span>
              <input type="range" min={0.2} max={2} step={0.05} value={effective.textFade} onChange={(e) => updateSettings({ textFade: Number(e.target.value), auto: false })} />
            </label>
          </div>
        )}
        <div className={`kg-legend${legendOpen ? " open" : ""}`}>
          <div id="kg-legend-body" className="kg-legend-body" role="group" aria-label="实体类型过滤">
            {legend.map(([type, count]) => {
              const color = TYPE_COLORS[type] ?? FALLBACK_COLOR;
              const off = hiddenTypes.has(type);
              return (
                <button
                  key={type}
                  type="button"
                  className={`kg-chip${off ? " off" : ""}`}
                  onClick={() => toggleType(type)}
                  aria-pressed={!off}
                  title={off ? "点击显示该类型" : "点击隐藏该类型"}
                >
                  <span
                    className="kg-legend-dot"
                    style={off ? undefined : { background: color, boxShadow: `0 0 8px ${hexA(color, 0.6)}` }}
                  />
                  {type}
                  <span className="n">{count}</span>
                </button>
              );
            })}
            <span className="kg-chip static">
              显示 {visibleNodes}/{data.totalNodes} 节点 · {visibleEdges}/{data.totalEdges} 关系
              {data.truncated ? "（已截断）" : ""}
            </span>
          </div>
          <button
            type="button"
            className="kg-legend-toggle"
            onClick={() => setLegendOpen((v) => !v)}
            aria-expanded={legendOpen}
            aria-controls="kg-legend-body"
            title={legendOpen ? "收起类型过滤" : "展开类型过滤"}
          >
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="M22 3H2l8 9.46V19l4 2v-8.54L22 3z" />
            </svg>
            {hiddenTypes.size > 0 && <span className="kg-legend-badge">{hiddenTypes.size}</span>}
          </button>
        </div>
        <div className="kg-zoom" aria-hidden="true">{scalePct}%</div>
      </div>
    </div>
  );
}
