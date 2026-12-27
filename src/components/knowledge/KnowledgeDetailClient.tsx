"use client";

import { useCallback, useState } from "react";
import { useRouter } from "next/navigation";
import NavIcon from "@/components/layout/NavIcon";
import Modal from "@/components/ui/Modal";
import Switch from "@/components/ui/Switch";
import Checkbox from "@/components/ui/Checkbox";
import { useToast } from "@/components/ui/Toast";
import { setKnowledgeBaseGlobalAction, syncKnowledgeBaseFromPathAction } from "@/actions/knowledge";
import KnowledgeGraphPanel from "./KnowledgeGraphPanel";
import KnowledgeImagePanel from "./KnowledgeImagePanel";
import KnowledgeHome from "./KnowledgeHome";
import type {
  KnowledgeBase,
  KnowledgeBaseDetailStats,
} from "@/lib/types";

type Tab = "overview" | "wiki" | "images" | "graph";

const TABS: Array<{ id: Tab; label: string }> = [
  { id: "overview", label: "概览" },
  { id: "wiki", label: "Wiki" },
  { id: "images", label: "图片与描述" },
  { id: "graph", label: "知识图谱" },
];

/** 单个知识库详情页：概览、Wiki 工作台、图片与描述、知识图谱。 */
export default function KnowledgeDetailClient({
  kb,
  stats,
  descPlaceholder,
  initialPage,
  initialAnchor,
}: {
  kb: KnowledgeBase;
  stats: KnowledgeBaseDetailStats;
  /** 概览描述的默认文案（系统设置可配置）；知识库自身已填写描述时优先。 */
  descPlaceholder?: string;
  /** 深链（`?page=`）：直接进 Wiki 标签并打开该页面；目标可为路径 / 文件名 / 标题 / 别名。 */
  initialPage?: string;
  /** 深链锚点（`?anchor=`）：打开页面后滚动到该小节标题。 */
  initialAnchor?: string;
}) {
  // 深链进入时直接落在 Wiki 标签（对话页的来源引用链接）；否则默认概览
  const [activeTab, setActiveTab] = useState<Tab>(initialPage ? "wiki" : "overview");
  // 页面跳转：图谱标签点击 / 对话页引用链接 → 目标页面路径 + 递增 nonce（同一路径重复点击也能触发）
  const [wikiJump, setWikiJump] = useState<{ path: string; nonce: number; anchor?: string } | null>(
    initialPage ? { path: initialPage, nonce: 1, anchor: initialAnchor } : null,
  );
  const openWikiFromGraph = useCallback((path: string, anchor?: string) => {
    setWikiJump((prev) => ({ path, nonce: (prev?.nonce ?? 0) + 1, anchor }));
    setActiveTab("wiki");
  }, []);
  // 数据库信息同步：展示绑定路径并从该目录重新导入。
  const [syncOpen, setSyncOpen] = useState(false);
  const [syncing, setSyncing] = useState(false);
  // 同步模式二选一：轻量同步（默认）按内容哈希跳过未变化文件；强制重建忽略哈希全量重跑并清空图谱缓存
  const [syncForce, setSyncForce] = useState(false);
  const [syncLight, setSyncLight] = useState(true);
  const pickSyncMode = (mode: "light" | "force") => {
    setSyncForce(mode === "force");
    setSyncLight(mode === "light");
  };
  // 全局模式：与「关联项目」解耦的独立开关，两者可共存（关联项目 + 全局可见）。
  const [scopeSaving, setScopeSaving] = useState(false);
  const router = useRouter();
  const toast = useToast();

  const toggleGlobal = async (next: boolean) => {
    if (scopeSaving || next === kb.is_global) return;
    setScopeSaving(true);
    try {
      await setKnowledgeBaseGlobalAction(kb.id, next);
      router.refresh();
      window.dispatchEvent(new Event("tcs:kb-changed"));
      toast(
        next ? "已开启全局模式：所有项目生成用例时均可检索" : "已关闭全局模式：仅关联项目可检索",
        "success",
      );
    } catch (err) {
      toast((err as Error).message || "切换全局模式失败", "error");
    } finally {
      setScopeSaving(false);
    }
  };

  // 概览描述按「业务介绍 / 知识库目录」拆分，目录单独渲染为可复制的信息条。
  const DIR_LINE = /^知识库目录[：:]\s*(.+)$/;
  const descLines = (kb.description ?? "").split(/\r?\n/);
  const overviewDir =
    descLines.map((line) => DIR_LINE.exec(line.trim())?.[1]?.trim() ?? "").find(Boolean) ?? "";
  const overviewText = descLines
    .filter((line) => !DIR_LINE.test(line.trim()))
    .join("\n")
    .trim();

  const runSync = async (forceRebuild = false) => {
    if (syncing) return;
    setSyncing(true);
    // 立即关闭确认弹窗：同步在后台继续，由右上角按钮的旋转图标表示进度
    setSyncOpen(false);
    try {
      const startedAt = Date.now();
      const result = await syncKnowledgeBaseFromPathAction(kb.id, forceRebuild);
      // 同步过快（文件均未变化）时也保证旋转图标可见，避免「点了没反应」的错觉
      const elapsed = Date.now() - startedAt;
      const minVisible = forceRebuild ? 900 : 600;
      if (elapsed < minVisible) await new Promise((r) => setTimeout(r, minVisible - elapsed));
      // 图谱构建已异步化：同步收尾按需挂号后台构建（首次 / 新增来源），这里只反馈触发结果。
      router.refresh();
      window.dispatchEvent(new Event("tcs:kb-changed"));
      const summary =
        `已同步 ${result.pages} 个页面 / ${result.totalChunks} 个分块` +
        (forceRebuild ? "（强制重建）" : "") +
        (result.skipped.length ? `，跳过 ${result.skipped.length} 个文件` : "");
      const auto = result.graphAutoBuild;
      const cap = result.imageAutoCaption;
      const graphNote = auto?.started
        ? "，图谱重建已在后台异步执行"
        : auto?.skipped
          ? `，图谱构建跳过：${auto.skipped}`
          : "";
      const capNote = cap?.started
        ? "，图片描述已在后台异步生成"
        : cap?.skipped
          ? `，图片描述跳过：${cap.skipped}`
          : "";
      if (result.errors.length) toast(`${summary}${graphNote}${capNote}；${result.errors.length} 个文件失败`, "info");
      else toast(`${summary}${graphNote}${capNote}`, "success");
    } catch (err) {
      toast((err as Error).message || "同步失败", "error");
    } finally {
      setSyncing(false);
    }
  };

  return (
    <div
      className={`page kb-detail${activeTab === "graph" || activeTab === "wiki" || activeTab === "images" ? " kb-tab-stretch" : ""}`}
    >
      <header className="kb-detail-head">
        <div className="kb-detail-title-row">
          <div className="kb-detail-icon"><NavIcon name="knowledge" size={22} /></div>
          <div className="kb-detail-title-wrap">
            <h1 className="kb-detail-title">{kb.name}</h1>
            <div className="kb-detail-badges">
              <span className={`badge ${kb.category === "online" ? "published" : "plain"}`}>
                {kb.category === "online" ? "在线知识库" : "本地 wiki"}
              </span>
              {kb.project_name ? <span className="badge plain">{kb.project_name}</span> : null}
              {kb.is_global ? (
                <span className="badge plain">全局知识</span>
              ) : kb.project_name ? null : (
                <span className="badge plain">未关联项目</span>
              )}
            </div>
          </div>
        </div>
        <div className="kb-detail-actions">
          <button
            type="button"
            className="kb-action-btn"
            aria-label="同步知识库"
            title={syncing ? "正在同步知识库…" : "同步知识库（从存储目录重新导入并更新索引）"}
            disabled={syncing}
            onClick={() => {
              setSyncForce(false);
              setSyncOpen(true);
            }}
          >
            <svg
              className={syncing ? "kb-sync-icon spinning" : "kb-sync-icon"}
              width="20"
              height="20"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
              aria-hidden="true"
              focusable="false"
            >
              <path d="M3 12a9 9 0 0 1 9-9 9.75 9.75 0 0 1 6.74 2.74L21 8" />
              <path d="M21 3v5h-5" />
              <path d="M21 12a9 9 0 0 1-9 9 9.75 9.75 0 0 1-6.74-2.74L3 16" />
              <path d="M8 16H3v5" />
            </svg>
          </button>
        </div>
      </header>

      <nav className="kb-tabs" role="tablist" aria-label="知识库功能">
        {TABS.map((tab) => (
          <button
            key={tab.id}
            type="button"
            role="tab"
            aria-selected={activeTab === tab.id}
            className={`kb-tab${activeTab === tab.id ? " active" : ""}`}
            onClick={() => setActiveTab(tab.id)}
          >
            {tab.label}
          </button>
        ))}
      </nav>

      {activeTab === "overview" && (
        <section className="kb-stat-grid" aria-label="知识库统计">
          <article className="kb-stat-card">
            <div className="kb-stat-label">知识分块</div>
            <div className="kb-stat-value">{stats.chunks}</div>
            <div className="kb-stat-meta">wiki / 图片描述 / 历史用例</div>
          </article>
          <article className="kb-stat-card">
            <div className="kb-stat-label">Wiki 页面</div>
            <div className="kb-stat-value">{stats.pages}</div>
            <div className="kb-stat-meta">页面链接 {stats.links} 条</div>
          </article>
          <article className="kb-stat-card">
            <div className="kb-stat-label">图片</div>
            <div className="kb-stat-value">{stats.images}</div>
            <div className="kb-stat-meta">已生成描述 {stats.captionedImages}</div>
          </article>
          <article className="kb-stat-card">
            <div className="kb-stat-label">图谱节点</div>
            <div className="kb-stat-value">{stats.nodes}</div>
            <div className="kb-stat-meta">关系 {stats.edges} 条</div>
          </article>
        </section>
      )}

      <div className="kb-tab-body">
        {activeTab === "overview" && (
          <section className="kb-panel">
            <h2 className="kb-panel-title">知识库概览</h2>
            <p className="kb-overview-desc">{overviewText || descPlaceholder || "暂无描述"}</p>
            {overviewDir ? (
              <div className="kb-dir-line">
                <NavIcon name="folder" size={14} />
                <span className="kb-dir-line-label">知识库目录</span>
                <code className="kb-dir-line-path" title={overviewDir}>{overviewDir}</code>
              </div>
            ) : null}
            <div className="kb-meta-grid">
              <div className="kb-meta-item kb-meta-item-scope">
                <div className="kb-meta-scope-head">
                  <span>全局模式</span>
                  <Switch
                    checked={kb.is_global}
                    disabled={scopeSaving}
                    onChange={(next) => void toggleGlobal(next)}
                    ariaLabel="全局模式"
                  />
                </div>
                <b>已关联项目：{kb.project_name ?? "未关联"}</b>
                <b>全局模式：{kb.is_global ? "已开启" : "未开启"}</b>
              </div>
              <div className="kb-meta-item"><span>创建时间</span><b>{kb.created_at}</b></div>
              <div className="kb-meta-item"><span>更新时间</span><b>{kb.updated_at}</b></div>
            </div>
          </section>
        )}

        {activeTab === "wiki" && <KnowledgeHome kbId={kb.id} jumpTo={wikiJump} />}

        {activeTab === "images" && <KnowledgeImagePanel kbId={kb.id} />}
        {activeTab === "graph" && <KnowledgeGraphPanel kbId={kb.id} onOpenWiki={openWikiFromGraph} />}
      </div>

      <Modal
        open={syncOpen}
        title="同步知识库"
        onClose={() => setSyncOpen(false)}
        width={440}
        footer={
          <>
            <button className="btn" onClick={() => setSyncOpen(false)} disabled={syncing}>取消</button>
            <button className="btn primary" disabled={syncing} onClick={() => void runSync(syncForce)}>
              {syncing ? "同步中…" : "同步"}
            </button>
          </>
        }
      >
        <div className="kb-confirm-rows">
          {/* 两个模式互斥（单选语义）：整行可点，点已选中项不产生变化；复选框自身点击不冒泡（避免双次切换） */}
          <div className="kb-sync-force" onClick={() => pickSyncMode("force")}>
            <span className="kb-sync-force-check" onClick={(e) => e.stopPropagation()}>
              <Checkbox checked={syncForce} onChange={() => pickSyncMode("force")} ariaLabel="强制重建" />
            </span>
            <span className="kb-sync-force-text">
              <strong>强制重建</strong>
              <span>忽略内容哈希：全量重新解析分块并重建向量索引；清空图谱抽取缓存，全部页面重新抽取节点与关系；全部图片描述重新生成（较慢，日常同步不需要）</span>
            </span>
          </div>
          <div className="kb-sync-force" onClick={() => pickSyncMode("light")}>
            <span className="kb-sync-force-check" onClick={(e) => e.stopPropagation()}>
              <Checkbox checked={syncLight} onChange={() => pickSyncMode("light")} ariaLabel="轻量同步" />
            </span>
            <span className="kb-sync-force-text">
              <strong>轻量同步</strong>
              <span>重新扫描文档并导入数据库（分块、Wiki 页面、链接与图谱），日常同步用这个</span>
            </span>
          </div>
        </div>
      </Modal>
    </div>
  );
}
