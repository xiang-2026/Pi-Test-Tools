"use client";

import NavIcon from "@/components/layout/NavIcon";
import { useMemo, useState, useTransition } from "react";
import {
  flexRender,
  getCoreRowModel,
  useReactTable,
  type ColumnDef,
  type SortingState,
} from "@tanstack/react-table";
import Pagination from "@/components/ui/Pagination";
import Popconfirm from "@/components/ui/Popconfirm";
import Modal from "@/components/ui/Modal";
import EmptyFolder from "@/components/ui/EmptyFolder";
import EmptySearch from "@/components/ui/EmptySearch";
import DateRangePicker from "@/components/ui/DateRangePicker";
import { useToast } from "@/components/ui/Toast";
import ProjectDialog from "./ProjectDialog";
import { deleteProjectAction, fetchProjectsAction } from "@/actions/projects";
import { fetchKnowledgeOptionsAction, setProjectKnowledgeBasesAction } from "@/actions/knowledge";
import type { Page, Project } from "@/lib/types";
import type { KnowledgeOption } from "@/lib/queries";

const PAGE_SIZE = 5;

// 删除图标：统一使用 NavIcon 的 trash（线性垃圾桶，随按钮状态变色）
function TrashIcon() {
  return <NavIcon name="trash" size={14} />;
}

export default function ProjectsClient({ initial }: { initial: Page<Project> }) {
  const toast = useToast();
  const [data, setData] = useState<Page<Project>>(initial);
  const [keyword, setKeyword] = useState("");
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const [page, setPage] = useState(1);
  const [sorting, setSorting] = useState<SortingState>([{ id: "updated", desc: true }]);
  const [isPending, startTransition] = useTransition();

  const [editing, setEditing] = useState<Project | null>(null);
  const [dialogOpen, setDialogOpen] = useState(false);

  // 关联知识库弹窗
  const [kbOpen, setKbOpen] = useState(false);
  const [kbProject, setKbProject] = useState<Project | null>(null);
  const [kbOptions, setKbOptions] = useState<KnowledgeOption[]>([]);
  const [kbChecked, setKbChecked] = useState<Set<string>>(new Set());
  const [kbSaving, setKbSaving] = useState(false);

  const columns = useMemo<ColumnDef<Project>[]>(
    () => [
      { id: "id", header: "ID", accessorKey: "id", size: 100 },
      { id: "name", header: "项目名称", accessorKey: "name", size: 150 },
      { id: "members", header: "项目负责人", size: 170, enableSorting: false },
      { id: "kb", header: "关联知识库", size: 160, enableSorting: false },
      { id: "case_count", header: "关联用例数量", accessorKey: "case_count", size: 110 },
      { id: "updated", header: "更新时间", accessorKey: "updated_at", size: 165 },
      { id: "op", header: "操作", size: 130, enableSorting: false, enableResizing: false, enableHiding: false },
    ],
    [],
  );

  type Overrides = Partial<{ keyword: string; from: string; to: string; sorting: SortingState }>;

  const load = (nextPage = page, overrides?: Overrides) => {
    const useSorting = overrides?.sorting ?? sorting;
    startTransition(async () => {
      const res = await fetchProjectsAction({
        keyword: overrides?.keyword ?? keyword,
        updatedFrom: overrides?.from ?? from,
        updatedTo: overrides?.to ?? to,
        page: nextPage,
        pageSize: PAGE_SIZE,
        sort: useSorting.map((s) => ({ key: s.id, dir: s.desc ? "desc" : "asc" })),
      });
      setData(res);
      setPage(nextPage);
    });
  };

  const table = useReactTable({
    data: data.items,
    columns,
    state: { sorting },
    onSortingChange: (updater) => {
      const next = typeof updater === "function" ? updater(sorting) : updater;
      setSorting(next);
      load(1, { sorting: next });
    },
    manualSorting: true,
    enableColumnResizing: true,
    columnResizeMode: "onChange",
    enableMultiSort: true,
    getCoreRowModel: getCoreRowModel(),
    initialState: { columnPinning: { left: ["id"], right: ["op"] } },
  });

  const reset = () => {
    setKeyword("");
    setFrom("");
    setTo("");
    const def: SortingState = [{ id: "updated", desc: true }];
    setSorting(def);
    load(1, { keyword: "", from: "", to: "", sorting: def });
  };
  // 空态分流：有筛选 → 「筛选无结果」空态；无筛选 → 「暂无项目」引导空态
  const hasFilter = Boolean(keyword || from || to);

  const pinnedStyle = (pin: false | "left" | "right", start: number, after: number): React.CSSProperties | undefined =>
    pin === "left" ? { position: "sticky", left: start, zIndex: 2 } : pin === "right" ? { position: "sticky", right: after, zIndex: 2 } : undefined;

  const openKb = (p: Project) => {
    setKbProject(p);
    setKbChecked(new Set());
    setKbOpen(true);
    startTransition(async () => {
      const opts = await fetchKnowledgeOptionsAction();
      setKbOptions(opts);
      setKbChecked(new Set(opts.filter((o) => o.project_id === p.id).map((o) => o.id)));
    });
  };

  const toggleKb = (id: string) => {
    setKbChecked((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const saveKb = () => {
    if (!kbProject) return;
    setKbSaving(true);
    startTransition(async () => {
      await setProjectKnowledgeBasesAction(kbProject.id, [...kbChecked]);
      setKbSaving(false);
      setKbOpen(false);
      toast("知识库关联已更新", "success");
      load(page);
    });
  };

  const renderCell = (p: Project, col: string) => {
    switch (col) {
      case "id":
        return <span className="muted">{p.id}</span>;
      case "name":
        return p.name;
      case "members":
        return (
          <div className="cell-lines">
            {p.members.length ? p.members.map((m, i) => <span key={i}>{i + 1}.{m.role ? `[${m.role}] ` : ""}{m.name}</span>) : <span className="muted">-</span>}
          </div>
        );
      case "kb":
        return (
          <button
            className="link-btn kb-cell-link"
            onClick={() => openKb(p)}
            title={p.kb_names.length ? p.kb_names.join("、") : "未关联 · 点击设置"}
          >
            {p.kb_names.length
              ? `${p.kb_names.slice(0, 2).join("、")}${p.kb_names.length > 2 ? ` 等 ${p.kb_names.length} 个` : ""}`
              : "未关联 · 点击设置"}
          </button>
        );
      case "case_count":
        return p.case_count;
      case "updated":
        return <span className="muted">{p.updated_at}</span>;
      case "op":
        return (
          <div className="op-actions">
            <button className="btn sm" onClick={() => { setEditing(p); setDialogOpen(true); }}>编辑</button>
            <Popconfirm
              triggerLabel={<TrashIcon />}
              triggerClassName="btn sm danger"
              triggerAriaLabel={`删除项目 ${p.name}`}
              triggerTitle={`删除项目 ${p.name}`}
              title="删除"
              message={`确认删除${p.name}项目吗？`}
              danger
              confirmText="删除"
              onConfirm={() => {
                startTransition(async () => {
                  await deleteProjectAction(p.id);
                  toast("项目已删除", "success");
                  load(1);
                });
              }}
            />
          </div>
        );
      default:
        return null;
    }
  };

  const tableHead = (
    <thead>
      {table.getHeaderGroups().map((hg) => (
        <tr key={hg.id}>
          {hg.headers.map((header) => {
            const pin = header.column.getIsPinned();
            const sorted = header.column.getIsSorted();
            const canSort = header.column.getCanSort();
            return (
              <th
                key={header.id}
                colSpan={header.colSpan}
                className={`${pin ? "pinned-col" : ""}${canSort ? " sortable-th" : ""}`}
                style={{ width: header.getSize(), ...pinnedStyle(pin, header.column.getStart("left"), header.column.getAfter("right")) }}
                onClick={canSort ? header.column.getToggleSortingHandler() : undefined}
                aria-sort={sorted ? (sorted === "asc" ? "ascending" : "descending") : undefined}
              >
                <span className={`th-label${sorted ? " active" : ""}`}>
                  {flexRender(header.column.columnDef.header, header.getContext())}
                  {canSort && (
                    <>
                      {sorting.length > 1 && header.column.getSortIndex() >= 0 && (
                        <span className="th-sort-index">{header.column.getSortIndex() + 1}</span>
                      )}
                      <span className="th-caret" aria-hidden="true">
                        <NavIcon name={sorted === "asc" ? "chevron-up" : sorted === "desc" ? "chevron-down" : "sort"} size={12} />
                      </span>
                    </>
                  )}
                </span>
                {header.column.getCanResize() && (
                  <div
                    className={`th-resizer${header.column.getIsResizing() ? " resizing" : ""}`}
                    onMouseDown={header.getResizeHandler()}
                    onTouchStart={header.getResizeHandler()}
                    onClick={(e) => e.stopPropagation()}
                  />
                )}
              </th>
            );
          })}
        </tr>
      ))}
    </thead>
  );

  return (
    <div className="page page-fill">
      <div className="page-head">
        <div>
          <h1 className="page-title">项目管理</h1>
          <div className="page-sub">维护项目负责人、PRD 文档与知识库关联。</div>
        </div>
      </div>

      <div className="filter-bar">
        <div className="filter-item">
          <span>更新时间</span>
          <DateRangePicker
            from={from}
            to={to}
            ariaLabel="按更新时间筛选"
            onChange={(f, t) => {
              setFrom(f);
              setTo(t);
              load(1, { from: f, to: t });
            }}
          />
        </div>
        <div className="filter-item">
          <span>项目关键词</span>
          <input className="input" placeholder="输入项目关键词" value={keyword} onChange={(e) => setKeyword(e.target.value)} />
        </div>
        <button className="btn" onClick={reset}>重置</button>
        <button className="btn primary" disabled={isPending} onClick={() => load(1)}>搜索</button>
        {/* 操作组独占第二行并保持右对齐（flex-basis:100% 强制换行，位置仍在右侧） */}
        <div className="filter-actions">
          <button className="btn primary filter-row2-create" onClick={() => { setEditing(null); setDialogOpen(true); }}>新建项目</button>
        </div>
      </div>

      <div className="card">
        <div className="table-wrap">
          {data.items.length === 0 ? (
            <>
              {/* 空态：表头照常渲染，内容放独立空态层（colSpan 行的居中点会落在
                  整表中心而非可视区中心，水平偏右） */}
              <table className="data" style={{ tableLayout: "fixed", minWidth: table.getTotalSize() }}>
                {tableHead}
              </table>
              <div className="table-empty">
                {hasFilter ? (
                  <EmptySearch
                    keyword={keyword}
                    entity="项目"
                    filters={[
                      ...(keyword ? [{ key: "keyword", label: `关键词：${keyword}`, onRemove: () => { setKeyword(""); load(1, { keyword: "" }); } }] : []),
                      ...(from ? [{ key: "from", label: `开始于 ${from}`, onRemove: () => { setFrom(""); load(1, { from: "" }); } }] : []),
                      ...(to ? [{ key: "to", label: `结束于 ${to}`, onRemove: () => { setTo(""); load(1, { to: "" }); } }] : []),
                    ]}
                    onReset={reset}
                  />
                ) : (
                  <EmptyFolder
                    title="暂无项目"
                    subtitle="新建一个项目，开始沉淀需求与用例"
                    actions={[
                      { label: "新建项目", icon: "doc", color: "#3d7fff", onClick: () => { setEditing(null); setDialogOpen(true); } },
                    ]}
                  />
                )}
              </div>
            </>
          ) : (
            <table className="data" style={{ tableLayout: "fixed", minWidth: table.getTotalSize() }}>
              {tableHead}
              <tbody>
                {table.getRowModel().rows.map((row) => (
                  <tr key={row.id}>
                    {row.getVisibleCells().map((cell) => {
                      const pin = cell.column.getIsPinned();
                      return (
                        <td
                          key={cell.id}
                          className={pin ? "pinned-col" : ""}
                          style={{ width: cell.column.getSize(), ...pinnedStyle(pin, cell.column.getStart("left"), cell.column.getAfter("right")) }}
                        >
                          {renderCell(row.original, cell.column.id)}
                        </td>
                      );
                    })}
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
        <Pagination page={page} totalPages={data.totalPages} onChange={(p) => load(p)} />
      </div>

      <ProjectDialog open={dialogOpen} initial={editing} onClose={() => setDialogOpen(false)} onSaved={() => load(page)} />

      <Modal
        open={kbOpen}
        title={`关联知识库 · ${kbProject?.name ?? ""}`}
        onClose={() => setKbOpen(false)}
        width={480}
        footer={
          <>
            <button className="btn" onClick={() => setKbOpen(false)}>取消</button>
            <button className="btn primary" disabled={kbSaving} onClick={saveKb}>{kbSaving ? "保存中…" : "确认"}</button>
          </>
        }
      >
        {kbOptions.length === 0 ? (
          <div className="empty"><div className="big"><NavIcon name="book" size={26} /></div>暂无知识库，请先在「知识库管理」中创建。</div>
        ) : (
          <div className="kb-check-list">
            {kbOptions.map((o) => (
              <label key={o.id} className="kb-check-row">
                <input type="checkbox" checked={kbChecked.has(o.id)} onChange={() => toggleKb(o.id)} />
                <span className="kb-check-name">{o.name}</span>
                {o.project_name && o.project_id !== kbProject?.id && (
                  <span className="muted">已关联：{o.project_name}（勾选将改为关联当前项目）</span>
                )}
              </label>
            ))}
          </div>
        )}
        <p className="hint">勾选的知识库将关联到当前项目；一个知识库同一时间仅关联一个项目。</p>
      </Modal>
    </div>
  );
}
