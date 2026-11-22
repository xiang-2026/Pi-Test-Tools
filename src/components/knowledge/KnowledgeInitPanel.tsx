"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";
import ComboboxSelect from "@/components/ui/Combobox";
import NavIcon from "@/components/layout/NavIcon";
import { useToast } from "@/components/ui/Toast";
import { streamSse } from "@/lib/sse";
import type { Project } from "@/lib/types";

const EXAMPLES = [
  {
    label: "本地 wiki · 共享巴士APP",
    text: "为共享巴士APP初始化一个本地 wiki 知识库，目录 data/wiki/共享巴士APP，覆盖购票、订单、余额充值。",
  },
  {
    label: "在线接口 · 公交轨迹",
    text: "为公交轨迹助手初始化在线知识库，接口文档地址 https://api.internal/spec/v1。",
  },
  {
    label: "多语言知识库",
    text: "为国际化测试知识库初始化本地 wiki，覆盖多语言、时区与 RTL 布局。",
  },
];

interface InitDone {
  kbId?: string;
  name?: string;
  category?: string;
  path?: string;
  via?: string;
  notice?: string;
}

/** 知识库初始创建页：用 Pi 原生 Skill kb-init 生成配置并创建知识库。 */
export default function KnowledgeInitPanel({
  projects,
  onCreated,
}: {
  projects: Project[];
  /** 提供时创建成功后回调（嵌入工作台抽屉）；否则跳转到详情页。 */
  onCreated?: (kbId: string) => void;
}) {
  const toast = useToast();
  const router = useRouter();
  const [message, setMessage] = useState("");
  const [projectId, setProjectId] = useState("");
  const [running, setRunning] = useState(false);
  const [thinking, setThinking] = useState("");
  const [output, setOutput] = useState("");
  const [error, setError] = useState("");

  const start = async () => {
    if (!message.trim()) {
      toast("请先描述要创建的知识库", "error");
      return;
    }
    setRunning(true);
    setThinking("");
    setOutput("");
    setError("");
    try {
      await streamSse("/api/kb-init", { message: message.trim(), projectId: projectId || null }, {
        onThinking: (text) => setThinking((prev) => prev + text),
        onDelta: (text) => setOutput((prev) => prev + text),
        onDone: (data) => {
          const result = data as InitDone;
          if (!result.kbId) {
            setError("初始化未返回知识库 ID");
            return;
          }
          window.dispatchEvent(new Event("tcs:kb-changed"));
          toast(
            result.notice
              ? `知识库「${result.name ?? "新建知识库"}」已创建（${result.via === "fallback" ? "本地规则" : "Pi"}）`
              : `知识库「${result.name ?? "新建知识库"}」已创建`,
            "success",
          );
          if (onCreated) {
            onCreated(result.kbId);
          } else {
            router.push(`/knowledge-base/${encodeURIComponent(result.kbId)}`);
            router.refresh();
          }
        },
        onError: (msg) => {
          setError(msg);
          toast(msg, "error");
        },
      });
    } catch (err) {
      const msg = (err as Error).message || "知识库初始化失败";
      setError(msg);
      toast(msg, "error");
    } finally {
      setRunning(false);
    }
  };

  return (
    <section className="kb-init" aria-label="初始化知识库">
      <div className="kb-init-head">
        <div>
          <div className="kb-init-kicker">Knowledge Base Init</div>
          <h2 className="kb-init-title">用 Pi 初始化一个项目知识库</h2>
          <p className="kb-init-sub">
            描述项目、资料目录或接口地址，Pi 会通过原生 Skill 生成知识库名称、类型、路径与初始化建议；创建后进入详情页继续同步、生成图片描述与构建图谱。
          </p>
        </div>
        <span className="kb-init-badge"><span className="kb-init-dot" />Pi Skill · kb-init</span>
      </div>

      <div className="kb-init-form">
        <div className="kb-init-project">
          <span>关联项目</span>
          <ComboboxSelect
            value={projectId}
            onChange={setProjectId}
            options={[{ value: "", label: "不关联 / 全局知识" }, ...projects.map((project) => ({ value: project.id, label: project.name }))]}
            ariaLabel="关联项目"
          />
        </div>
        <div className="kb-init-editor">
          <textarea
            className="textarea"
            value={message}
            onChange={(event) => setMessage(event.target.value)}
            placeholder="例如：为共享巴士APP初始化一个本地 wiki 知识库，目录 data/wiki/共享巴士APP，覆盖购票、订单、余额充值等页面。"
            rows={4}
            onKeyDown={(event) => {
              if ((event.metaKey || event.ctrlKey) && event.key === "Enter") void start();
            }}
          />
          <span className="kb-init-counter">{message.length}/4000</span>
        </div>
        <div className="kb-init-examples">
          {EXAMPLES.map((example) => (
            <button key={example.label} type="button" className="kb-init-example" onClick={() => setMessage(example.text)}>
              <span className="kb-init-example-plus"><NavIcon name="plus" size={12} /></span>
              {example.label}
            </button>
          ))}
        </div>
        <div className="kb-init-actions">
          <span className="hint">
            调用 Pi Agent 原生 Skill <code>kb-init</code>；未配置模型时会回退本地规则创建。
          </span>
          <button className="btn primary" disabled={running} onClick={() => void start()}>
            {running ? "Pi 初始化中…" : "用 Pi 初始化知识库"}
          </button>
        </div>
        {(thinking || output || error) && (
          <div className="kb-init-stream" aria-live="polite">
            {thinking && <div className="kb-init-thinking">{thinking.slice(-1200)}</div>}
            {output && <pre className="kb-init-output">{output.slice(-2400)}</pre>}
            {error && <div className="kb-init-error">{error}</div>}
          </div>
        )}
      </div>
    </section>
  );
}
