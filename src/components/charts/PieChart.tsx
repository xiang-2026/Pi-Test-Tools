export interface PieDatum { label: string; value: number; color: string }

// 圆环段厚度与段间留白（弧长像素）：留白给圆端帽让位，视觉上即参考图的圆润环段。
// 环宽加粗（26→32）：半径 r 会随 STROKE 同步缩小，圆环外径仍在 viewBox 内，中心圆孔相应收窄。
const STROKE = 32;
const GAP = 5;

/**
 * 圆环占比图：stroke-dasharray 环段 + 圆端帽（参考图式圆润数据可视化）。
 * 单段占满全环时改用 butt 端帽，避免首尾圆帽叠出凸点。
 */
export default function PieChart({ data, size = 180 }: { data: PieDatum[]; size?: number }) {
  // 零值项目不参与环段与图例，避免图例出现无意义的 0 条目。
  const visible = data.filter((d) => d.value > 0);
  const total = visible.reduce((s, d) => s + d.value, 0);
  const cx = size / 2;
  const cy = size / 2;
  const r = size / 2 - STROKE / 2 - 2;
  const C = 2 * Math.PI * r;
  const single = visible.length === 1;

  let cum = 0;
  const slices = visible.map((d) => {
    const len = total ? (d.value / total) * C : 0;
    const slice = { ...d, len, start: cum };
    cum += len;
    return slice;
  });

  return (
    <div className="dash-pie">
      <svg width={size} height={size} viewBox={`0 0 ${size} ${size}`} role="img" aria-label="项目用例占比环图">
        {total === 0 ? (
          <circle cx={cx} cy={cy} r={r} fill="none" stroke="#e8ecf7" strokeWidth={STROKE} />
        ) : (
          slices.map((s, i) => {
            const dash = single ? C : Math.max(2, s.len - GAP);
            const gapHalf = single ? 0 : GAP / 2;
            return (
              <circle
                key={i}
                className="dash-pie-slice"
                cx={cx}
                cy={cy}
                r={r}
                fill="none"
                stroke={s.color}
                strokeWidth={STROKE}
                strokeLinecap={single ? "butt" : "round"}
                strokeDasharray={`${dash} ${C - dash}`}
                strokeDashoffset={-(s.start + gapHalf)}
              />
            );
          })
        )}
        <text
          x={cx}
          y={cy - 2}
          textAnchor="middle"
          fontSize={24}
          fontWeight={600}
          style={{ fill: "var(--text)" }}
        >
          {total}
        </text>
        <text x={cx} y={cy + 18} textAnchor="middle" fontSize={11} style={{ fill: "var(--text-2)" }}>
          总用例
        </text>
      </svg>
      <div className="dash-legend">
        {visible.length === 0 ? (
          <div className="dash-empty">暂无用例数据</div>
        ) : (
          visible.map((d, i) => {
            const pct = total ? ((d.value / total) * 100).toFixed(1) : "0.0";
            return (
              <div className="dash-legend-row" key={i}>
                <span className="dash-legend-swatch" style={{ background: d.color }} />
                <span className="dash-legend-label" title={d.label}>{d.label}</span>
                <span className="dash-legend-value">{d.value}</span>
                <span className="dash-legend-pct">{pct}%</span>
              </div>
            );
          })
        )}
      </div>
    </div>
  );
}
