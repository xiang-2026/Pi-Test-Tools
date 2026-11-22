import { Suspense } from "react";
import Sidebar from "@/components/layout/Sidebar";

// 业务页面共用壳：左侧主侧边栏 + 右侧内容区。
export default function AppLayout({ children }: { children: React.ReactNode }) {
  return (
    <div className="app-shell">
      <Suspense fallback={null}>
        <Sidebar />
      </Suspense>
      <div className="main">{children}</div>
    </div>
  );
}
