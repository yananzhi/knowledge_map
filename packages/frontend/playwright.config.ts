import { defineConfig } from "@playwright/test";

/**
 * Playwright configuration for the frontend package.
 *
 * Tests simulate Electron desktop mode via addInitScript (setting
 * window.electronAPI.deploymentMode = "desktop") to trigger srcdoc
 * iframe behavior — the same code path as a real Electron app.
 *
 * To run all E2E tests:  npx playwright test
 * To run specific test:  npx playwright test -g "navigate_back"
 */
export default defineConfig({
  testDir: "./e2e",
  // E09 性能测量专属 spec（分钟级）不进默认 e2e：由 scripts/perf-multi-map.mjs 单独跑。
  // note-editor.spec.ts runs against its own Vite fixture server (e2e/note-editor.vite.config.ts)
  // via note-editor-playwright.config.ts; it must not be picked up by the app dev-server config.
  testIgnore: ["**/multi-map-e09-perf.spec.ts", "**/note-editor.spec.ts"],
  // 默认 E2E 统一使用本地 Mock LLM（把 data 下测试配置临时指向 mock 服务并在结束后恢复）；
  // KW_E2E_REAL_LLM=1 时 globalSetup 跳过，真机用例走真实配置。
  globalSetup: "./e2e/global-mock-llm-setup.ts",
  globalTeardown: "./e2e/global-mock-llm-teardown.ts",
  // Retry once: the D3/SVG e2e specs occasionally flake on first run under load
  // (node not rendered within 20s, srcdoc origin race) — a retry absorbs that
  // without masking real regressions (a consistently-failing test still fails
  // after retry). Keep <2 so a genuinely broken suite doesn't hide behind retries.
  retries: 1,
  // 2026-10-18：显式限制并发。默认 workers = 核数/2（本机 6+），而 skill 类 spec 会经真 LLM
  // 起**后台批次**（每个批次几十个建页任务），后端 map 写锁被抢满 → 其它 spec 的 beforeAll
  // API 调用打不进去（实测 plan-link-reorg `beforeAll hook timeout of 30000ms`）、SVG 节点
  // 5000ms 内渲染不出来（insert-node-flows#6）。压到 3 后这些属"加载抖动"的失败应消失；
  // 真正的一致性回归不会因此变绿（retry 后仍红）。
  // 2026-10-18：**串行**（workers: 1）。根因不是"某个用例慢"，而是**共用一个 dev 后端**：
  // 真机 skill 类 spec 的建页/后台批次会长时间持有 map 写锁，其它 spec 的建节点/改图 API 只能排队——
  // 实测 plan-link-reorg 的 beforeAll（建 4 个节点）**60s 超时 → 抬到 180s 仍超时**
  // （`"beforeAll" hook timeout of 180000ms exceeded`），而隔离单跑该文件 3/3 全过。
  // workers>1 时这类"排队"型假红无法靠加预算解决，故 release 门禁取串行。代价：e2e 约 50-60 分钟。
  workers: 1,
  // 钩子（beforeAll/afterAll）沿用全局 timeout。默认 30s 在真机 skill 批次压后端时不够
  // （实测 plan-link-reorg beforeAll/afterAll 双双 30s 超时），抬到 60s 留余量；
  // 单条用例自己设的更小预算（如 5s/60s）不受影响。
  timeout: 60_000,
  use: {
    baseURL: "http://localhost:5173",
  },
  webServer: {
    command: "npm run dev",
    url: "http://localhost:5173",
    reuseExistingServer: true,
  },
});
