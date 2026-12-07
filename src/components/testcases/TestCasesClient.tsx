"use client";

import { useEffect, useMemo, useRef, useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import {
  flexRender,
  getCoreRowModel,
  useReactTable,
  type ColumnDef,
  type SortingState,
  type VisibilityState,
} from "@tanstack/react-table";
import Pagination from "@/components/ui/Pagination";
import Popconfirm from "@/components/ui/Popconfirm";
import { PriorityBadge } from "@/components/ui/Badge";
import { useToast } from "@/components/ui/Toast";
import ComboboxSelect from "@/components/ui/Combobox";
import NavIcon from "@/components/layout/NavIcon";
import Checkbox from "@/components/ui/Checkbox";
import EmptyFolder from "@/components/ui/EmptyFolder";
import EmptySearch from "@/components/ui/EmptySearch";
import DateRangePicker from "@/components/ui/DateRangePicker";
import CaseDialog from "./CaseDialog";
import ExportDialog from "./ExportDialog";
import { deleteTestCaseAction, fetchAllTestCaseIdsAction, fetchTestCasesAction, nextTestCaseIdAction } from "@/actions/testcases";
import type { Page, Project, TestCase, TestCaseRow } from "@/lib/types";

const PAGE_SIZE = 5;

/** 单元格内容最多展示 6 行（上限与行高取自 globals.css 的 --case-cell-lines / --case-steps-line / --case-steps-gap）。
    清单按整条截断（不切半行），超出时右下角以「…」占位。 */
function Clamp({ children }: { children: React.ReactNode }) {
  const ref = useRef<HTMLDivElement | null>(null);
  const [clipped, setClipped] = useState(false);
  // 记录上次测量时的可用宽度：仅列宽变化才重算，避免「设置高度 → 触发 resize → 再测量」的循环
  const widthRef = useRef(-1);

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    widthRef.current = -1;

    const measure = () => {
      const width = el.clientWidth;
      if (!width || width === widthRef.current) return;
      widthRef.current = width;

      const css = getComputedStyle(el);
      const line = parseFloat(css.getPropertyValue("--case-steps-line")) || 18.6;
      const gap = parseFloat(css.getPropertyValue("--case-steps-gap")) || 5;
      const maxLines = parseFloat(css.getPropertyValue("--case-cell-lines")) || 6;

      const items = Array.from(el.querySelectorAll("li"));
      let lines = 0;
      let height = 0;
      let kept = 0;
      for (const li of items) {
        const h = li.getBoundingClientRect().height || line;
        const itemLines = Math.max(1, Math.round(h / line));
        if (lines + itemLines > maxLines) break;
        lines += itemLines;
        height += h + (kept ? gap : 0);
        kept += 1;
      }

      if (kept >= items.length) {
        el.style.maxHeight = "";
        setClipped(false);
        return;
      }
      // 首条自身就超过上限时至少保留一条，按行数上限硬裁
      el.style.maxHeight = `${kept ? height : maxLines * line}px`;
      setClipped(true);
    };

    measure();
    if (typeof ResizeObserver === "undefined") return;
    // 列宽拖拽 / 窗口缩放都会改变换行行数，需要重新测量
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [children]);

  return (
    <div ref={ref} className={`cell-clamp${clipped ? " is-clipped" : ""}`}>
      {children}
      <span className="cell-clamp-more" aria-hidden="true">…</span>
    </div>
  );
}

/** 单元格内的编号清单：序号单独成列（等宽数字、弱色），正文悬挂缩进，比「1.xxx」连排更好读 */
function StepList({ items }: { items: string[] }) {
  if (!items.length) return <span className="muted">—</span>;
  return (
    <Clamp>
      <ol className="cell-steps">
        {items.map((t, i) => (
          <li key={i}>{t}</li>
        ))}
      </ol>
    </Clamp>
  );
}

export default function TestCasesClient({ initial, projects, initialProjectId = "" }: { initial: Page<TestCaseRow>; projects: Project[]; initialProjectId?: string }) {
  const toast = useToast();
  const router = useRouter();
  const [data, setData] = useState(initial);
  const [projectId, setProjectId] = useState(initialProjectId);
  const [keyword, setKeyword] = useState("");
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const [page, setPage] = useState(1);
  const [sorting, setSorting] = useState<SortingState>([{ id: "updated", desc: true }]);
  const [columnVisibility, setColumnVisibility] = useState<VisibilityState>({});
  const [selected, setSelected] = useState<string[]>([]);
  const [, startTransition] = useTransition();

  const [editing, setEditing] = useState<TestCaseRow | null>(null);
  // 「新增用例」：生成空白用例（ID 由项目序号推导）后交给编辑弹窗
  const [creating, setCreating] = useState<(TestCase & { project_id: string }) | null>(null);
  const [removeId, setRemoveId] = useState<string | null>(null);
  const [exportOpen, setExportOpen] = useState(false);
  // 行内操作按钮的 ref，供删除的二次确认气泡锚定
  const rowBtnRefs = useRef<Record<string, HTMLButtonElement | null>>({});

  const columns = useMemo<ColumnDef<TestCaseRow>[]>(
    () => [
      { id: "select", header: "", size: 44, enableSorting: false, enableResizing: false, enableHiding: false },
      { id: "id", header: "ID", accessorKey: "id", size: 112 },
      { id: "name", header: "用例描述/标题", accessorKey: "name", size: 210 },
      { id: "module", header: "所属模块", accessorKey: "module", size: 135 },
      { id: "pre", header: "前置条件", size: 240, enableSorting: false },
      { id: "steps", header: "操作步骤", size: 285, enableSorting: false },
      { id: "expected", header: "预期结果", size: 280, enableSorting: false },
      { id: "priority", header: "等级", accessorKey: "priority", size: 84 },
      { id: "project", header: "关联项目", accessorKey: "project_name", size: 132 },
      { id: "updated", header: "更新时间", accessorKey: "updated_at", size: 156 },
      { id: "op", header: "操作", size: 118, enableSorting: false, enableResizing: false, enableHiding: false },
    ],
    [],
  );

  type Overrides = Partial<{ projectId: string; keyword: string; from: string; to: string; sorting: SortingState }>;

  const load = (nextPage = page, overrides?: Overrides) => {
    const useSorting = overrides?.sorting ?? sorting;
    startTransition(async () => {
      const res = await fetchTestCasesAction({
        projectId: overrides?.projectId ?? projectId,
        keyword: overrides?.keyword ?? keyword,
        updatedFrom: overrides?.from ?? from,
        updatedTo: overrides?.to ?? to,
        page: nextPage,
        pageSize: PAGE_SIZE,
        sort: useSorting.map((s) => ({ key: s.id, dir: s.desc ? "desc" : "asc" })),
      });
      setData(res);
      setPage(nextPage);
      setSelected([]);
    });
  };

  const table = useReactTable({
    data: data.items,
    columns,
    state: { sorting, columnVisibility },
    onSortingChange: (updater) => {
      const next = typeof updater === "function" ? updater(sorting) : updater;
      setSorting(next);
      load(1, { sorting: next });
    },
    onColumnVisibilityChange: (updater) => {
      setColumnVisibility(typeof updater === "function" ? updater(columnVisibility) : updater);
    },
    manualSorting: true,
    enableColumnResizing: true,
    columnResizeMode: "onChange",
    enableMultiSort: true,
    getCoreRowModel: getCoreRowModel(),
    // 仅冻结左侧 ID / 用例描述；操作列随内容一起横向滚动（不再固定在右侧）
    initialState: { columnPinning: { left: ["select", "id", "name"] } },
  });

  const reset = () => {
    setProjectId(""); setKeyword(""); setFrom(""); setTo("");
    const def: SortingState = [{ id: "updated", desc: true }];
    setSorting(def);
    load(1, { projectId: "", keyword: "", from: "", to: "", sorting: def });
  };

  const allChecked = data.items.length > 0 && data.items.every((c) => selected.includes(c.id));
  // 空态分流：有筛选 → 「筛选无结果」空态；无筛选 → 「暂无用例」引导空态
  const hasFilter = Boolean(projectId || keyword || from || to);
  const toggleAll = (checked: boolean) => setSelected(checked ? data.items.map((c) => c.id) : []);
  const toggleOne = (id: string) => setSelected((s) => (s.includes(id) ? s.filter((x) => x !== id) : [...s, id]));

  const openCreate = () => {
    // 归属项目优先取当前筛选的项目，未筛选时取第一个项目
    const pid = projectId || projects[0]?.id || "";
    if (!pid) return toast("请先在「项目管理」中创建项目", "error");
    startTransition(async () => {
      try {
        const id = await nextTestCaseIdAction(pid);
        setCreating({
          id,
          name: "",
          module: "",
          linked_test_point_ids: [],
          priority: "P1",
          preconditions: [],
          steps: [{ step: 1, action: "", expected: "" }],
          test_data: {},
          postconditions: [],
          status: "draft",
          version: 1,
          project_id: pid,
        });
      } catch (err) {
        toast((err as Error).message || "无法新增用例", "error");
      }
    });
  };

  // z 默认 2，表头传 5：表头整体吸顶（z-index 3），冻结列必须再高一层，否则会被非冻结表头盖住
  const pinnedStyle = (pin: false | "left" | "right", start: number, after: number, z = 2): React.CSSProperties | undefined =>
    pin === "left"
      ? { position: "sticky", left: start, zIndex: z }
      : pin === "right"
        ? { position: "sticky", right: after, zIndex: z }
        : undefined;

  // 冻结列的类名带方向：左侧列在右边缘画分隔阴影，右侧列在左边缘画
  const pinClass = (pin: false | "left" | "right") =>
    pin === "left" ? "pinned-col pinned-left" : pin === "right" ? "pinned-col pinned-right" : "";

  const renderCell = (c: TestCaseRow, col: string) => {
    switch (col) {
      case "select":
        return <Checkbox checked={selected.includes(c.id)} onChange={() => toggleOne(c.id)} ariaLabel={`选择用例 ${c.id}`} />;
      case "id":
        return <span className="cell-id">{c.display_id}</span>;
      case "name":
        return <div className="cell-title" title={c.name}>{c.name}</div>;
      case "module":
        return c.module ? <span className="cell-chip">{c.module}</span> : <span className="muted">—</span>;
      case "pre":
        return <StepList items={c.preconditions} />;
      case "steps":
        return <StepList items={c.steps.map((s) => s.action)} />;
      case "expected":
        return <StepList items={c.steps.map((s) => s.expected)} />;
      case "priority":
        return <PriorityBadge value={c.priority} />;
      case "project":
        return <span className="cell-project" title={c.project_name}><i aria-hidden="true" />{c.project_name || "—"}</span>;
      case "updated":
        return <span className="cell-time">{c.updated_at}</span>;
      case "op":
        // 操作项直接平铺在行内（原为「操作 ▾」下拉）；删除用图标按钮
        return (
          <div className="op-actions">
            <button className="btn sm ghost" onClick={() => setEditing(c)}>编辑</button>
            <button
              className="btn sm ghost danger"
              ref={(el) => { rowBtnRefs.current[`del:${c.id}`] = el; }}
              aria-label={`删除用例 ${c.display_id}`}
              title="删除用例"
              onClick={() => setRemoveId(c.id)}
            >
              <NavIcon name="trash" size={14} />
            </button>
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
            const isSelect = header.column.id === "select";
            return (
              <th
                key={header.id}
                colSpan={header.colSpan}
                className={`${pinClass(pin)}${canSort ? " sortable-th" : ""}`}
                style={{ width: header.getSize(), ...pinnedStyle(pin, header.column.getStart("left"), header.column.getAfter("right"), 5) }}
                onClick={canSort ? header.column.getToggleSortingHandler() : undefined}
                aria-sort={sorted ? (sorted === "asc" ? "ascending" : "descending") : undefined}
              >
                {isSelect ? (
                  <Checkbox checked={allChecked} indeterminate={selected.length > 0 && !allChecked} onChange={toggleAll} ariaLabel="全选当前页" />
                ) : (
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
                )}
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
          <h1 className="page-title">用例管理</h1>
          <div className="page-sub">筛选、编辑、导出测试用例，或从生产结果重新落库。</div>
        </div>
      </div>

      <div className="filter-bar cases-filter">
        <div className="filter-item">
          <span>项目</span>
          <ComboboxSelect
            value={projectId}
            onChange={setProjectId}
            options={[{ value: "", label: "全部项目" }, ...projects.map((x) => ({ value: x.id, label: x.name }))]}
            ariaLabel="按项目筛选"
          />
        </div>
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
        {/* 关键词筛选与项目/时间同排：input 弹性伸缩吸收剩余宽度，窄屏（<1000px）才换行 */}
        <div className="filter-item filter-keyword">
          <span>关键词</span>
          <input className="input" placeholder="用例描述关键词" value={keyword} onChange={(e) => setKeyword(e.target.value)} />
        </div>
        <button className="btn" onClick={reset}>重置</button>
        <button className="btn primary" onClick={() => load(1)}>搜索</button>
        {/* 操作组与筛选控件同排、贴行尾（与项目管理一致）；窄屏空间不足时整组换行仍靠右 */}
        <div className="filter-actions is-inline">
          <button className="btn primary filter-row2-create" onClick={openCreate}>
            <NavIcon name="plus" size={14} />
            新增
          </button>
          <button className="btn filter-row2-export" onClick={() => setExportOpen(true)}>用例导出</button>
        </div>
      </div>

      <div className="card cases-card">
        <div className="table-wrap">
          {data.items.length === 0 ? (
            <>
              {/* 空态：表头照常渲染，内容放独立空态层——colSpan 行的居中点
                  落在整表（min-width 超出可视区）中心而非可视区中心，水平会偏右 */}
              <table className="data cases-table" style={{ tableLayout: "fixed", minWidth: table.getTotalSize() }}>
                {tableHead}
              </table>
              <div className="table-empty">
                {hasFilter ? (
                  <EmptySearch
                    keyword={keyword}
                    entity="用例"
                    filters={[
                      ...(projectId
                        ? [{ key: "project", label: `项目：${projects.find((p) => p.id === projectId)?.name ?? projectId}`, onRemove: () => { setProjectId(""); load(1, { projectId: "" }); } }]
                        : []),
                      ...(keyword ? [{ key: "keyword", label: `关键词：${keyword}`, onRemove: () => { setKeyword(""); load(1, { keyword: "" }); } }] : []),
                      ...(from ? [{ key: "from", label: `开始于 ${from}`, onRemove: () => { setFrom(""); load(1, { from: "" }); } }] : []),
                      ...(to ? [{ key: "to", label: `结束于 ${to}`, onRemove: () => { setTo(""); load(1, { to: "" }); } }] : []),
                    ]}
                    onReset={reset}
                  />
                ) : (
                  <EmptyFolder
                    title="暂无用例"
                    subtitle="从需求生成测试用例，或手动新增一条"
                    actions={[
                      { label: "用例生成", icon: "doc", color: "#3d7fff", onClick: () => router.push("/production") },
                      { label: "新增用例", icon: "note", color: "#35d0a5", onClick: openCreate },
                    ]}
                  />
                )}
              </div>
            </>
          ) : (
            <table className="data cases-table" style={{ tableLayout: "fixed", minWidth: table.getTotalSize() }}>
              {tableHead}
              <tbody>
                {table.getRowModel().rows.map((row) => (
                  <tr key={row.id} data-selected={selected.includes(row.original.id) ? "true" : undefined}>
                    {row.getVisibleCells().map((cell) => {
                      const pin = cell.column.getIsPinned();
                      return (
                        <td
                          key={cell.id}
                          className={pinClass(pin)}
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

      <CaseDialog
        open={editing !== null || creating !== null}
        initial={editing ?? creating}
        mode={creating ? "create" : "edit"}
        onClose={() => { setEditing(null); setCreating(null); }}
        onSaved={() => load(page)}
      />
      <ExportDialog
        open={exportOpen}
        selectedIds={selected}
        pageIds={data.items.map((c) => c.id)}
        total={data.total}
        loadAllIds={() =>
          fetchAllTestCaseIdsAction({
            projectId: projectId || undefined,
            keyword,
            updatedFrom: from,
            updatedTo: to,
          })
        }
        onClose={() => setExportOpen(false)}
      />

      <Popconfirm
        open={removeId !== null}
        anchorEl={removeId ? rowBtnRefs.current[`del:${removeId}`] ?? null : null}
        title="删除用例"
        message="删除后不可恢复，确认删除该条测试用例吗？"
        danger
        confirmText="删除"
        onOpenChange={(o) => { if (!o) setRemoveId(null); }}
        onConfirm={() => {
          const id = removeId!;
          setRemoveId(null);
          startTransition(async () => {
            await deleteTestCaseAction(id);
            toast("用例已删除", "success");
            load(page);
          });
        }}
      />

    </div>
  );
}
