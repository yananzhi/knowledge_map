import { randomUUID } from "node:crypto";
import { expect, test, type Page } from "@playwright/test";
import { NoteCreateResultSchema, NoteSaveResultSchema, NoteSnapshotSchema } from "@knowledge-world/shared";
import { resetViewStateToMap } from "./e2e-view-state.js";
import { ensureUserConfig } from "./reset-user-state.js";

/**
 * Acceptance: a note tab can be opened in its own browser tab as an editable
 * `/note?...` page (reusing NoteViewer). Seeds a real note through the UI/API
 * (no LLM involved) and verifies the full create → open → edit/save → update → delete cycle.
 */
const user = "e2enoteopenbrowser";

async function createNote(page: Page, title: string) {
  await ensureUserConfig(user);
  await resetViewStateToMap(user);
  await page.goto(`/?user=${user}`);
  await page.locator('svg g[data-node-id="root"] .node-label').first().click({ button: "right" });
  await page.getByText("新建笔记…", { exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "新建笔记" });
  await dialog.getByRole("textbox").fill(title);
  const [response] = await Promise.all([
    page.waitForResponse((result) =>
      result.request().method() === "POST" && new URL(result.url()).pathname.endsWith("/notes"),
    ),
    dialog.getByRole("button", { name: "创建并打开" }).click(),
  ]);
  expect(response.status()).toBe(201);
  const result = NoteCreateResultSchema.parse(await response.json());
  expect(result.label).toBe(title);
  const mapUrl = new URL(response.url()).pathname.replace(/\/notes$/, "");
  const noteUrl = `${mapUrl}/nodes/${encodeURIComponent(result.nodeId)}/note`;
  return { mapUrl, noteUrl, result };
}

async function apiSave(
  request: import("@playwright/test").APIRequestContext,
  noteUrl: string,
  noteUid: string,
  markdown: string,
): Promise<{ revision: string; markdown: string }> {
  const currentResponse = await request.get(noteUrl);
  expect(currentResponse.ok()).toBe(true);
  const current = NoteSnapshotSchema.parse(await currentResponse.json());
  const saved = await request.put(noteUrl, {
    data: {
      requestId: randomUUID(),
      noteUid,
      baseRevision: current.revision,
      markdown,
      uploadIds: [],
      retainedMissingPaths: [],
    },
  });
  expect(saved.ok(), await saved.text()).toBe(true);
  const parsed = NoteSaveResultSchema.parse(await saved.json());
  return { revision: parsed.snapshot.revision, markdown: parsed.snapshot.markdown };
}

async function deleteNote(
  request: import("@playwright/test").APIRequestContext,
  mapUrl: string,
  nodeId: string,
): Promise<void> {
  await request.post(`${mapUrl}/nodes/batch-delete`, { data: { node_ids: [nodeId] } });
}

test.describe("笔记标签：在浏览器中打开独立页（可编辑）", () => {
  test.setTimeout(120_000);

  test("菜单可用 → 新标签渲染可编辑 → 编辑保存生效 → 外部更新刷新可见 → 删除后失效", async ({ page, context, request }) => {
    const title = `独立页${randomUUID().slice(0, 6)}`;
    const { mapUrl, noteUrl, result } = await createNote(page, title);
    try {
      await expect(page.getByTestId("note-save-status")).toContainText("已保存", { timeout: 20_000 });
      const mapId = /^\/api\/users\/[^/]+\/maps\/([^/]+)\/map$/.exec(mapUrl)?.[1] ?? null;

      const firstMarkdown = [
        `# ${title}`,
        "",
        `首次正文-${randomUUID().slice(0, 8)}`,
        "",
        "| 列一 | 列二 |",
        "| --- | --- |",
        "| 甲 | 乙 |",
        "",
        "公式 $x^2 + y^2$",
      ].join("\n");
      await apiSave(request, noteUrl, result.noteUid, firstMarkdown);

      const tab = page.locator('[data-testid="tab-item"]').filter({ hasText: title });
      await expect(tab).toHaveCount(1);
      await tab.click({ button: "right" });
      const openItem = page.getByText("在浏览器中打开", { exact: true });
      await expect(openItem).toBeVisible();
      await expect(openItem).not.toHaveCSS("color", "rgb(187, 187, 187)");

      const [popup] = await Promise.all([
        context.waitForEvent("page"),
        openItem.click(),
      ]);
      await popup.waitForLoadState("domcontentloaded");
      const popupUrl = new URL(popup.url());
      expect(popupUrl.pathname).toBe("/note");
      expect(popupUrl.searchParams.get("user")).toBe(user);
      expect(popupUrl.searchParams.get("node")).toBe(result.nodeId);
      expect(popupUrl.searchParams.get("uid")).toBe(result.noteUid);
      if (mapId) expect(popupUrl.searchParams.get("map")).toBe(mapId);
      else expect(popupUrl.searchParams.get("map")).toBeNull();

      await expect(popup.getByTestId("note-viewer")).toBeVisible({ timeout: 20_000 });
      await expect(popup.getByTestId("note-title")).toHaveText(title, { timeout: 20_000 });
      const editor = popup.getByTestId("note-editor");
      await expect(editor).toBeVisible({ timeout: 20_000 });
      await expect(editor).toContainText("首次正文-");
      await expect(popup.getByTestId("note-readonly")).toHaveCount(0);
      const editable = editor.locator('[contenteditable="true"]').first();
      await expect(editable).toBeVisible();

      // 独立页可直接编辑并保存回同一篇笔记
      const appendedText = `独立页编辑-${randomUUID().slice(0, 8)}`;
      await editable.click();
      await popup.keyboard.press("ControlOrMeta+End");
      await popup.keyboard.insertText(appendedText);
      await popup.keyboard.press("ControlOrMeta+s");
      await expect(popup.getByTestId("note-save-status")).toContainText("已保存", { timeout: 20_000 });
      const savedSnapshotResponse = await request.get(noteUrl);
      expect(savedSnapshotResponse.ok()).toBe(true);
      const savedSnapshot = NoteSnapshotSchema.parse(await savedSnapshotResponse.json());
      expect(savedSnapshot.markdown).toContain(appendedText);

      const updatedMarkdown = `更新后的正文-${randomUUID().slice(0, 8)}`;
      await apiSave(request, noteUrl, result.noteUid, updatedMarkdown);
      await popup.reload();
      await popup.getByTestId("note-editor").waitFor({ timeout: 20_000 });
      await expect(popup.getByTestId("note-editor")).toContainText(updatedMarkdown, { timeout: 20_000 });
      await expect(popup.getByTestId("note-editor")).not.toContainText("首次正文-");

      await deleteNote(request, mapUrl, result.nodeId);
      await popup.reload();
      await expect(popup.getByRole("alert")).toContainText("笔记打开失败", { timeout: 20_000 });
    } finally {
      await deleteNote(request, mapUrl, result.nodeId).catch(() => undefined);
    }
  });

  test("缺少定位参数的 /note 链接显示无效链接提示", async ({ page }) => {
    await page.goto(`/note?user=${user}&node=some-node`);
    await expect(page.getByTestId("note-standalone-invalid")).toBeVisible({ timeout: 20_000 });
    await expect(page.getByTestId("note-standalone-invalid")).toContainText("链接参数不完整");
  });
});
