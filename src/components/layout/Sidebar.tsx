"use client";

import Link from "next/link";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { ART_PANEL_CLOSE_EVENT, ART_PANEL_OPEN_EVENT, consumeCollapseSidebarOnEnter } from "@/lib/ui-signals";
import { startTransition, useCallback, useEffect, useLayoutEffect, useOptimistic, useRef, useState } from "react";
import NavIcon, { type NavIconName } from "./NavIcon";
import OverflowMarquee from "./OverflowMarquee";
import ContextMenu from "./ContextMenu";
import Modal from "@/components/ui/Modal";
import { useToast } from "@/components/ui/Toast";
import ComboboxSelect from "@/components/ui/Combobox";
import { createTaskAction, deleteConversationAction, deleteTaskAction, fetchTasksAction, renameConversationAction, setTaskPinnedAction, updateTaskAction } from "@/actions/tasks";
import { fetchModelsAction, setActiveModelAction, type ClientModel } from "@/actions/models";
import { deleteKnowledgeBaseAction, fetchKnowledgeOptionsAction, renameKnowledgeBaseAction } from "@/actions/knowledge";
import type { ConversationRow, TaskRow } from "@/lib/queries";
import type { Project } from "@/lib/types";
import { fetchAllProjectsAction } from "@/actions/projects";

const NAV: Array<{ href: string; label: string; icon: NavIconName }> = [
  { href: "/", label: "首页", icon: "home" },
  { href: "/production", label: "用例生成", icon: "production" },
  { href: "/test-cases", label: "用例管理", icon: "testcases" },
  { href: "/projects", label: "项目管理", icon: "projects" },
  { href: "/knowledge-base", label: "知识库", icon: "knowledge" },
  { href: "/help", label: "使用说明", icon: "help" },
];

/** 「关于我们」弹窗里的工作流阶段（与 /production 的七个阶段一致）。 */
const ABOUT_STEPS = ["需求解析", "需求澄清", "需求拆解", "知识库检索增强", "测试点提取", "测试用例", "用例评审"];

const DEFAULT_W = 208;
const MIN_W = 150;
const MAX_W = 420;
const COLLAPSED_W = 62;
const LS_WIDTH = "tcs.sidebarWidth";
const LS_COLLAPSED = "tcs.sidebarCollapsed";
const LS_TASKS_OPEN = "tcs.tasksOpen";
const LS_KB_OPEN = "tcs.kbOpen";
/** 用例生成最近一次选中的任务/对话（sessionStorage）：整页刷新落在不带参数的 /production 时恢复。 */
const SS_LAST_PROD = "tcs.lastProductionTarget";

interface KnowledgeNavItem {
  id: string;
  name: string;
  project_name: string | null;
}

// 任务树最多展示的行数（任务行与对话行合计）
const TASK_TREE_MAX_ROWS = 10;

const useIsomorphicLayoutEffect = typeof window !== "undefined" ? useLayoutEffect : useEffect;

// 时间戳按写入时的本地时间解析（nowIso 输出 "YYYY-MM-DD HH:MM:SS"，无时区标记）
function parseLocal(ts: string): number {
  const m = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})/.exec(ts);
  if (!m) return NaN;
  return new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]), Number(m[6])).getTime();
}

/** 对话行的相对时间：与 ZCode 列表一致（刚刚 / N分钟前 / 昨天 / 日期）。 */
function formatRelative(ts: string): string {
  const t = parseLocal(ts);
  if (Number.isNaN(t)) return "";
  const diff = Date.now() - t;
  const MIN = 60_000;
  const HOUR = 60 * MIN;
  const DAY = 24 * HOUR;
  if (diff < MIN) return "刚刚";
  if (diff < HOUR) return `${Math.floor(diff / MIN)}分钟前`;
  if (diff < DAY) return `${Math.floor(diff / HOUR)}小时前`;
  if (diff < 2 * DAY) return "昨天";
  if (diff < 7 * DAY) return `${Math.floor(diff / DAY)}天前`;
  const d = new Date(t);
  return d.getFullYear() === new Date().getFullYear()
    ? `${d.getMonth() + 1}月${d.getDate()}日`
    : `${d.getFullYear()}/${d.getMonth() + 1}/${d.getDate()}`;
}

export default function Sidebar() {
  const pathname = usePathname();
  // 乐观导航：点击瞬间高亮目标 tab，页面内容随后到达（路由完成后自动回退真实 pathname）
  const [optimisticPath, setOptimisticPath] = useOptimistic(pathname);
  const router = useRouter();
  const navTo = useCallback(
    (href: string) => {
      startTransition(() => {
        setOptimisticPath(href);
        router.push(href);
      });
    },
    [router, setOptimisticPath],
  );
  const searchParams = useSearchParams();
  // 记录最近一次业务页路径：设置页的「返回工作区」点击后回到这里（设置页不挂载 Sidebar，不会记录自身）
  const search = searchParams.toString();
  useEffect(() => {
    const path = pathname + (search ? `?${search}` : "");
    if (!path.startsWith("/settings")) sessionStorage.setItem("tcs-last-app-path", path);
  }, [pathname, search]);

  // 记录用例生成最近一次选中的任务/对话：刷新后（Sidebar 整页加载且落在不带参数的 /production）
  // 恢复到该位置。Sidebar 在 SPA 导航中不重挂载，因此该恢复只在整页加载（刷新/直接打开）时触发，
  // 不会干扰点击「用例生成」tab 回到空白欢迎页的正常行为。
  useEffect(() => {
    if (!pathname.startsWith("/production")) return;
    const conv = searchParams.get("conversation");
    const task = searchParams.get("task");
    if (conv || task) sessionStorage.setItem(SS_LAST_PROD, JSON.stringify({ conversation: conv, task }));
  }, [pathname, search]);

  useEffect(() => {
    // eslint-disable-next-line react-hooks/exhaustive-deps
    if (pathname !== "/production" || searchParams.get("task") || searchParams.get("conversation")) return;
    try {
      const saved = JSON.parse(sessionStorage.getItem(SS_LAST_PROD) ?? "null") as {
        conversation?: string | null;
        task?: string | null;
      } | null;
      if (saved?.conversation) router.replace(`/production?conversation=${saved.conversation}`);
      else if (saved?.task) router.replace(`/production?task=${saved.task}`);
    } catch {
      /* 忽略损坏的存储内容 */
    }
    // 仅挂载时执行一次：Sidebar 不随路由重挂载，SPA 点击 tab 不会触发恢复
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const toast = useToast();
  const asideRef = useRef<HTMLElement>(null);
  const navRef = useRef<HTMLElement>(null);
  const hlRef = useRef<HTMLSpanElement>(null);
  const taskTreeRef = useRef<HTMLDivElement>(null);
  const [taskTreeMaxHeight, setTaskTreeMaxHeight] = useState<number | null>(null);

  // 只在两种时机自动收起（见下方 effect）：
  // 1) 从用例生成【初始对话页】发送需求、进入会话视角；其它页面跳到对话页时保持原样。
  // 2) 打开右侧文稿面板查看阶段详情。
  const isConversationPage = pathname === "/production" && Boolean(searchParams.get("conversation"));
  /** 当前收起是「自动触发」的临时状态：不写入偏好，条件解除时还原。 */
  const autoCollapsedRef = useRef(false);
  /** 上一次的路由快照：用于识别「从初始对话页进入会话」这一次跳转。 */
  const prevRouteRef = useRef<{ pathname: string; conversation: boolean } | null>(null);

  const [width, setWidth] = useState(DEFAULT_W);
  const [collapsed, setCollapsed] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [hydrated, setHydrated] = useState(false);

  const [tasks, setTasks] = useState<TaskRow[]>([]);
  // 区分「尚未加载完成」与「确实没有任务」：避免刷新时先闪出「暂无任务」空态
  const [tasksLoaded, setTasksLoaded] = useState(false);
  const [tasksOpen, setTasksOpen] = useState(true);
  const [knowledgeBases, setKnowledgeBases] = useState<KnowledgeNavItem[]>([]);
  const [knowledgeLoaded, setKnowledgeLoaded] = useState(false);
  const [knowledgeOpen, setKnowledgeOpen] = useState(true);
  const [taskDialogOpen, setTaskDialogOpen] = useState(false);
  const [newTaskName, setNewTaskName] = useState("");
  const [newTaskProjectId, setNewTaskProjectId] = useState("");
  const [projects, setProjects] = useState<Project[]>([]);
  const [newTaskModelId, setNewTaskModelId] = useState("");
  const [models, setModels] = useState<ClientModel[]>([]);
  const [busy, setBusy] = useState(false);
  // 底部用户卡「关于我们」大弹窗
  const [aboutOpen, setAboutOpen] = useState(false);

  // 右键菜单 / 重命名 / 删除确认（任务、对话与知识库共用）
  const [menu, setMenu] = useState<
    | { x: number; y: number; task: TaskRow; conv: ConversationRow | null }
    | { x: number; y: number; kb: KnowledgeNavItem }
    | null
  >(null);
  const [renameTarget, setRenameTarget] = useState<{ kind: "task" | "conv"; id: string; name: string; projectId: string | null } | null>(null);
  const [renameValue, setRenameValue] = useState("");
  const [deleteTarget, setDeleteTarget] = useState<{ kind: "task" | "conv"; id: string; name: string } | null>(null);
  // 知识库的重命名 / 移除（侧边栏右键菜单）
  const [kbRenameTarget, setKbRenameTarget] = useState<KnowledgeNavItem | null>(null);
  const [kbRenameValue, setKbRenameValue] = useState("");
  const [kbDeleteTarget, setKbDeleteTarget] = useState<KnowledgeNavItem | null>(null);

  const loadTasks = useCallback(async () => {
    try {
      setTasks(await fetchTasksAction());
    } catch {
      /* 忽略 */
    } finally {
      setTasksLoaded(true);
    }
  }, []);

  const loadKnowledgeBases = useCallback(async () => {
    try {
      const items = await fetchKnowledgeOptionsAction();
      setKnowledgeBases(items.map((item) => ({ id: item.id, name: item.name, project_name: item.project_name })));
    } catch {
      /* 忽略 */
    } finally {
      setKnowledgeLoaded(true);
    }
  }, []);

  // 读取本地偏好：用 layout effect 在首帧绘制前恢复，刷新时宽度/收起态直接就是保存值，
  // 不出现「先按默认值绘制再跳变」；配合水合前的 .no-anim 实现刷新零动画
  useIsomorphicLayoutEffect(() => {
    const savedW = Number(localStorage.getItem(LS_WIDTH));
    if (savedW >= MIN_W && savedW <= MAX_W) setWidth(savedW);
    setCollapsed(localStorage.getItem(LS_COLLAPSED) === "1");
    setTasksOpen(localStorage.getItem(LS_TASKS_OPEN) !== "0");
    setKnowledgeOpen(localStorage.getItem(LS_KB_OPEN) !== "0");
    setHydrated(true);
  }, []);

  useEffect(() => { if (hydrated) localStorage.setItem(LS_WIDTH, String(Math.round(width))); }, [width, hydrated]);
  // 自动收起 / 还原：不写偏好，仅在「临时收起」与「原始偏好」之间切换。
  const autoCollapse = useCallback(() => {
    if (autoCollapsedRef.current) return;
    autoCollapsedRef.current = true;
    setCollapsed(true);
  }, []);
  const restoreCollapse = useCallback(() => {
    if (!autoCollapsedRef.current) return;
    autoCollapsedRef.current = false;
    setCollapsed(localStorage.getItem(LS_COLLAPSED) === "1");
  }, []);

  /** 收起态点击导航图标：展开侧边栏并由用户手动接管布局（清除自动收起标记，后续自动收起/还原恢复生效）。 */
  const expandFromRail = useCallback(() => {
    autoCollapsedRef.current = false;
    setCollapsed(false);
  }, []);

  // 时机 1：仅当「在任务页输入需求描述、点击发送首次进入对话页」时收起一次。
  // 触发与否由发送动作写入的一次性标记决定——手动点击侧边栏的历史会话、从其它页面点进对话、
  // 刷新或直接访问，都不自动收起。
  useEffect(() => {
    if (!hydrated) return;
    const prev = prevRouteRef.current;
    prevRouteRef.current = { pathname, conversation: isConversationPage };
    if (prev === null) return;
    const enteredConversation = !prev.conversation && isConversationPage;
    if (enteredConversation) {
      if (consumeCollapseSidebarOnEnter()) autoCollapse();
    } else if (prev.conversation && !isConversationPage) {
      restoreCollapse();
    }
  }, [pathname, isConversationPage, hydrated, autoCollapse, restoreCollapse]);

  // 时机 2：打开右侧文稿面板（查看阶段详情）时收起；关闭面板后还原。
  useEffect(() => {
    const onOpen = () => autoCollapse();
    const onClose = () => restoreCollapse();
    window.addEventListener(ART_PANEL_OPEN_EVENT, onOpen);
    window.addEventListener(ART_PANEL_CLOSE_EVENT, onClose);
    return () => {
      window.removeEventListener(ART_PANEL_OPEN_EVENT, onOpen);
      window.removeEventListener(ART_PANEL_CLOSE_EVENT, onClose);
    };
  }, [autoCollapse, restoreCollapse]);

  useEffect(() => {
    if (!hydrated) return;
    // 自动收起只是临时布局，不覆盖用户偏好；用户手动切换时才落盘。
    if (autoCollapsedRef.current) return;
    localStorage.setItem(LS_COLLAPSED, collapsed ? "1" : "0");
  }, [collapsed, hydrated]);
  useEffect(() => { if (hydrated) localStorage.setItem(LS_TASKS_OPEN, tasksOpen ? "1" : "0"); }, [tasksOpen, hydrated]);
  useEffect(() => { if (hydrated) localStorage.setItem(LS_KB_OPEN, knowledgeOpen ? "1" : "0"); }, [knowledgeOpen, hydrated]);

  // 加载任务，并在页面切换 / 显式通知时刷新
  useEffect(() => { void loadTasks(); }, [loadTasks, pathname]);
  useEffect(() => {
    const handler = () => void loadTasks();
    window.addEventListener("tcs:tasks-changed", handler);
    return () => window.removeEventListener("tcs:tasks-changed", handler);
  }, [loadTasks]);

  // 加载知识库目录，并在新建/编辑/删除后刷新
  useEffect(() => { void loadKnowledgeBases(); }, [loadKnowledgeBases, pathname]);
  useEffect(() => {
    const handler = () => void loadKnowledgeBases();
    window.addEventListener("tcs:kb-changed", handler);
    return () => window.removeEventListener("tcs:kb-changed", handler);
  }, [loadKnowledgeBases]);

  // 任务/对话合计超过 10 行时，按前 10 行的实际高度限制任务树高度，超出部分内部滚动。
  useIsomorphicLayoutEffect(() => {
    const el = taskTreeRef.current;
    if (!el || collapsed || !tasksOpen) {
      setTaskTreeMaxHeight(null);
      return;
    }
    const rows = el.querySelectorAll<HTMLElement>(".nav-task, .nav-conv");
    if (rows.length <= TASK_TREE_MAX_ROWS) {
      setTaskTreeMaxHeight(null);
      return;
    }
    const first = rows[0].getBoundingClientRect();
    const lastVisible = rows[TASK_TREE_MAX_ROWS - 1].getBoundingClientRect();
    setTaskTreeMaxHeight(Math.ceil(lastVisible.bottom - first.top + 2));
  }, [tasks, tasksOpen, collapsed, width]);

  // Lucian #040 滑移高亮：实测当前激活的主 tab 行（含分组标题行），把位置写入 .nav-hl 的 CSS 变量。
  // 首次落位加 no-anim 关过渡（避免初始从顶部滑入），下一帧恢复；拖拽调宽时 .dragging 统一关过渡。
  const hlPlacedRef = useRef(false);
  const placeHighlight = useCallback(() => {
    const hl = hlRef.current;
    const nav = navRef.current;
    if (!hl || !nav) return;
    const tops = nav.querySelectorAll<HTMLElement>(":scope > .nav-item, :scope > .nav-group > .nav-item");
    let target: HTMLElement | null = null;
    tops.forEach((el) => {
      if (!target && el.classList.contains("active")) target = el;
    });
    if (!target) {
      hl.style.opacity = "0";
      return;
    }
    hl.style.opacity = "1";
    const setVars = () => {
      const el = target as HTMLElement;
      // 水平位置/宽度由 CSS 承担（left:10px + width:calc(100% - 20px)，随侧栏宽度过渡实时变化），
      // 这里只实测垂直位置与行高（任务树展开/收起会改变主 tab 行的位置）
      hl.style.setProperty("--y", `${el.offsetTop}px`);
      hl.style.setProperty("--h", `${el.offsetHeight}px`);
    };
    if (!hlPlacedRef.current) {
      hlPlacedRef.current = true;
      hl.classList.add("no-anim");
      setVars();
      requestAnimationFrame(() => hl.classList.remove("no-anim"));
      return;
    }
    setVars();
  }, []);
  useIsomorphicLayoutEffect(() => {
    placeHighlight();
    // 宽度过渡（.6s 弹簧）期间测到的行宽是中间值：过渡结束后复测一次落位
    const t = setTimeout(placeHighlight, 650);
    return () => clearTimeout(t);
  }, [placeHighlight, optimisticPath, collapsed, width, hydrated, tasksOpen, knowledgeOpen, tasks, knowledgeBases]);

  // Lucian #040：方向键在主 tab 之间移动焦点（补充 Tab 顺序，不改变既有键盘行为）
  const onNavKeyDown = (e: React.KeyboardEvent<HTMLElement>) => {
    if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
    const mains = Array.from(navRef.current?.querySelectorAll<HTMLElement>("[data-nav-main]") ?? []);
    if (mains.length === 0) return;
    const idx = mains.indexOf(document.activeElement as HTMLElement);
    if (idx === -1) return;
    e.preventDefault();
    const delta = e.key === "ArrowDown" ? 1 : mains.length - 1;
    mains[(idx + delta) % mains.length].focus();
  };

  const startDrag = (e: React.MouseEvent) => {
    e.preventDefault();
    setDragging(true);
    const left = asideRef.current?.getBoundingClientRect().left ?? 0;
    const onMove = (ev: MouseEvent) => setWidth(Math.min(MAX_W, Math.max(MIN_W, ev.clientX - left)));
    const onUp = () => {
      setDragging(false);
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
      document.body.classList.remove("resizing");
    };
    document.body.classList.add("resizing");
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
  };

  const isActive = (href: string) => (href === "/" ? optimisticPath === "/" : optimisticPath.startsWith(href));
  const currentConversationId = searchParams.get("conversation");
  const currentTaskId = searchParams.get("task");

  const openNewTaskDialog = () => {
    setNewTaskName("");
    setNewTaskProjectId("");
    setNewTaskModelId("");
    setTaskDialogOpen(true);
    fetchAllProjectsAction().then(setProjects).catch(() => setProjects([]));
    // 默认选中当前激活模型，输入框直接显示如「gpt-4o-mini（当前）」
    fetchModelsAction()
      .then((list) => {
        setModels(list);
        setNewTaskModelId((prev) => prev || list.find((m) => m.active)?.id || "");
      })
      .catch(() => setModels([]));
  };

  const confirmNewTask = async () => {
    if (!newTaskName.trim()) return toast("请输入任务名称", "error");
    setBusy(true);
    try {
      const taskId = await createTaskAction(newTaskProjectId || null, newTaskName.trim());
      // 选填模型：确认后切换全局激活模型（与欢迎页的模型切换同一机制）
      if (newTaskModelId) {
        const target = models.find((m) => m.id === newTaskModelId);
        if (target && !target.active) await setActiveModelAction(target.id);
      }
      setTaskDialogOpen(false);
      await loadTasks();
      window.dispatchEvent(new Event("tcs:tasks-changed"));
      // 直接进入该任务的欢迎页；关联项目可在欢迎页「任务配置」中补填
      router.push(`/production?task=${taskId}`);
    } catch (err) {
      toast((err as Error).message || "创建任务失败", "error");
    } finally {
      setBusy(false);
    }
  };

  const addConversation = (taskId: string) => {
    // 与点击任务名一致：先进入初始对话页，输入信息发送后才真正创建对话并进入对话页
    router.push(`/production?task=${taskId}`);
  };

  const removeTask = async (id: string) => {
    await deleteTaskAction(id);
    await loadTasks();
    window.dispatchEvent(new Event("tcs:tasks-changed"));
  };

  const toggleTaskPinned = async (task: TaskRow) => {
    try {
      await setTaskPinnedAction(task.id, !task.pinned);
      await loadTasks();
      window.dispatchEvent(new Event("tcs:tasks-changed"));
      toast(task.pinned ? "已取消置顶" : "已置顶到列表顶部", "success");
    } catch (err) {
      toast((err as Error).message || "操作失败", "error");
    }
  };

  const openRename = (target: { kind: "task" | "conv"; id: string; name: string; projectId: string | null }) => {
    setRenameTarget(target);
    setRenameValue(target.name);
  };

  const confirmRename = async () => {
    const target = renameTarget;
    if (!target) return;
    const name = renameValue.trim();
    if (!name) return toast(target.kind === "task" ? "请输入任务名称" : "请输入对话名称", "error");
    setBusy(true);
    try {
      if (target.kind === "task") await updateTaskAction(target.id, name, target.projectId);
      else await renameConversationAction(target.id, name);
      setRenameTarget(null);
      await loadTasks();
      window.dispatchEvent(new Event("tcs:tasks-changed"));
      toast(target.kind === "task" ? "任务已重命名" : "对话已重命名", "success");
    } catch (err) {
      toast((err as Error).message || "重命名失败", "error");
    } finally {
      setBusy(false);
    }
  };

  const confirmDelete = async () => {
    const target = deleteTarget;
    if (!target) return;
    setDeleteTarget(null);
    if (target.kind === "task") await removeTask(target.id);
    else await removeConversation(target.id);
  };

  const removeConversation = async (id: string) => {
    const ownerTask = tasks.find((t) => t.conversations.some((c) => c.id === id));
    await deleteConversationAction(id);
    await loadTasks();
    window.dispatchEvent(new Event("tcs:tasks-changed"));
    if (currentConversationId === id) {
      router.push(ownerTask ? `/production?task=${ownerTask.id}` : "/production");
    }
  };

  const viewingKnowledgeBase = (id: string) =>
    pathname === `/knowledge-base/${id}` ||
    (pathname === "/knowledge-base/chat" && searchParams.get("kb") === id);

  const confirmKbRename = async () => {
    const target = kbRenameTarget;
    if (!target) return;
    const name = kbRenameValue.trim();
    if (!name) return toast("请输入知识库名称", "error");
    setBusy(true);
    try {
      await renameKnowledgeBaseAction(target.id, name);
      setKbRenameTarget(null);
      await loadKnowledgeBases();
      window.dispatchEvent(new Event("tcs:kb-changed"));
      if (viewingKnowledgeBase(target.id)) router.refresh();
      toast("知识库已重命名", "success");
    } catch (err) {
      toast((err as Error).message || "重命名失败", "error");
    } finally {
      setBusy(false);
    }
  };

  const confirmKbDelete = async () => {
    const target = kbDeleteTarget;
    if (!target) return;
    setBusy(true);
    try {
      await deleteKnowledgeBaseAction(target.id);
      setKbDeleteTarget(null);
      await loadKnowledgeBases();
      window.dispatchEvent(new Event("tcs:kb-changed"));
      if (viewingKnowledgeBase(target.id)) router.push("/knowledge-base");
      toast("知识库已移除", "success");
    } catch (err) {
      toast((err as Error).message || "移除失败", "error");
    } finally {
      setBusy(false);
    }
  };

  return (
    <aside
      ref={asideRef}
      // no-anim：本地偏好（宽度/收起态）水合完成前关闭全部过渡/动画——刷新时保存的宽度、
      // 收起态直接落位，不做弹簧展开（样式见 globals.css 的「刷新静默」规则）
      className={`sidebar${hydrated ? "" : " no-anim"}${collapsed ? " collapsed" : ""}${dragging ? " dragging" : ""}`}
      style={{ width: collapsed ? COLLAPSED_W : width }}
    >
      <div className="sidebar-brand">
        {/* 字标 logo：Pi 用主色、TestTools 用深色；侧栏收起时只保留 Pi（样式见 globals.css） */}
        <span className="brand-wordmark" role="img" aria-label="Pi Test Tools">
          <span className="brand-pi">Pi</span>
          <span className="brand-rest">TestTools</span>
        </span>
      </div>

      {/* Lucian #040：展开/收起按钮挂在轨道右缘（半嵌出卡外），单 chevron 靠旋转换向；
          hover 轨道 / 键盘聚焦 / 展开态常显（显隐规则见 globals.css） */}
      <button
        className="sidebar-toggle"
        onClick={() => {
          // 用户手动切换即接管布局：清除「自动收起」标记，之后的自动收起/还原重新生效。
          autoCollapsedRef.current = false;
          setCollapsed((c) => !c);
        }}
        title={collapsed ? "展开侧边栏" : "收起侧边栏"}
        aria-label={collapsed ? "展开侧边栏" : "收起侧边栏"}
        aria-expanded={!collapsed}
      >
        <NavIcon name="chevron-left" size={16} />
      </button>

      <nav className="sidebar-nav" ref={navRef} onKeyDown={onNavKeyDown}>
        {/* #040 滑移高亮层：位置由 placeHighlight 实测写入，随本层一起滚动 */}
        <span className="nav-hl" ref={hlRef} aria-hidden="true" />
        {NAV.map((item, i) => {
          const active = isActive(item.href);
          if (item.href === "/knowledge-base") {
            return (
              <div key={item.href} className={`nav-group${active ? " active" : ""}`}>
                <div className={`nav-item${active ? " active" : ""}`} style={{ "--i": i } as React.CSSProperties}>
                  <Link
                    href="/knowledge-base"
                    className="nav-label-link"
                    data-nav-main
                    aria-current={active ? "page" : undefined}
                    title={collapsed ? item.label : "进入知识库"}
                  onClick={(event) => {
                    // 收起态点击知识库图标：该分组带子列表，直接展开侧边栏（手动接管，写偏好）
                    if (collapsed) {
                      autoCollapsedRef.current = false;
                      setCollapsed(false);
                    }
                    // 点击即导航并展开子列表：与其他 tab 一致的即时反馈（原两段式首次点击只收列表、页面不动，感知为切换延迟）
                    event.preventDefault();
                    setKnowledgeOpen(true);
                    navTo("/knowledge-base");
                  }}
                  >
                    <span className="nav-ico"><NavIcon name={item.icon} /></span>
                    {!collapsed && <span className="nav-label">{item.label}</span>}
                  </Link>
                  {!collapsed && (
                    <span className="nav-actions">
                      <button
                        type="button"
                        className="nav-mini"
                        title="新建知识库"
                        aria-label="新建知识库"
                        onClick={() => {
                          setKnowledgeOpen(true);
                          // 到知识库首页的初始对话页；创建知识库走 ?init=1（另行入口）
                          router.push("/knowledge-base");
                        }}
                      >
                        <NavIcon name="bubble-plus" size={16} />
                      </button>
                    </span>
                  )}
                </div>

                {!collapsed && knowledgeOpen && (
                  <div className="nav-children nav-kb-tree">
                    {knowledgeLoaded && knowledgeBases.length === 0 && (
                      <div className="nav-empty">暂无知识库，点击上方按钮新建</div>
                    )}
                    {knowledgeBases.map((kb) => {
                      const childActive = optimisticPath === `/knowledge-base/${kb.id}`;
                      return (
                        <div
                          key={kb.id}
                          className={`nav-item nav-kb${childActive ? " active" : ""}`}
                          onContextMenu={(e) => {
                            e.preventDefault();
                            setMenu({ x: e.clientX, y: e.clientY, kb });
                          }}
                        >
                          <Link
                            href={`/knowledge-base/${encodeURIComponent(kb.id)}`}
                            className="nav-label-link"
                            title={kb.project_name ? `${kb.name} · ${kb.project_name}` : kb.name}
                            onClick={(e) => { e.preventDefault(); navTo(`/knowledge-base/${encodeURIComponent(kb.id)}`); }}
                          >
                            <OverflowMarquee>{kb.name}</OverflowMarquee>
                          </Link>
                          <span className="nav-actions">
                            <span className="nav-tag">知识库</span>
                          </span>
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            );
          }

          if (item.href !== "/production") {
            return (
              <div key={item.href} className={`nav-item${active ? " active" : ""}`} style={{ "--i": i } as React.CSSProperties}>
                <Link
                  href={item.href}
                  className="nav-label-link"
                  data-nav-main
                  aria-current={active ? "page" : undefined}
                  title={collapsed ? item.label : undefined}
                  onClick={(e) => { e.preventDefault(); navTo(item.href); }}
                >
                  <span className="nav-ico"><NavIcon name={item.icon} /></span>
                  {!collapsed && <span className="nav-label">{item.label}</span>}
                </Link>
                {/* Reference diagram: arrow to the right of the selected item (simple items only; group headers already have a + button on the right) */}
                {active && !collapsed && (
                  <span className="nav-arrow" aria-hidden="true"><NavIcon name="chevron-right" size={14} /></span>
                )}
              </div>
            );
          }

          // 用例生成：分组标题，点击标题本身切换任务列表展开/收起；通过任务 / 对话或新建任务进入生产页
          return (
            <div key={item.href} className={`nav-group${active ? " active" : ""}`}>
              <div className={`nav-item${active ? " active" : ""}`} style={{ "--i": i } as React.CSSProperties}>
                <button
                  type="button"
                  className="nav-label-link"
                  data-nav-main
                  aria-current={active ? "page" : undefined}
                  title={collapsed ? item.label : tasksOpen ? "收起任务" : "展开任务"}
                  aria-expanded={tasksOpen}
                  onClick={() => {
                    // 收起态点击「用例生成」图标：图标只是展开入口，先展开侧边栏；
                    // 若当前已经在这个分组里（例如正在看某个对话），只展开、不改变路由，
                    // 避免把正在看的会话切回初始页。切回初始页的动作留给展开态下的再次点击。
                    if (collapsed) {
                      expandFromRail();
                      if (pathname.startsWith("/production")) {
                        setTasksOpen(true);
                        return;
                      }
                    }
                    // 点击「用例生成」总是回到初始对话页（不关联任务/对话）；
                    // 仅在已经处于初始页时保留原有的任务列表展开/收起行为。
                    if (pathname === "/production" && !currentTaskId && !searchParams.get("conversation")) {
                      // 已在初始页：清掉页面内本地选择的任务，回到「不关联信息」的初始态，并保留列表折叠切换
                      window.dispatchEvent(new Event("tcs:production-reset"));
                      setTasksOpen((v) => !v);
                      return;
                    }
                    setTasksOpen(true);
                    // 清掉「刷新恢复上次选中」的记忆，避免刷新后又跳回旧任务/对话
                    try { sessionStorage.removeItem(SS_LAST_PROD); } catch { /* 忽略存储异常 */ }
                    navTo("/production");
                  }}
                >
                  <span className="nav-ico"><NavIcon name={item.icon} /></span>
                  {!collapsed && <span className="nav-label">{item.label}</span>}
                </button>
                {/* #040 徽标：仅收起态显示任务数（展开态任务树本身可见，不重复占位） */}
                {collapsed && tasks.length > 0 && (
                  <em className="nav-badge" aria-label={`共 ${tasks.length} 个任务`}>
                    {tasks.length > 99 ? "99+" : tasks.length}
                  </em>
                )}
                {!collapsed && (
                  <span className="nav-actions">
                    <button className="nav-mini nav-new-task" title="新建任务" aria-label="新建任务" disabled={busy} onClick={() => openNewTaskDialog()}>
                      <NavIcon name="bubble-plus" size={16} />
                    </button>
                  </span>
                )}
              </div>

              {!collapsed && tasksOpen && (
                <div
                  className="nav-children nav-task-tree"
                  ref={taskTreeRef}
                  style={taskTreeMaxHeight ? { maxHeight: taskTreeMaxHeight } : undefined}
                >
                  {tasksLoaded && tasks.length === 0 && <div className="nav-empty">暂无任务，点击上方按钮新建</div>}
                  {tasks.map((task) => {
                    return (
                      <div key={task.id}>
                        <div
                          className={`nav-item nav-task${currentTaskId === task.id ? " active" : ""}`}
                          onContextMenu={(e) => {
                            e.preventDefault();
                            setMenu({ x: e.clientX, y: e.clientY, task, conv: null });
                          }}
                        >
                          {task.pinned ? (
                            <span className="nav-task-pin" title="已置顶" aria-label="已置顶">
                              <NavIcon name="pin" size={12} />
                            </span>
                          ) : null}
                          <Link href={`/production?task=${task.id}`} className="nav-label-link" onClick={(e) => { e.preventDefault(); navTo(`/production?task=${task.id}`); }}>
                            <OverflowMarquee>{task.name}</OverflowMarquee>
                          </Link>
                          {/* 行内删除入口已隐藏：删除/重命名/置顶统一走右键菜单 */}
                          <span className="nav-actions">
                            <span className="nav-tag">任务</span>
                            <button className="nav-mini" title="新增对话" aria-label="新增对话" onClick={() => void addConversation(task.id)}>
                              <NavIcon name="bubble-plus" size={14} />
                            </button>
                          </span>
                        </div>
                        {task.conversations.length > 0 && (
                          <div className="nav-children">
                            {task.conversations.map((conv) => (
                              <div
                                key={conv.id}
                                className={`nav-item nav-conv${currentConversationId === conv.id ? " active" : ""}${conv.status === "terminated" ? " is-terminated" : ""}`}
                                onContextMenu={(e) => {
                                  e.preventDefault();
                                  setMenu({ x: e.clientX, y: e.clientY, task, conv });
                                }}
                              >
                                <Link href={`/production?conversation=${conv.id}`} className="nav-label-link" onClick={(e) => { e.preventDefault(); navTo(`/production?conversation=${conv.id}`); }}>
                                  <OverflowMarquee>{conv.title}</OverflowMarquee>
                                  <span className="nav-time">{formatRelative(conv.updated_at)}</span>
                                </Link>
                                {/* 行内删除入口已隐藏：删除/重命名统一走右键菜单 */}
                                <span className="nav-actions">
                                  <span className={`nav-tag nav-tag-conv${conv.status === "terminated" ? " nav-tag-terminated" : ""}`}>
                                    {conv.status === "terminated" ? "已终止" : "对话"}
                                  </span>
                                </span>
                              </div>
                            ))}
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          );
        })}
      </nav>

      <div className="sidebar-foot">
        {/* 参考图底部用户卡观感：吉祥物 logo + 产品名 + 工作区副文案（不引入用户体系）；
            系统设置收进卡片右侧，仅保留图标。 */}
        <div className="sidebar-user-card">
          <img src="/logo.webp" alt="" className="sidebar-user-avatar" />
          {!collapsed && (
            <div className="sidebar-user-meta">
              <b>Pi Test Tools</b>
              <button type="button" className="sidebar-user-about" onClick={() => setAboutOpen(true)}>
                关于我们
              </button>
            </div>
          )}
          <Link
            href="/settings"
            className={`sidebar-settings${isActive("/settings") ? " active" : ""}`}
            title="系统设置"
            aria-label="系统设置"
            onClick={(e) => { e.preventDefault(); navTo("/settings"); }}
          >
            <NavIcon name="settings" size={20} />
          </Link>
        </div>
      </div>

      {!collapsed && (
        <div
          className={`sidebar-resizer${dragging ? " active" : ""}`}
          onMouseDown={startDrag}
          role="separator"
          aria-orientation="vertical"
          aria-label="拖拽调整侧边栏宽度"
          title="拖拽调整宽度"
        />
      )}

      {menu && (
        <ContextMenu
          x={menu.x}
          y={menu.y}
          onClose={() => setMenu(null)}
          items={
            "kb" in menu
              ? [
                  {
                    label: "重命名",
                    onClick: () => {
                      setKbRenameTarget(menu.kb);
                      setKbRenameValue(menu.kb.name);
                    },
                  },
                  {
                    label: "移除",
                    danger: true,
                    separator: true,
                    onClick: () => setKbDeleteTarget(menu.kb),
                  },
                ]
              : menu.conv
              ? [
                  {
                    label: "重命名",
                    onClick: () => openRename({ kind: "conv", id: menu.conv!.id, name: menu.conv!.title, projectId: null }),
                  },
                  {
                    label: "删除",
                    danger: true,
                    separator: true,
                    onClick: () => setDeleteTarget({ kind: "conv", id: menu.conv!.id, name: menu.conv!.title }),
                  },
                ]
              : [
                  {
                    label: "重命名",
                    onClick: () =>
                      openRename({ kind: "task", id: menu.task.id, name: menu.task.name, projectId: menu.task.project_id }),
                  },
                  {
                    label: menu.task.pinned ? "取消置顶" : "置顶",
                    onClick: () => void toggleTaskPinned(menu.task),
                  },
                  {
                    label: "删除",
                    danger: true,
                    separator: true,
                    onClick: () => setDeleteTarget({ kind: "task", id: menu.task.id, name: menu.task.name }),
                  },
                ]
          }
        />
      )}

      <Modal
        open={Boolean(renameTarget)}
        title={renameTarget?.kind === "conv" ? "重命名对话" : "重命名任务"}
        onClose={() => setRenameTarget(null)}
        width={420}
        footer={
          <>
            <button className="btn" onClick={() => setRenameTarget(null)}>取消</button>
            <button className="btn primary" disabled={busy} onClick={() => void confirmRename()}>{busy ? "保存中…" : "确认"}</button>
          </>
        }
      >
        <div className="field">
          <label className="req">任务名称</label>
          <input
            className="input"
            autoFocus
            value={renameValue}
            onChange={(e) => setRenameValue(e.target.value)}
            onKeyDown={(e) => { if (e.key === "Enter") void confirmRename(); }}
            placeholder={renameTarget?.kind === "conv" ? "请输入对话名称" : "请输入任务名称"}
          />
        </div>
      </Modal>

      <Modal
        open={Boolean(deleteTarget)}
        title={deleteTarget?.kind === "conv" ? "删除对话" : "删除任务"}
        onClose={() => setDeleteTarget(null)}
        width={420}
        footer={
          <>
            <button className="btn" onClick={() => setDeleteTarget(null)}>取消</button>
            <button className="btn danger" onClick={() => void confirmDelete()}>
              删除
            </button>
          </>
        }
      >
        <div className="popconfirm-msg">
          {deleteTarget?.kind === "conv"
            ? `删除后对话「${deleteTarget?.name}」的消息与产出将不可恢复，确认删除吗？`
            : `将同时删除任务「${deleteTarget?.name}」下的所有对话，确认删除吗？`}
        </div>
      </Modal>

      <Modal
        open={Boolean(kbRenameTarget)}
        title="重命名知识库"
        onClose={() => setKbRenameTarget(null)}
        width={420}
        footer={
          <>
            <button className="btn" onClick={() => setKbRenameTarget(null)}>取消</button>
            <button className="btn primary" disabled={busy} onClick={() => void confirmKbRename()}>{busy ? "保存中…" : "确认"}</button>
          </>
        }
      >
        <div className="field">
          <label className="req">知识库名称</label>
          <input
            className="input"
            autoFocus
            value={kbRenameValue}
            onChange={(e) => setKbRenameValue(e.target.value)}
            onKeyDown={(e) => { if (e.key === "Enter") void confirmKbRename(); }}
            placeholder="请输入知识库名称"
          />
        </div>
      </Modal>

      <Modal
        open={Boolean(kbDeleteTarget)}
        title="移除知识库"
        onClose={() => setKbDeleteTarget(null)}
        width={420}
        footer={
          <>
            <button className="btn" onClick={() => setKbDeleteTarget(null)}>取消</button>
            <button className="btn danger" disabled={busy} onClick={() => void confirmKbDelete()}>{busy ? "移除中…" : "移除"}</button>
          </>
        }
      >
        <div className="popconfirm-msg">
          移除后，知识库「{kbDeleteTarget?.name}」的分块、Wiki 页面、图片描述与知识图谱数据将被删除，且不可恢复。绑定的本地目录与源文件不受影响，确认移除吗？
        </div>
      </Modal>

      <Modal
        open={taskDialogOpen}
        title="新建任务"
        onClose={() => setTaskDialogOpen(false)}
        width={420}
        footer={
          <>
            <button className="btn" onClick={() => setTaskDialogOpen(false)}>取消</button>
            <button className="btn primary" disabled={busy} onClick={() => void confirmNewTask()}>{busy ? "创建中…" : "确认"}</button>
          </>
        }
      >
        <div className="field">
          <label className="req">任务名称</label>
          <input
            className="input"
            autoFocus
            value={newTaskName}
            onChange={(e) => setNewTaskName(e.target.value)}
            onKeyDown={(e) => { if (e.key === "Enter") void confirmNewTask(); }}
            placeholder="请输入任务名称"
          />
        </div>
        <div className="field">
          <label>关联项目</label>
          <ComboboxSelect
            value={newTaskProjectId}
            onChange={setNewTaskProjectId}
            options={projects.map((p) => ({ value: p.id, label: p.name }))}
            placeholder="下拉选择要关联的项目"
            ariaLabel="关联项目"
          />
          <div className="hint">非必填；关联项目后，产出的用例才能落库到「用例管理」。</div>
        </div>
        <div className="field">
          <label>模型选择</label>
          <ComboboxSelect
            value={newTaskModelId}
            onChange={setNewTaskModelId}
            options={models.map((m) => ({ value: m.id, label: m.active ? `${m.name}（当前）` : m.name }))}
            placeholder="使用当前模型"
            ariaLabel="模型选择"
          />
          <div className="hint">默认使用当前激活模型；更换后将在创建时切换激活模型。</div>
        </div>
      </Modal>

      <Modal
        open={aboutOpen}
        title="关于我们"
        onClose={() => setAboutOpen(false)}
        width={720}
        className="about-modal"
        footer={
          <>
            <Link className="btn" href="/help" onClick={() => setAboutOpen(false)}>查看使用说明</Link>
            <button className="btn primary" onClick={() => setAboutOpen(false)}>关闭</button>
          </>
        }
      >
        <div className="about-hero">
          <img src="/logo.webp" alt="" className="about-hero-logo" />
          <div className="about-hero-text">
            <div className="about-hero-title">Pi Test Tools</div>
            <div className="about-hero-sub">测试用例智能生产平台 · v0.1 本地工作区</div>
          </div>
        </div>

        <p className="about-lead">
          面向测试工程师的用例智能生产平台，基于 Pi Coding Agent SDK 二次开发。把「需求分析 → 测试用例」的过程标准化、自动化：
          解析、澄清、拆解、知识库增强、测试点提取、用例生成与评审串成一条可干预、可追溯的流水线，单份需求的用例编写从数天缩短到数十分钟。
        </p>

        <div className="about-grid">
          <div className="about-card">
            <b>对话式工作流</b>
            <span>七个阶段串行推进，每个阶段的产出都可编辑、锁定、重跑，也可随时插入人工补充说明。</span>
          </div>
          <div className="about-card">
            <b>知识库增强</b>
            <span>目录同步 + 向量、关键词、Wiki 链接与图谱混合检索，把历史用例与真实操作路径带回用例。</span>
          </div>
          <div className="about-card">
            <b>用例资产</b>
            <span>筛选、编辑、重新生产与字段级导出（Excel / CSV），已确认用例自动回流知识库。</span>
          </div>
          <div className="about-card">
            <b>文档解析</b>
            <span>MarkItDown / MinerU / 内置解析三级通道，保留标题、表格与图片，失败自动回退。</span>
          </div>
        </div>

        <div className="about-flow">
          <div className="about-flow-label">工作流</div>
          <div className="about-flow-steps">
            {ABOUT_STEPS.map((step, i) => (
              <span key={step} className="about-flow-item">
                <span className="about-step">{step}</span>
                {i < ABOUT_STEPS.length - 1 && <span className="about-arrow" aria-hidden="true"><NavIcon name="arrow-right" size={12} /></span>}
              </span>
            ))}
          </div>
        </div>

        <div className="about-tags">
          {["Next.js", "React", "TypeScript", "SQLite", "Pi Coding Agent SDK"].map((t) => (
            <span key={t} className="about-tag">{t}</span>
          ))}
        </div>

        <p className="about-note">
          数据全部保存在本机 data/ 目录；模型经 OpenAI 兼容接口调用，未配置模型时使用内置本地规则引擎。使用说明见「使用说明」页。
        </p>
      </Modal>
    </aside>
  );
}
