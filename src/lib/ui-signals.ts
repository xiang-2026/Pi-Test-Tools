// 跨组件的轻量 UI 信号：侧边栏自动收起、文稿面板开合广播。
// 集中定义避免字符串在多处漂移（写入方在一个组件、读取方在另一个组件，拼错不会报错）。

/** 一次性标记：发送首条需求后跳转对话页时，侧边栏应收起。写入方 WelcomeView，读取方 Sidebar。 */
export const COLLAPSE_SIDEBAR_ON_ENTER_KEY = "tcs.collapseSidebarOnEnter";

/** 右侧文稿面板打开（查看阶段详情）。 */
export const ART_PANEL_OPEN_EVENT = "tcs:art-panel-open";
/** 右侧文稿面板关闭。 */
export const ART_PANEL_CLOSE_EVENT = "tcs:art-panel-close";

/** 写入「进入对话页时收起侧边栏」的一次性标记。 */
export function markCollapseSidebarOnEnter(): void {
  try {
    sessionStorage.setItem(COLLAPSE_SIDEBAR_ON_ENTER_KEY, "1");
  } catch {
    /* 隐私模式等场景写入失败时忽略：仅影响一次自动收起 */
  }
}

/** 读取并清除标记（只生效一次）。 */
export function consumeCollapseSidebarOnEnter(): boolean {
  try {
    const marked = sessionStorage.getItem(COLLAPSE_SIDEBAR_ON_ENTER_KEY) === "1";
    if (marked) sessionStorage.removeItem(COLLAPSE_SIDEBAR_ON_ENTER_KEY);
    return marked;
  } catch {
    return false;
  }
}
