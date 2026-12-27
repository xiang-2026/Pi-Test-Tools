"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import {
  extractKnowledgeGraphBatchAction,
  getKnowledgeGraphDataAction,
  getKnowledgeGraphStatsAction,
  graphBuildStatusAction,
  importGraphAliasesAction,
} from "@/actions/knowledge";
import { useToast } from "@/components/ui/Toast";
import GraphPreview, { type GraphViewData } from "./GraphPreview";

interface GraphStats {
  nodes: number;
  edges: number;
  extractedPages: number;
  totalPages: number;
}

/** 后台自动构建状态（目录同步触发：首次构建 / 新增来源更新）。 */
interface AutoBuildStatus {
  running: boolean;
  reason: "first" | "new-sources" | null;
  done: number;
  total: number;
  error: string | null;
  skipped: string | null;
  errors: Array<{ page: string; error: string }>;
}

/** 单个知识库的图谱面板：统计、分批构建、重建与 SVG 预览。 */
export default function KnowledgeGraphPanel({
  kbId,
  refreshToken = 0,
  onOpenWiki,
}: {
  kbId: string;
  refreshToken?: number;
  /** 点击节点标签文案时跳转到对应 wiki 页面（带锚点小节时定位到该小节） */
  onOpenWiki?: (path: string, anchor?: string) => void;
}) {
  const toast = useToast();
  const [stats, setStats] = useState<GraphStats | null>(null);
  const [building, setBuilding] = useState(false);
  const [data, setData] = useState<GraphViewData | null>(null);
  const [loading, setLoading] = useState(false);
  const [auto, setAuto] = useState<AutoBuildStatus | null>(null);
  const autoPrevRunning = useRef(false);

  const refresh = useCallback(() => {
    getKnowledgeGraphStatsAction(kbId)
      .then(setStats)
      .catch(() => setStats(null));
  }, [kbId]);

  const reloadData = useCallback(() => {
    setLoading(true);
    getKnowledgeGraphDataAction(kbId)
      .then(setData)
      .catch(() => setData(null))
      .finally(() => setLoading(false));
  }, [kbId]);

  // 切换到知识图谱页签时自动加载图谱数据，无需手动点击「查看图谱」
  useEffect(() => {
    refresh();
    reloadData();
  }, [refresh, reloadData, refreshToken]);

  // 轮询后台自动构建状态：进行中展示进度；结束（成功/失败）时刷新统计与预览并提示。
  useEffect(() => {
    let alive = true;
    const tick = () => {
      graphBuildStatusAction(kbId)
        .then((s) => {
          if (!alive) return;
          setAuto(s);
          if (autoPrevRunning.current && !s.running) {
            refresh();
            reloadData();
            if (s.error) toast(`图谱自动构建失败：${s.error}`, "error");
            else if (s.errors.length)
              toast(`图谱自动构建完成，但 ${s.errors.length} 个来源抽取失败：${s.errors[0].page}（${s.errors[0].error}）`, "error");
            else toast("图谱后台构建完成，已刷新预览", "success");
          }
          autoPrevRunning.current = s.running;
        })
        .catch(() => {});
    };
    tick();
    const timer = setInterval(tick, 3000);
    return () => {
      alive = false;
      clearInterval(timer);
    };
  }, [kbId, refresh, reloadData, toast]);

  const buildGraph = async () => {
    if (auto?.running) {
      toast("后台自动构建进行中，请稍候再手动重建", "info");
      return;
    }
    setBuilding(true);
    let nodes = 0;
    let edges = 0;
    let firstError = "";
    try {
      let offset = 0;
      let total = 0;
      for (let guard = 0; guard < 500; guard++) {
        const result = await extractKnowledgeGraphBatchAction(kbId, offset, 4);
        if (!result.configured) {
          toast("未配置模型 API Key，无法构建知识图谱", "error");
          break;
        }
        total = result.total;
        if (result.errors.length && !firstError) firstError = `${result.errors[0].page}（${result.errors[0].error}）`;
        if (result.finished) {
          nodes = result.nodes;
          edges = result.edges;
          break;
        }
        if (result.done <= offset) {
          toast("图谱构建未推进，请检查来源内容或模型配置", "error");
          break;
        }
        offset = result.done;
      }
      if (total === 0) toast("知识库还没有可抽取的来源，请先同步目录或导入知识", "info");
      else if (nodes || edges) {
        toast(`图谱构建完成：${nodes} 个节点、${edges} 条关系`, "success");
        if (firstError) toast(`部分来源抽取失败：${firstError}`, "error");
        setData(await getKnowledgeGraphDataAction(kbId));
      } else if (firstError) {
        toast(`图谱构建失败：${firstError}`, "error");
      } else if (total > 0) {
        toast("图谱已是最新", "info");
      }
    } catch (err) {
      toast((err as Error).message || "图谱构建失败", "error");
    } finally {
      setBuilding(false);
      refresh();
    }
  };

  const [aliasesImporting, setAliasesImporting] = useState(false);
  const importAliases = async () => {
    if (aliasesImporting) return;
    setAliasesImporting(true);
    try {
      const { imported, skipped } = await importGraphAliasesAction(kbId);
      if (imported) toast(`已把 ${imported} 个实体的别名导入同义词表（问答检索即时生效）`, "success");
      else toast(skipped ? "图谱实体暂无可导入的别名" : "图谱暂无实体，请先构建图谱", "info");
    } catch (err) {
      toast((err as Error).message || "导入失败", "error");
    } finally {
      setAliasesImporting(false);
    }
  };

  return (
    <section className="kb-panel" aria-busy={building}>
      <div className="kb-panel-head">
        <div>
          <h2 className="kb-panel-title">知识图谱</h2>
          <p className="kb-panel-sub">
            从 wiki 页面、知识导入与历史用例中抽取实体关系，作为需求增强的上下游依赖与风险依据。
          </p>
        </div>
        <div className="kb-panel-actions">
          <button className="btn" disabled={aliasesImporting || !stats?.nodes} onClick={() => void importAliases()} title="把图谱实体别名写入知识库同义词表，问答检索即时生效">
            {aliasesImporting ? "导入中…" : "别名入词表"}
          </button>
          <button className="btn" disabled={building || !!auto?.running} onClick={() => void buildGraph()}>
            {building ? "构建中…" : stats?.nodes ? "重建图谱" : "构建图谱"}
          </button>
        </div>
      </div>

      {/* 常驻统计已隐藏；仅在有后台构建状态时显示这一行，避免占用画布空间 */}
      {(auto?.running || (!auto?.running && (auto?.skipped || auto?.error || !!auto?.errors?.length))) && (
        <div className="kb-panel-stats">
          {auto?.running && (
            <span className="kb-tag" title="目录同步触发的后台构建">
              后台自动构建 {auto.done}/{auto.total} · {auto.reason === "first" ? "首次构建" : "新增来源更新"}
            </span>
          )}
          {!auto?.running && auto?.skipped && <span className="kb-tag">{auto.skipped}</span>}
          {!auto?.running && !auto?.skipped && auto?.error && (
            <span className="kb-tag" title={auto.error}>上次自动构建异常中断</span>
          )}
          {!auto?.running && !auto?.skipped && !!auto?.errors?.length && (
            <span className="kb-tag" title={auto.errors.map((e) => `${e.page}：${e.error}`).join("\n")}>
              上次自动构建 {auto.errors.length} 个来源失败，下次同步自动重试
            </span>
          )}
        </div>
      )}
      {loading && <div className="hint">图谱加载中…</div>}
      {data && data.nodes.length > 0 ? (
        <GraphPreview data={data} onOpenWiki={onOpenWiki} />
      ) : (
        <div className="kb-empty small">
          {stats?.nodes ? "暂无图谱节点，请先同步目录并构建图谱。" : "构建后可查看图谱预览。"}
        </div>
      )}
    </section>
  );
}
