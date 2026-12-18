import { randomUUID } from "node:crypto";
import { expect, test, type Page } from "@playwright/test";
import { NoteCreateResultSchema, NoteSnapshotSchema, NoteSaveResultSchema } from "@knowledge-world/shared";
import { resetViewStateToMap } from "./e2e-view-state.js";
import { ensureUserConfig } from "./reset-user-state.js";

const user = "e2enotheartbeat";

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

async function deleteNote(request: import("@playwright/test").APIRequestContext, mapUrl: string, nodeId: string) {
  await request.post(`${mapUrl}/nodes/batch-delete`, { data: { node_ids: [nodeId] } });
}

/** Type one paragraph into the real editor and wait for an explicit Ctrl+S save. */
async function seedEditorText(page: Page, text: string): Promise<void> {
  const editor = page.getByTestId("note-editor");
  await editor.locator('[contenteditable="true"]').first().click();
  await page.keyboard.insertText(text);
  const [response] = await Promise.all([
    page.waitForResponse((result) =>
      result.request().method() === "PUT" && /\/nodes\/[^/]+\/note$/.test(new URL(result.url()).pathname),
    ),
    page.keyboard.press("ControlOrMeta+s"),
  ]);
  expect(response.status(), await response.text()).toBe(200);
  await expect(page.getByTestId("note-save-status")).toContainText("已保存", { timeout: 20_000 });
}

test.describe("note heartbeat auto-sync", () => {
  test.setTimeout(120_000);

  test("clean note auto-syncs external edits without clicking refresh", async ({ page, request }) => {
    const title = `自动同步${randomUUID().slice(0, 6)}`;
    const { mapUrl, noteUrl, result } = await createNote(page, title);
    try {
      await expect(page.getByTestId("note-viewer")).toBeVisible();
      await expect(page.getByTestId("note-save-status")).toContainText("已保存", { timeout: 20_000 });
      await seedEditorText(page, "初始正文");

      const first = await apiSave(request, noteUrl, result.noteUid, "第一版外部更新");
      expect(first.markdown).toContain("第一版外部更新");
      await expect(page.getByTestId("note-editor")).toContainText("第一版外部更新", { timeout: 15_000 });
      await expect(page.getByText("已更新到最新版本")).toBeVisible();
      await expect(page.getByTestId("note-save-status")).toContainText("已保存");

      // A second external write (what an LLM tool call would do) is also picked up.
      await apiSave(request, noteUrl, result.noteUid, "第二版外部更新");
      await expect(page.getByTestId("note-editor")).toContainText("第二版外部更新", { timeout: 15_000 });
      await expect(page.getByTestId("note-editor")).not.toContainText("第一版外部更新");
    } finally {
      await deleteNote(request, mapUrl, result.nodeId);
    }
  });

  test("dirty note is not overwritten, conflict page highlights changes, and preserved draft survives reload", async ({ page, request }) => {
    const title = `冲突恢复${randomUUID().slice(0, 6)}`;
    const { mapUrl, noteUrl, result } = await createNote(page, title);
    try {
      await expect(page.getByTestId("note-editor")).toBeVisible({ timeout: 20_000 });
      await expect(page.getByTestId("note-save-status")).toContainText("已保存", { timeout: 20_000 });

      let release: () => void = () => {};
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      let arrive: () => void = () => {};
      const arrived = new Promise<void>((resolve) => {
        arrive = resolve;
      });
      await page.route("**/nodes/*/note", async (route) => {
        if (route.request().method() === "PUT") {
          arrive();
          await held;
        }
        await route.continue();
      });

      const editor = page.getByTestId("note-editor");
      await editor.locator('[contenteditable="true"]').first().click();
      await page.keyboard.insertText("本地冲突修改");
      await page.keyboard.press("ControlOrMeta+s");
      await arrived;

      await apiSave(request, noteUrl, result.noteUid, "服务器新内容\n\n第二行");
      release();

      await expect(page.getByTestId("note-conflict-banner")).toBeVisible({ timeout: 20_000 });
      await expect(page.getByTestId("note-editor")).toContainText("本地冲突修改");

      await page.getByTestId("note-open-conflict").click();
      await expect(page.getByTestId("note-conflict-view")).toBeVisible();
      const preview = page.getByTestId("note-conflict-preview");
      await expect(preview).toContainText("本地冲突修改");
      await expect(page.locator("[data-testid='note-conflict-view'] [data-mark-ids]").first()).toHaveClass(/note-diff-conflict/);
      await expect(page.getByTestId("note-conflict-list")).toContainText("冲突");

      await page.getByTestId("note-conflict-tab-remote").click();
      await expect(page.getByTestId("note-conflict-preview")).toContainText("服务器新内容");
      await expect(page.getByTestId("note-conflict-item").first()).toBeVisible();

      await page.getByTestId("note-conflict-load-latest").click();
      await expect(page.getByTestId("note-conflict-view")).toHaveCount(0);
      await expect(page.getByTestId("note-editor")).toContainText("服务器新内容");
      await expect(page.getByTestId("note-local-draft")).toBeVisible();

      await resetViewStateToMap(user);
      await page.reload();
      await page.waitForLoadState("domcontentloaded");
      const viewer = page.getByTestId("note-viewer");
      if (!(await viewer.isVisible().catch(() => false))) {
        await page.locator(`svg g[data-node-id="${result.nodeId}"] .page-indicator-hit`).dispatchEvent("click");
      }
      await expect(page.getByTestId("note-viewer")).toBeVisible({ timeout: 20_000 });
      await expect(page.getByTestId("note-local-draft")).toBeVisible({ timeout: 20_000 });
    } finally {
      await page.unroute("**/nodes/*/note").catch(() => undefined);
      await deleteNote(request, mapUrl, result.nodeId);
    }
  });

  test("switching away keeps the editor alive, pauses polling, and syncs immediately on return", async ({ page, request }) => {
    const title = `标签保活${randomUUID().slice(0, 6)}`;
    const { mapUrl, noteUrl, result } = await createNote(page, title);
    try {
      await expect(page.getByTestId("note-viewer")).toBeVisible({ timeout: 20_000 });
      await expect(page.getByTestId("note-save-status")).toContainText("已保存", { timeout: 20_000 });
      await seedEditorText(page, "初始正文");
      await page.evaluate(() => {
        (window as unknown as { __kwNoteEditor?: Element | null }).__kwNoteEditor =
          document.querySelector('[data-testid="note-editor"]');
      });

      await page.getByTestId("tab-item").filter({ hasText: "知识地图" }).first().click();
      const wrapper = page.locator(`[data-note-tab]`).filter({ has: page.getByTestId("note-viewer") });
      await expect(wrapper).toHaveCount(1);
      await expect(wrapper).toHaveCSS("visibility", "hidden");

      await apiSave(request, noteUrl, result.noteUid, "隐藏期间的更新");
      await page.waitForTimeout(6_000);
      const hiddenText = await page.evaluate(() => (
        document.querySelector('[data-testid="note-editor"]')?.textContent ?? ""
      ));
      expect(hiddenText).not.toContain("隐藏期间的更新");

      await page.getByTestId("tab-item").filter({ hasText: title }).click();
      await expect(page.getByTestId("note-editor")).toContainText("隐藏期间的更新", { timeout: 15_000 });
      const sameEditor = await page.evaluate(() => {
        const current = document.querySelector('[data-testid="note-editor"]');
        const saved = (window as unknown as { __kwNoteEditor?: Element | null }).__kwNoteEditor;
        return Boolean(saved) && current === saved;
      });
      expect(sameEditor).toBe(true);
      await expect(page.locator(`[data-note-tab]`).filter({ has: page.getByTestId("note-viewer") })).toHaveCSS("visibility", "visible");
    } finally {
      await deleteNote(request, mapUrl, result.nodeId);
    }
  });
});
