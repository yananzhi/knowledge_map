/**
 * E1: note debounce PUT and revisioned map node write from two browser
 * contexts arrive concurrently without either getting a false 412.
 */
import { randomUUID } from "node:crypto";
import { expect, test, type Page } from "@playwright/test";
import { NoteCreateResultSchema, NoteSaveResultSchema } from "@knowledge-world/shared";
import { resetViewStateToMap } from "./e2e-view-state.js";
import { ensureUserConfig } from "./reset-user-state.js";

const user = `e1concurrency${Date.now()}`;
const base = `http://127.0.0.1:3001`;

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

test.describe("E1 note + map concurrent writes", () => {
  test.setTimeout(120_000);

  test("two contexts: debounced note PUT + revisioned node status write both succeed", async ({ browser }) => {
    await ensureUserConfig(user, { overwrite: true });
    await resetViewStateToMap(user);

    const contextA = await browser.newContext();
    const contextB = await browser.newContext();
    const pageA = await contextA.newPage();
    const pageB = await contextB.newPage();
    const network: Array<{ at: number; ctx: string; method: string; path: string; status?: number }> = [];

    try {
      for (const [ctx, page] of [["A", pageA], ["B", pageB]] as const) {
        page.on("request", (request) => {
          const pathname = new URL(request.url()).pathname;
          if (request.method() === "PUT" && (/\/note$/.test(pathname) || /\/nodes\/[^/]+$/.test(pathname))) {
            network.push({ at: Date.now(), ctx, method: request.method(), path: pathname });
          }
        });
        page.on("response", (response) => {
          const pathname = new URL(response.url()).pathname;
          if (response.request().method() === "PUT" && (/\/note$/.test(pathname) || /\/nodes\/[^/]+$/.test(pathname))) {
            network.push({ at: Date.now(), ctx, method: response.request().method(), path: pathname, status: response.status() });
          }
        });
      }

      const { mapUrl, noteUrl, result } = await createNote(pageA, `并发笔记${Date.now()}`);
      await expect(pageA.getByTestId("note-viewer")).toBeVisible();
      await expect(pageA.getByTestId("note-save-status")).toContainText("已保存", { timeout: 20_000 });
      await pageB.goto(`/?user=${user}`);
      await pageB.locator('svg g[data-node-id="root"] .node-label').first().waitFor({ timeout: 20_000 });

      const initialNoteRes = await contextA.request.get(`${base}${noteUrl}`);
      expect(initialNoteRes.ok()).toBe(true);
      const initialNote = await initialNoteRes.json() as { revision: string };
      const revisionRes = await contextA.request.get(`${base}${mapUrl}/revision`);
      expect(revisionRes.ok()).toBe(true);
      const revisionBody = await revisionRes.json() as { revision: number };
      const expectedRevision = revisionBody.revision;

      // Hold both browser-issued PUTs until both are ready, then release them
      // in the same tick so they reach the server concurrently.
      let releaseNote!: () => void;
      let releaseNode!: () => void;
      let noteArrived!: () => void;
      let nodeArrived!: () => void;
      const noteArrivedPromise = new Promise<void>((r) => (noteArrived = r));
      const nodeArrivedPromise = new Promise<void>((r) => (nodeArrived = r));
      await pageA.route(`**${noteUrl}`, async (route) => {
        if (route.request().method() !== "PUT") return route.continue();
        noteArrived();
        await new Promise<void>((resolve) => {
          releaseNote = resolve;
        });
        await route.continue();
      });
      await pageB.route(`**${mapUrl}/nodes/**`, async (route) => {
        if (route.request().method() !== "PUT") return route.continue();
        nodeArrived();
        await new Promise<void>((resolve) => {
          releaseNode = resolve;
        });
        await route.continue();
      });

      // Type into the real note editor; the debounced autosave issues the PUT.
      const editor = pageA.getByTestId("note-editor");
      await editor.locator('[contenteditable="true"]').first().click();
      await pageA.keyboard.insertText(`并发正文${randomUUID().slice(0, 6)}`);
      await noteArrivedPromise;

      const nodeWrite = pageB.evaluate(
        async ({ url, expected }: { url: string; expected: number }) => {
          const res = await fetch(url, {
            method: "PUT",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ status: "need_review", expected_revision: expected }),
          });
          return { status: res.status, text: await res.text() };
        },
        { url: `http://127.0.0.1:3001${mapUrl}/nodes/math`, expected: expectedRevision },
      );
      await nodeArrivedPromise;

      const releaseAt = Date.now();
      releaseNote();
      releaseNode();

      const nodeResult = await nodeWrite;
      expect(nodeResult.status, nodeResult.text).toBe(200);
      await expect(pageA.getByTestId("note-save-status")).toContainText("已保存", { timeout: 20_000 });

      const finalNoteRes = await contextA.request.get(`${base}${noteUrl}`);
      expect(finalNoteRes.ok()).toBe(true);
      const finalNote = await finalNoteRes.json() as { revision: string; markdown: string };
      expect(finalNote.markdown).toContain("并发正文");
      expect(finalNote.revision).not.toBe(initialNote.revision);

      const finalMap = await contextA.request.get(`${base}${mapUrl}`);
      expect(finalMap.ok()).toBe(true);
      const finalMapBody = await finalMap.json() as {
        children?: Array<{ id: string; status?: string }>;
        nodes?: Record<string, { id: string; status?: string }>;
      };
      const mathStatus = finalMapBody.nodes?.math?.status
        ?? finalMapBody.children?.find((child) => child.id === "math")?.status;
      expect(mathStatus).toBe("need_review");

      const revAfter = await contextA.request.get(`${base}${mapUrl}/revision`);
      const revAfterBody = await revAfter.json() as { revision: number };
      expect(revAfterBody.revision).toBeGreaterThan(expectedRevision);

      const noteRequests = network.filter((entry) => /\/note$/.test(entry.path) && entry.status !== undefined);
      const nodeRequests = network.filter((entry) => /\/nodes\/math$/.test(entry.path) && entry.status !== undefined);
      expect(noteRequests.length, JSON.stringify(network)).toBeGreaterThan(0);
      expect(nodeRequests.length, JSON.stringify(network)).toBeGreaterThan(0);
      expect(noteRequests.some((entry) => entry.status === 409)).toBe(false);
      expect(nodeRequests.some((entry) => entry.status === 409)).toBe(false);
      const noteDone = Math.min(...noteRequests.map((entry) => entry.at));
      const nodeDone = Math.min(...nodeRequests.map((entry) => entry.at));
      console.log(JSON.stringify({ e1: "concurrent-note-map", releaseAt, noteDone, nodeDone, expectedRevision, revisionAfter: revAfterBody.revision, network }));

      // Cleanup note node so repeated runs stay small.
      await contextA.request.post(`${base}${mapUrl}/nodes/batch-delete`, { data: { node_ids: [result.nodeId] } });
    } finally {
      await contextA.close();
      await contextB.close();
    }
  });
});
