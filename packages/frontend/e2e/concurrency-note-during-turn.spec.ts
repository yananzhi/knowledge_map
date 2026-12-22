/**
 * E1 (core): real LLM turn is paused at the model barrier; while paused,
 * another same-map page saves a note and moves an unrelated node; map polling
 * reads the new state; releasing the barrier lets the real turn finish; then
 * deleting the note makes the old note target unwritable.
 *
 * Note: this project currently has no UI/REST trash-restore entry for a
 * deleted node, so the restore-from-trash half of design §8.1 E1 is tracked as
 * unfinished rather than faked here.
 */
import { randomUUID } from "node:crypto";
import { expect, test, type Page } from "@playwright/test";
import { NoteCreateResultSchema } from "@knowledge-world/shared";
import { resetViewStateToMap } from "./e2e-view-state.js";
import { ensureUserConfig } from "./reset-user-state.js";
import {
  pointUserLlmAtProxy,
  readUserActiveBaseUrl,
  startLlmBarrierProxy,
  type LlmBarrierProxy,
} from "./llm-barrier-proxy.js";

const user = `e1turn${Date.now()}`;
const base = "http://127.0.0.1:3001";
const RUN_REAL = process.env.KW_E2E_REAL_LLM === "1";

async function createNote(page: Page, title: string) {
  await page.goto(`/?user=${user}`);
  await page.locator('svg g[data-node-id="root"] .node-label').first().waitFor({ timeout: 20_000 });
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
  const mapUrl = new URL(response.url()).pathname.replace(/\/notes$/, "");
  const noteUrl = `${mapUrl}/nodes/${encodeURIComponent(result.nodeId)}/note`;
  return { mapUrl, noteUrl, result };
}

test.describe("E1 note + unrelated move during a real model turn", () => {
  test.setTimeout(5 * 60 * 1000);

  test("note save and node move finish while model barrier holds, then turn completes and deleted note is unwritable", async ({ browser, request }) => {
    test.skip(!RUN_REAL, "requires a working real LLM; set KW_E2E_REAL_LLM=1 to run");
    await ensureUserConfig(user, { overwrite: true });
    await resetViewStateToMap(user);
    const upstreamBaseUrl = readUserActiveBaseUrl(user);
    const proxy: LlmBarrierProxy = await startLlmBarrierProxy(upstreamBaseUrl, { holdToolRequests: 1 });
    pointUserLlmAtProxy(user, proxy.proxyBaseUrl);

    const context = await browser.newContext();
    const pageA = await context.newPage();
    const pageB = await context.newPage();
    const pageErrors: string[] = [];
    for (const page of [pageA, pageB]) page.on("pageerror", (err) => pageErrors.push(err.message));
    try {
      const { mapUrl, noteUrl, result } = await createNote(pageA, `屏障笔记${Date.now()}`);
      await expect(pageA.getByTestId("note-viewer")).toBeVisible();
      await expect(pageA.getByTestId("note-save-status")).toContainText("已保存", { timeout: 20_000 });

      // Seed an unrelated node under math; it will be moved while the model is paused.
      const movedId = "math-obs-move";
      const seed = await request.post(`${base}${mapUrl}/nodes`, {
        data: { parentId: "math", node: { id: movedId, label: "屏障移动节点" } },
      });
      expect(seed.status(), await seed.text()).toBe(200);
      await pageB.goto(`/?user=${user}`);
      await pageB.locator(`svg g[data-node-id="${movedId}"]`).waitFor({ state: "attached", timeout: 20_000 });

      // Start a real turn; the proxy holds its first tool-carrying model request.
      await pageA.locator("textarea").first().fill(
        "请先调用 get_node 读取 root 节点，然后用大约 300 字讲解分数。不要修改任何数据。",
      );
      await pageA.locator('button[aria-label="发送消息"]').click();
      await pageA.locator('button[aria-label="停止生成"]').waitFor({ state: "visible", timeout: 30_000 });
      await proxy.waitForToolRequests(1, 90_000);
      const barrierAt = Date.now();
      const sessions = await (await request.get(`${base}/api/chat/${user}/sessions`)).json() as { active_session_id?: string };
      expect(sessions.active_session_id).toBeTruthy();
      const turnRes = await request.get(`${base}/api/chat/${user}/sessions/${sessions.active_session_id}/turn`);
      expect((await turnRes.json() as { status: string }).status).toBe("running");

      // While the model request is still paused: save the note in the real editor.
      const marker = `屏障正文${randomUUID().slice(0, 6)}`;
      const noteEditor = pageA.getByTestId("note-editor");
      await noteEditor.locator('[contenteditable="true"]').first().click();
      await pageA.keyboard.insertText(marker);
      const [noteSaveRes] = await Promise.all([
        pageA.waitForResponse((response) =>
          response.request().method() === "PUT" && new URL(response.url()).pathname.endsWith("/note"),
        ),
        pageA.keyboard.press("ControlOrMeta+s"),
      ]);
      expect(noteSaveRes.status(), await noteSaveRes.text()).toBe(200);
      await expect(pageA.getByTestId("note-save-status")).toContainText("已保存", { timeout: 20_000 });
      const noteAfterSave = await (await request.get(`${base}${noteUrl}`)).json() as { markdown: string };
      expect(noteAfterSave.markdown).toContain(marker);
      const noteSavedAt = Date.now();

      // Move the unrelated node with the current map revision while model is paused.
      const revRes = await request.get(`${base}${mapUrl}/revision`);
      const revision = (await revRes.json() as { revision: number }).revision;
      const moveRes = await request.post(`${base}${mapUrl}/nodes/${movedId}/move`, {
        data: { new_parent_id: "chinese", expected_revision: revision },
      });
      expect(moveRes.status(), await moveRes.text()).toBe(200);
      const movedAt = Date.now();

      // Poll from the other same-map page until the moved state is visible.
      await expect.poll(async () => pageB.evaluate(async ({ url, id }) => {
        const r = await fetch(url, { cache: "no-store" });
        const body = await r.json() as { nodes?: Record<string, { parent?: string }> };
        return body.nodes?.[id]?.parent ?? null;
      }, { url: `${base}${mapUrl}`, id: movedId }), { timeout: 15_000 }).toBe("chinese");
      const polledAt = Date.now();

      // Release the model barrier; the real turn completes.
      proxy.release();
      await expect(pageA.locator('button[aria-label="停止生成"]')).toHaveCount(0, { timeout: 120_000 });
      await expect.poll(async () => {
        const res = await request.get(`${base}/api/chat/${user}/sessions/${sessions.active_session_id}/turn`);
        return (await res.json() as { status: string }).status;
      }, { timeout: 180_000 }).toBe("idle");
      const session = await (await request.get(`${base}/api/chat/${user}/sessions/${sessions.active_session_id}`)).json() as {
        session: { messages: Array<{ role: string; content: string }> };
      };
      const turnDoneAt = Date.now();
      expect(session.session.messages.some((m) => m.role === "user" && m.content.includes("讲解分数"))).toBe(true);
      expect(session.session.messages.some((m) => m.role === "assistant" && m.content.trim().length > 0)).toBe(true);

      // Delete the note (moves to trash); the old note target must become unwritable.
      const mapBeforeDelete = await (await request.get(`${base}${mapUrl}`)).json() as {
        nodes?: Record<string, { parent?: string | null }>;
      };
      const parentBeforeDelete = mapBeforeDelete.nodes?.[result.nodeId]?.parent ?? null;
      pageA.once("dialog", (dialog) => void dialog.accept());
      const deleteResponsePromise = pageA.waitForResponse((response) =>
        response.request().method() === "DELETE" &&
        new URL(response.url()).pathname.endsWith(`/nodes/${result.nodeId}`),
      );
      await pageA.getByTestId("note-delete").click();
      const delRes = await deleteResponsePromise;
      expect(delRes.status(), await delRes.text()).toBe(200);
      const trashAfterDelete = await (await request.get(`${base}${mapUrl}/trash`)).json() as {
        entries: Array<{ id: string; label: string }>;
      };
      expect(trashAfterDelete.entries.some((entry) => entry.id === result.nodeId && entry.label === result.label)).toBe(true);
      const readDeleted = await request.get(`${base}${noteUrl}?expectedNoteUid=${result.noteUid}`);
      expect(readDeleted.status()).toBeGreaterThanOrEqual(400);
      const putDeleted = await request.put(`${base}${noteUrl}`, {
        data: {
          requestId: randomUUID(),
          noteUid: result.noteUid,
          baseRevision: "deadbeef",
          markdown: "should not write",
          uploadIds: [],
          retainedMissingPaths: [],
        },
      });
      expect(putDeleted.status()).toBeGreaterThanOrEqual(400);

      // Restore from trash through the in-app recycle bin UI: signature text
      // and original position must come back.
      await pageB.getByTestId("trash-open").click();
      await expect(pageB.getByTestId("trash-panel")).toBeVisible();
      await expect(pageB.getByTestId(`trash-entry-${result.nodeId}`)).toBeVisible({ timeout: 20_000 });
      const restoreResponsePromise = pageB.waitForResponse((response) =>
        response.request().method() === "POST" &&
        new URL(response.url()).pathname.endsWith(`/nodes/${result.nodeId}/restore`),
      );
      await pageB.getByTestId(`trash-restore-${result.nodeId}`).click();
      const restoreRes = await restoreResponsePromise;
      expect(restoreRes.status(), await restoreRes.text()).toBe(200);
      const restoreBody = await restoreRes.json() as { restored?: boolean; skipped?: string[] };
      expect(restoreBody.restored).toBe(true);
      expect(restoreBody.skipped).toEqual([]);
      await expect(pageB.getByTestId(`trash-entry-${result.nodeId}`)).toHaveCount(0, { timeout: 20_000 });
      await pageB.getByTestId("trash-close").click();
      const noteAfterRestore = await (await request.get(`${base}${noteUrl}`)).json() as { markdown: string };
      expect(noteAfterRestore.markdown).toContain(marker);
      const trashAfterRestore = await (await request.get(`${base}${mapUrl}/trash`)).json() as {
        entries: Array<{ id: string }>;
      };
      expect(trashAfterRestore.entries.some((entry) => entry.id === result.nodeId)).toBe(false);
      const mapAfterRestore = await (await request.get(`${base}${mapUrl}`)).json() as {
        nodes?: Record<string, { parent?: string | null; label?: string }>;
      };
      expect(mapAfterRestore.nodes?.[result.nodeId]?.parent ?? null).toBe(parentBeforeDelete);
      expect(mapAfterRestore.nodes?.[result.nodeId]?.label).toBe(result.label);
      await pageB.reload();
      await pageB.locator(`svg g[data-node-id="${result.nodeId}"]`).waitFor({ state: "attached", timeout: 20_000 });

      expect(pageErrors).toEqual([]);
      console.log(JSON.stringify({
        e1: "note-during-real-turn",
        barrierAt,
        noteSavedAt,
        movedAt,
        polledAt,
        turnDoneAt,
        noteNodeId: result.nodeId,
      }));
    } finally {
      proxy.release();
      await proxy.close();
      await context.close();
    }
  });
});
