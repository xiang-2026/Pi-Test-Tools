"use client";

import NavIcon, { type NavIconName } from "./NavIcon";

/** 用例生成的七个阶段（名称与 /production 的阶段卡片一致）。 */
const STAGES = ["需求解析", "需求澄清", "需求分析", "知识库检索", "生成测试点", "生成测试用例", "用例评审"];

const INPUTS = ["需求文档 / PRD", "历史用例", "项目知识库"];
const OUTPUTS = ["测试用例", "Excel / CSV", "回流知识库"];

/** 四个能力模块：图标沿用侧边栏线性图标，tone 对应马卡龙四色淡彩底。 */
const CAPABILITIES: Array<{ title: string; desc: string; icon: NavIconName; tone: string }> = [
  { title: "文档解析", desc: "PDF、Word、PPT、Excel 和图片都能解析成需求文本", icon: "file", tone: "lavender" },
  { title: "知识库增强", desc: "检索项目知识库，用规则和历史用例补充需求", icon: "search", tone: "orange" },
  { title: "对话式工作流", desc: "七个阶段逐个推进，每一步都能查看、修改和确认", icon: "message", tone: "sky" },
  { title: "用例资产", desc: "用例可以编辑、评审、导出，确认后回流知识库", icon: "testcases", tone: "mint" },
];

const TECH_STACK = ["Next.js 15", "React 19", "TypeScript", "SQLite", "Pi Coding Agent SDK"];

/** lines 多于一行时在分号处强制换行，避免窄列里把词拆到两行。 */
const TECH_NOTES = [
  { term: "存储", lines: ["都在本机 data/ 目录：SQLite 单文件库、wiki 目录和上传区"] },
  { term: "模型", lines: ["OpenAI 兼容接口调用；", "未配置时使用本地规则引擎"] },
  { term: "检索", lines: ["分块后做向量、关键词、Wiki 链接和图谱的混合检索"] },
];

/** 胶囊一行（输入 / 产出）。 */
function Chips({ items, tone }: { items: string[]; tone?: "out" }) {
  return (
    <div className="about-chips">
      {items.map((n) => (
        <span key={n} className={`about-chip${tone === "out" ? " is-out" : ""}`}>{n}</span>
      ))}
    </div>
  );
}

/**
 * 「关于我们」弹窗正文，自上而下：品牌行 → 概述 → 工作流 → 核心能力 → 技术说明。
 * 纯展示，所有信息直接可见。
 */
export default function AboutModalContent() {
  return (
    <div className="about">
      <header className="about-brand">
        <img src="/logo.webp" alt="" className="about-logo" />
        <div className="about-brand-text">
          <p className="about-name">Pi Test Tools</p>
          <p className="about-tagline">测试用例智能生产平台</p>
        </div>
        <span className="about-version">版本：v0.1.0</span>
      </header>

      {/* 概述拆成两段：窄窗口下每句各自均衡折行（Chromium 下段内有 <br> 时不会均衡，句尾会剩孤字） */}
      <div className="about-lead">
        <p>面向<strong>测试工程师</strong>的 AI 生成测试用例智能平台，基于 Pi Agent SDK 二次开发。</p>
        <p>平台把「需求分析 → 测试用例」的过程标准化、自动化：从解析需求到评审用例共七个阶段（可选可跳过），串成一条<strong>可干预、可追溯</strong>的流水线。</p>
      </div>

      {/* 工作流：三行共用左侧标签列 —— 输入 / 进行中（七个阶段）/ 产出 */}
      <section className="about-sec" aria-labelledby="about-flow-title">
        <h3 className="about-title" id="about-flow-title">工作流</h3>
        <div className="about-flow">
          <span className="about-row-label">输入</span>
          <Chips items={INPUTS} />

          <span className="about-row-label is-stages" id="about-stages-label">进行中</span>
          <ol className="about-stages" aria-labelledby="about-stages-label">
            {STAGES.map((s, i) => (
              <li key={s} className="about-stage">
                <span className="about-stage-no" aria-hidden="true">{i + 1}</span>
                <b>{s}</b>
              </li>
            ))}
          </ol>

          <span className="about-row-label">产出</span>
          <Chips items={OUTPUTS} tone="out" />
        </div>
      </section>

      <section className="about-sec" aria-labelledby="about-cap-title">
        <h3 className="about-title" id="about-cap-title">核心能力</h3>
        <ul className="about-caps">
          {CAPABILITIES.map((c) => (
            <li key={c.title} className="about-cap">
              <div className="about-cap-hd">
                <span className={`about-cap-ic ${c.tone}`} aria-hidden="true">
                  <NavIcon name={c.icon} size={18} />
                </span>
                <b>{c.title}</b>
              </div>
              <p>{c.desc}</p>
            </li>
          ))}
        </ul>
      </section>

      {/* 技术说明：一行四列平铺 */}
      <section className="about-sec about-tech-sec" aria-labelledby="about-tech-title">
        <h3 className="about-title" id="about-tech-title">技术说明</h3>
        <dl className="about-tech">
          <div>
            <dt>技术栈</dt>
            <dd className="about-tags">
              {TECH_STACK.map((t) => <span key={t} className="about-tag">{t}</span>)}
            </dd>
          </div>
          {TECH_NOTES.map((n) => (
            <div key={n.term}>
              <dt>{n.term}</dt>
              <dd>
                {n.lines.map((line, i) => (
                  <span key={line}>
                    {i > 0 && <br />}
                    {line}
                  </span>
                ))}
              </dd>
            </div>
          ))}
        </dl>
      </section>
    </div>
  );
}
