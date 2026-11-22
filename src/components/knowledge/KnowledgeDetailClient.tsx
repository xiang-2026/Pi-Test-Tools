"use client";

import { useCallback, useState } from "react";
import { useRouter } from "next/navigation";
import NavIcon from "@/components/layout/NavIcon";
import Modal from "@/components/ui/Modal";
import { useToast } from "@/components/ui/Toast";
import { syncKnowledgeBaseFromPathAction } from "@/actions/knowledge";
import KnowledgeGraphPanel from "./KnowledgeGraphPanel";
import KnowledgeImagePanel from "./KnowledgeImagePanel";
import KnowledgeHome from "./KnowledgeHome";
import type {
  KnowledgeBase,
  KnowledgeBaseDetailStats,
  Project,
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
  projects,
  stats,
  localDir,
  localDirExpected,
  descPlaceholder,
}: {
  kb: KnowledgeBase;
  projects: Project[];
  stats: KnowledgeBaseDetailStats;
  /** 本地 wiki 实际落盘目录（存在时由服务端解析）；online 类型为 null。 */
  localDir?: string | null;
  /** 目录未创建时的预期路径，按 KB_LOCAL_ROOT 同规则计算。 */
  localDirExpected?: string | null;
  /** 概览描述的默认文案（系统设置可配置）；知识库自身已填写描述时优先。 */
  descPlaceholder?: string;
}) {
  const [activeTab, setActiveTab] = useState<Tab>("overview");
  // 图谱标签跳转：目标 wiki 页面 + 递增 nonce（同一路径重复点击也能触发）
  const [wikiJump, setWikiJump] = useState<{ path: string; nonce: number } | null>(null);
  const openWikiFromGraph = useCallback((path: string) => {
    setWikiJump((prev) => ({ path, nonce: (prev?.nonce ?? 0) + 1 }));
    setActiveTab("wiki");
  }, []);
  // 数据库信息同步：展示绑定路径并从该目录重新导入。
  const [syncOpen, setSyncOpen] = useState(false);
  const [syncing, setSyncing] = useState(false);
  const router = useRouter();
  const toast = useToast();

  const runSync = async () => {
    if (syncing) return;
    setSyncing(true);
    try {
      const result = await syncKnowledgeBaseFromPathAction(kb.id, false);
      // 图谱构建已异步化：同步收尾按需挂号后台构建（首次 / 新增来源），这里只反馈触发结果。
      setSyncOpen(false);
      router.refresh();
      window.dispatchEvent(new Event("tcs:kb-changed"));
      const summary =
        `已同步 ${result.pages} 个页面 / ${result.totalChunks} 个分块` +
        (result.skipped.length ? `，跳过 ${result.skipped.length} 个未变化文件` : "");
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
              <span className="badge plain">{kb.project_name ?? "全局知识"}</span>
            </div>
          </div>
        </div>
        <div className="kb-detail-actions">
          <button
            className="btn sm ui-tip ui-tip-down ui-tip-end"
            data-tip={syncing ? "正在同步知识库…" : "同步知识库（查看应用路径并重新导入数据库）"}
            disabled={syncing}
            onClick={() => setSyncOpen(true)}
          >
            {syncing ? "同步中…" : "同步"}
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
            <p className="kb-overview-desc">{kb.description || descPlaceholder || "暂无描述"}</p>
            <div className="kb-meta-grid">
              <div className="kb-meta-item"><span>关联项目</span><b>{kb.project_name ?? "全局知识"}</b></div>
              <div className="kb-meta-item"><span>知识库类型</span><b>{kb.category === "online" ? "在线知识库" : "本地 wiki"}</b></div>
              <div className="kb-meta-item">
                <span>{kb.category === "online" ? "接口地址" : "本地 wiki 目录"}</span>
                <b title={localDir || localDirExpected || kb.path || undefined}>
                  {localDir || localDirExpected || kb.path || "—"}
                  {localDirExpected && !localDir ? "（目录未创建）" : ""}
                </b>
              </div>
              <div className="kb-meta-item"><span>知识库 ID</span><b>{kb.id}</b></div>
              <div className="kb-meta-item"><span>创建时间</span><b>{kb.created_at}</b></div>
              <div className="kb-meta-item"><span>更新时间</span><b>{kb.updated_at}</b></div>
            </div>
          </section>
        )}

        {activeTab === "wiki" && <KnowledgeHome kbId={kb.id} projects={projects} jumpTo={wikiJump} />}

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
            <button className="btn primary" disabled={syncing} onClick={() => void runSync()}>
              {syncing ? "同步中…" : "同步"}
            </button>
          </>
        }
      >
        <div className="kb-confirm-rows">
          <div className="kb-confirm-row">
            <span className="kb-confirm-label">知识库名称</span>
            <span className="kb-confirm-value">{kb.name}</span>
          </div>
          <div className="kb-confirm-row">
            <span className="kb-confirm-label">应用路径</span>
            <span className="kb-confirm-value">{kb.path || "（未设置目录）"}</span>
          </div>
          <p className="kb-confirm-hint">
            同步将从该目录重新扫描文档并导入数据库（分块、Wiki 页面、链接与图谱），未变化的文件自动跳过。
          </p>
        </div>
      </Modal>
    </div>
  );
}
