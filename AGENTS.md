# pi-testing-tools 开发原则

## 参考资料

- Pi 官网：https://pi.dev/
- Pi GitHub：https://github.com/earendil-works/pi
- 本项目：pi-testing-tools（测试用例智能生产平台，详见 README.md）
- 参考项目：ZCode-main，位于 `/Users/xiangmac/Desktop/test-tools-2/源码文件/ZCode-main`

> ZCode-main 是 pnpm 多包单体仓库（`apps/*` + `packages/*`，Vite + 独立 server），与本项目的 Next.js 单包结构不同。
> 只借鉴其架构思路、交互实现与工程约定，不要把代码整体搬入、也不要引入 pnpm workspace。

## 改动原则

1. 考虑性能与稳定性。
2. 尽量减少依赖，选型时考虑开源协议。
3. UI 样式优先使用组件库（`src/components/ui/`）现有功能，然后按需调整，不随意引入新 UI 库。

落地要求：

- 新增依赖前先确认「现有依赖能否实现」；确实要加时说明理由与开源协议（禁止 GPL/AGPL 类强传染协议进入主链路）。
- 数据层沿用 `node:sqlite` + `src/lib/queries.ts` 集中 SQL，不引入 ORM；Schema 变更走 `schema.ts` 的 `migrationsSql` 增量补列，不重建表。
- 改阶段执行链路（`src/lib/agent/orchestrator.ts`、`src/lib/stage-runner.ts`）注意容错策略（2026-11 调整）：模型已配置但调用失败时**不降级本地模板**——按「调大等待时长（`LLM_ATTEMPT_TIMEOUT_MS`，默认 300s）+ 多次重试（`LLM_MAX_ATTEMPTS`，默认 3）+ 显式失败提示」处理，由用户选择重试或稍后再试；只有未配置模型时才走本地规则引擎（无模型模式）。同时保留快照兼容性：下游读取上游 `data_json` 一律按可选字段处理，旧快照不能崩。
- 前端改动优先复用 `src/components/ui/` 与 `src/app/globals.css` 的现有变量/类，不新增 CSS-in-JS 或第二条样式体系。

## 工具约定

- 浏览器验证默认使用内置浏览器控制工具（browser-use），不默认使用 Playwright MCP，除非明确要求本地浏览器验证。
