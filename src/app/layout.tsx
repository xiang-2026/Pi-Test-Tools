import type { Metadata } from "next";
import "./globals.css";
import { ToastProvider } from "@/components/ui/Toast";

export const metadata: Metadata = {
  title: "Pi Test Tools - 测试用例智能平台",
  description: "基于 Pi Coding Agent SDK 的需求到测试用例智能生产平台",
  icons: {
    // 标签页图标用白底补边的正方形版（原图为竖版吉祥物，直接缩放会显小）
    icon: "/favicon.png",
  },
};

// 根布局只提供全局样式与 Toast；带主侧边栏的业务页在 (app)/layout.tsx，
// 系统设置（/settings）是独立整屏页面，不挂主侧边栏。
export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    // suppressHydrationWarning 只作用于 <html> 自身的一个层级：
    // 浏览器扩展（沉浸式翻译会给 html 注入 data-immersive-translate-page-theme、
    // 部分插件注入 class/style）会在 React hydrate 前改写标签属性，导致必然的属性不一致告警。
    // 这些改动不属于应用状态，无法也无需在服务端预置，故在此声明忽略。
    <html lang="zh-CN" suppressHydrationWarning>
      <body>
        <ToastProvider>{children}</ToastProvider>
      </body>
    </html>
  );
}
