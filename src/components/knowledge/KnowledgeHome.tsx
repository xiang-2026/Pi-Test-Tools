"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import Markdown from "@/components/Markdown";
import Popconfirm from "@/components/ui/Popconfirm";
import Modal from "@/components/ui/Modal";
import { useToast } from "@/components/ui/Toast";
import { slug } from "@/lib/markdown";
import KnowledgeChatPage, { KB_PENDING_ATTACHMENT_KEY } from "@/components/knowledge/KnowledgeChatPage";
import NavIcon from "@/components/layout/NavIcon";
import { ALL_KNOWLEDGE_BASE } from "@/lib/knowledge-all";
import {
  createWikiFolderAction,
  createWikiPageAction,
  deleteKbLexiconAction,
  deleteWikiPageAction,
  importKbLexiconAction,
  listKbLexiconAction,
  saveKbLexiconAction,
  updateWikiPageAction,
  uploadWikiImageAction,
} from "@/actions/wiki";
import type { KbLexiconEntry } from "@/lib/kb/lexicon";
import {
  fetchWikiPageDetailAction,
  fetchWikiPagesAllAction,
  getKnowledgeBaseAction,
} from "@/actions/knowledge";
import type {
  KnowledgeBase,
  WikiPageDetailItem,
  WikiPageListItem,
} from "@/lib/types";

const TYPE_LABELS: Record<string, string> = {
  document: "文档",
  summary: "摘要",
  entity: "实体",
  concept: "概念",
  index: "目录",
  synthesis: "综合分析",
  comparison: "对比分析",
};

const IMAGE_ACCEPT = ".png,.jpg,.jpeg,.webp,.gif,.bmp";

function typeLabel(type: string): string {
  return TYPE_LABELS[type] ?? type;
}

function pageDir(path: string): string {
  const parts = path.split("/");
  parts.pop();
  return parts.join("/");
}

/** 目录树的层级节点：按路径段嵌套，支持多级子目录。 */
interface TreeFolder {
  name: string;
  path: string;
  depth: number;
  children: TreeFolder[];
  pages: WikiPageListItem[];
}

function parseStringArray(value: string | null): string[] {
  if (!value) return [];
  try {
    const parsed = JSON.parse(value) as unknown;
    return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === "string") : [];
  } catch {
    return [];
  }
}

function parseTags(metadata: string | null): string[] {
  if (!metadata) return [];
  try {
    const parsed = JSON.parse(metadata) as unknown;
    const tags = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as { tags?: unknown }).tags : undefined;
    return Array.isArray(tags) ? tags.filter((tag): tag is string => typeof tag === "string" && Boolean(tag)) : [];
  } catch {
    return [];
  }
}

function parseFrontmatterObject(metadata: string | null): Record<string, string> {
  if (!metadata) return {};
  try {
    const parsed = JSON.parse(metadata) as unknown;
    const fm = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as { frontmatter?: unknown }).frontmatter : undefined;
    if (fm && typeof fm === "object" && !Array.isArray(fm)) {
      const out: Record<string, string> = {};
      for (const [key, value] of Object.entries(fm as Record<string, unknown>)) {
        if (typeof value === "string") out[key] = value;
      }
      return out;
    }
    return {};
  } catch {
    return {};
  }
}

/** Obsidian 风格 frontmatter 组装（与服务端 buildFrontmatter 同格式） */
function buildFrontmatterText(fields: { title?: string; tags?: string[]; summary?: string }): string {
  const lines = ["---"];
  if (fields.title?.trim()) lines.push(`title: ${fields.title.trim().replace(/\n/g, " ")}`);
  const tags = [...new Set(fields.tags ?? [])];
  if (tags.length) lines.push(`tags:\n${tags.map((tag) => `  - ${tag}`).join("\n")}`);
  if (fields.summary?.trim()) lines.push(`summary: ${fields.summary.trim().replace(/\n/g, " ")}`);
  lines.push("---");
  return lines.join("\n");
}

/** 解析正文顶部的 frontmatter：title/tags/summary 与正文 */
function parseFrontmatterText(text: string): { title?: string; tags: string[]; summary?: string; body: string } {
  const match = text.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?/);
  if (!match) return { tags: [], body: text.trim() };
  let title: string | undefined;
  let summary: string | undefined;
  const tags: string[] = [];
  let lastKey = "";
  for (const line of match[1].split("\n")) {
    const trimmed = line.trim();
    const item = trimmed.match(/^-[\s]+(.+)$/);
    if (item && lastKey === "tags") {
      const tag = item[1].trim().replace(/^["']|["']$/g, "");
      if (tag) tags.push(tag);
      continue;
    }
    const idx = line.indexOf(":");
    if (idx <= 0) continue;
    const key = line.slice(0, idx).trim().toLowerCase();
    const value = line.slice(idx + 1).trim().replace(/^["']|["']$/g, "");
    lastKey = key;
    if (key === "title" && value) title = value;
    else if (key === "summary" && value) summary = value;
    else if (key === "tags" && value) {
      value.split(/[,，、]/).forEach((tag) => {
        const cleaned = tag.trim();
        if (cleaned) tags.push(cleaned);
      });
    }
  }
  return { title, tags, summary, body: text.slice(match[0].length).trim() };
}

/** 从 Markdown 推导页面标题：frontmatter title → 首个一级标题 → 未命名 */
function deriveTitleFromMarkdown(raw: string): string {
  const fm = parseFrontmatterText(raw);
  if (fm.title) return fm.title;
  const heading = raw.match(/^#\s+(.+)$/m);
  return heading ? heading[1].trim() : "未命名";
}

function stripFrontmatter(content: string): string {
  return content.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, "").trim();
}

/**
 * 解析 [[目标]] 对应的页面：按 路径 / 文件名 / 标题 / 别名 / slug 尾段 精确匹配，
 * 失败时按文件名 / 标题前缀唯一匹配兜底。正文双链、图谱标签、对话页引用链接共用同一套规则。
 */
function resolveWikiPage(pages: WikiPageListItem[], targetRaw: string): WikiPageListItem | undefined {
  const target = targetRaw.replace(/\.md$/i, "").trim().toLowerCase();
  if (!target) return undefined;
  const fileNameOf = (path: string) => path.split("/").pop()?.replace(/\.md$/i, "").toLowerCase() ?? "";
  const match = pages.find((page) => {
    const fileName = fileNameOf(page.path);
    const slugTail = page.slug.split("/").pop()?.toLowerCase();
    return (
      page.path.toLowerCase() === target ||
      page.path.replace(/\.md$/i, "").toLowerCase() === target ||
      fileName === target ||
      page.title.toLowerCase() === target ||
      (page.aliases ?? []).some((entry) => entry.toLowerCase() === target) ||
      slugTail === target
    );
  });
  if (match) return match;
  // 精确匹配失败时（如被截断的未闭合链接），按文件名/标题前缀唯一匹配兜底。
  const candidates = pages.filter(
    (page) => fileNameOf(page.path).startsWith(target) || page.title.toLowerCase().startsWith(target),
  );
  return candidates.length === 1 ? candidates[0] : undefined;
}

/** 滚动到标题锚点。Markdown 标题 id 由 slug() 生成且已含 h- 前缀，这里不能再叠一层（否则选择器永不匹配）。 */
function scrollToHeading(anchor: string): void {
  setTimeout(() => {
    document.querySelector(`#${CSS.escape(slug(anchor))}`)?.scrollIntoView({ behavior: "smooth", block: "start" });
  }, 250);
}

/**
 * 知识库页面组件，两种模式：
 * - kbId 提供（知识库详情页）：三栏工作台（目录树 + 文件内容 + Pi 对话）；
 * - kbId 缺省（/knowledge-base 首页）：跨全部知识库的 Pi 对话入口。
 */
export default function KnowledgeHome({
  kbId,
  jumpTo,
}: {
  kbId?: string;
  /** 外部跳转：打开指定页面（路径 / 文件名 / 标题 / 别名）并可选滚到小节；nonce 递增保证同页重复触发 */
  jumpTo?: { path: string; nonce: number; anchor?: string } | null;
}) {
  const toast = useToast();
  const router = useRouter();
  const [selectedKbId, setSelectedKbId] = useState<string | null>(kbId ?? null);
  const [selectedKb, setSelectedKb] = useState<KnowledgeBase | null>(null);
  const [pages, setPages] = useState<WikiPageListItem[]>([]);
  const [filter, setFilter] = useState("");
  const [collapsedFolders, setCollapsedFolders] = useState<Set<string>>(new Set());
  // 新建文件夹：表单开关与名称
  const [newFolderOpen, setNewFolderOpen] = useState(false);
  const [newFolderName, setNewFolderName] = useState("");
  // 树工具栏「更多操作」下拉（新建文件 / 新建文件夹 / 同义词表）
  const [moreOpen, setMoreOpen] = useState(false);
  const moreRef = useRef<HTMLDivElement>(null);
  const [folderCreating, setFolderCreating] = useState(false);
  // 同义词表（借鉴 Knowly 全局词表）：主词 + 别名同义组，问答检索查询侧扩展召回
  const [lexiconOpen, setLexiconOpen] = useState(false);
  const [lexiconRows, setLexiconRows] = useState<KbLexiconEntry[]>([]);
  const [lexiconLoading, setLexiconLoading] = useState(false);
  const [lexiconTerm, setLexiconTerm] = useState("");
  const [lexiconAliases, setLexiconAliases] = useState("");
  const [lexiconSaving, setLexiconSaving] = useState(false);
  const [lexiconImportText, setLexiconImportText] = useState("");
  const [lexiconImportNote, setLexiconImportNote] = useState<string | null>(null);

  const [selectedPath, setSelectedPath] = useState<string | null>(null);
  const [detail, setDetail] = useState<WikiPageDetailItem | null>(null);
  const [mode, setMode] = useState<"view" | "create" | "edit">("view");
  const [editTitle, setEditTitle] = useState("");
  const [editFolder, setEditFolder] = useState("");
  const [editContent, setEditContent] = useState("");
  const [saving, setSaving] = useState(false);
  // 笔记属性面板：默认收起，打开新页面时复位
  const [propsOpen, setPropsOpen] = useState(false);
  useEffect(() => {
    setPropsOpen(false);
  }, [detail?.path]);
  const [uploading, setUploading] = useState(false);

  const contentRef = useRef<HTMLTextAreaElement>(null);
  const imageFileRef = useRef<HTMLInputElement>(null);

  const loadPages = useCallback(
    async (targetKbId: string) => {
      try {
        setPages(await fetchWikiPagesAllAction(targetKbId));
      } catch (err) {
        toast((err as Error).message || "页面树加载失败", "error");
      }
    },
    [toast],
  );

  const selectKb = useCallback(
    async (targetKbId: string) => {
      setSelectedKbId(targetKbId);
      setSelectedPath(null);
      setDetail(null);
      setMode("view");
      try {
        setSelectedKb(await getKnowledgeBaseAction(targetKbId));
      } catch {
        setSelectedKb(null);
      }
      await loadPages(targetKbId);
    },
    [loadPages],
  );

  useEffect(() => {
    if (kbId) {
      void selectKb(kbId);
    }
  }, [kbId, selectKb]);

  // 点击「更多操作」下拉外部时关闭
  useEffect(() => {
    if (!moreOpen) return;
    const onDown = (e: MouseEvent) => {
      if (!moreRef.current?.contains(e.target as Node)) setMoreOpen(false);
    };
    document.addEventListener("mousedown", onDown);
    return () => document.removeEventListener("mousedown", onDown);
  }, [moreOpen]);

  const openPage = async (path: string, knownSlug?: string) => {
    if (!selectedKbId) return;
    setSelectedPath(path);
    setMode("view");
    setDetail(null);
    try {
      const slug = knownSlug ?? pages.find((p) => p.path === path)?.slug;
      if (!slug) throw new Error("页面不存在");
      const record = await fetchWikiPageDetailAction(selectedKbId, slug);
      if (!record) throw new Error("页面不存在");
      setDetail({
        ...record,
        created_at: record.created_at ?? record.updated_at,
        aliases: parseStringArray(record.aliases_json),
        in_links: parseStringArray(record.in_links_json),
        out_links: parseStringArray(record.out_links_json),
        tags: parseTags(record.page_metadata),
        frontmatter: parseFrontmatterObject(record.page_metadata),
        dangling_links: Array.isArray(record.dangling_links)
          ? record.dangling_links.filter((item): item is string => typeof item === "string")
          : [],
      });
    } catch (err) {
      toast((err as Error).message || "页面加载失败", "error");
    }
  };

  // 外部跳转的 nonce 去重（图谱标签 / 对话页引用链接）
  const lastJumpNonceRef = useRef(-1);

  // 内容区默认展示排序第一的文件：页面列表加载后未选中任何页面时，自动打开第一项（删除当前页后同样回到首个文件）
  useEffect(() => {
    if (!kbId || mode !== "view") return;
    // 有待处理的外部跳转时让位：否则「自动打开第一页」与「跳转目标」并发请求详情，后返回者会覆盖前者
    if (jumpTo && jumpTo.nonce !== lastJumpNonceRef.current) return;
    if (pages.length && !selectedPath) {
      void openPage(pages[0].path, pages[0].slug);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [kbId, pages, selectedPath, mode, jumpTo]);

  // 外部跳转：等页面列表就绪后打开目标页，带锚点时滚到该小节（目标不存在则忽略）
  useEffect(() => {
    if (!jumpTo || jumpTo.nonce === lastJumpNonceRef.current || !pages.length) return;
    lastJumpNonceRef.current = jumpTo.nonce;
    const target = resolveWikiPage(pages, jumpTo.path);
    if (!target) return;
    void openPage(target.path, target.slug).then(() => {
      if (jumpTo.anchor) scrollToHeading(jumpTo.anchor);
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [jumpTo, pages]);

  const startCreate = (prefill?: { title: string; content: string }) => {
    if (!selectedKbId) return;
    setMode("create");
    setEditTitle(prefill?.title ?? "未命名");
    setEditFolder(pageDir(selectedPath ?? "") || "");
    setEditContent(prefill?.content ?? "");
  };

  const startEdit = () => {
    if (!detail) return;
    setMode("edit");
    setEditFolder(pageDir(detail.path));
    // 完全 Markdown 化：frontmatter 一并放进正文编辑，保存时原样写入文件
    setEditContent(
      buildFrontmatterText({ title: detail.title, tags: detail.tags, summary: detail.summary })
        + "\n\n"
        + detail.content,
    );
  };

  const save = async () => {
    if (!selectedKbId) return;
    const raw = editContent;
    if (!raw.trim()) {
      toast("页面内容不能为空", "error");
      return;
    }
    setSaving(true);
    try {
      if (mode === "create") {
        // 文件名优先取输入框，否则从 frontmatter title / 首个一级标题推导
        const title = (editTitle.trim() || deriveTitleFromMarkdown(raw)).replace(/\.md$/i, "");
        const result = await createWikiPageAction(selectedKbId, {
          title,
          content: raw,
          folderPath: editFolder.trim(),
          raw,
        });
        await loadPages(selectedKbId);
        setMode("view");
        toast("页面已创建", "success");
        await openPage(result.path, result.slug);
      } else if (detail) {
        const fm = parseFrontmatterText(raw);
        await updateWikiPageAction(selectedKbId, detail.path, {
          title: fm.title?.trim() || detail.title,
          content: fm.body,
          summary: fm.summary,
          tags: fm.tags,
          raw,
        });
        await loadPages(selectedKbId);
        setMode("view");
        toast("页面已保存", "success");
        const fresh = await fetchWikiPageDetailAction(selectedKbId, detail.slug);
        if (fresh) {
          setDetail({
            ...fresh,
            created_at: fresh.created_at ?? fresh.updated_at,
            aliases: parseStringArray(fresh.aliases_json),
            in_links: parseStringArray(fresh.in_links_json),
            out_links: parseStringArray(fresh.out_links_json),
            tags: parseTags(fresh.page_metadata),
            frontmatter: parseFrontmatterObject(fresh.page_metadata),
            dangling_links: Array.isArray(fresh.dangling_links)
              ? fresh.dangling_links.filter((item): item is string => typeof item === "string")
              : [],
          });
        }
      }
    } catch (err) {
      toast((err as Error).message || "保存失败", "error");
    } finally {
      setSaving(false);
    }
  };

  const remove = async () => {
    if (!selectedKbId || !detail) return;
    try {
      await deleteWikiPageAction(selectedKbId, detail.path);
      toast("页面已删除", "success");
      setSelectedPath(null);
      setDetail(null);
      setMode("view");
      await loadPages(selectedKbId);
    } catch (err) {
      toast((err as Error).message || "删除失败", "error");
    }
  };

  const uploadImage = async (file: File | undefined) => {
    if (!file || !selectedKbId) return;
    setUploading(true);
    try {
      const formData = new FormData();
      formData.append("file", file);
      const result = await uploadWikiImageAction(selectedKbId, formData);
      insertAtCursor(`![${result.name}](${result.url})`);
      toast("图片已上传并插入", "success");
    } catch (err) {
      toast((err as Error).message || "图片上传失败", "error");
    } finally {
      setUploading(false);
      if (imageFileRef.current) imageFileRef.current.value = "";
    }
  };

  const insertAtCursor = (text: string) => {
    const el = contentRef.current;
    if (!el) {
      setEditContent((prev) => `${prev}${prev ? "\n\n" : ""}${text}`);
      return;
    }
    const start = el.selectionStart ?? editContent.length;
    const end = el.selectionEnd ?? editContent.length;
    const next = `${editContent.slice(0, start)}${text}${editContent.slice(end)}`;
    setEditContent(next);
    requestAnimationFrame(() => {
      el.focus();
      el.setSelectionRange(start + text.length, start + text.length);
    });
  };

  // ---------- 同义词表：加载 / 保存 / 删除 / 批量导入 ----------
  const openLexicon = async () => {
    if (!selectedKbId) return;
    setLexiconOpen(true);
    setLexiconImportNote(null);
    setLexiconLoading(true);
    try {
      setLexiconRows(await listKbLexiconAction(selectedKbId));
    } catch (err) {
      toast((err as Error).message || "同义词表加载失败", "error");
    } finally {
      setLexiconLoading(false);
    }
  };

  const saveLexiconEntry = async () => {
    if (!selectedKbId || lexiconSaving) return;
    const aliases = lexiconAliases.split(/[,，\t]/).map((s) => s.trim()).filter(Boolean);
    if (!lexiconTerm.trim() || !aliases.length) return;
    setLexiconSaving(true);
    try {
      await saveKbLexiconAction(selectedKbId, lexiconTerm.trim(), aliases);
      setLexiconTerm("");
      setLexiconAliases("");
      setLexiconRows(await listKbLexiconAction(selectedKbId));
      toast("同义组已保存，后续问答检索生效", "success");
    } catch (err) {
      toast((err as Error).message || "保存失败", "error");
    } finally {
      setLexiconSaving(false);
    }
  };

  const removeLexiconEntry = async (id: string) => {
    if (!selectedKbId) return;
    try {
      await deleteKbLexiconAction(selectedKbId, id);
      setLexiconRows((rows) => rows.filter((row) => row.id !== id));
    } catch (err) {
      toast((err as Error).message || "删除失败", "error");
    }
  };

  const importLexicon = async () => {
    if (!selectedKbId || !lexiconImportText.trim()) return;
    try {
      const result = await importKbLexiconAction(selectedKbId, lexiconImportText);
      setLexiconImportNote(
        `新增 ${result.added} · 更新 ${result.updated} · 跳过 ${result.skipped}${result.errors.length ? `（首条：${result.errors[0]}）` : ""}`,
      );
      setLexiconImportText("");
      setLexiconRows(await listKbLexiconAction(selectedKbId));
    } catch (err) {
      toast((err as Error).message || "导入失败", "error");
    }
  };

  const createFolder = async () => {
    if (!selectedKbId || !newFolderName.trim() || folderCreating) return;
    setFolderCreating(true);
    try {
      const name = await createWikiFolderAction(selectedKbId, newFolderName);
      setNewFolderOpen(false);
      setNewFolderName("");
      toast(`文件夹「${name}」已创建，可在「目录」中输入该路径新建页面`, "success");
    } catch (err) {
      toast((err as Error).message || "文件夹创建失败", "error");
    } finally {
      setFolderCreating(false);
    }
  };

  // 点击正文中的 [[双向链接]]：解析目标页面并打开，带锚点时滚到该小节
  const openWikiTarget = (targetRaw: string, anchor: string, alias: string) => {
    if (!targetRaw.trim()) return;
    const match = resolveWikiPage(pages, targetRaw);
    if (!match) {
      toast(`未找到页面「${alias || targetRaw}」`, "info");
      return;
    }
    void openPage(match.path).then(() => {
      if (anchor) scrollToHeading(anchor);
    });
  };

  const tree = useMemo(() => {
    const keyword = filter.trim().toLowerCase();
    const filtered = keyword
      ? pages.filter(
          (p) =>
            p.title.toLowerCase().includes(keyword) ||
            p.slug.toLowerCase().includes(keyword) ||
            p.summary.toLowerCase().includes(keyword) ||
            p.path.toLowerCase().includes(keyword) ||
            (p.tags ?? []).some((tag) => tag.toLowerCase().includes(keyword)),
        )
      : pages;
    // 按路径段构建层级目录树（支持多级子目录），根文件独立列出。
    const rootPages: WikiPageListItem[] = [];
    const rootFolders: TreeFolder[] = [];
    const byPath = new Map<string, TreeFolder>();
    for (const page of filtered) {
      const dir = pageDir(page.path);
      if (!dir) {
        rootPages.push(page);
        continue;
      }
      const segments = dir.split("/");
      let acc = "";
      for (let i = 0; i < segments.length; i++) {
        const seg = segments[i];
        const prev = acc;
        acc = prev ? `${prev}/${seg}` : seg;
        let node = byPath.get(acc);
        if (!node) {
          node = { name: seg, path: acc, depth: i + 1, children: [], pages: [] };
          byPath.set(acc, node);
          if (prev) byPath.get(prev)!.children.push(node);
          else rootFolders.push(node);
        }
      }
      byPath.get(acc)!.pages.push(page);
    }
    const sortFolders = (nodes: TreeFolder[]) => {
      nodes.sort((a, b) => a.name.localeCompare(b.name, "zh-CN"));
      for (const n of nodes) sortFolders(n.children);
    };
    sortFolders(rootFolders);
    return { rootPages, rootFolders };
  }, [pages, filter]);

  const countFolderPages = (node: TreeFolder): number =>
    node.pages.length + node.children.reduce((sum, c) => sum + countFolderPages(c), 0);

  // 正文中解析不到目标的 [[链接]]：按 Obsidian 未解析链接样式淡化显示。
  const danglingSet = useMemo(
    () => new Set((detail?.dangling_links ?? []).map((item) => item.trim())),
    [detail],
  );
  const isUnresolvedLink = useCallback(
    (target: string, alias: string) => danglingSet.has(alias.trim()) || danglingSet.has(target.trim()),
    [danglingSet],
  );

  const toggleFolder = (path: string) =>
    setCollapsedFolders((prev) => {
      const next = new Set(prev);
      if (next.has(path)) next.delete(path);
      else next.add(path);
      return next;
    });

  // 递归渲染层级目录树：一级目录 → 二级目录 → 文件，逐级缩进。
  const renderFolder = (node: TreeFolder): React.ReactNode => {
    const collapsed = collapsedFolders.has(node.path);
    const total = countFolderPages(node);
    const folderIndent = 8 + (node.depth - 1) * 16;
    const pageIndent = 8 + node.depth * 16;
    return (
      <div key={node.path}>
        <button className="kb-wb-folder" style={{ paddingLeft: folderIndent }} onClick={() => toggleFolder(node.path)}>
          <span className={`kb-wb-caret${collapsed ? "" : " open"}`}>
            <NavIcon name="chevron-right" size={12} />
          </span>
          {node.name}
          <span className="kb-wb-count">{total}</span>
        </button>
        {!collapsed && (
          <>
            {node.children.map(renderFolder)}
            {node.pages.map((page) => (
              <button
                key={page.path}
                className={`kb-wb-page${selectedPath === page.path ? " active" : ""}`}
                style={{ paddingLeft: pageIndent }}
                onClick={() => void openPage(page.path)}
              >
                {page.title}
              </button>
            ))}
          </>
        )}
      </div>
    );
  };

  // ---------- 首页模式：Pi 原生对话（跨全部知识库） ----------
  if (!kbId) {
    return (
      <div className="page kb-home-chat-page">
        <div className="kb-home-chat-body">
          {/* 入口模式：输入问题点发送后跳转独立对话页（?kb=<所选知识库，未选择时为 all> + ?q= 自动发送） */}
          <KnowledgeChatPage
            kb={ALL_KNOWLEDGE_BASE}
            entryOnly
            onLaunch={(question, kbId, attachments) => {
              // 上传的附件经 sessionStorage 带入对话页，随首条消息一并发送（数组，兼容旧单对象读取）。
              if (attachments?.length) {
                sessionStorage.setItem(KB_PENDING_ATTACHMENT_KEY, JSON.stringify(attachments));
              }
              router.push(`/knowledge-base/chat?kb=${encodeURIComponent(kbId)}&q=${encodeURIComponent(question)}`);
            }}
          />
        </div>
      </div>
    );
  }

  // ---------- 知识库详情模式：三栏工作台 ----------
  return (
    <div className="kb-workbench-shell">
      <div className="kb-workbench">
        {/* 左：目录结构树 */}
        <aside className="kb-wb-tree">
          {/* 工具栏：左侧常驻搜索输入栏，右侧「更多操作」下拉（新建文件 / 新建文件夹） */}
          <div className="kb-wb-toolbar">
            <div className="kb-wb-filter-wrap">
              <NavIcon name="search" size={14} />
              <input
                className="input kb-wb-filter"
                placeholder="搜索页面…"
                aria-label="搜索页面"
                value={filter}
                onChange={(e) => setFilter(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Escape") setFilter("");
                }}
              />
            </div>
            <div className="kb-wb-more" ref={moreRef}>
              <button
                type="button"
                className="btn sm kb-wb-more-btn"
                title="更多操作"
                aria-label="更多操作"
                aria-haspopup="menu"
                aria-expanded={moreOpen}
                onClick={() => setMoreOpen((v) => !v)}
              >
                <NavIcon name="more" size={18} />
              </button>
              {moreOpen && (
                <div className="kb-wb-more-menu" role="menu" aria-label="更多操作">
                  <button
                    type="button"
                    role="menuitem"
                    className="kb-wb-more-item"
                    onClick={() => { setMoreOpen(false); startCreate(); }}
                  >
                    <NavIcon name="file" size={14} />
                    新建文件
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    className="kb-wb-more-item"
                    onClick={() => { setMoreOpen(false); setNewFolderOpen(true); setNewFolderName(""); }}
                  >
                    <NavIcon name="folder" size={14} />
                    新建文件夹
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    className="kb-wb-more-item"
                    onClick={() => { setMoreOpen(false); void openLexicon(); }}
                  >
                    <NavIcon name="sparkles" size={14} />
                    同义词表
                  </button>
                </div>
              )}
            </div>
          </div>
          {newFolderOpen && (
            <div className="kb-wb-folder-form">
              <input
                className="input"
                autoFocus
                value={newFolderName}
                onChange={(e) => setNewFolderName(e.target.value)}
                placeholder="文件夹名称"
                onKeyDown={(e) => {
                  if (e.key === "Enter") void createFolder();
                  if (e.key === "Escape") setNewFolderOpen(false);
                }}
              />
              <div className="kb-wb-folder-form-actions">
                <button className="btn sm" onClick={() => setNewFolderOpen(false)}>取消</button>
                <button className="btn sm primary" disabled={folderCreating || !newFolderName.trim()} onClick={() => void createFolder()}>
                  {folderCreating ? "创建中…" : "创建"}
                </button>
              </div>
            </div>
          )}
          <div className="kb-wb-tree-scroll">
            {pages.length === 0 ? (
              <div className="kb-wb-empty">暂无页面。可在左侧「新建文件」创建。</div>
            ) : (
              <>
                {tree.rootPages.map((page) => (
                  <button
                    key={page.path}
                    className={`kb-wb-page kb-wb-page-root${selectedPath === page.path ? " active" : ""}`}
                    style={{ paddingLeft: 8 }}
                    onClick={() => void openPage(page.path)}
                  >
                    {page.title}
                  </button>
                ))}
                {tree.rootFolders.map(renderFolder)}
              </>
            )}
          </div>
        </aside>

        {/* 中：文件内容展示 */}
        <main className="kb-wb-content">
          {mode === "view" && !detail && (
            <div className="kb-wb-overview">
              <h2 className="kb-panel-title">{selectedKb?.name ?? "知识库"}</h2>
              <div className="kb-meta-grid">
                <div className="kb-meta-item"><span>关联项目</span><b>{selectedKb?.project_name ?? (selectedKb?.is_global ? "全局知识" : "未关联项目")}</b></div>
                <div className="kb-meta-item"><span>全局模式</span><b>{selectedKb?.is_global ? "已开启（所有项目可检索）" : "未开启"}</b></div>
                <div className="kb-meta-item"><span>类型</span><b>{selectedKb?.category === "online" ? "在线知识库" : "本地 wiki"}</b></div>
                <div className="kb-meta-item"><span>路径</span><b>{selectedKb?.path || "—"}</b></div>
                <div className="kb-meta-item"><span>页面</span><b>{pages.length} 页</b></div>
              </div>
              <p className="hint" style={{ marginTop: 14 }}>
                左侧选择页面浏览；编辑后的内容供用例生成检索增强。
              </p>
            </div>
          )}

          {(mode === "create" || mode === "edit") && (
            <div className="wiki-editor">
              <div className="wiki-editor-head">
                <h2 className="kb-panel-title">{mode === "create" ? "新建页面" : "编辑页面"}</h2>
                <span className="hint">{mode === "edit" ? detail?.path : "写入知识库 vault 文件并同步入库"}</span>
              </div>
              <div className="wiki-editor-toolbar">
                <button className="btn sm" disabled={uploading} onClick={() => imageFileRef.current?.click()}>
                  {uploading ? "上传中…" : <><NavIcon name="image" size={13} /> 上传图片</>}
                </button>
                <span className="hint" style={{ flex: 1 }}>图片会插入到光标位置。</span>
                <button className="btn" onClick={() => setMode("view")}>取消</button>
                <button className="btn primary" disabled={saving} onClick={() => void save()}>{saving ? "保存中…" : "保存"}</button>
              </div>
              {/* 完全 Markdown 化：frontmatter 直接在正文中编辑，保存原样写入 vault 文件 */}
              <div className="wiki-editor-document">
                {mode === "create" && (
                  <div className="wiki-editor-file-row">
                    <label>文件名</label>
                    <input
                      className="input"
                      value={editTitle}
                      onChange={(e) => setEditTitle(e.target.value)}
                      placeholder="未命名"
                    />
                    <label>目录</label>
                    <input
                      className="input"
                      value={editFolder}
                      onChange={(e) => setEditFolder(e.target.value)}
                      placeholder="如：guide/（留空放根目录）"
                    />
                  </div>
                )}
                <textarea
                  ref={contentRef}
                  className="textarea wiki-editor-content"
                  value={editContent}
                  onChange={(e) => setEditContent(e.target.value)}
                  placeholder={"完全 Markdown 格式：可直接编辑顶部 frontmatter（title / tags / summary）与正文\n\n---\ntitle: 页面标题\ntags:\n  - 购票\nsummary: 一句话摘要\n---\n\n# 正文标题\n…"}
                  rows={20}
                />
              </div>
              <input
                ref={imageFileRef}
                type="file"
                hidden
                accept={IMAGE_ACCEPT}
                onChange={(e) => void uploadImage(e.target.files?.[0])}
              />
            </div>
          )}

          {mode === "view" && detail && (            <div className="wiki-viewer">
              <header className="wiki-viewer-head">
                <div className="wiki-viewer-title-row">
                  <h2 className="wiki-viewer-title">{detail.title}</h2>
                  <div className="kb-detail-badges">
                    <span className="badge plain">{typeLabel(detail.page_type)}</span>
                    <span className="badge plain">v{detail.version}</span>
                  </div>
                </div>
                <div className="wiki-viewer-toolbar">
                  <button className="btn sm" onClick={startEdit}>编辑</button>
                  <Popconfirm
                    triggerLabel="删除"
                    triggerClassName="btn sm danger"
                    triggerAriaLabel={`删除页面 ${detail.title}`}
                    title="删除页面"
                    message={`将删除「${detail.title}」及其文件与检索分块，确认删除吗？`}
                    danger
                    confirmText="删除"
                    onConfirm={() => void remove()}
                  />
                </div>
              </header>
              <div className="wiki-viewer-meta">
                <span className="kb-mono">{detail.slug}</span>
                <span>{detail.path}</span>
                <span>更新：{detail.updated_at}</span>
              </div>
              {/* Obsidian 风格笔记属性：标题 + 标签 + 全部 frontmatter 字段 */}
              {(() => {
                const props: Array<{ key: string; icon: "text" | "tag"; value: React.ReactNode }> = [];
                props.push({ key: "title", icon: "text", value: detail.frontmatter?.title || detail.title });
                if (detail.tags.length > 0)
                  props.push({
                    key: "tags",
                    icon: "tag",
                    value: (
                      <span className="wiki-viewer-prop-tags">
                        {detail.tags.map((tag) => (
                          <button
                            key={tag}
                            type="button"
                            className="kb-prop-tag"
                            onClick={() => setFilter(tag)}
                            title={`筛选标签 ${tag}`}
                          >
                            {tag}
                            <span className="kb-prop-tag-x" aria-hidden><NavIcon name="x" size={10} /></span>
                          </button>
                        ))}
                      </span>
                    ),
                  });
                for (const [key, value] of Object.entries(detail.frontmatter ?? {})) {
                  if (["title", "tags", "tag", "aliases", "alias", "summary"].includes(key.trim().toLowerCase())) continue;
                  props.push({ key, icon: "text", value });
                }
                if (detail.aliases.length > 0) props.push({ key: "aliases", icon: "text", value: detail.aliases.join("、") });
                return (
                  <div className="wiki-viewer-props">
                    {/* 可收起（默认收起）：标题行显示字段数，展开后才是属性行与添加入口 */}
                    <button
                      type="button"
                      className="wiki-viewer-props-toggle"
                      onClick={() => setPropsOpen((v) => !v)}
                      aria-expanded={propsOpen}
                    >
                      <span className="wiki-viewer-props-head">笔记属性</span>
                      <span className="wiki-viewer-props-count">{props.length}</span>
                      {/* 收起显示 >（可展开），展开显示 ˅（可收起）——对齐文件树的层级指示 */}
                      <NavIcon name={propsOpen ? "chevron-down" : "chevron-right"} size={15} />
                    </button>
                    {propsOpen && (
                      <>
                        {props.map((prop) => (
                          <div className="wiki-viewer-prop-row" key={prop.key}>
                            <span className="wiki-viewer-prop-key">
                              <NavIcon name={prop.icon} size={16} />
                              {prop.key}
                            </span>
                            <span className="wiki-viewer-prop-value">{prop.value}</span>
                          </div>
                        ))}
                        <button type="button" className="wiki-viewer-prop-add" onClick={startEdit} title="在编辑器中修改 frontmatter">
                          <NavIcon name="plus" size={12} /> 添加笔记属性
                        </button>
                      </>
                    )}
                  </div>
                );
              })()}
              <div className="wiki-viewer-content">
                <Markdown
                  source={stripFrontmatter(detail.content) || "（空页面）"}
                  onWikiLink={(target, anchor, alias) => openWikiTarget(target, anchor, alias)}
                  isUnresolved={isUnresolvedLink}
                />
              </div>
              {(detail.out_links.length > 0 || detail.in_links.length > 0) && (
                <div className="wiki-viewer-links">
                  {detail.out_links.length > 0 && (
                    <div className="wiki-viewer-link-group">
                      <span className="wiki-viewer-link-label">出链</span>
                      {detail.out_links.map((s) => (
                        <button
                          key={s}
                          className="kb-link-chip wiki-viewer-link-chip"
                          onClick={() => {
                            const target = pages.find((p) => p.slug === s);
                            if (target) void openPage(target.path);
                          }}
                        >
                          {detail.out_link_titles[s] ?? s}
                        </button>
                      ))}
                    </div>
                  )}
                  {detail.in_links.length > 0 && (
                    <div className="wiki-viewer-link-group">
                      <span className="wiki-viewer-link-label">入链</span>
                      {detail.in_links.map((s) => (
                        <button
                          key={s}
                          className="kb-link-chip wiki-viewer-link-chip"
                          onClick={() => {
                            const target = pages.find((p) => p.slug === s);
                            if (target) void openPage(target.path);
                          }}
                        >
                          {detail.in_link_titles[s] ?? s}
                        </button>
                      ))}
                    </div>
                  )}
                </div>
              )}
              {detail.dangling_links.length > 0 && (
                <div className="wiki-viewer-link-group wiki-viewer-dangling">
                  <span className="wiki-viewer-link-label">悬空链接</span>
                  {detail.dangling_links.map((target) => (
                    <button
                      key={target}
                      className="kb-link-chip kb-dangling-chip"
                      onClick={() => startCreate({ title: target, content: "" })}
                    >
                      <NavIcon name="plus" size={11} /> {target}
                    </button>
                  ))}
                </div>
              )}
            </div>
          )}
        </main>
      </div>

      {/* 同义词表管理（借鉴 Knowly 全局词表）：同义组在问答检索查询侧扩展召回，不重建索引 */}
      <Modal open={lexiconOpen} title="同义词表" onClose={() => setLexiconOpen(false)} width={560}>
        <p className="kb-lexicon-hint">
          查询里出现主词或任一别名时，检索会把组内其它写法一并纳入（如「业务流程 = 需求 操作
          总」），并在检索结果里标注同义映射。仅作用于本知识库的问答检索，保存即生效、无需重建索引。
        </p>
        <div className="kb-lexicon-list">
          {lexiconLoading ? (
            <div className="kb-wb-empty">加载中…</div>
          ) : lexiconRows.length === 0 ? (
            <div className="kb-wb-empty">暂无同义组。可在下方添加，或批量导入。</div>
          ) : (
            lexiconRows.map((row) => (
              <div key={row.id} className="kb-lexicon-row">
                <span className="kb-lexicon-term">{row.term}</span>
                <span className="kb-lexicon-aliases">= {row.aliases.join(" / ")}</span>
                <button
                  type="button"
                  className="icon-btn"
                  aria-label={`删除同义组 ${row.term}`}
                  title="删除"
                  onClick={() => void removeLexiconEntry(row.id)}
                >
                  <NavIcon name="x" size={13} />
                </button>
              </div>
            ))
          )}
        </div>
        <div className="kb-lexicon-form">
          <input
            className="input"
            value={lexiconTerm}
            onChange={(e) => setLexiconTerm(e.target.value)}
            placeholder="主词（如：业务流程）"
          />
          <input
            className="input"
            value={lexiconAliases}
            onChange={(e) => setLexiconAliases(e.target.value)}
            placeholder="别名，多个用逗号分隔（如：需求 操作 总，需求总纲）"
            onKeyDown={(e) => {
              if (e.key === "Enter") void saveLexiconEntry();
            }}
          />
          <button className="btn sm primary" disabled={lexiconSaving || !lexiconTerm.trim()} onClick={() => void saveLexiconEntry()}>
            {lexiconSaving ? "保存中…" : "添加"}
          </button>
        </div>
        <div className="kb-lexicon-import">
          <textarea
            className="input"
            rows={3}
            value={lexiconImportText}
            onChange={(e) => setLexiconImportText(e.target.value)}
            placeholder={"批量导入：每行「主词,别名,别名」，# 开头的行忽略\n如：公交卡,交通卡,卡证"}
          />
          <div className="kb-lexicon-import-actions">
            {lexiconImportNote && <span className="kb-lexicon-note">{lexiconImportNote}</span>}
            <button className="btn sm" disabled={!lexiconImportText.trim()} onClick={() => void importLexicon()}>
              批量导入
            </button>
          </div>
        </div>
      </Modal>
    </div>
  );
}
