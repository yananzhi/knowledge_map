import { test, expect, type Route } from "@playwright/test";

/**
 * batch-progress.spec.ts — 批次进度 SSE 端到端验收（S11d，Phase6 保留）。
 *
 * 验收目标（breakdown L84）：批次跑时主界面看到任务树实时更新。
 *
 * 策略：不跑真实长程批次（orchestrator 多次 LLM 调用，几分钟等不起，且
 * 属于 orchestrator.test.ts 后端已覆盖的范畴）。这里验证的是 **前端链路**：
 * chat 触发 → SSE batch_* 事件流 → transport dispatchSSEEvent
 * → ChatPanel reduceBatchProgress → useLayoutState batchProgress →
 * BatchProgressPanel 渲染任务树 + 状态着色。
 *（Phase6：旧 batchMode 早返分支已删；batch_* 事件现由 Skill 路经 batch-job
 * 工具侧发出，前端消费链不变，本 spec 全 mock 依然有效。）
 *
 * 做法：用 Playwright `page.route` 拦截后端，对 `POST /api/chat/:userId`
 * 返回预制的 batch_* SSE 事件流（batch_start→subtask_start→subtask_end→
 * batch_review→batch_done→done），其余 config/session/map 端点返回最小
 * 合法响应让前端不报错。断言 BatchProgressPanel 出现在 DOM、任务节点
 * 文案渲染、完成统计、批次完成状态徽章。
 *
 * 注：本 spec 走 HTTP 模式（Vite dev @ 5173 代理 /api → 后端），但所有
 * /api 请求被 page.route 拦截，因此无需真实后端运行。
 */

const USER = "e2ebatch1";

/** 构造一条 SSE data 行：`data: {json}\n\n` */
function sse(payload: Record<string, unknown>): string {
  return `data: ${JSON.stringify(payload)}\n\n`;
}

/** 预制的批次进度 SSE 事件序列（模拟 orchestrator onProgress 回调发出的事件）。 */
function batchSseBody(): string {
  const batchId = "batch-e2e-1";
  const events: string[] = [
    // start_batch 的 tool_call_start：前端 onToolCallEnd 只更新已存在的 call_id
    // 条目（ChatPanel.tsx），所以必须先有 start 事件把初始卡片（status=loading）
    // 登记进消息，否则后面的 end 事件无条目可更新、messageBatchIds 认不出。
    sse({
      type: "tool_call_start",
      call_id: "call-start-1",
      tool_name: "start_batch",
      args: { user_request: "生成 2 个数学页面" },
    }),
    sse({
      type: "batch_start",
      batchId,
      rootRequest: "生成 2 个数学页面",
      taskCount: 2,
      concurrency: 1,
    }),
    sse({
      type: "subtask_start",
      batchId,
      taskId: "task-a",
      taskType: "explore",
      parentId: "root",
      label: "探索节点 A",
    }),
    sse({
      type: "subtask_start",
      batchId,
      taskId: "task-b",
      taskType: "explore",
      parentId: "root",
      label: "探索节点 B",
    }),
    sse({
      type: "subtask_end",
      batchId,
      taskId: "task-a",
      status: "completed",
      reportSummary: "找到目标 line 5-10",
    }),
    sse({
      type: "subtask_end",
      batchId,
      taskId: "task-b",
      status: "completed",
      reportSummary: "找到目标 line 20-25",
    }),
    sse({
      type: "batch_review",
      batchId,
      summary: "审核通过",
    }),
    sse({
      type: "batch_done",
      batchId,
      status: "completed",
      summary: "批次完成：2 个子任务全部通过",
    }),
    // start_batch 的 tool_call_end：把 batch_id 写进本条 assistant 消息的 tool_results。
    // 内联状态条靠 messageBatchIds(msg)（tool_name=start_batch + status=success +
    // batch_id 非空，见 chat-helpers.ts）才认得出这条消息关联了哪个后台批次；
    // 缺了它状态条根本不渲染，面板也就无从展开。
    sse({
      type: "tool_call_end",
      call_id: "call-start-1",
      result: {
        tool_name: "start_batch",
        args: { user_request: "生成 2 个数学页面" },
        // 线上字段是 result（见 api.test.ts 的真实 SSE 报文）；本地 tool_results
        // 判定看 status（chat-helpers.ts:messageBatchIds）。两个都给，避免
        // 「wire 名 vs 本地名」不一致导致卡片认不出。
        result: "success",
        status: "success",
        display: `后台批量任务已启动：${batchId}`,
        data: { batch_id: batchId, trace_id: "trace-e2e-1" },
      },
    }),
    // 结束信号：done 事件让 http-transport 停止读取
    sse({ type: "done", trace_id: "trace-e2e-1" }),
  ];
  return events.join("");
}

/** 全局路由处理器：按 method+path 分发 mock 响应。 */
async function fulfillApi(route: Route): Promise<void> {
  const req = route.request();
  const url = new URL(req.url());
  const path = url.pathname;
  const method = req.method();

  // LLM config — 让 ChatPanel 认为 LLM 已配置
  if (path === `/api/config/${USER}` && method === "GET") {
    return route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        active_llm: "default",
        llms: { default: { name: "default", model: "mock-model", api_key: "k", base_url: "http://mock", max_output_tokens: 4096 } },
        content_gen: { intro_generation_mode: "simple" },
      }),
    });
  }

  // 创建 session — handleSendWithMessage 无 activeSessionId 时先建会话
  if (path === `/api/chat/${USER}/sessions` && method === "POST") {
    return route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ session: { id: "s1", title: "新会话", created_at: new Date().toISOString(), messages: [] } }),
    });
  }

  // 会话列表 — refreshSessionList
  if (path === `/api/chat/${USER}/sessions` && method === "GET") {
    return route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ sessions: [{ id: "s1", title: "新会话", created_at: new Date().toISOString() }], active_session_id: "s1" }),
    });
  }

  // 单个会话 — loadSession/apiGetSession
  const sessionMatch = path.match(new RegExp(`/api/chat/${USER}/sessions/([^/]+)$`));
  if (sessionMatch && method === "GET") {
    return route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ session: { id: sessionMatch[1], title: "新会话", created_at: new Date().toISOString(), messages: [] } }),
    });
  }

  // 发送消息 — 返回批次进度 SSE 流（核心）
  if (path === `/api/chat/${USER}` && method === "POST") {
    return route.fulfill({
      status: 200,
      contentType: "text/event-stream",
      headers: { "Cache-Control": "no-cache", Connection: "keep-alive" },
      body: batchSseBody(),
    });
  }

  // 引导词 — 返回空
  if (path === `/api/chat/${USER}/guidance`) {
    return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ words: [], is_fallback: true }) });
  }

  // 地图 — 返回最小合法 map 让 KnowledgeMap 不崩（FullMapData 需要 label + children）
  if (path === `/api/map/${USER}` && method === "GET") {
    return route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        label: "root",
        children: [],
        nodes: { root: { id: "root", label: "root", children: [] } },
      }),
    });
  }

  // map revision — useMapSyncPoller 周期拉，返回 0 避免重试循环
  if (path === `/api/map/${USER}/revision` && method === "GET") {
    return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ revision: 0 }) });
  }

  // git status — Layout 可能拉，返回干净状态
  if (path === `/api/git-status` && method === "GET") {
    return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ dirty: false, ahead: 0, behind: 0 }) });
  }

  // health
  if (path === "/api/health") {
    return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ ok: true }) });
  }

  // auth status — authConfigured=false 让 useAuth 直接判定已认证，绕过登录页
  if (path === "/api/auth/status") {
    return route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ authenticated: false, authConfigured: false }),
    });
  }

  // 其余 API 返回 404（不挂起），让 networkidle 能收敛；关键端点都已 mock
  return route.fulfill({ status: 404, contentType: "application/json", body: JSON.stringify({ error: "not mocked" }) });
}

test.beforeEach(async ({ page }) => {
  // 注意：glob `**/api/**` 会误匹配 `/src/services/api/index.ts`（含 api/ 段），
  // 用明确的 /api 前缀 URL 匹配，避免拦到前端模块加载。
  await page.route("http://localhost:5173/api/**", fulfillApi);
});

test.describe("批次进度 SSE 端到端 (S11d)", () => {
  test("chat 触发批次后 BatchProgressPanel 渲染任务树 + 状态", async ({ page }) => {
    await page.goto(`http://localhost:5173/?user=${USER}`);
    // 初始 API 调用（config/sessions/guidance/map）settle，避免 fill 期间组件重挂
    await page.waitForLoadState("networkidle").catch(() => { /* 兜底 */ });

    // 等 ChatPanel 输入框就绪并稳定（用 locator 确保每次重解析，避免 detach）
    const textarea = page.locator("textarea").first();
    await textarea.waitFor({ state: "visible", timeout: 20000 });
    // fill 自带 actionability 重试；若仍 detach，短暂等待后再试
    await textarea.fill("生成 2 个数学页面");

    // 发送一条消息触发 batch SSE 流
    await page.locator('button[aria-label="发送消息"]').click();

    // Phase5：BatchProgressPanel 不再内联常显，而是挂在发起消息下方那条
    // 「后台任务 · <rootRequest> · x/y」内联状态条里，点它的展开按钮才渲染
    // （组件见 BatchInlineStatus.tsx；与 jsdom 用例 ChatPanel.batch-inline.test.tsx
    // 「点 toggle 出现 popover 并显示 rootRequest」同一契约）。
    const strip = page.locator('[data-testid="batch-inline-batch-e2e-1"]');
    await strip.waitFor({ state: "visible", timeout: 20000 });
    await strip.locator("button").click();

    // BatchProgressPanel 展开后出现在 DOM
    const panel = page.locator('[data-testid="batch-progress-panel"]');
    await panel.waitFor({ state: "visible", timeout: 15000 });

    // 批次根请求文案可见
    await expect(panel).toContainText("生成 2 个数学页面");

    // 两个任务节点渲染（[explore] 前缀 + 标签）
    await expect(panel).toContainText("[explore] 探索节点 A");
    await expect(panel).toContainText("[explore] 探索节点 B");

    // 任务报告摘要可见
    await expect(panel).toContainText("找到目标 line 5-10");
    await expect(panel).toContainText("找到目标 line 20-25");

    // 完成统计：2 个完成
    await expect(panel).toContainText(/完成\s*2/);

    // 批次完成状态徽章（batch_done status=completed → "已完成"）
    await expect(panel).toContainText("已完成");

    // 批次 summary 可见
    await expect(panel).toContainText("批次完成：2 个子任务全部通过");
  });
});

for (const view of ["desktop", "mobile"] as const) {
  test(`${view}：执行中的交接进入等待时显示原因`, async ({ page }) => {
    await page.setViewportSize(view === "mobile" ? { width: 390, height: 844 } : { width: 1280, height: 800 });
    const batchId = "batch-e2e-wait";
    const events = [
      sse({ type: "tool_call_start", call_id: "start", tool_name: "start_batch", args: { user_request: "整理地图" } }),
      sse({ type: "batch_start", batchId, rootRequest: "整理地图", taskCount: 1, concurrency: 1 }),
      sse({ type: "subtask_start", batchId, taskId: "main", taskType: "main-agent", parentId: "root", label: "删除旧节点" }),
      sse({ type: "tool_call_end", call_id: "start", result: { tool_name: "start_batch", args: {}, result: "success", status: "success", display: "已启动", data: { batch_id: batchId } } }),
      sse({ type: "done", trace_id: "trace-wait" }),
    ].join("");
    await page.route(`http://localhost:5173/api/chat/${USER}`, async (route) => {
      if (route.request().method() !== "POST") return route.fallback();
      await route.fulfill({ status: 200, contentType: "text/event-stream", body: events });
    });
    await page.route(`http://localhost:5173/api/batches/${USER}/${batchId}`, async (route) => {
      await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({
        batchId, status: "running", rootRequest: "整理地图", total: 1, pending: 1, running: 0, completed: 0, failed: 0,
        updatedAt: new Date().toISOString(), tasks: [{ taskId: "main", taskType: "main-agent", parentId: "root", label: "删除旧节点", status: "pending", reportSummary: "等待用户处理：存在引用" }],
      }) });
    });
    await page.goto(`http://localhost:5173/?user=${USER}`);
    if (view === "mobile") await page.getByRole("button", { name: "对话", exact: true }).click();
    const input = page.locator("textarea:visible").first();
    await input.fill("整理地图");
    await page.locator('button[aria-label="发送消息"]').click();
    const strip = page.locator(`[data-testid="batch-inline-${batchId}"]`);
    await strip.waitFor({ state: "visible" });
    await strip.locator("button").click();
    await expect(page.locator('[data-testid="batch-progress-panel"]')).toContainText("等待用户处理：存在引用", { timeout: 15000 });
  });
}
