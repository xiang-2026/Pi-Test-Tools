"use client";

import { useMemo, useState } from "react";
import Modal from "@/components/ui/Modal";
import Markdown from "@/components/Markdown";
import NavIcon from "@/components/layout/NavIcon";
import { CLARIFY_CORRECTION_MARK } from "@/lib/types";

/** 从用户消息里拆出的附件（名称 + 解析后的 Markdown 正文）。 */
export interface ParsedAttachment {
  name: string;
  content: string;
}

const ATTACH_MARKER = "## 上传文件：";

/**
 * 首条需求消息会把上传文件的解析结果拼在正文后面（`## 上传文件：<name>\n\n<content>`）。
 * 这里把它拆成「提问正文 + 附件列表」：气泡只展示文件名，正文收进点击预览的弹窗，
 * 避免整篇需求文档铺满对话流；消息原始内容不做改动，阶段执行链路仍按全文处理。
 */
export function splitAttachments(raw: string): { text: string; files: ParsedAttachment[] } {
  const idx = raw.indexOf(ATTACH_MARKER);
  if (idx === -1) return { text: raw.trim(), files: [] };

  const text = raw.slice(0, idx).trim();
  const blocks = raw.slice(idx).split(/\n{2,}(?=## 上传文件：)/);
  const files: ParsedAttachment[] = [];
  for (const block of blocks) {
    if (!block.startsWith(ATTACH_MARKER)) continue;
    const nl = block.indexOf("\n");
    const name = (nl === -1 ? block.slice(ATTACH_MARKER.length) : block.slice(ATTACH_MARKER.length, nl)).trim();
    const content = nl === -1 ? "" : block.slice(nl + 1).replace(/^\n+/, "");
    if (name) files.push({ name, content });
  }
  return { text, files };
}

/** 扩展名 → 徽标配色（复用现有语义色变量，未知类型走中性灰）。 */
const EXT_TONE: Record<string, string> = {
  pdf: "is-pdf",
  doc: "is-doc",
  docx: "is-doc",
  xls: "is-sheet",
  xlsx: "is-sheet",
  csv: "is-sheet",
  ppt: "is-slide",
  pptx: "is-slide",
  png: "is-image",
  jpg: "is-image",
  jpeg: "is-image",
  gif: "is-image",
  webp: "is-image",
};

/** 从文件名取类型徽标文案（最多 4 字符）与配色类名。 */
function fileBadge(name: string) {
  const dot = name.lastIndexOf(".");
  const ext = dot === -1 ? "" : name.slice(dot + 1).toLowerCase();
  const label = (ext || "file").slice(0, 4).toUpperCase();
  return { label, tone: EXT_TONE[ext] ?? "" };
}

/** 用例生成对话页的用户气泡：正文 + 附件文件卡片（点击查看解析全文）。 */
export default function UserBubble({ content }: { content: string }) {
  const { text, files } = useMemo(() => splitAttachments(content), [content]);
  const [preview, setPreview] = useState<ParsedAttachment | null>(null);
  // 理解纠偏消息在库中带解析标记（stage-runner 据此置顶注入），气泡内换成可读前缀。
  const displayText = text.startsWith(CLARIFY_CORRECTION_MARK)
    ? `理解纠偏：${text.slice(CLARIFY_CORRECTION_MARK.length).trim()}`
    : text;

  return (
    <div className="prod-user-row">
      <div className={`prod-user-bubble${files.length ? " has-files" : ""}${files.length && !text ? " only-files" : ""}`}>
        {text ? <div className="prod-user-text">{displayText}</div> : null}
        {files.length > 0 && (
          <div className="prod-user-files">
            {files.map((file, index) => {
              const badge = fileBadge(file.name);
              return (
                <button
                  key={`${file.name}-${index}`}
                  type="button"
                  className={`prod-file-card ${badge.tone}`.trim()}
                  title={`查看「${file.name}」解析后的内容`}
                  onClick={() => setPreview(file)}
                >
                  <span className="prod-file-badge" aria-hidden="true">{badge.label}</span>
                  <span className="prod-file-info">
                    <span className="prod-file-name">{file.name}</span>
                    <span className="prod-file-meta">
                      {file.content.trim() ? "点击查看全文" : "未解析出内容"}
                    </span>
                  </span>
                  <span className="prod-file-go" aria-hidden="true"><NavIcon name="chevron-right" size={13} /></span>
                </button>
              );
            })}
          </div>
        )}
      </div>

      <Modal
        open={Boolean(preview)}
        title={`文件预览 · ${preview?.name ?? ""}`}
        onClose={() => setPreview(null)}
        width={760}
        footer={<button className="btn" onClick={() => setPreview(null)}>关闭</button>}
      >
        <div className="kb-attach-preview">
          <Markdown source={preview?.content ?? ""} />
        </div>
      </Modal>
    </div>
  );
}
