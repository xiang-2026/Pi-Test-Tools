// simple-mind-map（MIT，https://github.com/wanglin2/mind-map）未随包发布 TS 类型，
// 这里提供本项目用到的最小声明：构造、数据读写、命令、节点查找、视图操作与 Drag 插件。
// 注意：声明必须与 node_modules 里的实现逐一核对，写错的类型拦不住运行时报错。
declare module "simple-mind-map" {
  export interface MindMapNodeData {
    text: string;
    /** 节点标签（渲染为彩色小胶囊），用于优先级等 */
    tag?: string[];
    /** 备注（悬停显示） */
    note?: string;
    /** 子树是否展开 */
    expand?: boolean;
    uid?: string;
    isActive?: boolean;
    [key: string]: unknown;
  }
  export interface MindMapTreeData {
    data: MindMapNodeData;
    children?: MindMapTreeData[];
    [key: string]: unknown;
  }
  /** 节点实例（renderer.findNodeByUid 返回） */
  export interface MindMapNode {
    uid: string;
    /** 层级：根节点为 0 */
    layerIndex: number;
    isRoot: boolean;
    nodeData: { data: MindMapNodeData; children?: MindMapTreeData[] };
    /** 节点所在的 svg 分组（svg.js G），rbox 返回其在窗口中的实际位置 */
    group?: { rbox(): { x: number; y: number; width: number; height: number } } | null;
    getData(key?: string): unknown;
    setData(data: Record<string, unknown>): void;
  }
  export interface MindMapOptions {
    el: HTMLElement;
    data?: MindMapTreeData;
    layout?: string;
    theme?: string;
    themeConfig?: Record<string, unknown>;
    readonly?: boolean;
    /** 鼠标滚轮行为：zoom（缩放）/ move（平移） */
    mousewheelAction?: string;
    /** 首次渲染后自动适配视野 */
    fit?: boolean;
    /** 适配时四周留白 */
    fitPadding?: number;
    /** 允许节点自由拖拽定位 */
    enableFreeDrag?: boolean;
    /** 节点文本自动换行宽度 */
    textAutoWrapWidth?: number;
    /** 内联编辑框（contenteditable）挂载节点，null 表示 body */
    customInnerElsAppendTo?: HTMLElement | null;
    /** 自定义「是否响应快捷键」判断，优先于内置判断 */
    customCheckEnableShortcut?: (e: KeyboardEvent) => boolean;
    [key: string]: unknown;
  }
  class MindMap {
    constructor(opt: MindMapOptions);
    static usePlugin(plugin: unknown): void;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    on(event: string, fn: (...args: any[]) => void): void;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    off(event: string, fn: (...args: any[]) => void): void;
    /** 更新数据并重渲 */
    setData(data: MindMapTreeData): void;
    /** 读取当前节点树（含自定义字段） */
    getData(withConfig?: boolean): MindMapTreeData;
    render(): void;
    /** 容器尺寸变化后重新计算画布（宽高变化时内部会触发一次重渲） */
    resize(): void;
    destroy(): void;
    execCommand(name: string, ...args: unknown[]): void;
    /** 把某个 class 登记为「内联编辑元素」，快捷键在这些元素上也会响应 */
    addEditNodeClass(className: string): void;
    view: {
      enlarge(): void;
      narrow(): void;
      /** 复位缩放与位移 */
      reset(): void;
      /** 适配画布 */
      fit(): void;
      /** 设置缩放；传 cx/cy（窗口坐标）时以该点为基准缩放 */
      setScale(scale: number, cx?: number, cy?: number): void;
      getTransformData(): { transform: unknown; state: { scale: number; x: number; y: number } };
      /** 平移（相对当前位移） */
      translateXY(x: number, y: number): void;
    };
    /** 画布根 svg：rbox 为内容当前的窗口坐标包围盒 */
    draw: { rbox(): { x: number; y: number; width: number; height: number } };
    renderer: {
      root: MindMapNode | null;
      activeNodeList: MindMapNode[];
      findNodeByUid(uid: string): MindMapNode | null;
      /** 写入节点数据并按需重渲（不做历史记录） */
      setNodeDataRender(node: MindMapNode, data: Record<string, unknown>, notRender?: boolean): void;
      textEdit: {
        isShowTextEdit(): boolean;
        hideEditTextBox(): void;
      };
    };
  }
  export default MindMap;
}

declare module "simple-mind-map/src/plugins/Drag" {
  const Drag: unknown;
  export default Drag;
}
