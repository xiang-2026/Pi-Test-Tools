"use client";
// Lucian UX/UI Prompt #030 · MIT License (c) 2026 Seokwoeee · https://lucianlabs.dev/uxui-prompt/#030
// Date range calendar：按下开始日期后范围光带跟随光标，按下结束日期锁定；切换月份时日期网格横滑。
// 移植适配：原 demo 内嵌面板改为「触发按钮 + 弹出面板」；作为「更新时间」筛选用途允许选择过去日期（原 demo 为订房场景禁用）。
import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from "react";

type YM = { y: number; m: number };
type Cell = { k: number; d: number };

const MONTHS = ["1月", "2月", "3月", "4月", "5月", "6月", "7月", "8月", "9月", "10月", "11月", "12月"];
const WEEKS = ["日", "一", "二", "三", "四", "五", "六"];

const keyOf = (d: Date) => d.getFullYear() * 10000 + d.getMonth() * 100 + d.getDate();
const dateOf = (k: number) => new Date(Math.floor(k / 10000), Math.floor(k / 100) % 100, k % 100);
const isoOf = (k: number) => {
  const d = dateOf(k);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
};
const keyFromIso = (s: string) => {
  const [y, m, d] = s.split("-").map(Number);
  // keyOf 的月份是 0-based（getMonth），ISO 字符串是 1-based，需减 1
  return y * 10000 + (m - 1) * 100 + d;
};
const labelOf = (k: number) => {
  const d = dateOf(k);
  return `${d.getMonth() + 1}月${d.getDate()}日 周${WEEKS[d.getDay()]}`;
};
/**
 * 一个月的日期格：按实际所需周数生成（5 周或 6 周），非本月日期 k 为 0。
 * 固定 42 格会让 5 行的月份在底部空出一整行，弹窗高度白占一截。
 */
function monthCells({ y, m }: YM): Cell[] {
  const first = new Date(y, m, 1).getDay();
  const n = new Date(y, m + 1, 0).getDate();
  const total = Math.ceil((first + n) / 7) * 7;
  const cells: Cell[] = [];
  for (let i = 0; i < total; i++) {
    const d = i - first + 1;
    cells.push(d >= 1 && d <= n ? { k: y * 10000 + m * 100 + d, d } : { k: 0, d: 0 });
  }
  return cells;
}

/** 单行日期格高度（34px 按钮 + 1px 行距），与 globals.css 中 .u030-d 尺寸保持一致。 */
const ROW_PX = 35;

export default function DateRangePicker({
  from,
  to,
  onChange,
  ariaLabel,
}: {
  from: string;
  to: string;
  onChange: (from: string, to: string) => void;
  ariaLabel?: string;
}) {
  const [open, setOpen] = useState(false);
  const [today] = useState(() => {
    const t = new Date();
    return new Date(t.getFullYear(), t.getMonth(), t.getDate());
  });
  // 视图：cur 当前月份；切月时 prev 保留 460ms 承接滑出动画（与原 demo 的双网格时序一致）
  const [view, setView] = useState<{ cur: YM; prev: YM | null; dir: number }>(() => {
    const base = from ? dateOf(keyFromIso(from)) : today;
    return { cur: { y: base.getFullYear(), m: base.getMonth() }, prev: null, dir: 0 };
  });
  const [start, setStart] = useState<number | null>(null);
  const [end, setEnd] = useState<number | null>(null);
  const [hover, setHover] = useState<number | null>(null);
  const [focusKey, setFocusKey] = useState<number | null>(null);

  const rootRef = useRef<HTMLDivElement>(null);
  const viewRef = useRef<HTMLDivElement>(null);
  // 键盘移动后的落点：渲染完成后聚焦（跨月时需等新网格挂载）
  const pendingFocus = useRef<number | null>(null);

  // 打开时用外部 from/to 播种内部选择状态
  useEffect(() => {
    if (!open) return;
    const s = from ? keyFromIso(from) : null;
    const e = to ? keyFromIso(to) : null;
    const base = dateOf(s ?? keyOf(today));
    setView({ cur: { y: base.getFullYear(), m: base.getMonth() }, prev: null, dir: 0 });
    setStart(s);
    setEnd(e);
    setHover(null);
    setFocusKey(null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  // 外点关闭 + Esc 关闭
  useEffect(() => {
    if (!open) return;
    const onDoc = (e: MouseEvent) => {
      if (!rootRef.current?.contains(e.target as Node)) setOpen(false);
    };
    const onEsc = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    document.addEventListener("mousedown", onDoc);
    document.addEventListener("keydown", onEsc);
    return () => {
      document.removeEventListener("mousedown", onDoc);
      document.removeEventListener("keydown", onEsc);
    };
  }, [open]);

  // 滑出网格 460ms 后移除（动画时长与原 demo 一致）
  useEffect(() => {
    if (!view.prev) return;
    const t = window.setTimeout(() => setView((v) => (v.prev ? { ...v, prev: null, dir: 0 } : v)), 460);
    return () => clearTimeout(t);
  }, [view.prev]);

  // 键盘跨月导航后的落点聚焦
  useLayoutEffect(() => {
    const k = pendingFocus.current;
    if (k === null) return;
    pendingFocus.current = null;
    const btn = viewRef.current?.querySelector<HTMLButtonElement>(`.u030-d[data-k="${k}"]`);
    btn?.focus();
  });

  const shift = (step: number) => {
    setView((v) => {
      const d = new Date(v.cur.y, v.cur.m + step, 1);
      return { cur: { y: d.getFullYear(), m: d.getMonth() }, prev: v.cur, dir: step };
    });
  };

  const pick = (k: number) => {
    if (start === null || end !== null) {
      setStart(k);
      setEnd(null);
    } else if (k === start) {
      setEnd(null);
    } else {
      setEnd(Math.max(k, start));
      setStart(Math.min(k, start));
    }
    setHover(null);
    setFocusKey(k);
  };

  const onKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    const btn = e.target as HTMLElement;
    if (!btn.classList.contains("u030-d")) return;
    const k = Number(btn.dataset.k);
    if (!k) return;
    const step = ({ ArrowLeft: -1, ArrowRight: 1, ArrowUp: -7, ArrowDown: 7 } as Record<string, number>)[e.key];
    if (!step) return;
    e.preventDefault();
    const d = dateOf(k);
    d.setDate(d.getDate() + step);
    const nk = keyOf(d);
    setFocusKey(nk);
    if (start !== null && end === null) setHover(nk);
    if (d.getFullYear() !== view.cur.y || d.getMonth() !== view.cur.m) {
      const dir = nk > k ? 1 : -1;
      setView({ cur: { y: d.getFullYear(), m: d.getMonth() }, prev: view.cur, dir });
    }
    pendingFocus.current = nk;
  };

  const apply = () => {
    if (start === null || end === null) return;
    onChange(isoOf(start), isoOf(end));
    setOpen(false);
  };

  const clear = () => {
    onChange("", "");
    setOpen(false);
  };

  // 光带范围：未定终点时跟随 hover（与原 paint() 一致）
  const lo = start;
  const hi = end !== null ? end : start !== null && hover !== null ? hover : null;
  const [s0, e0] = lo !== null && hi !== null && hi < lo ? [hi, lo] : [lo, hi];

  const cells = monthCells(view.cur);
  const prevCells = view.prev ? monthCells(view.prev) : null;
  // 切月动画期间两套网格共存：按行数多的那套定高（5 行月份不再预留第 6 行空行）
  const rows = Math.max(cells.length / 7, prevCells ? prevCells.length / 7 : 0);
  const viewStyle = { height: rows * ROW_PX - 1 } as React.CSSProperties;
  const gridStyle = { gridTemplateRows: `repeat(${rows}, 34px)` } as React.CSSProperties;
  // 漫游焦点的目标：键盘落点 > 起点 > 本月第一个可选日
  const target = focusKey ?? start;
  const tabTarget = cells.some((c) => c.k !== 0 && c.k === target)
    ? target
    : cells.find((c) => c.k !== 0)?.k ?? 0;
  const dx = view.dir >= 0 ? "100%" : "-100%";

  const renderGrid = (cs: Cell[], ym: YM, cls: "cur" | "out") =>
    cs.map((c, i) => {
      const k = c.k;
      const isS = k !== 0 && k === (cls === "out" ? null : (hi === null ? start : s0));
      const isE = cls !== "out" && k !== 0 && hi !== null && k === e0;
      const isIn = cls !== "out" && k !== 0 && hi !== null && s0 !== null && e0 !== null && k >= s0 && k <= e0;
      const isToday = k !== 0 && k === keyOf(today);
      return (
        <div key={`${ym.y}-${ym.m}-${i}`} role="gridcell" className={`u030-cell${isS ? " s" : ""}${isE ? " e" : ""}${isIn ? " in" : ""}`}>
          {k !== 0 && (
            <button
              type="button"
              className={`u030-d${isToday ? " today" : ""}`}
              data-k={k}
              tabIndex={cls === "cur" && k === tabTarget ? 0 : -1}
              aria-label={labelOf(k)}
              aria-selected={k === start || k === end}
              onClick={() => pick(k)}
              onPointerEnter={() => {
                if (start !== null && end === null) setHover(k);
              }}
            >
              {c.d}
            </button>
          )}
        </div>
      );
    });

  const nights = start !== null && end !== null ? Math.round((dateOf(end).getTime() - dateOf(start).getTime()) / 86400000) + 1 : 0;

  return (
    <div ref={rootRef} className={`ux u030${open ? " open" : ""}`}>
      <button
        type="button"
        className={`u030-trig${from && to ? " hasx" : " ph"}`}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-label={ariaLabel ?? "选择日期范围"}
        onClick={() => setOpen((o) => !o)}
      >
        <svg viewBox="0 0 16 16" aria-hidden="true">
          <rect x="2" y="3" width="12" height="11.5" rx="2.5" />
          <path d="M2 6.5h12M5.5 1.8v2.4M10.5 1.8v2.4" />
        </svg>
        <b>{from && to ? `${from.replace(/-/g, "/")} – ${to.slice(5).replace(/-/g, "/")}` : "更新时间范围"}</b>
      </button>
      {from && to && (
        <button
          type="button"
          className="u030-x"
          aria-label="清除日期范围"
          onClick={clear}
        >
          <svg viewBox="0 0 16 16" aria-hidden="true">
            <path d="M4 4l8 8M12 4l-8 8" />
          </svg>
        </button>
      )}

      {open && (
        <div className="u030-pop" role="dialog" aria-label="选择更新时间范围">
          <div className="u030-panel">
            <div className="u030-pills">
              <div className={`u030-pill${!start || end !== null ? " on" : ""}`}>
                <small>开始日期</small>
                <b className={start === null ? "ph" : ""}>{start !== null ? labelOf(start) : "选择日期"}</b>
              </div>
              <div className={`u030-pill${start !== null && end === null ? " on" : ""}`}>
                <small>结束日期</small>
                <b className={end === null ? "ph" : ""}>{end !== null ? labelOf(end) : "选择日期"}</b>
              </div>
            </div>
            <div className="u030-top">
              <div className="u030-m" aria-live="polite">
                {view.prev !== null && (
                  <span className="out" style={{ "--dy": view.dir >= 0 ? "100%" : "-100%" } as React.CSSProperties}>
                    {`${view.prev.y}年${MONTHS[view.prev.m]}`}
                  </span>
                )}
                <span className={view.prev !== null ? "in" : undefined} style={{ "--dy": view.dir >= 0 ? "100%" : "-100%" } as React.CSSProperties}>
                  {`${view.cur.y}年${MONTHS[view.cur.m]}`}
                </span>
              </div>
              <div className="u030-nav">
                <button type="button" aria-label="上个月" onClick={() => shift(-1)}>
                  <svg viewBox="0 0 16 16" aria-hidden="true">
                    <path d="M10 3.5L5.5 8l4.5 4.5" />
                  </svg>
                </button>
                <button type="button" aria-label="下个月" onClick={() => shift(1)}>
                  <svg viewBox="0 0 16 16" aria-hidden="true">
                    <path d="M6 3.5L10.5 8 6 12.5" />
                  </svg>
                </button>
              </div>
            </div>
            <div className="u030-wk" aria-hidden="true">
              {WEEKS.map((w) => (
                <span key={w}>{w}</span>
              ))}
            </div>
            <div ref={viewRef} className="u030-view" style={viewStyle} role="grid" onKeyDown={onKeyDown} onPointerLeave={() => setHover(null)}>
              {view.prev !== null && (
                <div className="u030-grid out" style={{ ...gridStyle, "--dx": dx } as React.CSSProperties} aria-hidden="true">
                  {renderGrid(prevCells!, view.prev, "out")}
                </div>
              )}
              <div className={`u030-grid${view.prev !== null ? " in" : ""}`} style={{ ...gridStyle, "--dx": dx } as React.CSSProperties}>
                {renderGrid(cells, view.cur, "cur")}
              </div>
            </div>
            <div className="u030-foot">
              <span className="u030-sum" aria-live="polite">
                {start !== null && end !== null ? (
                  <>
                    <b>{nights} 天</b> · {dateOf(start).getMonth() + 1}/{dateOf(start).getDate()} – {dateOf(end).getMonth() + 1}/{dateOf(end).getDate()}
                  </>
                ) : start !== null ? (
                  "再选择结束日期"
                ) : (
                  "选择日期范围"
                )}
              </span>
              <button type="button" className="u030-ok" aria-disabled={!(start !== null && end !== null)} onClick={apply}>
                应用
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
