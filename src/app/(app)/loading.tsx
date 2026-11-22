// 路由切换骨架屏：点击侧边栏导航后立即显示，替代“旧页面冻结到新页面到达”的感知延迟。
// 形态贴近常规页面（页头 + 统计卡网格），Shimmer 微光循环。

export default function Loading() {
  return (
    <div className="page-loading" aria-busy="true" aria-label="页面加载中">
      <div className="page-loading-head">
        <div className="pl-block pl-title" />
        <div className="pl-block pl-sub" />
      </div>
      <div className="page-loading-grid">
        {[0, 1, 2, 3].map((i) => (
          <div className="pl-card" key={i}>
            <div className="pl-block pl-line w40" />
            <div className="pl-block pl-num" />
          </div>
        ))}
      </div>
      <div className="pl-panel">
        <div className="pl-block pl-line w60" />
        <div className="pl-block pl-line w100" />
        <div className="pl-block pl-line w80" />
      </div>
    </div>
  );
}
