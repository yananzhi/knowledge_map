/**
 * E3: real LLM + real backend/Playwright.
 * - Two real turns in two sessions on the same map run concurrently.
 * - A later HTTP send in session S1 receives the SSE `queued` event.
 * - Aborting that queued client request must leave S1's running turn alive.
 * - POST /abort stops S1's running turn (count=1, queued entry already gone);
 *   S2 is unaffected and completes.
 * - S1 can send again and its final message history is consistent.
 */
import { expect, test } from "@playwright/test";
import { resetViewStateToMap } from "./e2e-view-state.js";
import { ensureUserConfig } from "./reset-user-state.js";
import {
  pointUserLlmAtProxy,
  readUserActiveBaseUrl,
  startLlmBarrierProxy,
  type LlmBarrierProxy,
} from "./llm-barrier-proxy.js";

const user = `e3concurrency${Date.now()}`;
const base = "http://127.0.0.1:3001";
const RUN_REAL = process.env.KW_E2E_REAL_LLM === "1";

async function sessionMessages(
  request: import("@playwright/test").APIRequestContext,
  sessionId: string,
): Promise<Array<{ role: string; content: string }>> {
  const res = await request.get(`${base}/api/chat/${user}/sessions/${sessionId}`);
  expect(res.ok()).toBe(true);
  const body = await res.json() as { session: { messages: Array<{ role: string; content: string }> } };
  return body.session.messages;
}

async function turnStatus(
  request: import("@playwright/test").APIRequestContext,
  sessionId: string,
): Promise<string> {
  const res = await request.get(`${base}/api/chat/${user}/sessions/${sessionId}/turn`);
  expect(res.ok()).toBe(true);
  return (await res.json() as { status: string }).status;
}

async function createSession(
  request: import("@playwright/test").APIRequestContext,
  title: string,
): Promise<string> {
  const res = await request.post(`${base}/api/chat/${user}/sessions`, { data: { title } });
  expect(res.ok(), await res.text()).toBe(true);
  return (await res.json() as { session: { id: string } }).session.id;
}

const LONG_PROMPT =
  "请先调用 get_node 读取 root 节点，然后用大约 500 字详细讲解分数，最后再调用 get_node 读取 root 节点。不要修改任何数据。";

test.describe("E3 real two-session concurrency", () => {
  test.setTimeout(10 * 60 * 1000);

  test("two sessions run concurrently; queued disconnect, /abort, completion and resend", async ({ browser, request }) => {
    test.skip(!RUN_REAL, "requires a working real LLM; set KW_E2E_REAL_LLM=1 to run");
    await ensureUserConfig(user, { overwrite: true });
    await resetViewStateToMap(user);
    const upstreamBaseUrl = readUserActiveBaseUrl(user);
    const proxy: LlmBarrierProxy = await startLlmBarrierProxy(upstreamBaseUrl, { holdToolRequests: 2 });
    pointUserLlmAtProxy(user, proxy.proxyBaseUrl);

    const s1 = await createSession(request, "E3会话一");
    const s2 = await createSession(request, "E3会话二");

    const ctxA1 = await browser.newContext();
    const ctxA2 = await browser.newContext();
    const pageA1 = await ctxA1.newPage();
    const pageA2 = await ctxA2.newPage();
    const pageErrors: string[] = [];
    for (const page of [pageA1, pageA2]) page.on("pageerror", (err) => pageErrors.push(err.message));

    const openSession = async (page: import("@playwright/test").Page, sessionId: string): Promise<void> => {
      const loaded = page.waitForResponse((response) =>
        response.request().method() === "GET"
        && response.url().includes(`/api/chat/${user}/sessions/${sessionId}`)
        && response.status() === 200,
      );
      await page.goto(`/?user=${user}&session=${encodeURIComponent(sessionId)}`);
      await loaded;
      await page.locator("textarea").first().waitFor({ state: "visible", timeout: 20_000 });
      await page.waitForTimeout(300);
    };

    try {
      await Promise.all([openSession(pageA1, s1), openSession(pageA2, s2)]);

      const s1Before = await sessionMessages(request, s1);
      const s2Before = await sessionMessages(request, s2);
      const s1AssistantsBefore = s1Before.filter((m) => m.role === "assistant").length;
      const s2AssistantsBefore = s2Before.filter((m) => m.role === "assistant").length;

      // Two real turns in two sessions on the same map start concurrently.
      await Promise.all([
        (async () => {
          await pageA1.locator("textarea").first().fill(LONG_PROMPT);
          await pageA1.locator('button[aria-label="发送消息"]').click();
        })(),
        (async () => {
          await pageA2.locator("textarea").first().fill(LONG_PROMPT);
          await pageA2.locator('button[aria-label="发送消息"]').click();
        })(),
      ]);
      await Promise.all([
        pageA1.locator('button[aria-label="停止生成"]').waitFor({ state: "visible", timeout: 30_000 }),
        pageA2.locator('button[aria-label="停止生成"]').waitFor({ state: "visible", timeout: 30_000 }),
      ]);
      // Barrier: both real model requests (with tools) must actually arrive.
      await proxy.waitForToolRequests(2, 90_000);
      const barrierReachedAt = Date.now();
      await expect.poll(() => turnStatus(request, s1), { timeout: 30_000 }).toBe("running");
      await expect.poll(() => turnStatus(request, s2), { timeout: 30_000 }).toBe("running");

      // Same-session later send (direct HTTP client) reaches the server and
      // receives the SSE `queued` event because S1's turn is running.
      const queuedAbort = new AbortController();
      const queuedResponse = await fetch(`${base}/api/chat/${user}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          message: "请只回复四个字：收到收到。不要调用任何工具，不要修改任何数据。",
          session_id: s1,
        }),
        signal: queuedAbort.signal,
      });
      expect(queuedResponse.status).toBe(200);
      expect(queuedResponse.headers.get("content-type") ?? "").toContain("text/event-stream");
      const reader = queuedResponse.body!.getReader();
      const decoder = new TextDecoder();
      let queuedText = "";
      const readDeadline = Date.now() + 30_000;
      while (!queuedText.includes('"queued"')) {
        if (Date.now() > readDeadline) {
          throw new Error(`queued SSE event not received in time: ${queuedText.slice(-300)}`);
        }
        const { value, done } = await reader.read();
        if (done) throw new Error(`queued SSE stream ended before queued event: ${queuedText}`);
        queuedText += decoder.decode(value, { stream: true });
      }
      const queuedSeenAt = Date.now();

      // Disconnect the queued request itself. S1's running turn must remain.
      queuedAbort.abort();
      await reader.cancel().catch(() => undefined);
      const disconnectedAt = Date.now();
      await pageA1.waitForTimeout(800);
      await expect(pageA1.locator('button[aria-label="停止生成"]')).toHaveCount(1, { timeout: 5_000 });
      await expect.poll(() => turnStatus(request, s1), { timeout: 10_000 }).toBe("running");

      // Stop S1's running turn via /abort. Only the running turn remains to be
      // aborted (count=1); queued disconnect removed the queued entry. S2 is
      // unaffected and completes independently.
      const abortAt = Date.now();
      const abortRes = await request.post(`${base}/api/chat/${user}/abort`, { data: { session_id: s1 } });
      expect(abortRes.ok(), await abortRes.text()).toBe(true);
      const abortBody = await abortRes.json() as { aborted: boolean; count: number };
      expect(abortBody.aborted).toBe(true);
      expect(abortBody.count).toBe(1);
      // Release the model barrier: S2's held real request proceeds; S1 is aborted.
      proxy.release();
      await expect(pageA1.locator('button[aria-label="停止生成"]')).toHaveCount(0, { timeout: 60_000 });
      await expect.poll(() => turnStatus(request, s1), { timeout: 60_000 }).toBe("idle");

      // S2 completes independently.
      await expect.poll(() => turnStatus(request, s2), { timeout: 180_000 }).toBe("idle");
      await expect(pageA2.locator('button[aria-label="停止生成"]')).toHaveCount(0, { timeout: 180_000 });
      const s2After = await sessionMessages(request, s2);
      expect(s2After.some((m) => m.role === "user" && m.content.includes("详细讲解分数"))).toBe(true);
      expect(s2After.filter((m) => m.role === "assistant").length).toBeGreaterThan(s2AssistantsBefore);
      expect((s2After.filter((m) => m.role === "assistant").at(-1)?.content ?? "").trim().length).toBeGreaterThan(0);
      const s2DoneAt = Date.now();

      // The disconnected queued message must never have run/been persisted.
      const s1AfterAbort = await sessionMessages(request, s1);
      expect(s1AfterAbort.some((m) => m.role === "user" && m.content.includes("收到收到"))).toBe(false);

      // S1 is usable again after abort: resend a real turn and verify final history.
      await pageA1.locator("textarea").first().fill(
        "请只回复四个字：已经恢复。不要调用任何工具。",
      );
      await pageA1.locator('button[aria-label="发送消息"]').click();
      await pageA1.locator('button[aria-label="停止生成"]').waitFor({ state: "visible", timeout: 30_000 });
      await expect(pageA1.locator('button[aria-label="停止生成"]')).toHaveCount(0, { timeout: 180_000 });
      await expect.poll(async () => {
        return (await sessionMessages(request, s1)).filter((m) => m.role === "assistant").length;
      }, { timeout: 180_000 }).toBeGreaterThan(s1AssistantsBefore);
      const s1After = await sessionMessages(request, s1);
      expect(s1After.some((m) => m.role === "user" && m.content.includes("已经恢复"))).toBe(true);
      expect(s1After.some((m) => m.role === "user" && m.content.includes("收到收到"))).toBe(false);
      const s1Last = s1After.filter((m) => m.role === "assistant").at(-1);
      expect((s1Last?.content ?? "").trim().length).toBeGreaterThan(0);
      expect(await turnStatus(request, s1)).toBe("idle");
      const resendDoneAt = Date.now();

      expect(pageErrors).toEqual([]);
      console.log(JSON.stringify({
        e3: "two-session-real-concurrency",
        s1,
        s2,
        barrierReachedAt,
        queuedSeenAt,
        disconnectedAt,
        abortAt,
        s2DoneAt,
        resendDoneAt,
        s1AssistantCountBefore: s1AssistantsBefore,
        s1AssistantCountAfter: s1After.filter((m) => m.role === "assistant").length,
        s2AssistantCountBefore: s2AssistantsBefore,
        s2AssistantCountAfter: s2After.filter((m) => m.role === "assistant").length,
      }));
    } finally {
      proxy.release();
      await proxy.close();
      await ctxA1.close();
      await ctxA2.close();
    }
  });
});
