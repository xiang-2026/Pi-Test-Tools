// 侧边栏图标：内联线性 SVG（stroke=currentColor），随导航项状态自动变色，无第三方图标依赖。
export type NavIconName =
  | "home"
  | "production"
  | "testcases"
  | "projects"
  | "knowledge"
  | "help"
  | "settings"
  | "models"
  | "chevron-left"
  | "chevron-right"
  | "chevron-down"
  | "chevron-up"
  | "sort"
  | "x"
  | "check"
  | "alert"
  | "arrow-up"
  | "arrow-left"
  | "arrow-right"
  | "bot"
  | "wrench"
  | "puzzle"
  | "book"
  | "flask"
  | "image"
  | "message"
  | "bubble-plus"
  | "trash"
  | "pin"
  | "plus"
  | "paperclip"
  | "refresh"
  | "file"
  | "folder"
  | "sparkles"
  | "search"
  | "more"
  | "text"
  | "tag"
  | "external"
  | "maximize"
  | "minimize"
  | "fullscreen"
  | "fullscreen-exit"
  | "copy"
  | "download";

const PATHS: Record<NavIconName, React.ReactNode> = {
  home: (
    <>
      <path d="M3.5 10.6 12 4l8.5 6.6" />
      <path d="M5.6 9.6V19a1 1 0 0 0 1 1h3.1v-5.2h4.6V20h3.1a1 1 0 0 0 1-1V9.6" />
    </>
  ),
  production: (
    <>
      <path d="M11 4.5 12.4 8.6 16.5 10l-4.1 1.4L11 15.5 9.6 11.4 5.5 10l4.1-1.4z" />
      <path d="M17.6 14.4l.7 1.9 1.9.7-1.9.7-.7 1.9-.7-1.9-1.9-.7 1.9-.7z" />
    </>
  ),
  testcases: (
    <>
      <path d="M9 4.4h6a1 1 0 0 1 1 1V7H8V5.4a1 1 0 0 1 1-1z" />
      <path d="M6.4 6.2h11.2V19a1 1 0 0 1-1 1H7.4a1 1 0 0 1-1-1z" />
      <path d="m9.4 12.6 1.8 1.8 3.6-3.8" />
    </>
  ),
  projects: (
    <>
      <path d="M3.6 7.2a1.6 1.6 0 0 1 1.6-1.6h3.9l1.7 1.9h8a1.6 1.6 0 0 1 1.6 1.6v8.3a1.6 1.6 0 0 1-1.6 1.6H5.2a1.6 1.6 0 0 1-1.6-1.6z" />
      <path d="M3.6 11.2h16.8" />
    </>
  ),
  knowledge: (
    <>
      <path d="M12 6.4c4.1 0 7.4-.9 7.4-2S16.1 2.4 12 2.4 4.6 3.3 4.6 4.4 7.9 6.4 12 6.4z" />
      <path d="M4.6 4.4v15.2c0 1.1 3.3 2 7.4 2s7.4-.9 7.4-2V4.4" />
      <path d="M4.6 12c0 1.1 3.3 2 7.4 2s7.4-.9 7.4-2" />
    </>
  ),
  // 标准齿轮（8 齿、细线、中心圆孔）：与首页 / 用例等线性图标同一套观感，
  // 取代此前手绘的六瓣花形路径（放大到 22px 后笔画偏粗、齿形不规整）。
  settings: (
    <>
      <path d="M12.22 2h-.44a2 2 0 0 0-2 2v.18a2 2 0 0 1-1 1.73l-.43.25a2 2 0 0 1-2 0l-.15-.08a2 2 0 0 0-2.73.73l-.22.38a2 2 0 0 0 .73 2.73l.15.1a2 2 0 0 1 1 1.72v.51a2 2 0 0 1-1 1.74l-.15.09a2 2 0 0 0-.73 2.73l.22.38a2 2 0 0 0 2.73.73l.15-.08a2 2 0 0 1 2 0l.43.25a2 2 0 0 1 1 1.73V20a2 2 0 0 0 2 2h.44a2 2 0 0 0 2-2v-.18a2 2 0 0 1 1-1.73l.43-.25a2 2 0 0 1 2 0l.15.08a2 2 0 0 0 2.73-.73l.22-.39a2 2 0 0 0-.73-2.73l-.15-.08a2 2 0 0 1-1-1.74v-.5a2 2 0 0 1 1-1.74l.15-.09a2 2 0 0 0 .73-2.73l-.22-.38a2 2 0 0 0-2.73-.73l-.15.08a2 2 0 0 1-2 0l-.43-.25a2 2 0 0 1-1-1.73V4a2 2 0 0 0-2-2z" />
      <circle cx="12" cy="12" r="3" />
    </>
  ),
  "chevron-left": <path d="m14.5 6-6 6 6 6" />,
  "chevron-right": <path d="m9.5 6 6 6-6 6" />,
  "chevron-down": <path d="m6 9.5 6 6 6-6" />,
  "chevron-up": <path d="m18 15-6-6-6 6" />,
  // 可排序表头的默认态（上下双箭头，Lucide chevrons-up-down）
  sort: (
    <>
      <path d="m7 9 5-5 5 5" />
      <path d="m7 15 5 5 5-5" />
    </>
  ),
  // 关闭 / 移除（Lucide x）
  x: (
    <>
      <path d="M18 6 6 18" />
      <path d="m6 6 12 12" />
    </>
  ),
  // 勾选 / 已完成（Lucide check）
  check: <path d="M20 6 9 17l-5-5" />,
  // 警告（Lucide triangle-alert）
  alert: (
    <>
      <path d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3" />
      <path d="M12 9v4" />
      <path d="M12 17h.01" />
    </>
  ),
  // 发送（Lucide arrow-up）
  "arrow-up": (
    <>
      <path d="m5 12 7-7 7 7" />
      <path d="M12 19V5" />
    </>
  ),
  // 返回（Lucide arrow-left）
  "arrow-left": (
    <>
      <path d="m12 19-7-7 7-7" />
      <path d="M19 12H5" />
    </>
  ),
  // 流程指向（Lucide arrow-right）
  "arrow-right": (
    <>
      <path d="M5 12h14" />
      <path d="m12 5 7 7-7 7" />
    </>
  ),
  // 机器人（模型相关空态，Lucide bot）
  bot: (
    <>
      <path d="M12 8V4H8" />
      <rect width="16" height="12" x="4" y="8" rx="2" />
      <path d="M2 14h2" />
      <path d="M20 14h2" />
      <path d="M15 13v2" />
      <path d="M9 13v2" />
    </>
  ),
  // 扳手（MCP / 工具空态，Lucide wrench）
  wrench: (
    <path d="M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.77-3.77a6 6 0 0 1-7.94 7.94l-6.91 6.91a2.12 2.12 0 0 1-3-3l6.91-6.91a6 6 0 0 1 7.94-7.94l-3.76 3.76z" />
  ),
  // 拼图（扩展 / 技能空态，Lucide puzzle）
  puzzle: (
    <path d="M15.39 4.39a1 1 0 0 0 1.68-.474 2.5 2.5 0 1 1 3.014 3.015 1 1 0 0 0-.474 1.68l1.683 1.682a2.414 2.414 0 0 1 0 3.414L19.61 15.39a1 1 0 0 1-1.68-.474 2.5 2.5 0 1 0-3.014 3.015 1 1 0 0 1 .474 1.68l-1.683 1.682a2.414 2.414 0 0 1-3.414 0L8.61 19.39a1 1 0 0 0-1.68.474 2.5 2.5 0 1 1-3.014-3.015 1 1 0 0 0 .474-1.68l-1.683-1.682a2.414 2.414 0 0 1 0-3.414L4.39 8.61a1 1 0 0 1 1.68.474 2.5 2.5 0 1 0 3.014-3.015 1 1 0 0 1-.474-1.68l1.683-1.682a2.414 2.414 0 0 1 3.414 0z" />
  ),
  // 书本（知识库空态，Lucide book-open）
  book: (
    <>
      <path d="M12 7v14" />
      <path d="M3 18a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1h5a4 4 0 0 1 4 4 4 4 0 0 1 4-4h5a1 1 0 0 1 1 1v13a1 1 0 0 1-1 1h-6a3 3 0 0 0-3 3 3 3 0 0 0-3-3z" />
    </>
  ),
  // 烧瓶（测试用例空态，Lucide flask-conical）
  flask: (
    <>
      <path d="M10 2v7.527a2 2 0 0 1-.211.896L4.72 20.55a1 1 0 0 0 .9 1.45h12.76a1 1 0 0 0 .9-1.45l-5.069-11.023A2 2 0 0 1 14 9.527V2" />
      <path d="M8.5 2h7" />
      <path d="M7 16h10" />
    </>
  ),
  // 图片（Lucide image）
  image: (
    <>
      <rect width="18" height="18" x="3" y="3" rx="2" ry="2" />
      <circle cx="9" cy="9" r="2" />
      <path d="m21 15-3.086-3.086a2 2 0 0 0-2.828 0L6 21" />
    </>
  ),
  // 对话气泡（Lucide message-square）
  message: <path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z" />,
  // 三个点（更多操作）
  more: (
    <>
      <circle cx="5" cy="12" r="2" fill="currentColor" stroke="none" />
      <circle cx="12" cy="12" r="2" fill="currentColor" stroke="none" />
      <circle cx="19" cy="12" r="2" fill="currentColor" stroke="none" />
    </>
  ),
  // 文本属性（Obsidian 笔记属性的文本类型图标）
  text: (
    <>
      <path d="M17 6.1H3" />
      <path d="M21 12.1H3" />
      <path d="M15.1 18H3" />
    </>
  ),
  // 标签属性
  tag: (
    <>
      <path d="M12.586 2.586A2 2 0 0 0 11.172 2H4a2 2 0 0 0-2 2v7.172a2 2 0 0 0 .586 1.414l8.704 8.704a2.426 2.426 0 0 0 3.42 0l6.58-6.58a2.426 2.426 0 0 0 0-3.42z" />
      <circle cx="7.5" cy="7.5" r=".6" fill="currentColor" />
    </>
  ),
  external: (
    <>
      <path d="M15 4h5v5" />
      <path d="M11 13 20 4" />
      <path d="M18 13v6a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h6" />
    </>
  ),
  // 最大化：四角向外括开（Lucide maximize）
  maximize: (
    <>
      <path d="M8 3H5a2 2 0 0 0-2 2v3" />
      <path d="M21 8V5a2 2 0 0 0-2-2h-3" />
      <path d="M3 16v3a2 2 0 0 0 2 2h3" />
      <path d="M16 21h3a2 2 0 0 0 2-2v-3" />
    </>
  ),
  // 还原：四角向内收（Lucide minimize）
  minimize: (
    <>
      <path d="M8 3v3a2 2 0 0 1-2 2H3" />
      <path d="M21 8h-3a2 2 0 0 1-2-2V3" />
      <path d="M3 16h3a2 2 0 0 1 2 2v3" />
      <path d="M16 21v-3a2 2 0 0 1 2-2h3" />
    </>
  ),
  // 全屏：对角双向箭头（Lucide maximize-2）
  fullscreen: (
    <>
      <path d="M15 3h6v6" />
      <path d="M9 21H3v-6" />
      <path d="M21 3l-7 7" />
      <path d="M3 21l7-7" />
    </>
  ),
  // 退出全屏：对角箭头内收（Lucide minimize-2）
  "fullscreen-exit": (
    <>
      <path d="M4 14h6v6" />
      <path d="M20 10h-6V4" />
      <path d="M14 10l7-7" />
      <path d="M3 21l7-7" />
    </>
  ),
  // 复制（Lucide copy）
  copy: (
    <>
      <rect width="14" height="14" x="8" y="8" rx="2" ry="2" />
      <path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2" />
    </>
  ),
  // 下载（Lucide download）
  download: (
    <>
      <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
      <path d="m7 10 5 5 5-5" />
      <path d="M12 15V3" />
    </>
  ),
  models: (
    <>
      <rect x="7.4" y="7.4" width="9.2" height="9.2" rx="2.2" />
      <path d="M10.2 3.4v2.2M13.8 3.4v2.2M10.2 18.4v2.2M13.8 18.4v2.2M3.4 10.2h2.2M3.4 13.8h2.2M18.4 10.2h2.2M18.4 13.8h2.2" />
    </>
  ),
  // 对话气泡 + 加号（与 ZCode 新建任务图标同款：圆形气泡，左下带小尾巴）
  "bubble-plus": (
    <>
      <path d="M7.9 20A9 9 0 1 0 4 16.1L2 22Z" />
      <path d="M12 8v6" />
      <path d="M9 11h6" />
    </>
  ),
  // 线性加号（新增类操作）
  plus: (
    <>
      <path d="M12 5.6v12.8" />
      <path d="M5.6 12h12.8" />
    </>
  ),
  // 星芒（LLM 智能整理）
  sparkles: (
    <>
      <path d="M9.9 15.5a2 2 0 0 0-1.4-1.4L2.4 12.5a.5.5 0 0 1 0-1L8.5 9.9a2 2 0 0 0 1.4-1.4l1.6-6.1a.5.5 0 0 1 1 0l1.6 6.1a2 2 0 0 0 1.4 1.4l6.1 1.6a.5.5 0 0 1 0 1l-6.1 1.6a2 2 0 0 0-1.4 1.4l-1.6 6.1a.5.5 0 0 1-1 0z" />
      <path d="M20 3v4" />
      <path d="M22 5h-4" />
    </>
  ),
  // 文件（新建 Markdown 文件）
  file: (
    <>
      <path d="M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z" />
      <path d="M14 2v4a2 2 0 0 0 2 2h4" />
    </>
  ),
  // 放大镜（页面筛选）
  search: (
    <>
      <circle cx="11" cy="11" r="8" />
      <path d="m21 21-4.3-4.3" />
    </>
  ),
  // 文件夹（新建目录）
  folder: (
    <path d="M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z" />
  ),
  // 回形针（文件上传 / 添加附件）
  paperclip: (
    <path d="M20.4 11.6 12.6 19.4a5 5 0 0 1-7.1-7.1l8.6-8.6a3.35 3.35 0 0 1 4.7 4.7l-8.5 8.5a1.7 1.7 0 0 1-2.4-2.4l7.8-7.8" />
  ),
  // 刷新（资源列表重新加载）
  refresh: (
    <>
      <path d="M20 11a8 8 0 0 0-14.9-3.3" />
      <path d="M5 5v4h4" />
      <path d="M4 13a8 8 0 0 0 14.9 3.3" />
      <path d="M19 19v-4h-4" />
    </>
  ),
  // 图钉（任务置顶标识）
  pin: (
    <>
      <path d="M12 17v5" />
      <path d="M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V7a1 1 0 0 1 1-1 2 2 0 0 0 0-4H8a2 2 0 0 0 0 4 1 1 0 0 1 1 1z" />
    </>
  ),
  // 线性垃圾桶（全局删除操作统一图标）
  trash: (
    <>
      <path d="M4 7h16" />
      <path d="M10 11v6M14 11v6" />
      <path d="M6 7l1 12a2 2 0 0 0 2 2h6a2 2 0 0 0 2-2l1-12" />
      <path d="M9 7V5a1.5 1.5 0 0 1 1.5-1.5h3A1.5 1.5 0 0 1 15 5v2" />
    </>
  ),
  help: (
    <>
      <circle cx="12" cy="12" r="8.6" />
      <path d="M9.7 9.4a2.4 2.4 0 1 1 3.3 2.2c-.7.3-1 .8-1 1.5v.5" />
      <path d="M12 16.6h.01" />
    </>
  ),
};

export default function NavIcon({ name, size = 18 }: { name: NavIconName; size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.7}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
    >
      {PATHS[name]}
    </svg>
  );
}
