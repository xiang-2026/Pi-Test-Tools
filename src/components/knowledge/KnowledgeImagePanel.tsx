"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useToast } from "@/components/ui/Toast";
import {
  captionBuildStatusAction,
  captionImagesBatchAction,
  fetchWikiImagesAllAction,
  fetchWikiPagesAllAction,
  getImageCaptionStatsAction,
} from "@/actions/knowledge";
import type { WikiImageListItem, WikiPageListItem } from "@/lib/types";

interface ImageStats {
  images: number;
  captioned: number;
}

function safeImageUrl(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const src = value.trim();
  if (!src) return null;
  if (src.startsWith("/") && !src.startsWith("//")) return src;
  return /^https?:\/\//i.test(src) ? src : null;
}

/** 从文件名去掉扩展名作为短标题。 */
function pageLabel(name: string): string {
  return name.replace(/\.(md|markdown|png|jpe?g|webp|gif|bmp)$/i, "");
}

interface ImageNode {
  /** 目录/页面 key：以 "/" 拼接的路径（特殊分组为 #manual / #unmatched） */
  key: string;
  name: string;
  isPage: boolean;
  count: number;
  children: ImageNode[];
  images: WikiImageListItem[];
}

/** 以 Wiki 页面目录为骨架建树（与 Wiki 工作台一致），图片挂到对应页面节点。
 *  未匹配任何页面的图片（手动上传 / 来源页已删除）归入「未关联页面」。 */
function buildTree(pages: WikiPageListItem[], images: WikiImageListItem[]): ImageNode[] {
  const root: ImageNode = { key: "", name: "", isPage: false, count: 0, children: [], images: [] };
  const pageNodes = new Map<string, ImageNode>();

  const ensureFolder = (segments: string[], depth: number): ImageNode => {
    let node = root;
    for (let i = 0; i < depth; i++) {
      const name = segments[i];
      const key = node.key ? `${node.key}/${name}` : name;
      let child = node.children.find((c) => c.name === name && !c.isPage);
      if (!child) {
        child = { key, name, isPage: false, count: 0, children: [], images: [] };
        node.children.push(child);
      }
      node = child;
    }
    return node;
  };

  for (const page of pages) {
    const segments = page.path.split("/").filter(Boolean);
    const dirNode = ensureFolder(segments, segments.length - 1);
    const leaf = segments[segments.length - 1] ?? page.path;
    const key = dirNode.key ? `${dirNode.key}/${leaf}` : leaf;
    let child = dirNode.children.find((c) => c.isPage && c.key === key);
    if (!child) {
      child = { key, name: page.title || leaf, isPage: true, count: 0, children: [], images: [] };
      dirNode.children.push(child);
    } else {
      child.name = page.title || leaf;
    }
    pageNodes.set(page.path, child);
  }

  const unmatched: ImageNode = { key: "#unmatched", name: "未关联页面", isPage: false, count: 0, children: [], images: [] };
  for (const image of images) {
    if (image.source_ref === "manual") {
      let manualNode = root.children.find((c) => c.key === "#manual");
      if (!manualNode) {
        manualNode = { key: "#manual", name: "手动上传", isPage: true, count: 0, children: [], images: [] };
        root.children.push(manualNode);
      }
      manualNode.images.push(image);
      continue;
    }
    const pageNode = pageNodes.get(image.source_ref);
    if (pageNode) pageNode.images.push(image);
    else unmatched.images.push(image);
  }
  if (unmatched.images.length) root.children.push(unmatched);

  // 计数沿目录上卷，并剪除无图分支：树只显示包含图片的目录与页面
  const rollup = (node: ImageNode): number => {
    node.count = node.images.length + node.children.reduce((sum, c) => sum + rollup(c), 0);
    return node.count;
  };
  rollup(root);
  const prune = (nodes: ImageNode[]): ImageNode[] => {
    for (const n of nodes) n.children = prune(n.children);
    return nodes.filter((n) => n.count > 0);
  };
  root.children = prune(root.children);

  const sortNodes = (nodes: ImageNode[]): ImageNode[] => {
    nodes.sort((a, b) => (a.isPage === b.isPage ? a.name.localeCompare(b.name, "zh") : a.isPage ? 1 : -1));
    for (const n of nodes) sortNodes(n.children);
    return nodes;
  };
  return sortNodes(root.children);
}

/** 收集节点子树内的全部图片。 */
function collectImages(node: ImageNode): WikiImageListItem[] {
  return [...node.images, ...node.children.flatMap((c) => collectImages(c))];
}

function findNode(nodes: ImageNode[], key: string): ImageNode | null {
  for (const n of nodes) {
    if (n.key === key) return n;
    const hit = findNode(n.children, key);
    if (hit) return hit;
  }
  return null;
}

/** 单个知识库的图片面板：按 Wiki 页面目录树分组管理，右侧展示选中分组的图片与描述。 */
export default function KnowledgeImagePanel({
  kbId,
  refreshToken = 0,
}: {
  kbId: string;
  refreshToken?: number;
}) {
  const toast = useToast();
  const [stats, setStats] = useState<ImageStats | null>(null);
  const [images, setImages] = useState<WikiImageListItem[] | null>(null);
  const [pages, setPages] = useState<WikiPageListItem[]>([]);
  const [loading, setLoading] = useState(false);
  const [captioning, setCaptioning] = useState(false);
  const [progress, setProgress] = useState("");
  // 选中分组：null = 全部图片
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());
  // 后台自动描述状态（目录同步触发）
  const [auto, setAuto] = useState<{ running: boolean; done: number; total: number; error: string | null; skipped: string | null } | null>(null);
  const autoPrevRunning = useRef(false);

  const fetchAll = useCallback(async () => {
    setLoading(true);
    try {
      const [nextStats, allImages, allPages] = await Promise.all([
        getImageCaptionStatsAction(kbId),
        fetchWikiImagesAllAction(kbId),
        fetchWikiPagesAllAction(kbId).catch(() => [] as WikiPageListItem[]),
      ]);
      setStats(nextStats);
      setImages(allImages);
      setPages(allPages);
    } catch (err) {
      toast((err as Error).message || "图片列表加载失败", "error");
    } finally {
      setLoading(false);
    }
  }, [kbId, toast]);

  useEffect(() => {
    void fetchAll();
  }, [fetchAll, refreshToken]);

  // 轮询后台自动描述：进行中展示进度；结束时刷新列表并提示
  useEffect(() => {
    let alive = true;
    const tick = () => {
      captionBuildStatusAction(kbId)
        .then((s) => {
          if (!alive) return;
          setAuto({ running: s.running, done: s.done, total: s.total, error: s.error, skipped: s.skipped });
          if (autoPrevRunning.current && !s.running) {
            void fetchAll();
            if (s.error) toast(`图片自动描述失败：${s.error}`, "error");
            else toast("图片描述后台生成完成，已刷新列表", "success");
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
  }, [kbId, fetchAll, toast]);

  const captionImages = async () => {
    setCaptioning(true);
    setProgress("准备生成图片描述…");
    let total = 0;
    let processed = 0;
    let fallback = 0;
    let firstError = "";
    try {
      let offset = 0;
      for (let guard = 0; guard < 1000; guard++) {
        const result = await captionImagesBatchAction(kbId, offset, 3);
        if (!result.configured) {
          toast("未配置模型 API Key，无法生成图片描述", "error");
          break;
        }
        total = result.total;
        processed += result.processed;
        fallback += result.fallback;
        if (result.errors.length && !firstError) firstError = `${result.errors[0].url}（${result.errors[0].error}）`;
        if (result.finished) break;
        if (result.done <= offset) {
          toast("图片描述生成未推进，请检查图片或模型配置", "error");
          break;
        }
        offset = result.done;
        setProgress(`已处理 ${offset}/${total} 张图片…`);
      }
      if (total === 0) toast("知识库还没有图片，请先同步目录", "info");
      else if (processed) {
        toast(`已生成 ${processed} 张图片描述${fallback ? `，其中 ${fallback} 张使用替代文本` : ""}`, "success");
        if (firstError) toast(`部分图片处理失败：${firstError}`, "error");
      } else if (firstError) {
        toast(`图片描述生成失败：${firstError}`, "error");
      } else if (total > 0) {
        toast("图片描述已是最新", "info");
      }
    } catch (err) {
      toast((err as Error).message || "图片描述生成失败", "error");
    } finally {
      setCaptioning(false);
      setProgress("");
      await fetchAll();
    }
  };

  const tree = useMemo(() => buildTree(pages, images ?? []), [pages, images]);
  const selectedNode = useMemo(
    () => (selectedKey === null ? null : findNode(tree, selectedKey)),
    [tree, selectedKey],
  );
  const visibleImages = useMemo(
    () => (selectedNode ? collectImages(selectedNode) : (images ?? [])),
    [selectedNode, images],
  );

  const toggleCollapse = (key: string) => {
    setCollapsed((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  const renderNodes = (nodes: ImageNode[], depth: number) =>
    nodes.map((node) => {
      const isFolder = !node.isPage;
      const open = !collapsed.has(node.key);
      return (
        <div key={node.key}>
          <button
            type="button"
            className={`kb-img-item${node.key === selectedKey ? " active" : ""}${isFolder ? " folder" : " page"}`}
            style={{ paddingLeft: 6 + depth * 16 }}
            onClick={() => (isFolder ? toggleCollapse(node.key) : setSelectedKey(node.key === selectedKey ? null : node.key))}
            title={node.key}
          >
            {isFolder ? (
              <span className={`kb-img-caret${open ? " open" : ""}`} aria-hidden="true">
                <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">
                  <path d="m9.5 6 6 6-6 6" />
                </svg>
              </span>
            ) : (
              <span className="kb-img-dot" aria-hidden="true" />
            )}
            <span className="kb-img-name">{pageLabel(node.name)}</span>
            {node.count > 0 && <span className="kb-img-count">{node.count}</span>}
          </button>
          {isFolder && open && node.children.length > 0 && <div>{renderNodes(node.children, depth + 1)}</div>}
        </div>
      );
    });

  return (
    <section className="kb-panel" aria-busy={captioning}>
      <div className="kb-panel-head">
        <div>
          <h2 className="kb-panel-title">图片与描述</h2>
          <p className="kb-panel-sub">
            按 Wiki 页面目录分组管理；描述作为独立分块参与检索，命中时返回原图。
          </p>
        </div>
        <div className="kb-panel-actions">
          <button
            className="btn"
            disabled={captioning || !!auto?.running || !stats?.images}
            onClick={() => void captionImages()}
          >
            {captioning || auto?.running ? "生成中…" : "生成图片描述"}
          </button>
        </div>
      </div>

      {/* 常驻统计已隐藏；仅在有后台描述状态时显示这一行，避免占用空间 */}
      {(auto?.running || (!auto?.running && (auto?.skipped || auto?.error))) && (
        <div className="kb-panel-stats">
          {auto?.running && (
            <span className="kb-tag" title="目录同步触发的后台描述生成">
              后台描述生成 {auto.done}/{auto.total}
            </span>
          )}
          {!auto?.running && auto?.skipped && <span className="kb-tag">{auto.skipped}</span>}
          {!auto?.running && !auto?.skipped && auto?.error && (
            <span className="kb-tag" title={auto.error}>上次自动描述异常中断</span>
          )}
        </div>
      )}
      {progress && <div className="hint">{progress}</div>}

      {loading && !images ? (
        <div className="hint">加载中…</div>
      ) : images?.length ? (
        <div className="kb-image-manager">
          <aside className="kb-img-tree">
            <button
              type="button"
              className={`kb-img-item page${selectedKey === null ? " active" : ""}`}
              style={{ paddingLeft: 6 }}
              onClick={() => setSelectedKey(null)}
            >
              <span className="kb-img-dot" aria-hidden="true" />
              <span className="kb-img-name">全部图片</span>
              <span className="kb-img-count">{images.length}</span>
            </button>
            {renderNodes(tree, 0)}
          </aside>
          <div className="kb-img-main">
            <div className="kb-img-main-head">
              <b>{selectedNode ? pageLabel(selectedNode.name) : "全部图片"}</b>
              <span>{visibleImages.length} 张{selectedNode ? "" : ` · ${tree.length} 个分组`}</span>
            </div>
            <div className="kb-img-grid-scroll">
              {visibleImages.length ? (
                <div className="kb-image-grid">
                  {visibleImages.map((image, index) => {
                    const url = safeImageUrl(image.url);
                    return (
                      <article className="kb-image-card" key={image.id}>
                        {url ? (
                          <img className="kb-image-thumb" src={url} alt={image.alt ?? "知识图片"} loading="lazy" />
                        ) : (
                          <div className="kb-image-thumb kb-image-placeholder">无预览</div>
                        )}
                        <div className="kb-image-body">
                          <div className="kb-image-title">图 {index + 1}</div>
                          <p className={`kb-image-caption${image.caption ? "" : " muted"}`}>
                            {image.caption || "尚未生成描述"}
                          </p>
                          <div className="kb-image-meta">{image.alt || image.source_ref}</div>
                        </div>
                      </article>
                    );
                  })}
                </div>
              ) : (
                <div className="kb-empty small">该页面暂无图片；同步目录并在笔记中引用图片后展示。</div>
              )}
            </div>
          </div>
        </div>
      ) : (
        <div className="kb-empty">同步目录后会在这里列出图片；纯文本知识库没有图片。</div>
      )}
    </section>
  );
}
