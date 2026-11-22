import Link from "next/link";
import PieChart, { type PieDatum } from "@/components/charts/PieChart";
import BarRank, { type BarRankItem } from "@/components/charts/BarRank";
import LogList from "@/components/dashboard/LogList";
import NavIcon from "@/components/layout/NavIcon";
import { listActivityLogs, projectStats, summaryCounts } from "@/lib/queries";

export const dynamic = "force-dynamic";

// 数据可视化色板对齐参考图的马卡龙四色组：天蓝 / 薄荷 / 暖橙 / 薰衣草，
// 末两位为长尾项目的淡色延伸，保证相邻扇区可区分。
const COLORS = ["#4d9dff", "#35d0a5", "#ff9a3d", "#8f7bf3", "#8fc3ff", "#7fe3c6"];
// 项目对比的固定排名条形沿用同一色板，末四位是给第 5~8 个项目的淡色延伸（与饼图一致）
const RANK_COLORS = ["var(--sky)", "var(--mint)", "var(--orange)", "var(--lavender)", "#8fc3ff", "#7fe3c6", "#ffc38a", "#b9a9f7"];

/** 确认率鼓励微文案（参考图的正向语气）。 */
function cheerFor(rate: number, cases: number): string {
  if (cases === 0) return "先去生成第一批用例吧";
  if (rate >= 80) return "太棒了，用例几乎全部确认！";
  if (rate >= 50) return "已过半，继续保持！";
  if (rate > 0) return "好的开始，再确认几条";
  return "万事俱备，等你确认";
}

function greeting(): string {
  const h = new Date().getHours();
  if (h < 6) return "夜深了";
  if (h < 12) return "早上好";
  if (h < 14) return "中午好";
  if (h < 18) return "下午好";
  return "晚上好";
}

function CheckIcon({ size = 18 }: { size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.7"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="m5 12.5 4.2 4.2L19 6.8" />
    </svg>
  );
}

/** 确认率渐变环（参考图的双色圆端帽进度环，静态无动画）。 */
function ConfirmRing({ rate }: { rate: number }) {
  const R = 24;
  const C = 2 * Math.PI * R;
  const shown = Math.min(100, Math.max(0, rate));
  return (
    <svg className="dash-ring" width="56" height="56" viewBox="0 0 56 56" role="img" aria-label={`确认率 ${rate}%`}>
      <defs>
        <linearGradient id="dash-ring-green" x1="0" y1="0" x2="1" y2="1">
          <stop offset="0%" stopColor="#3be0b0" />
          <stop offset="100%" stopColor="#29c4d6" />
        </linearGradient>
      </defs>
      <circle cx="28" cy="28" r={R} fill="none" stroke="rgba(255, 255, 255, 0.85)" strokeWidth="7" />
      {shown > 0 && (
        <circle
          cx="28"
          cy="28"
          r={R}
          fill="none"
          stroke="url(#dash-ring-green)"
          strokeWidth="7"
          strokeLinecap="round"
          strokeDasharray={`${C} ${C}`}
          strokeDashoffset={C * (1 - shown / 100)}
          transform="rotate(-90 28 28)"
        />
      )}
      <text x="28" y="32" textAnchor="middle" fontSize="13" fontWeight="600" fill="#c96a15">
        {rate}%
      </text>
    </svg>
  );
}

export default function DashboardPage() {
  const stats = projectStats();
  const logs = listActivityLogs(1, 100).items;
  const counts = summaryCounts();

  const activeStats = stats.filter((s) => s.case_count > 0);
  const pie: PieDatum[] = activeStats.map((s, i) => ({ label: s.project_name, value: s.case_count, color: COLORS[i % COLORS.length] }));
  // 固定排名：projectStats 已按 case_count 降序，直接映射为条形数据（无时间轴、无动画）
  const rank: BarRankItem[] = stats.map((s, i) => ({
    name: s.project_name,
    value: s.case_count,
    color: RANK_COLORS[i % RANK_COLORS.length],
  }));
  const confirmedRate = counts.cases ? Math.round((counts.confirmed / counts.cases) * 100) : 0;
  const pendingCases = Math.max(0, counts.cases - counts.confirmed);

  return (
    <div className="page dashboard-home">
      <div className="dashboard-inner">
        <header className="dash-head">
          <div className="dash-head-copy">
            <h1 className="dash-title">测试资产概览</h1>
            <p className="dash-sub">{greeting()}，继续生产高质量测试用例吧！</p>
          </div>
        </header>

        <section className="dash-stats" aria-label="核心指标">
          <Link href="/projects" className="dash-stat tone-sky is-link" aria-label={`项目总数 ${counts.projects}，点击进入项目管理`}>
            <div className="dash-stat-top">
              <span className="dash-stat-label">项目总数</span>
              <span className="dash-stat-icon"><NavIcon name="projects" size={18} /></span>
            </div>
            <div className="dash-stat-value">{counts.projects}</div>
            <div className="dash-stat-meta"><span className="dash-chip">已纳入测试资产管理</span></div>
          </Link>

          <Link href="/test-cases" className="dash-stat tone-mint is-link" aria-label={`用例总数 ${counts.cases}，点击进入用例管理`}>
            <div className="dash-stat-top">
              <span className="dash-stat-label">用例总数</span>
              <span className="dash-stat-icon"><NavIcon name="testcases" size={18} /></span>
            </div>
            <div className="dash-stat-value">{counts.cases}</div>
            <div className="dash-stat-meta"><span className="dash-chip">待确认 {pendingCases} 条</span></div>
          </Link>

          <article className="dash-stat tone-orange">
            <div className="dash-stat-top">
              <span className="dash-stat-label">已确认用例</span>
              <span className="dash-stat-icon"><CheckIcon /></span>
            </div>
            <div className="dash-stat-mid">
              <div className="dash-stat-mid-copy">
                <div className="dash-stat-value">{counts.confirmed}</div>
                <div className="dash-stat-cheer">{cheerFor(confirmedRate, counts.cases)}</div>
              </div>
              <ConfirmRing rate={confirmedRate} />
            </div>
          </article>

          <article className="dash-stat tone-lavender">
            <div className="dash-stat-top">
              <span className="dash-stat-label">关联知识库</span>
              <span className="dash-stat-icon"><NavIcon name="knowledge" size={18} /></span>
            </div>
            <div className="dash-stat-value">{counts.knowledgeBases}</div>
            <div className="dash-stat-meta">
              <span className="dash-chip">
                {counts.knowledgeBasesLinked} 个关联项目 · {counts.knowledgeBases - counts.knowledgeBasesLinked} 个全局知识
              </span>
            </div>
          </article>
        </section>

        <section className="dash-charts" aria-label="用例数据统计">
          <article className="dash-card">
            <div className="dash-card-head">
              <div>
                <h2 className="dash-card-title">用例分布</h2>
                <p className="dash-card-sub">各项目用例占比</p>
              </div>
            </div>
            <PieChart data={pie} />
          </article>

          <article className="dash-card">
            <div className="dash-card-head">
              <div>
                <h2 className="dash-card-title">项目对比</h2>
                <p className="dash-card-sub">各项目用例数量</p>
              </div>
              <span className="dash-badge">{stats.length} 个项目</span>
            </div>
            <BarRank items={rank} />
          </article>
        </section>

        <LogList logs={logs} />
      </div>
    </div>
  );
}
