"use client";

import { useState, useTransition } from "react";
import Pagination from "@/components/ui/Pagination";
import Popconfirm from "@/components/ui/Popconfirm";
import { useToast } from "@/components/ui/Toast";
import { deleteActivityLogAction } from "@/actions/dashboard";
import type { ActivityLog } from "@/lib/types";

const PAGE_SIZE = 5;

export default function LogList({ logs }: { logs: ActivityLog[] }) {
  const [page, setPage] = useState(1);
  const [items, setItems] = useState(logs);
  const [, startTransition] = useTransition();
  const toast = useToast();

  const totalPages = Math.max(1, Math.ceil(items.length / PAGE_SIZE));
  const current = items.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE);
  // 固定渲染 PAGE_SIZE 行：不足时补空行，保证列表高度恒定
  const rows: Array<ActivityLog | null> = Array.from({ length: PAGE_SIZE }, (_, i) => current[i] ?? null);

  const doDelete = (id: string) => {
    startTransition(async () => {
      await deleteActivityLogAction(id);
      setItems((prev) => prev.filter((x) => x.id !== id));
      toast("已删除该编辑记录", "success");
    });
  };

  return (
    <div className="card card-pad dash-log-card">
      <div className="dash-log-head">
        <div className="dash-log-titles">
          <h2 className="dash-card-title">编辑记录</h2>
          <p className="dash-card-sub">最近的生产与编辑动态</p>
        </div>
        <span className="dash-badge">共 {items.length} 条</span>
      </div>
      {current.length === 0 ? (
        <div className="empty dash-empty-block">
          <img src="/logo.webp" alt="" className="dash-empty-mascot" />
          暂无编辑记录，开始生产后 Pi 会在这里记下每一步
        </div>
      ) : (
        // 表体 + 分页放在同一滚动容器：卡片外框（含底边）固定不动，内容在框内滑动，分页不固定
        <div className="dash-log-body">
          <div className="dash-table-wrap">
            <table className="data log-table">
              <thead>
                <tr>
                  <th style={{ width: 56 }}>序号</th>
                  <th>记录内容</th>
                  <th style={{ width: 190 }}>时间</th>
                  <th style={{ width: 76 }}>操作</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((log, i) =>
                  log ? (
                    <tr key={log.id}>
                      <td>{(page - 1) * PAGE_SIZE + i + 1}.</td>
                      <td>{log.detail}</td>
                      <td className="muted">{log.created_at}</td>
                      <td>
                        <Popconfirm
                          triggerLabel="删除"
                          triggerClassName="link-btn danger"
                          title="删除编辑记录"
                          message="删除后不可恢复，确认删除该条记录吗？"
                          danger
                          confirmText="删除"
                          onConfirm={() => doDelete(log.id)}
                        />
                      </td>
                    </tr>
                  ) : (
                    <tr key={`empty-${i}`} className="row-empty" aria-hidden="true">
                      <td>{(page - 1) * PAGE_SIZE + i + 1}.</td>
                      <td>占位</td>
                      <td className="muted">占位</td>
                      <td>占位</td>
                    </tr>
                  ),
                )}
              </tbody>
            </table>
          </div>
          <Pagination page={page} totalPages={totalPages} onChange={setPage} />
        </div>
      )}
    </div>
  );
}
