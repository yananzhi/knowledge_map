import { test, expect, type Page } from "@playwright/test";
import path from "node:path";
import fse from "fs-extra";
import { ChatService } from "../../backend/src/services/chat-service.js";
import { ConfigService } from "../../backend/src/services/config-service.js";
import { readHistoryFixture } from "../../backend/src/test-cases/session-auto-compact-real/fixture.js";

const dataDir = process.env.KW_AUTO_COMPACT_DATA_DIR;
const userId = "autocompactreal";
const toggleName = "自动压缩较长的聊天会话";

async function sendMessage(page: Page, message: string): Promise<void> {
  const input = page.locator("textarea").first();
  await input.fill(message);
  const responsePromise = page.waitForResponse(response => response.request().method() === "POST"
    && (new URL(response.url()).pathname === `/api/chat/${userId}` || /\/maps\/[^/]+\/chat$/.test(new URL(response.url()).pathname)), { timeout: 240_000 });
  await page.getByRole("button", { name: "发送消息", exact: true }).click();
  const response = await responsePromise;
  expect(response.ok()).toBeTruthy();
  await response.finished();
  await expect(page.getByRole("button", { name: "停止生成", exact: true })).toHaveCount(0, { timeout: 240_000 });
}

/** Real UI + authenticated HTTP + actual provider. No request routing or mock auth. */
test("setting on → automatic checkpoint → refresh persistence → off prevents further checkpoints", async ({ page, context }) => {
  test.skip(!dataDir, "Run using playwright-auto-compaction.config.ts for a dedicated isolated backend and frontend");
  if (!dataDir) throw new Error("Missing isolated fixture root");
  const fixture: { sessionId: string } = await fse.readJson(path.join(dataDir, "fixture.json"));
  const chat = new ChatService(dataDir);
  const settings = new ConfigService(dataDir);
  const history = await readHistoryFixture();
  const original = await chat.readSession(userId, fixture.sessionId);
  expect(original).toBeTruthy();
  const login = await context.request.post("/api/auth/login", { data: { username: "auto-compact-fixture", password: "isolated-fixture-login" } });
  expect(login.ok()).toBeTruthy();
  await page.goto(`/?user=${userId}&session=${encodeURIComponent(fixture.sessionId)}`);
  await page.getByRole("button", { name: "设置", exact: true }).click();
  const toggle = page.getByRole("checkbox", { name: toggleName, exact: true });
  await expect(toggle).not.toBeChecked();
  await toggle.check();
  await expect.poll(async () => (await settings.readConnections(userId)).auto_compaction_enabled).toBe(true);
  await page.getByTestId("settings-drawer").getByLabel("关闭", { exact: true }).click();
  await sendMessage(page, history.question);
  await expect.poll(async () => Boolean((await chat.readSession(userId, fixture.sessionId))?.compaction), { timeout: 240_000 }).toBe(true);
  const compacted = await chat.readSession(userId, fixture.sessionId);
  expect(compacted?.messages.slice(0, original?.messages.length)).toEqual(original?.messages);
  expect(compacted?.compaction?.summary).toContain("ORCHID-5831");
  await page.reload();
  await page.getByRole("button", { name: "设置", exact: true }).click();
  await expect(toggle).toBeChecked();
  await toggle.uncheck();
  await expect.poll(async () => (await settings.readConnections(userId)).auto_compaction_enabled).toBe(false);
  await page.getByTestId("settings-drawer").getByLabel("关闭", { exact: true }).click();
  const checkpoint = (await chat.readSession(userId, fixture.sessionId))?.compaction;
  await chat.appendMessage(userId, fixture.sessionId, { role: "user", content: history.background.repeat(700), ts: new Date().toISOString() });
  await chat.appendMessage(userId, fixture.sessionId, { role: "assistant", content: "这段背景已结束。", status: "complete", ts: new Date().toISOString() });
  await page.reload();
  await sendMessage(page, "请只回复 DISABLED-OK，不调用工具。");
  const afterDisabled = await chat.readSession(userId, fixture.sessionId);
  expect(afterDisabled?.compaction).toEqual(checkpoint);
  expect(afterDisabled?.messages.at(-1)?.status).toBe("complete");
  expect(afterDisabled?.messages.at(-1)?.content).toContain("DISABLED-OK");
  await page.reload();
  await page.getByRole("button", { name: "设置", exact: true }).click();
  await expect(toggle).not.toBeChecked();
  test.info().annotations.push({ type: "isolated-evidence", description: dataDir });
});
