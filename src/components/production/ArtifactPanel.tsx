"use client";

import { useEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from "react";
import Markdown from "@/components/Markdown";
import NavIcon from "@/components/layout/NavIcon";
import { OrbitProgress } from "@/components/production/OrbitProgress";
import { extractOutline } from "@/lib/markdown";
import {
  buildPointDescription,
  parseSegmentChild,
  pointTitle,
  segmentChildTexts,
  type PointSegments,
} from "@/lib/testpoint-format";
import {
  STAGE_LABELS,
  stageHasDocument,
  stageSupportsDataView,
  type StageSnapshot,
  type TestCase,
  type TestPoint,
  type WorkflowStage,
} from "@/lib/types";

export type PanelMode = "doc" | "data";

interface ArtifactPanelProps {
  stage: WorkflowStage | null;
  snapshot?: StageSnapshot;
  width: number;
  collapsed: boolean;
  editing: boolean;
  /** 当前编辑态对应的格式：文稿 Markdown 或结构化数据。 */
  editMode: PanelMode;
  draft: string;
  draftData: unknown;
  onDraftDataChange: (data: unknown) => void;
  running?: boolean;
  mode: PanelMode;
  onModeChange: (mode: PanelMode) => void;
  onDraftChange: (value: string) => void;
  onToggleCollapse: () => void;
  onToggleEdit: () => void;
  onSave: () => void;
  onRunStage?: () => void;
}

function arr<T>(value: unknown): T[] | null {
  return Array.isArray(value) ? (value as T[]) : null;
}

function obj(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

/** 知识图片地址白名单：仅站内 /api/files 等路径与 http(s) 地址。 */
function safeImageUrl(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const src = value.trim();
  if (!src) return null;
  if (src.startsWith("/") && !src.startsWith("//")) return src;
  return /^https?:\/\//i.test(src) ? src : null;
}

// ---------- 生成测试点：思维导图（结构化视图与结构化编辑共用同一棵树） ----------

/** 编辑态挂在节点 data 上的自定义字段（下划线开头，库不会当成样式处理）。 */
interface PointNodeMeta {
  /** 测试点在结构化数据里的 ID：节点重排后仍能对应回原测试点 */
  _tpId?: string;
  _dimension?: string;
  _method?: string;
  _srcIds?: string[];
}

/** 编辑态选中节点的快照（面板据此渲染表单）。 */
interface MindSelection {
  uid: string;
  /** 层级：0 根 / 1 模块 / 2 功能点 / 3 测试点 / 4 阶段片段 */
  depth: number;
  text: string;
  id: string;
  /** 测试点短标题（仅 depth=3；阶段片段直接用 text 编辑）。 */
  title: string;
  dimension: string;
  method: string;
  priority: string;
  childCount: number;
  pointCount: number;
}

function flattenText(text: string): string {
  return text.replace(/\s*\n\s*/g, " ").trim();
}

/** 模块 / 功能点节点文案结尾会带「（12）」计数后缀，回写数据时去掉。 */
function stripCountSuffix(text: string): string {
  return flattenText(text).replace(/（\d+）$/, "").trim();
}

/** 测试点节点文案形如「TP-001 在列表页展示…」，去掉 ID 前缀还原描述。 */
function descriptionOfPointText(text: string): string {
  const flat = text.trim();
  const stripped = flat.replace(/^\s*TP-?\s*\d+\s*[·:：\-—]?\s*/i, "").trim();
  return stripped || flat;
}

/** 只比较参与导图展示 / 可被导图改写的字段，用于识别「是不是自己回写的数据」。 */
function pointsSignature(points: TestPoint[]): string {
  return points
    .map((p) => [p.id, p.module, p.feature_point, p.title ?? "", p.description, p.priority, p.dimension, p.method].join("\u0001"))
    .join("\u0002");
}

/** 测试点 → 导图树：根（测试点）→ 模块 → 功能点 → 测试点（短标题 + 优先级/维度标签）
 * → 前置条件 / 操作步骤 / 预期结果 / ⚠ 待确认 子节点（阶段划分，解析自三段式描述）。
 * 默认展开到测试点标题层：三段子节点收起，点开看细节；描述无标签时回退「描述：」单节点。 */
function buildPointTree(
  points: TestPoint[],
  options: { editable?: boolean } = {},
): import("simple-mind-map").MindMapTreeData {
  const { editable = false } = options;
  const modules = new Map<string, Map<string, TestPoint[]>>();
  for (const p of points) {
    const mod = p.module?.trim() || "未分类";
    const feat = p.feature_point?.trim() || "未命名功能点";
    if (!modules.has(mod)) modules.set(mod, new Map());
    const feats = modules.get(mod)!;
    if (!feats.has(feat)) feats.set(feat, []);
    feats.get(feat)!.push(p);
  }
  return {
    data: { text: `测试点 · ${points.length} 个` },
    children: [...modules.entries()].map(([module, feats]) => ({
      data: {
        text: `${module}（${[...feats.values()].reduce((n, pts) => n + pts.length, 0)}）`,
      },
      children: [...feats.entries()].map(([feature, pts]) => ({
        data: { text: feature },
        children: pts.map((p) => ({
          data: {
            // 主节点只放短标题 + 标签（优先级 + 维度），阶段细节拆到子节点
            text: `${p.id} ${pointTitle(p)}`,
            tag: [p.priority, ...(p.dimension?.trim() ? [p.dimension.trim()] : [])],
            // 默认收起三段子节点：先总览全部测试点，再按需展开
            expand: false,
            ...(editable
              ? {
                  _tpId: p.id,
                  _dimension: p.dimension ?? "",
                  _method: p.method ?? "",
                  _srcIds: p.source_requirement_ids ?? [],
                }
              : null),
          },
          children: segmentChildTexts(p).map(({ key, text }) => ({
            data: {
              text,
              // 待确认是风险信息：黄色底 + 警示色文字，与正文片段区分
              ...(key === "pending" ? { fillColor: "#fff7e6", color: "#b26a00" } : null),
            },
          })),
        })),
      })),
    })),
  };
}

/** 导图树 → 测试点数组：以节点 data 上的自定义字段为准，缺失字段按默认值补齐。 */
function treeToPoints(
  tree: import("simple-mind-map").MindMapTreeData,
  previous: TestPoint[],
): { points: TestPoint[]; dropped: number } {
  const existing = new Set(previous.map((p) => p.id));
  let maxSeq = 0;
  for (const id of existing) {
    const seq = Number(/^TP-(\d+)$/i.exec(id)?.[1] ?? 0);
    if (Number.isFinite(seq)) maxSeq = Math.max(maxSeq, seq);
  }
  const generated: string[] = [];
  const nextId = () => {
    let id = "";
    do {
      maxSeq += 1;
      id = `TP-${String(maxSeq).padStart(3, "0")}`;
    } while (existing.has(id) || generated.includes(id));
    generated.push(id);
    return id;
  };

  const points: TestPoint[] = [];
  const usedIds = new Set<string>();
  let dropped = 0;
  for (const moduleNode of tree.children ?? []) {
    const moduleName = stripCountSuffix(moduleNode.data?.text ?? "") || "未分类";
    for (const featureNode of moduleNode.children ?? []) {
      const featureName = stripCountSuffix(featureNode.data?.text ?? "") || "未命名功能点";
      for (const leaf of featureNode.children ?? []) {
        const meta = (leaf.data ?? {}) as PointNodeMeta & { text?: string; tag?: string[] };
        // 复制粘贴出来的节点会带着同一个 _tpId：重复时重新分配，避免 ID 冲突
        const carried = typeof meta._tpId === "string" && meta._tpId ? meta._tpId : "";
        const id = carried && !usedIds.has(carried) ? carried : nextId();
        usedIds.add(id);
        // 三段子节点（前置条件/操作步骤/预期结果/⚠待确认/描述）重组为完整描述；
        // 无子节点时回退旧行为（节点文案即描述），兼容手工建出来的裸测试点节点。
        const seg: PointSegments = { precondition: "", steps: "", expected: "", pending: "", unlabeled: "" };
        for (const child of leaf.children ?? []) {
          const childText = flattenText(String(child.data?.text ?? ""));
          if (!childText) continue;
          const parsed = parseSegmentChild(childText);
          if (parsed?.value) {
            // 同类片段多个节点时用句号连接（用户手动拆了两个「操作步骤：」）
            seg[parsed.key] = seg[parsed.key] ? `${seg[parsed.key]}。${parsed.value}` : parsed.value;
          } else if (!parsed) {
            // 无前缀的自由文本子节点：并入预期结果（最常见的是对断言的补充）
            seg.expected = seg.expected ? `${seg.expected}。${childText}` : childText;
          }
          // 阶段节点下再挂子节点没有数据落点：提示而不是静默丢弃
          dropped += child.children?.length ?? 0;
        }
        const title = descriptionOfPointText(String(meta.text ?? ""));
        points.push({
          id,
          module: moduleName,
          feature_point: featureName,
          title,
          dimension: typeof meta._dimension === "string" ? meta._dimension : "",
          method: typeof meta._method === "string" ? meta._method : "",
          description: leaf.children?.length ? buildPointDescription(seg) : title,
          source_requirement_ids: Array.isArray(meta._srcIds) ? meta._srcIds.map(String) : [],
          priority: (Array.isArray(meta.tag) && meta.tag[0] ? String(meta.tag[0]) : "P1") as TestPoint["priority"],
        });
      }
    }
  }
  return { points, dropped };
}

/** 按新节点自身层级给出默认数据（模块 / 功能点 / 测试点 / 阶段片段）。 */
function newNodeData(depth: number): Record<string, unknown> {
  if (depth <= 1) return { text: "新模块" };
  if (depth === 2) return { text: "新功能点" };
  if (depth === 3) return { text: "新测试点", tag: ["P1"], _dimension: "", _method: "" };
  return { text: "预期结果：" };
}

/** 面板拖拽会高频触发尺寸变化：用 rAF 合并重算画布，并在首次拿到稳定尺寸后适配一次视野。
 * 只在首次适配（而不是每次尺寸变化都 fit）：编辑器里属性面板出现/收起会改变画布高度，
 * 每次都 fit 会让用户正在看的树突然缩放。返回解绑函数。 */
function watchContainerResize(
  container: HTMLElement,
  getInstance: () => import("simple-mind-map").default | null,
): () => void {
  let frame: number | null = null;
  let fitTimer: number | null = null;
  let fitBudget = 1;
  let last = { w: 0, h: 0 };
  const observer = new ResizeObserver(() => {
    if (frame !== null) return;
    frame = requestAnimationFrame(() => {
      frame = null;
      const instance = getInstance();
      if (!instance) return;
      const w = container.clientWidth;
      const h = container.clientHeight;
      const sizeChanged = Math.abs(w - last.w) > 1 || Math.abs(h - last.h) > 1;
      last = { w, h };
      try {
        instance.resize();
      } catch {
        /* 尺寸重算失败不影响已有渲染 */
        return;
      }
      if (!sizeChanged || fitBudget <= 0) return;
      fitBudget -= 1;
      if (fitTimer !== null) window.clearTimeout(fitTimer);
      fitTimer = window.setTimeout(() => {
        fitTimer = null;
        try {
          instance.view.fit();
        } catch {
          /* 忽略 */
        }
      }, 120);
    });
  });
  observer.observe(container);
  return () => {
    observer.disconnect();
    if (frame !== null) cancelAnimationFrame(frame);
    if (fitTimer !== null) window.clearTimeout(fitTimer);
  };
}

/** 预览态展开大分支后整棵树通常比画布大很多，纯 fit 会缩到 0.1 完全看不清。
 * 这里先按画布适配，若缩得比可读比例还小，就以画布中心为基准放大到可读比例，
 * 超出的部分靠拖拽 / 滚轮查看——内容是「全量展示」，但不缩成一团。 */
const PREVIEW_MIN_SCALE = 0.72;
function fitPreview(
  mindMap: import("simple-mind-map").default,
  container: HTMLElement,
): void {
  const view = mindMap.view;
  try {
    view.fit();
    const fitted = view.getTransformData()?.state?.scale ?? 1;
    if (fitted >= PREVIEW_MIN_SCALE) return;
    // 中心点用画布内坐标（库内部以画布左上角为原点），不是窗口坐标
    view.setScale(PREVIEW_MIN_SCALE, container.clientWidth / 2, container.clientHeight / 2);
    // 放大后内容比画布大：把根节点挪回画布左上角，从根开始读，其余拖拽查看
    const rootGroup = mindMap.renderer.root?.group;
    if (!rootGroup) return;
    const box = container.getBoundingClientRect();
    const rect = rootGroup.rbox();
    view.translateXY(box.left + 12 - rect.x, box.top + 12 - rect.y);
  } catch {
    /* 视图调整失败不影响内容展示 */
  }
}

/** 生成测试点：思维导图视图（模块 → 功能点 → 测试点 → 前置/操作/预期/待确认片段）。
 * 采用开源库 simple-mind-map（MIT，wanglin2/mind-map）渲染：节点悬停出现 +/- 折叠展开、
 * Drag 插件支持拖拽节点调整层级与位置、拖拽空白平移、滚轮缩放；工具栏调用库 API。 */
function TestPointXmindView({
  points,
  summary,
}: {
  points: TestPoint[];
  summary?: Record<string, unknown>;
}) {
  const containerRef = useRef<HTMLDivElement>(null);
  const mindMapRef = useRef<import("simple-mind-map").default | null>(null);
  const mindDataRef = useRef<import("simple-mind-map").MindMapTreeData | null>(null);
  const lastDataSetRef = useRef<import("simple-mind-map").MindMapTreeData | null>(null);
  const [libReady, setLibReady] = useState(false);
  const [libError, setLibError] = useState<string | null>(null);

  const summaryObj = obj(summary);
  const totalRequirements = Number(summaryObj.total_requirements ?? 0);
  const coveredRequirements = Number(summaryObj.covered_requirements ?? 0);
  const uncovered = arr<unknown>(summaryObj.uncovered) ?? [];

  // 预览态全量展示：不截断文本（长描述按 320px 自动换行，不全展成一条超宽节点）
  const mindData = useMemo(() => buildPointTree(points), [points]);

  mindDataRef.current = mindData;

  // 库仅浏览器端可用：动态加载并创建实例；容器尺寸变化时通知库重算画布
  useEffect(() => {
    let disposed = false;
    let instance: import("simple-mind-map").default | null = null;
    let stopObserve: (() => void) | null = null;
    void (async () => {
      try {
        const [mindMapModule, dragModule] = await Promise.all([
          import("simple-mind-map"),
          import("simple-mind-map/src/plugins/Drag"),
        ]);
        const MindMap = mindMapModule.default;
        MindMap.usePlugin(dragModule.default);
        if (disposed || !containerRef.current) return;
        instance = new MindMap({
          el: containerRef.current,
          data: mindDataRef.current ?? undefined,
          // 描述较长，用右向逻辑结构图：单侧展开、从上往下读，不会左右各摊一半
          layout: "logicalStructure",
          // 滚轮缩放（库默认是平移）；首次渲染自动适配视野；允许节点自由拖拽定位
          mousewheelAction: "zoom",
          fit: true,
          enableFreeDrag: true,
          // 适配时四周留白，避免节点贴边被裁
          fitPadding: 24,
          // 全量展示长描述时按宽度换行（窄一点，节点不至于宽出画布一大截）
          textAutoWrapWidth: 220,
        });
        mindMapRef.current = instance;
        // 构造时已用 mindData 初始渲染，记录避免同步 effect 重复 setData
        lastDataSetRef.current = mindDataRef.current;
        setLibReady(true);
        const el = containerRef.current;
        if (el) {
          stopObserve = watchContainerResize(el, () => instance);
          // 展开子节点后新内容可能长到画布外：只在「展开后的子树超出可视区」时做最小平移入视野，
          // 不再无条件把节点钉到左上角（那会让整棵树猛跳——用户感知为「内容跳到左上角」）。
          // 子树大于可视区时才钉左上（此时不可避免），且保持缩放不变。
          instance.on("expand_btn_click", (btn: { nodeData?: { data?: { uid?: string } } }) => {
            const uid = btn?.nodeData?.data?.uid;
            window.setTimeout(() => {
              if (!instance || !el || !uid) return;
              const node = instance.renderer.findNodeByUid(uid);
              if (!node?.group) return;
              const box = el.getBoundingClientRect();
              const margin = 24;
              // 合并点击节点与其全部可见后代的包围盒（屏幕坐标）：关注对象是展开后的新内容
              let minX = Infinity;
              let minY = Infinity;
              let maxX = -Infinity;
              let maxY = -Infinity;
              const collect = (n: import("simple-mind-map").MindMapNode) => {
                const r = n.group?.rbox?.();
                if (r) {
                  minX = Math.min(minX, r.x);
                  minY = Math.min(minY, r.y);
                  maxX = Math.max(maxX, r.x + r.width);
                  maxY = Math.max(maxY, r.y + r.height);
                }
                // 库类型未声明子节点引用，运行时渲染后存在
                const children = (n as unknown as { children?: import("simple-mind-map").MindMapNode[] }).children;
                for (const child of children ?? []) collect(child);
              };
              collect(node);
              if (!Number.isFinite(minX)) return;
              const fullyVisible =
                minX >= box.left + margin &&
                maxX <= box.right - margin &&
                minY >= box.top + margin &&
                maxY <= box.bottom - margin;
              if (fullyVisible) return;
              // 最小平移把包围盒拉回可视区；某轴溢出超过可视区时钉到该轴左/上边距处
              let dx = 0;
              let dy = 0;
              const spanX = maxX - minX;
              const spanY = maxY - minY;
              if (spanX <= box.width - 2 * margin) {
                if (minX < box.left + margin) dx = box.left + margin - minX;
                else if (maxX > box.right - margin) dx = box.right - margin - maxX;
              } else {
                dx = box.left + margin - minX;
              }
              if (spanY <= box.height - 2 * margin) {
                if (minY < box.top + margin) dy = box.top + margin - minY;
                else if (maxY > box.bottom - margin) dy = box.bottom - margin - maxY;
              } else {
                dy = box.top + margin - minY;
              }
              if (dx || dy) instance.view.translateXY(dx, dy);
            }, 320);
          });
        }
      } catch (err) {
        setLibError((err as Error).message || "思维导图加载失败");
      }
    })();
    return () => {
      disposed = true;
      stopObserve?.();
      instance?.destroy();
      mindMapRef.current = null;
      setLibReady(false);
    };
  }, []);

  // 数据变化（换快照/重跑阶段）时同步到导图；跳过与当前渲染相同的冗余更新
  useEffect(() => {
    if (!libReady || !mindMapRef.current || lastDataSetRef.current === mindData) return;
    lastDataSetRef.current = mindData;
    mindMapRef.current.setData(mindData);
  }, [mindData, libReady]);

  const mm = () => mindMapRef.current;
  // 展开/收起后整树尺寸剧变，自动适配视野避免内容跑出可视区
  // （库的重渲为异步，需等布局完成后再 fit，否则适配到旧布局）
  const expandAll = () => {
    const m = mm();
    const el = containerRef.current;
    if (!m || !el) return;
    m.execCommand("EXPAND_ALL");
    // 全展开后纯 fit 会缩到看不清，走可读比例兜底
    window.setTimeout(() => fitPreview(m, el), 350);
  };
  const collapseAll = () => {
    const m = mm();
    if (!m) return;
    m.execCommand("UNEXPAND_ALL");
    window.setTimeout(() => m.view.fit(), 350);
  };

  return (
    <div className="xmind">
      <div className="xmind-toolbar">
        <button className="prod-icon-btn" onClick={expandAll}>
          全部展开
        </button>
        <button className="prod-icon-btn" onClick={collapseAll}>
          全部收起
        </button>
        <span className="xmind-toolbar-sep" />
        <button className="prod-icon-btn" onClick={() => mm()?.view.enlarge()} aria-label="放大">
          ＋
        </button>
        <button className="prod-icon-btn" onClick={() => mm()?.view.narrow()} aria-label="缩小">
          −
        </button>
        <button className="prod-icon-btn" onClick={() => mm()?.view.fit()}>
          适配
        </button>
        <button className="prod-icon-btn" onClick={() => mm()?.view.reset()}>
          复位
        </button>
        <span className="xmind-hint">模块 → 功能点 → 测试点（标题+优先级/维度）→ 前置/操作/预期/待确认 · 悬停点 +/- 展开</span>
      </div>
      <div className="xmind-canvas" ref={containerRef}>
        {libError && <div className="xmind-error">思维导图加载失败：{libError}</div>}
        {!libError && !libReady && <div className="xmind-error">思维导图加载中…</div>}
      </div>
      {(totalRequirements > 0 || uncovered.length > 0) && (
        <div className="xmind-summary">
          需求覆盖：{coveredRequirements}/{totalRequirements}
          {uncovered.length > 0 && ` · 未覆盖：${uncovered.join("、")}`}
        </div>
      )}
    </div>
  );
}

/** 读取节点实例上的选中信息（层级决定面板展示哪些字段）。 */
function readSelection(node: import("simple-mind-map").MindMapNode): MindSelection {
  const raw = (node.getData() ?? {}) as PointNodeMeta & { text?: string; tag?: string[]; uid?: string };
  const text = String(raw.text ?? "");
  const depth = node.layerIndex;
  const children = node.nodeData.children ?? [];
  const countPoints = (list: import("simple-mind-map").MindMapTreeData[]) =>
    list.reduce((sum, item) => sum + (item.children?.length ?? 0), 0);
  return {
    uid: String(raw.uid ?? node.uid ?? ""),
    depth,
    text: depth === 0 ? text : stripCountSuffix(text),
    id: typeof raw._tpId === "string" ? raw._tpId : "",
    title: depth === 3 ? descriptionOfPointText(text) : "",
    dimension: typeof raw._dimension === "string" ? raw._dimension : "",
    method: typeof raw._method === "string" ? raw._method : "",
    priority: Array.isArray(raw.tag) && raw.tag[0] ? String(raw.tag[0]) : "P1",
    childCount: children.length,
    pointCount: depth === 1 ? countPoints(children) : children.length,
  };
}

/** 生成测试点：结构化编辑态。与 mind-map-main 的编辑方式一致——直接画布上编辑：
 * 双击节点改文本、Tab 加子节点、Enter 加同级、Delete 删除、拖拽调整层级；
 * 选中节点后在下方属性面板补编辑维度 / 方法 / 优先级等字段，改动实时回写结构化数据。 */
function TestPointXmindEditor({
  data,
  onChange,
}: {
  data: unknown;
  onChange: (next: unknown) => void;
}) {
  const containerRef = useRef<HTMLDivElement>(null);
  const mindMapRef = useRef<import("simple-mind-map").default | null>(null);
  const [ready, setReady] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [dropped, setDropped] = useState(0);
  const [selected, setSelected] = useState<MindSelection | null>(null);
  const [form, setForm] = useState({ text: "", title: "", dimension: "", method: "", priority: "P1" });

  const dataRef = useRef(data);
  dataRef.current = data;
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;

  const points = useMemo(() => arr<TestPoint>(obj(data).test_points) ?? [], [data]);
  const pointsRef = useRef(points);
  pointsRef.current = points;
  const tree = useMemo(() => buildPointTree(points, { editable: true }), [points]);
  const treeRef = useRef(tree);
  treeRef.current = tree;

  /** 本组件回写出去的数据签名：父级回传同签名数据时不再重渲染导图（否则视口会跳） */
  const emittedSignatureRef = useRef(pointsSignature(points));
  const renderedTreeRef = useRef<import("simple-mind-map").MindMapTreeData | null>(null);
  const syncNowRef = useRef<() => void>(() => {});

  // 库仅浏览器端可用：动态加载并创建实例
  useEffect(() => {
    let disposed = false;
    let instance: import("simple-mind-map").default | null = null;
    let stopObserve: (() => void) | null = null;
    let syncTimer: number | null = null;

    const syncNow = () => {
      const m = mindMapRef.current;
      if (!m) return;
      const next = treeToPoints(m.getData(), pointsRef.current);
      setDropped(next.dropped);
      const signature = pointsSignature(next.points);
      if (signature === pointsSignature(pointsRef.current)) return;
      emittedSignatureRef.current = signature;
      onChangeRef.current({ ...obj(dataRef.current), test_points: next.points });
    };
    syncNowRef.current = syncNow;
    // 命令与文本编辑的提交是分多次派发 data_change 的，合并一次回写
    const scheduleSync = () => {
      if (syncTimer !== null) window.clearTimeout(syncTimer);
      syncTimer = window.setTimeout(() => {
        syncTimer = null;
        syncNow();
        refreshSelected();
      }, 120);
    };

    void (async () => {
      try {
        const [mindMapModule, dragModule] = await Promise.all([
          import("simple-mind-map"),
          import("simple-mind-map/src/plugins/Drag"),
        ]);
        const MindMap = mindMapModule.default;
        MindMap.usePlugin(dragModule.default);
        const el = containerRef.current;
        if (disposed || !el) return;
        instance = new MindMap({
          el,
          data: treeRef.current,
          mousewheelAction: "zoom",
          fit: true,
          fitPadding: 24,
          enableFreeDrag: true,
          // 长描述换行显示，避免节点横向无限拉宽
          textAutoWrapWidth: 320,
          // 内联编辑框挂在画布内，快捷键判定与销毁都由本容器兜住
          customInnerElsAppendTo: el,
          customCheckEnableShortcut: (e: KeyboardEvent) => {
            const box = containerRef.current;
            const target = e.target as HTMLElement | null;
            if (!box || !target) return false;
            return target === document.body || box.contains(target);
          },
        });
        mindMapRef.current = instance;
        renderedTreeRef.current = treeRef.current;
        setReady(true);
        instance.on("data_change", scheduleSync);
        instance.on("node_active", (node: import("simple-mind-map").MindMapNode | null) => {
          setSelected(node ? readSelection(node) : null);
        });
        stopObserve = watchContainerResize(el, () => instance);
      } catch (err) {
        setError((err as Error).message || "思维导图加载失败");
      }
    })();

    return () => {
      disposed = true;
      if (syncTimer !== null) window.clearTimeout(syncTimer);
      stopObserve?.();
      instance?.destroy();
      mindMapRef.current = null;
      setReady(false);
    };
  }, []);

  // 外部数据变化（换快照 / 重新进入编辑）才重渲染；自己回写的跳过
  useEffect(() => {
    const m = mindMapRef.current;
    if (!ready || !m) return;
    if (pointsSignature(points) === emittedSignatureRef.current) return;
    if (renderedTreeRef.current === tree) return;
    renderedTreeRef.current = tree;
    m.setData(tree);
  }, [tree, points, ready]);

  // 选中变化时把节点值灌进表单（只在切换选中节点时重置，避免输入被覆盖）
  useEffect(() => {
    if (!selected) return;
    setForm({
      text: selected.text,
      title: selected.title,
      dimension: selected.dimension,
      method: selected.method,
      priority: selected.priority,
    });
  }, [selected]);

  const mm = () => mindMapRef.current;
  const activeNode = () => mindMapRef.current?.renderer.activeNodeList[0] ?? null;
  const nodeOf = (uid: string) => mindMapRef.current?.renderer.findNodeByUid(uid) ?? null;

  /** 画布上直接改完文本后，把新值同步到下方属性面板（仅当文本 / 优先级真的变了）。 */
  const refreshSelected = () => {
    const m = mindMapRef.current;
    if (!m) return;
    setSelected((prev) => {
      if (!prev) return prev;
      const node = m.renderer.findNodeByUid(prev.uid);
      if (!node) return null;
      const next = readSelection(node);
      if (next.text === prev.text && next.priority === prev.priority) return prev;
      return next;
    });
  };

  const expandAll = () => {
    const m = mm();
    if (!m) return;
    m.execCommand("EXPAND_ALL");
    window.setTimeout(() => m.view.fit(), 350);
  };
  const collapseAll = () => {
    const m = mm();
    if (!m) return;
    m.execCommand("UNEXPAND_ALL");
    window.setTimeout(() => m.view.fit(), 350);
  };

  const insertChild = () => {
    const m = mm();
    const node = activeNode();
    // 阶段片段（depth=4）是最末层，不再加子节点
    if (!m || !node || node.layerIndex >= 4) return;
    m.execCommand("INSERT_CHILD_NODE", true, [], newNodeData(node.layerIndex + 1));
  };
  const insertSibling = () => {
    const m = mm();
    const node = activeNode();
    if (!m || !node || node.layerIndex === 0) return;
    m.execCommand("INSERT_NODE", true, [], newNodeData(node.layerIndex));
  };
  const removeNode = () => {
    const m = mm();
    const node = activeNode();
    if (!m || !node || node.layerIndex === 0) return;
    m.execCommand("REMOVE_NODE");
    setSelected(null);
  };

  /** 改节点文本（模块名 / 功能点名 / 测试点文本），随后回写数据。 */
  const applyText = (text: string) => {
    const m = mm();
    const node = selected ? nodeOf(selected.uid) : null;
    if (!m || !node) return;
    m.execCommand("SET_NODE_TEXT", node, text);
    syncNowRef.current();
  };

  /** 只改节点隐藏字段（维度 / 方法等）：不触发重渲，直接回写数据。 */
  const applyMeta = (patch: Record<string, unknown>) => {
    const m = mm();
    const node = selected ? nodeOf(selected.uid) : null;
    if (!m || !node) return;
    m.execCommand("SET_NODE_DATA", node, patch);
    syncNowRef.current();
  };

  const applyPriority = (priority: string) => {
    const m = mm();
    if (!m || !selected) return;
    const node = nodeOf(selected.uid);
    if (!node) return;
    // tag[0] 是优先级、tag[1] 是维度：改优先级时保留维度标签
    const tags = (((node.getData() ?? {}) as { tag?: unknown }).tag as string[] | undefined) ?? [];
    m.renderer.setNodeDataRender(node, { tag: [priority, ...tags.slice(1)] });
    setSelected({ ...selected, priority });
    syncNowRef.current();
  };

  const commitText = () => {
    if (!selected) return;
    const value = form.text.trim();
    if (!value || value === selected.text) return;
    applyText(value);
  };
  /** 测试点标题编辑：节点文案 =「TP-xxx 标题」，提交时保留 ID 前缀。 */
  const commitTitle = () => {
    if (!selected || selected.depth !== 3) return;
    const value = form.title.trim();
    if (!value || value === selected.title) return;
    applyText(selected.id ? `${selected.id} ${value}` : value);
  };
  const commitMeta = (key: "dimension" | "method") => {
    if (!selected) return;
    const value = form[key].trim();
    if (value === selected[key]) return;
    // 维度变化同步节点标签（tag[1]），画布上立即可见
    const patch: Record<string, unknown> = { [`_${key}`]: value };
    if (key === "dimension") patch.tag = [selected.priority, ...(value ? [value] : [])];
    applyMeta(patch);
  };
  const commitOnEnter = (e: ReactKeyboardEvent<HTMLInputElement>) => {
    if (e.key === "Enter") {
      e.preventDefault();
      e.currentTarget.blur();
    }
  };

  const disabledAddChild = !selected || selected.depth >= 4;
  const disabledSibling = !selected || selected.depth === 0;

  const renderProps = () => {
    if (!selected) {
      return (
        <div className="xmind-props">
          <div className="xmind-props-empty">
            点击节点查看属性；双击节点直接改文本，Tab 加子节点、Enter 加同级、Delete 删除。
          </div>
        </div>
      );
    }
    if (selected.depth === 0) {
      return (
        <div className="xmind-props">
          <div className="xmind-props-head">
            <span className="xmind-props-badge">根节点</span>
            <span className="xmind-props-hint">
              共 {points.length} 个测试点 · {selected.childCount} 个模块
            </span>
          </div>
          <div className="xmind-props-empty">
            选中模块 / 功能点 / 测试点后可在此编辑字段；结构调整用上方工具栏或 Tab / Enter / Delete。
          </div>
        </div>
      );
    }
    if (selected.depth < 3) {
      const isModule = selected.depth === 1;
      return (
        <div className="xmind-props">
          <div className="xmind-props-head">
            <span className="xmind-props-badge">{isModule ? "模块" : "功能点"}</span>
            <span className="xmind-props-hint">
              {isModule
                ? `含 ${selected.childCount} 个功能点 · ${selected.pointCount} 个测试点`
                : `含 ${selected.pointCount} 个测试点`}
            </span>
          </div>
          <div className="xmind-props-grid">
            <label className="xmind-field wide">
              <span>{isModule ? "模块名称" : "功能点名称"}</span>
              <input
                className="prod-cell-input"
                value={form.text}
                onChange={(e) => setForm((prev) => ({ ...prev, text: e.target.value }))}
                onBlur={commitText}
                onKeyDown={commitOnEnter}
              />
            </label>
          </div>
        </div>
      );
    }
    if (selected.depth >= 4) {
      return (
        <div className="xmind-props">
          <div className="xmind-props-head">
            <span className="xmind-props-badge">阶段片段</span>
            <span className="xmind-props-hint">前置条件 / 操作步骤 / 预期结果 / 待确认，保留前缀编辑</span>
          </div>
          <div className="xmind-props-grid">
            <label className="xmind-field wide">
              <span>文本</span>
              <textarea
                className="prod-cell-textarea"
                rows={3}
                value={form.text}
                onChange={(e) => setForm((prev) => ({ ...prev, text: e.target.value }))}
                onBlur={commitText}
              />
            </label>
          </div>
        </div>
      );
    }
    return (
      <div className="xmind-props">
        <div className="xmind-props-head">
          <span className="xmind-props-badge">测试点</span>
          <span className="xmind-props-id">{selected.id || "保存后分配 ID"}</span>
          <span className="xmind-props-hint">标题双击节点也可改；描述在下方子节点编辑</span>
        </div>
        <div className="xmind-props-grid">
          <label className="xmind-field wide">
            <span>标题</span>
            <input
              className="prod-cell-input"
              value={form.title}
              onChange={(e) => setForm((prev) => ({ ...prev, title: e.target.value }))}
              onBlur={commitTitle}
              onKeyDown={commitOnEnter}
            />
          </label>
          <label className="xmind-field">
            <span>维度</span>
            <input
              className="prod-cell-input"
              value={form.dimension}
              onChange={(e) => setForm((prev) => ({ ...prev, dimension: e.target.value }))}
              onBlur={() => commitMeta("dimension")}
              onKeyDown={commitOnEnter}
            />
          </label>
          <label className="xmind-field">
            <span>方法</span>
            <input
              className="prod-cell-input"
              value={form.method}
              onChange={(e) => setForm((prev) => ({ ...prev, method: e.target.value }))}
              onBlur={() => commitMeta("method")}
              onKeyDown={commitOnEnter}
            />
          </label>
          <label className="xmind-field">
            <span>优先级</span>
            <select
              className="prod-cell-select"
              value={form.priority}
              onChange={(e) => {
                setForm((prev) => ({ ...prev, priority: e.target.value }));
                applyPriority(e.target.value);
              }}
            >
              {PRIORITIES.map((p) => (
                <option key={p} value={p}>
                  {p}
                </option>
              ))}
            </select>
          </label>
        </div>
      </div>
    );
  };

  return (
    <div className="xmind xmind-edit">
      <div className="xmind-toolbar">
        <button className="prod-icon-btn" onClick={() => mm()?.execCommand("BACK")} title="撤销（Ctrl/Cmd+Z）">
          撤销
        </button>
        <button className="prod-icon-btn" onClick={() => mm()?.execCommand("FORWARD")} title="重做">
          重做
        </button>
        <span className="xmind-toolbar-sep" />
        <button className="prod-icon-btn" onClick={insertChild} disabled={disabledAddChild} title="在当前节点下新增（Tab）">
          ＋ 子节点
        </button>
        <button className="prod-icon-btn" onClick={insertSibling} disabled={disabledSibling} title="新增同级节点（Enter）">
          ＋ 同级
        </button>
        <button className="prod-icon-btn" onClick={removeNode} disabled={disabledSibling} title="删除当前节点（Delete）">
          删除
        </button>
        <span className="xmind-toolbar-sep" />
        <button className="prod-icon-btn" onClick={expandAll}>
          全部展开
        </button>
        <button className="prod-icon-btn" onClick={collapseAll}>
          全部收起
        </button>
        <span className="xmind-toolbar-sep" />
        <button className="prod-icon-btn" onClick={() => mm()?.view.enlarge()} aria-label="放大">
          ＋
        </button>
        <button className="prod-icon-btn" onClick={() => mm()?.view.narrow()} aria-label="缩小">
          −
        </button>
        <button className="prod-icon-btn" onClick={() => mm()?.view.fit()}>
          适配
        </button>
        <button className="prod-icon-btn" onClick={() => mm()?.view.reset()}>
          复位
        </button>
        <span className="xmind-hint">双击节点改文本 · Tab 加阶段片段 · 拖拽调整 · 滚轮缩放</span>
      </div>
      <div className="xmind-canvas" ref={containerRef}>
        {error && <div className="xmind-error">思维导图加载失败：{error}</div>}
        {!error && !ready && <div className="xmind-error">思维导图加载中…</div>}
      </div>
      {dropped > 0 && (
        <div className="xmind-warn">
          有 {dropped} 个阶段片段节点下还挂着子节点：阶段片段是最末层，保存时会忽略这些子节点。
        </div>
      )}
      {renderProps()}
    </div>
  );
}

function StructuredView({ data }: { data: unknown }) {
  const root = obj(data);
  const cases = arr<TestCase>(root.test_cases);
  const points = arr<TestPoint>(root.test_points);
  const requirements = arr<Record<string, unknown>>(root.requirements);
  const features = arr<Record<string, unknown>>(root.features);
  const questions = arr<Record<string, unknown>>(root.questions);
  const reviews = arr<Record<string, unknown>>(root.review_results);
  const knowledge = arr<Record<string, unknown>>(root.retrieved_knowledge);

  if (cases) {
    return (
      <div className="prod-structured">
        <div className="prod-structured-title">测试用例 · {cases.length} 条</div>
        <table>
          <thead>
            <tr><th>ID</th><th>用例描述</th><th>模块</th><th>级别</th><th>状态</th><th>步骤</th></tr>
          </thead>
          <tbody>
            {cases.map((c) => (
              <tr key={c.id}>
                <td className="nowrap">{c.id}</td>
                <td>{c.name}</td>
                <td>{c.module}</td>
                <td>{c.priority}</td>
                <td>{c.status}</td>
                <td>
                  {c.steps.map((s) => (
                    <div key={s.step} className="prod-step-line">
                      {s.step}. {s.action} → {s.expected}
                    </div>
                  ))}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    );
  }

  if (points) {
    // 生成测试点：结构化视图以思维导图展示（编辑时仍为表格）
    return (
      <div className="prod-structured prod-structured-xmind">
        <div className="prod-structured-title">测试点 · {points.length} 个（Xmind 视图）</div>
        <TestPointXmindView points={points} summary={obj(root.coverage_summary)} />
      </div>
    );
  }

  if (requirements) {
    return (
      <div className="prod-structured">
        <div className="prod-structured-title">结构化需求 · {requirements.length} 条</div>
        <table>
          <thead>
            <tr><th>ID</th><th>模块</th><th>功能</th><th>优先级</th><th>描述</th></tr>
          </thead>
          <tbody>
            {requirements.map((r, i) => (
              <tr key={String(r.id ?? i)}>
                <td className="nowrap">{String(r.id ?? "-")}</td>
                <td>{String(r.module ?? "-")}</td>
                <td>{String(r.feature ?? "-")}</td>
                <td>{String(r.priority ?? "-")}</td>
                <td>{String(r.description ?? "-")}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    );
  }

  if (features) {
    return (
      <div className="prod-structured">
        <div className="prod-structured-title">功能点 · {features.length} 个</div>
        <table>
          <thead>
            <tr><th>ID</th><th>模块</th><th>名称</th><th>输入</th><th>输出</th></tr>
          </thead>
          <tbody>
            {features.map((f, i) => (
              <tr key={String(f.id ?? i)}>
                <td className="nowrap">{String(f.id ?? "-")}</td>
                <td>{String(f.module ?? "-")}</td>
                <td>{String(f.name ?? "-")}</td>
                <td>{Array.isArray(f.inputs) ? f.inputs.join("、") : "-"}</td>
                <td>{Array.isArray(f.outputs) ? f.outputs.join("、") : "-"}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    );
  }

  if (questions) {
    return (
      <div className="prod-structured">
        <div className="prod-structured-title">澄清问题 · {questions.length} 个</div>
        <table>
          <thead><tr><th>字段</th><th>问题</th><th>优先级</th></tr></thead>
          <tbody>
            {questions.map((q, i) => (
              <tr key={i}>
                <td className="nowrap">{String(q.field ?? "-")}</td>
                <td>{String(q.question ?? "-")}</td>
                <td>{String(q.priority ?? "-")}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    );
  }

  if (reviews) {
    return (
      <div className="prod-structured">
        <div className="prod-structured-title">评审结果 · {reviews.length} 条</div>
        <table>
          <thead><tr><th>用例</th><th>问题数</th><th>问题摘要</th></tr></thead>
          <tbody>
            {reviews.map((r, i) => {
              const issues = Array.isArray(r.issues) ? r.issues : [];
              return (
                <tr key={String(r.case_id ?? i)}>
                  <td className="nowrap">{String(r.case_id ?? "-")}</td>
                  <td>{issues.length}</td>
                  <td>
                    {issues.map((issue, j) => {
                      const item = obj(issue);
                      return <div key={j} className="prod-step-line">{String(item.description ?? "")}</div>;
                    })}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    );
  }

  if (knowledge) {
    return (
      <div className="prod-structured">
        <div className="prod-structured-title">检索知识 · {knowledge.length} 条</div>
        <table>
          <thead><tr><th>来源</th><th>相关度</th><th>内容</th><th>图片</th></tr></thead>
          <tbody>
            {knowledge.map((k, i) => {
              const images = Array.isArray(k.images) ? k.images : [];
              return (
                <tr key={i}>
                  <td className="nowrap">
                    <div>{String(k.source ?? "-")}</div>
                    {typeof k.page === "string" && k.page && <div className="prod-step-line">{k.page}</div>}
                  </td>
                  <td>{String(k.relevance ?? "-")}</td>
                  <td>{String(k.content ?? "-")}</td>
                  <td>
                    {images.map((image, j) => {
                      const item = obj(image);
                      const url = safeImageUrl(item.url);
                      if (!url) return null;
                      return (
                        <img
                          key={j}
                          src={url}
                          alt={String(item.alt ?? "知识图片")}
                          loading="lazy"
                          style={{ maxWidth: 160, maxHeight: 120, display: "block", marginTop: j ? 4 : 0 }}
                        />
                      );
                    })}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    );
  }

  return (
    <div className="prod-structured">
      <div className="prod-structured-title">结构化数据</div>
      <pre>{JSON.stringify(data ?? {}, null, 2)}</pre>
    </div>
  );
}

// ---------- 结构化数据原位编辑（沿用原有表格样式） ----------

const PRIORITIES = ["P0", "P1", "P2", "P3"];
const CASE_STATUSES = ["draft", "reviewing", "confirmed", "published"];

function TextCell({ value, onChange }: { value: unknown; onChange: (v: string) => void }) {
  return (
    <input
      className="prod-cell-input"
      value={value === null || value === undefined ? "" : String(value)}
      onChange={(e) => onChange(e.target.value)}
    />
  );
}

/** 数组字段沿用「、」连接的展示方式。 */
function JoinedCell({ value, onChange }: { value: unknown; onChange: (v: string[]) => void }) {
  const text = Array.isArray(value) ? value.join("、") : value == null ? "" : String(value);
  return (
    <input
      className="prod-cell-input"
      value={text}
      onChange={(e) =>
        onChange(e.target.value.split(/[、,，]/).map((v) => v.trim()).filter(Boolean))
      }
    />
  );
}

function NumberCell({ value, onChange }: { value: unknown; onChange: (v: number) => void }) {
  const num = typeof value === "number" ? value : Number(value);
  return (
    <input
      className="prod-cell-input"
      type="number"
      step="0.01"
      value={Number.isFinite(num) ? num : 0}
      onChange={(e) => onChange(Number(e.target.value))}
    />
  );
}

function PrioritySelect({ value, onChange }: { value: unknown; onChange: (v: string) => void }) {
  const current = String(value ?? "");
  const options = current && !PRIORITIES.includes(current) ? [current, ...PRIORITIES] : PRIORITIES;
  return (
    <select className="prod-cell-select" value={current || PRIORITIES[0]} onChange={(e) => onChange(e.target.value)}>
      {options.map((p) => <option key={p} value={p}>{p}</option>)}
    </select>
  );
}

function StatusSelect({ value, onChange }: { value: unknown; onChange: (v: string) => void }) {
  const current = String(value ?? "");
  const options = current && !CASE_STATUSES.includes(current) ? [current, ...CASE_STATUSES] : CASE_STATUSES;
  return (
    <select className="prod-cell-select" value={current || CASE_STATUSES[0]} onChange={(e) => onChange(e.target.value)}>
      {options.map((s) => <option key={s} value={s}>{s}</option>)}
    </select>
  );
}

/** 结构化模式下的原位编辑：保持原有表格布局，直接编辑单元格。 */
function StructuredEditor({ data, onChange }: { data: unknown; onChange: (data: unknown) => void }) {
  const root = obj(data);
  const cases = arr<TestCase>(root.test_cases);
  const points = arr<TestPoint>(root.test_points);
  const requirements = arr<Record<string, unknown>>(root.requirements);
  const features = arr<Record<string, unknown>>(root.features);
  const questions = arr<Record<string, unknown>>(root.questions);
  const reviews = arr<Record<string, unknown>>(root.review_results);
  const knowledge = arr<Record<string, unknown>>(root.retrieved_knowledge);

  const apply = (mutator: (root: Record<string, unknown>) => void) => {
    const next = JSON.parse(JSON.stringify(data ?? {})) as Record<string, unknown>;
    mutator(next);
    onChange(next);
  };

  const updateItem = (key: string, index: number, patch: Record<string, unknown>) => {
    apply((next) => {
      const list = Array.isArray(next[key]) ? (next[key] as Array<Record<string, unknown>>) : [];
      if (list[index]) Object.assign(list[index], patch);
    });
  };

  const updateCase = (index: number, patch: Partial<TestCase>) => {
    apply((next) => {
      const list = Array.isArray(next.test_cases) ? (next.test_cases as TestCase[]) : [];
      if (list[index]) Object.assign(list[index], patch);
    });
  };

  const updateStep = (caseIndex: number, stepIndex: number, patch: { action?: string; expected?: string }) => {
    apply((next) => {
      const list = Array.isArray(next.test_cases) ? (next.test_cases as TestCase[]) : [];
      const step = list[caseIndex]?.steps?.[stepIndex];
      if (step) Object.assign(step, patch);
    });
  };

  const addStep = (caseIndex: number) => {
    apply((next) => {
      const list = Array.isArray(next.test_cases) ? (next.test_cases as TestCase[]) : [];
      const steps = list[caseIndex]?.steps;
      if (!steps) return;
      steps.push({ step: steps.length + 1, action: "", expected: "" });
    });
  };

  const removeStep = (caseIndex: number, stepIndex: number) => {
    apply((next) => {
      const list = Array.isArray(next.test_cases) ? (next.test_cases as TestCase[]) : [];
      const steps = list[caseIndex]?.steps;
      if (!steps) return;
      steps.splice(stepIndex, 1);
      steps.forEach((s, i) => { s.step = i + 1; });
    });
  };

  const updateIssue = (reviewIndex: number, issueIndex: number, description: string) => {
    apply((next) => {
      const list = Array.isArray(next.review_results) ? (next.review_results as Array<Record<string, unknown>>) : [];
      const issues = list[reviewIndex]?.issues;
      if (Array.isArray(issues) && issues[issueIndex] && typeof issues[issueIndex] === "object") {
        Object.assign(issues[issueIndex] as Record<string, unknown>, { description });
      }
    });
  };

  if (cases) {
    return (
      <div className="prod-structured">
        <div className="prod-structured-title">测试用例 · {cases.length} 条</div>
        <table>
          <thead>
            <tr><th>ID</th><th>用例描述</th><th>模块</th><th>级别</th><th>状态</th><th>步骤</th></tr>
          </thead>
          <tbody>
            {cases.map((c, ci) => (
              <tr key={c.id || ci}>
                <td className="nowrap">{c.id}</td>
                <td><TextCell value={c.name} onChange={(v) => updateCase(ci, { name: v })} /></td>
                <td><TextCell value={c.module} onChange={(v) => updateCase(ci, { module: v })} /></td>
                <td>
                  <PrioritySelect
                    value={c.priority}
                    onChange={(v) => updateCase(ci, { priority: v as TestCase["priority"] })}
                  />
                </td>
                <td>
                  <StatusSelect
                    value={c.status}
                    onChange={(v) => updateCase(ci, { status: v as TestCase["status"] })}
                  />
                </td>
                <td>
                  {c.steps.map((s, si) => (
                    <div className="prod-step-edit-row" key={si}>
                      <span className="prod-step-num">{si + 1}</span>
                      <input
                        className="prod-cell-input"
                        value={s.action}
                        onChange={(e) => updateStep(ci, si, { action: e.target.value })}
                        placeholder="操作"
                      />
                      <input
                        className="prod-cell-input"
                        value={s.expected}
                        onChange={(e) => updateStep(ci, si, { expected: e.target.value })}
                        placeholder="预期结果"
                      />
                      <button
                        type="button"
                        className="prod-step-remove"
                        onClick={() => removeStep(ci, si)}
                        title="删除步骤"
                        aria-label={`删除第 ${si + 1} 步`}
                      >
                        <NavIcon name="x" size={12} />
                      </button>
                    </div>
                  ))}
                  <button type="button" className="prod-btn sm" onClick={() => addStep(ci)}><NavIcon name="plus" size={12} /> 步骤</button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    );
  }

  if (points) {
    // 生成测试点：编辑态与视图一致，都在思维导图里直接改（不再退回表格）
    return (
      <div className="prod-structured prod-structured-xmind">
        <div className="prod-structured-title">测试点 · {points.length} 个（可编辑导图）</div>
        <TestPointXmindEditor data={data} onChange={onChange} />
      </div>
    );
  }

  if (requirements) {
    return (
      <div className="prod-structured">
        <div className="prod-structured-title">结构化需求 · {requirements.length} 条</div>
        <table>
          <thead>
            <tr><th>ID</th><th>模块</th><th>功能</th><th>优先级</th><th>描述</th></tr>
          </thead>
          <tbody>
            {requirements.map((r, i) => (
              <tr key={String(r.id ?? i)}>
                <td className="nowrap">{String(r.id ?? "-")}</td>
                <td><TextCell value={r.module} onChange={(v) => updateItem("requirements", i, { module: v })} /></td>
                <td><TextCell value={r.feature} onChange={(v) => updateItem("requirements", i, { feature: v })} /></td>
                <td>
                  <PrioritySelect value={r.priority} onChange={(v) => updateItem("requirements", i, { priority: v })} />
                </td>
                <td><TextCell value={r.description} onChange={(v) => updateItem("requirements", i, { description: v })} /></td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    );
  }

  if (features) {
    return (
      <div className="prod-structured">
        <div className="prod-structured-title">功能点 · {features.length} 个</div>
        <table>
          <thead>
            <tr><th>ID</th><th>模块</th><th>名称</th><th>输入</th><th>输出</th></tr>
          </thead>
          <tbody>
            {features.map((f, i) => (
              <tr key={String(f.id ?? i)}>
                <td className="nowrap">{String(f.id ?? "-")}</td>
                <td><TextCell value={f.module} onChange={(v) => updateItem("features", i, { module: v })} /></td>
                <td><TextCell value={f.name} onChange={(v) => updateItem("features", i, { name: v })} /></td>
                <td><JoinedCell value={f.inputs} onChange={(v) => updateItem("features", i, { inputs: v })} /></td>
                <td><JoinedCell value={f.outputs} onChange={(v) => updateItem("features", i, { outputs: v })} /></td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    );
  }

  if (questions) {
    return (
      <div className="prod-structured">
        <div className="prod-structured-title">澄清问题 · {questions.length} 个</div>
        <table>
          <thead><tr><th>字段</th><th>问题</th><th>优先级</th></tr></thead>
          <tbody>
            {questions.map((q, i) => (
              <tr key={i}>
                <td><TextCell value={q.field} onChange={(v) => updateItem("questions", i, { field: v })} /></td>
                <td><TextCell value={q.question} onChange={(v) => updateItem("questions", i, { question: v })} /></td>
                <td><TextCell value={q.priority} onChange={(v) => updateItem("questions", i, { priority: v })} /></td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    );
  }

  if (reviews) {
    return (
      <div className="prod-structured">
        <div className="prod-structured-title">评审结果 · {reviews.length} 条</div>
        <table>
          <thead><tr><th>用例</th><th>问题数</th><th>问题摘要</th></tr></thead>
          <tbody>
            {reviews.map((r, i) => {
              const issues = Array.isArray(r.issues) ? r.issues : [];
              return (
                <tr key={String(r.case_id ?? i)}>
                  <td className="nowrap">{String(r.case_id ?? "-")}</td>
                  <td>{issues.length}</td>
                  <td>
                    {issues.map((issue, j) => (
                      <input
                        key={j}
                        className="prod-cell-input prod-issue-input"
                        value={String(obj(issue).description ?? "")}
                        onChange={(e) => updateIssue(i, j, e.target.value)}
                      />
                    ))}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    );
  }

  if (knowledge) {
    return (
      <div className="prod-structured">
        <div className="prod-structured-title">检索知识 · {knowledge.length} 条</div>
        <table>
          <thead><tr><th>来源</th><th>相关度</th><th>内容</th></tr></thead>
          <tbody>
            {knowledge.map((k, i) => (
              <tr key={i}>
                <td><TextCell value={k.source} onChange={(v) => updateItem("retrieved_knowledge", i, { source: v })} /></td>
                <td>
                  <NumberCell
                    value={k.relevance}
                    onChange={(v) => updateItem("retrieved_knowledge", i, { relevance: v })}
                  />
                </td>
                <td><TextCell value={k.content} onChange={(v) => updateItem("retrieved_knowledge", i, { content: v })} /></td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    );
  }

  return (
    <div className="prod-structured">
      <div className="prod-structured-title">结构化数据</div>
      <div className="prod-edit-empty">该阶段数据结构暂不支持可视化编辑</div>
    </div>
  );
}

export default function ArtifactPanel({
  stage,
  snapshot,
  width,
  collapsed,
  editing,
  editMode,
  draft,
  draftData,
  onDraftDataChange,
  running = false,
  mode,
  onModeChange,
  onDraftChange,
  onToggleCollapse,
  onToggleEdit,
  onSave,
  onRunStage,
}: ArtifactPanelProps) {
  const docRef = useRef<HTMLDivElement>(null);
  const panelRef = useRef<HTMLElement>(null);
  const [showToc, setShowToc] = useState(false);
  const [activeId, setActiveId] = useState("");
  /** 应用内最大化：面板浮层铺满窗口（不进入浏览器全屏） */
  const [maximized, setMaximized] = useState(false);
  /** 浏览器全屏（Fullscreen API） */
  const [isFullscreen, setIsFullscreen] = useState(false);

  const outline = useMemo(() => (snapshot ? extractOutline(snapshot.content) : []), [snapshot]);

  useEffect(() => {
    setShowToc(false);
    setActiveId(outline[0]?.id ?? "");
    docRef.current?.scrollTo({ top: 0 });
  }, [stage, outline]);

  // 仅文稿阶段（如需求分析）：隐藏「结构化」切换，视图强制回落到文稿，
  // 避免出现「已进入结构化视图但没有入口返回」的悬空状态。
  const dataViewHidden = !stageSupportsDataView(stage);
  const viewMode: PanelMode = dataViewHidden ? "doc" : mode;
  useEffect(() => {
    if (dataViewHidden && mode !== "doc") onModeChange("doc");
  }, [dataViewHidden, mode, onModeChange]);

  // 最大化时按 Esc 还原（浏览器全屏的 Esc 由浏览器自己处理，这里只关浮层）
  useEffect(() => {
    if (!maximized) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setMaximized(false);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [maximized]);

  // 面板被外部收起时退出最大化，避免展开后又莫名铺满
  useEffect(() => {
    if (collapsed && maximized) setMaximized(false);
  }, [collapsed, maximized]);

  // 同步浏览器全屏状态（Esc / F11 退出时按钮图标要跟着变）
  useEffect(() => {
    const onFullscreenChange = () => setIsFullscreen(document.fullscreenElement === panelRef.current);
    document.addEventListener("fullscreenchange", onFullscreenChange);
    return () => document.removeEventListener("fullscreenchange", onFullscreenChange);
  }, []);

  const toggleFullscreen = () => {
    const el = panelRef.current;
    if (!el) return;
    if (document.fullscreenElement) {
      void document.exitFullscreen();
      return;
    }
    // 部分环境（iframe / 权限策略）可能拒绝，静默降级为最大化
    const request = el.requestFullscreen?.bind(el);
    if (!request) {
      setMaximized(true);
      return;
    }
    request().catch(() => setMaximized(true));
  };

  const onScroll = () => {
    const box = docRef.current;
    if (!box) return;
    const headings = Array.from(box.querySelectorAll<HTMLElement>("h1, h2, h3"));
    if (headings.length === 0) return;
    const top = box.getBoundingClientRect().top + 24;
    let next = headings[0].id;
    for (const heading of headings) {
      if (heading.getBoundingClientRect().top <= top) next = heading.id;
      else break;
    }
    setActiveId(next);
  };

  const jumpTo = (id: string) => {
    const box = docRef.current;
    if (!box) return;
    const target = box.querySelector<HTMLElement>(`[id="${CSS.escape(id)}"]`);
    target?.scrollIntoView({ behavior: "smooth", block: "start" });
    setActiveId(id);
    setShowToc(false);
  };

  if (collapsed) {
    return (
      <aside className="prod-panel is-collapsed" aria-label="文稿面板（已收起）">
        <button className="prod-rail-tab" onClick={onToggleCollapse} title="展开文稿面板" aria-label="展开文稿面板">
          <NavIcon name="chevron-left" size={16} />
          <span className="prod-rail-label">文稿</span>
        </button>
      </aside>
    );
  }

  // 不产生文档的阶段（如需求澄清）：面板只给出说明，不渲染文稿/结构化/编辑。
  const noDoc = stage !== null && !stageHasDocument(stage);

  return (
    <aside
      ref={panelRef}
      className={`prod-panel${maximized ? " is-maximized" : ""}`}
      style={maximized ? undefined : { width }}
      aria-label="文稿面板"
    >
      <header className="prod-panel-head">
        <div className="prod-panel-title-wrap">
          {/* 不产生文档的阶段（如需求澄清）不展示标题文案 */}
          <div className="prod-panel-title">{stage && !noDoc ? STAGE_LABELS[stage] : !stage ? "产物" : ""}</div>
        </div>
        <div className="prod-panel-head-actions">
          {snapshot && !editing && viewMode === "doc" && !noDoc && (
            <button
              className={`prod-icon-btn${showToc ? " active" : ""}`}
              onClick={() => setShowToc((v) => !v)}
              title="目录"
              aria-label="切换目录"
            >
              目录
            </button>
          )}
          <button
            className={`prod-icon-btn${maximized ? " active" : ""}`}
            onClick={() => setMaximized((v) => !v)}
            title={maximized ? "还原面板（Esc）" : "最大化面板"}
            aria-label={maximized ? "还原面板" : "最大化面板"}
            aria-pressed={maximized}
          >
            <NavIcon name={maximized ? "minimize" : "maximize"} size={15} />
          </button>
          <button
            className={`prod-icon-btn${isFullscreen ? " active" : ""}`}
            onClick={toggleFullscreen}
            title={isFullscreen ? "退出全屏" : "全屏查看"}
            aria-label={isFullscreen ? "退出全屏" : "全屏查看"}
            aria-pressed={isFullscreen}
          >
            <NavIcon name={isFullscreen ? "fullscreen-exit" : "fullscreen"} size={15} />
          </button>
          {!maximized && !isFullscreen && (
            <button className="prod-icon-btn" onClick={onToggleCollapse} title="收起文稿面板" aria-label="收起文稿面板">
              <NavIcon name="chevron-right" size={16} />
            </button>
          )}
        </div>
      </header>

      {!noDoc && (
        <div className="prod-panel-subhead">
          {editing ? (
            <>
              <span className="prod-edit-hint">
                {editMode === "data"
                  ? stage === "generate-testpoint"
                    ? "双击节点改文本 · Tab / Enter 增节点 · 选中节点改字段，保存后同步文稿"
                    : "在结构化字段中直接编辑，保存后锁定并同步文稿"
                  : "编辑阶段产出，保存后自动锁定"}
              </span>
              <div className="prod-panel-subhead-actions">
                <button className="prod-btn sm" onClick={onToggleEdit}>取消</button>
                <button className="prod-btn sm primary" onClick={onSave}>保存并锁定</button>
              </div>
            </>
          ) : (
            <>
              <div className="prod-tabs" role="tablist" aria-label="产物视图">
                <button
                  className={`prod-tab${viewMode === "doc" ? " active" : ""}`}
                  onClick={() => onModeChange("doc")}
                  role="tab"
                  aria-selected={viewMode === "doc"}
                >
                  文稿
                </button>
                {!dataViewHidden && (
                  <button
                    className={`prod-tab${viewMode === "data" ? " active" : ""}`}
                    onClick={() => onModeChange("data")}
                    role="tab"
                    aria-selected={viewMode === "data"}
                  >
                    结构化
                  </button>
                )}
              </div>
              {snapshot && (
                <button
                  className="prod-icon-btn"
                  onClick={onToggleEdit}
                  title={viewMode === "doc" ? "编辑文稿" : "编辑结构化数据"}
                  aria-label={viewMode === "doc" ? "编辑文稿" : "编辑结构化数据"}
                >
                  编辑
                </button>
              )}
            </>
          )}
        </div>
      )}

      <div className="prod-panel-body">
        {noDoc && stage && (
          <div className="prod-panel-empty">
            <div className="big"><NavIcon name="message" size={26} /></div>
            <div className="hint">请在左侧对话中查看，直接发送消息或点击「补充/修改」进行回答。</div>
          </div>
        )}

        {!noDoc && (!stage || (!snapshot && !running)) && (
          <div className="prod-panel-empty">
            <div className="big"><NavIcon name="file" size={26} /></div>
            <div>{stage ? `${STAGE_LABELS[stage]}尚未生成` : "选择一个阶段查看产出"}</div>
            {stage && onRunStage && (
              <button className="prod-btn primary mt12" onClick={onRunStage}>生成当前阶段</button>
            )}
          </div>
        )}

        {!noDoc && stage && !snapshot && running && (
          <div className="prod-panel-loading">
            <OrbitProgress
              label={stage === "prd-clarify" ? "正在进行需求解析 → 需求澄清" : `正在进行${STAGE_LABELS[stage]}`}
            />
          </div>
        )}

        {!noDoc && snapshot && editing && editMode === "doc" && (
          <textarea
            className="prod-panel-editor"
            value={draft}
            onChange={(e) => onDraftChange(e.target.value)}
            spellCheck={false}
            aria-label="编辑文稿"
            placeholder="编辑当前阶段产出（Markdown）…"
          />
        )}

        {!noDoc && snapshot && editing && editMode === "data" && (
          <div className="prod-data-scroll prod-data-edit">
            <StructuredEditor data={draftData ?? {}} onChange={onDraftDataChange} />
          </div>
        )}

        {!noDoc && snapshot && !editing && viewMode === "doc" && (
          <>
            {showToc && outline.length > 0 && (
              <div className="prod-toc" role="navigation" aria-label="文稿目录">
                <div className="prod-toc-title">目录</div>
                {outline.map((item) => (
                  <button
                    key={`${item.id}-${item.text}`}
                    className={`prod-toc-item level-${item.level}${activeId === item.id ? " active" : ""}`}
                    onClick={() => jumpTo(item.id)}
                  >
                    {item.text}
                  </button>
                ))}
              </div>
            )}
            <div className="prod-doc-scroll" ref={docRef} onScroll={onScroll}>
              <Markdown source={snapshot.content} />
            </div>
          </>
        )}

        {!noDoc && snapshot && !editing && viewMode === "data" && (
          <div className="prod-data-scroll">
            <StructuredView data={snapshot.data} />
          </div>
        )}
      </div>
    </aside>
  );
}
