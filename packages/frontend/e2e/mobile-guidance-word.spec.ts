import { test, expect } from "@playwright/test";

// Regression guard for the mobile guidance-word → chat flow.
//
// Why this exists alongside the jsdom test in Layout.mobile.test.tsx: jsdom
// does not emulate real touch events or viewport layout, so it cannot prove
// the flow works on an actual phone. This test drives the real browser at a
// 390×844 phone viewport with hasTouch, tapping the 💡 icon and a guidance
// chip, and asserts the question actually lands in the chat box.
//
// Preconditions (same as tab-bar-centering.spec.ts): a running dev server
// (5173) + backend, with seed map data and an LLM configured for the
// `default` user so the sent message can produce a reply.

test.use({ hasTouch: true });

test("mobile: tapping a guidance word sends message to chat", async ({ page }) => {
  test.setTimeout(90000);
  // This is a UI flow test, not a real-LLM test: mock guidance + chat SSE locally so no external LLM runs.
  await page.route("**/api/chat/default/guidance*", (route) =>
    route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        words: [
          { text: "这句话什么意思？", message: "这句话是什么意思？" },
          { text: "举个例子", message: "能举个例子吗？" },
        ],
        is_fallback: false,
      }),
    }),
  );
  await page.route("**/api/nodes/default/math/guidance", (route) =>
    route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        words: [
          { text: "这句话什么意思？", message: "这句话是什么意思？" },
          { text: "举个例子", message: "能举个例子吗？" },
        ],
        is_fallback: false,
      }),
    }),
  );
  await page.route("**/api/chat/default", async (route) => {
    if (route.request().method() !== "POST") return route.continue();
    return route.fulfill({
      status: 200,
      contentType: "text/event-stream",
      headers: { "Cache-Control": "no-cache" },
      body:
        `data: ${JSON.stringify({ type: "text", content: "这是 Mock LLM 的回复。" })}\n\n` +
        `data: ${JSON.stringify({ type: "done", trace_id: "mock-guide" })}\n\n`,
    });
  });
  // Emulate a real phone — triggers isMobile=true in DeviceContext.
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/?user=default");
  await page.waitForTimeout(2500);

  // Select the "数学" (math) node.
  await page.evaluate(() => {
    const el = document.querySelector('svg g[data-node-id="math"]');
    if (el) el.dispatchEvent(new MouseEvent("click", { bubbles: true }));
  });
  await page.waitForTimeout(1500);

  // Tap the 💡 guidance icon on the selected node to open the popover.
  // The visible emoji is `.guidance-icon`, but the click handler lives on
  // the transparent `.guidance-icon-hit` circle (D3 .on("click")).
  const guidanceHit = page.locator(".guidance-icon-hit").first();
  await guidanceHit.waitFor({ state: "attached", timeout: 20000 });
  await page.evaluate(() => {
    const el = document.querySelector(".guidance-icon-hit") as Element | null;
    el?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
  });
  await page.waitForTimeout(800);

  // Mobile bottom-sheet should show guidance word chips.
  const sheet = page.locator(".guidance-popover");
  await expect(sheet).toBeVisible();
  const chips = sheet.locator("button");
  expect(await chips.count()).toBeGreaterThan(0);

  // Capture chat textarea presence BEFORE the tap (chat view is hidden on map).
  const chatBefore = await page.locator("textarea:visible").count();

  // THE REPRO: tap a guidance word chip on mobile (real touch gesture).
  await chips.first().tap();
  await page.waitForTimeout(2000);

  // Diagnostics
  console.log("[REPRO] chat textarea visible before tap:", chatBefore);
  console.log("[REPRO] chat textarea visible after tap:", await page.locator("textarea:visible").count());
  console.log("[REPRO] .chat-markdown bubbles after tap:", await page.locator(".chat-markdown").count());
  console.log("[REPRO] guidance-popover still open:", await page.locator(".guidance-popover").count());

  // After the tap: chat view is visible (textarea visible) and a message
  // bubble was added (the sent question).
  expect(await page.locator("textarea:visible").count()).toBeGreaterThan(0);
  expect(await page.locator(".chat-markdown").count()).toBeGreaterThan(0);
});
