import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { expect, test, type Page } from "@playwright/test";
import { NoteCreateResultSchema, NoteSnapshotSchema } from "@knowledge-world/shared";
import { resetViewStateToMap } from "./e2e-view-state.js";
import { ensureUserConfig } from "./reset-user-state.js";

const user = "e2enotemedia";
const heading = "三角形面积";
const imageFile = fileURLToPath(new URL("./fixtures/notes/math/assets/triangle.png", import.meta.url));

async function createNote(page: Page, title: string) {
  // 沿用首次引导取得的测试账号配置，避免每次重跑都覆盖其模型选择。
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
  expect(mapUrl.split("/")).toContain(user);
  return { mapUrl, nodeId: result.nodeId };
}

async function addIllustration(page: Page) {
  const editor = page.getByTestId("note-editor");
  await editor.locator('[contenteditable="true"]').first().click();
  await page.keyboard.insertText(heading);
  await page.getByLabel("段落格式").selectOption("h2");
  await editor.locator("h2").click();
  await page.keyboard.press("End");
  await page.keyboard.press("Enter");
  await page.keyboard.insertText("计算公式：");
  await page.getByRole("button", { name: "插入公式" }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByRole("textbox").fill("S=bh/2");
  await dialog.getByRole("button", { name: "插入", exact: true }).click();
  await expect(editor.locator("[data-note-inline-math] .katex")).toBeVisible();

  const [chooser] = await Promise.all([
    page.waitForEvent("filechooser"),
    page.getByTestId("note-editor-view").getByRole("button", { name: "图片", exact: true }).click(),
  ]);
  const [upload] = await Promise.all([
    page.waitForResponse((response) => response.request().method() === "POST"
      && new URL(response.url()).pathname.endsWith("/note/uploads")),
    chooser.setFiles(imageFile),
  ]);
  expect(upload.status()).toBe(201);
  await expect(editor.getByRole("img", { name: "triangle.png" })).toBeVisible();
}

async function insertTable(page: Page, marker: string) {
  await page.getByRole("button", { name: "插入表格" }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByRole("spinbutton", { name: "行数" }).fill("3");
  await dialog.getByRole("spinbutton", { name: "列数" }).fill("4");
  await dialog.getByRole("button", { name: "插入", exact: true }).click();
  const rows = page.getByTestId("note-editor").locator("table tr");
  await expect(rows).toHaveCount(3);
  await rows.last().locator("td").nth(3).click();
  await page.keyboard.type(marker);
  await page.keyboard.press("ControlOrMeta+s");
  await expect(page.getByTestId("note-save-status")).toContainText("已保存", { timeout: 20_000 });
}

async function checkReadingTools(page: Page, marker: string) {
  const editor = page.getByTestId("note-editor");
  await expect.poll(() => editor.getByRole("img", { name: "triangle.png" }).evaluate((image) =>
    image instanceof HTMLImageElement && image.complete && image.naturalWidth === 16,
  )).toBe(true);
  await page.getByTestId("note-viewer").getByRole("button", { name: "只读", exact: true }).click();
  await expect(page.getByRole("button", { name: "开始编辑", exact: true })).toBeVisible();
  await expect(page.getByLabel("选择图片")).toHaveCount(0);
  await expect(editor.locator("[data-note-inline-math] .katex")).toBeVisible();
  await expect(editor.getByRole("button", { name: "编辑行内公式" })).toHaveCount(0);
  await page.getByRole("button", { name: "查找", exact: true }).click();
  const search = page.getByLabel("查找内容");
  await search.fill(marker);
  await expect(editor.locator("td .note-search-current")).toHaveText(marker);
  await expect(page.getByLabel("替换为")).toHaveCount(0);
  await search.press("Escape");
  await expect(editor.locator(".note-search-hit")).toHaveCount(0);
  await page.getByRole("button", { name: "大纲", exact: true }).click();
  await page.getByRole("dialog").getByRole("button", { name: heading }).click();
  await expect(editor.locator("h2")).toBeInViewport();
}

// 仅验证模型可读回已保存的内容。表格结构由真实浏览器在关闭和重开后核对。
test("图文、公式和表格保存重开后支持只读查找、大纲与模型读回", async ({ page, request }) => {
  test.skip(process.env.KW_E2E_REAL_LLM !== "1", "需要可用的真模型和 KW_E2E_REAL_LLM=1");
  test.setTimeout(240_000);
  page.setDefaultTimeout(25_000);
  const title = `验收表${randomUUID().slice(0, 6)}`;
  const marker = `KW${randomUUID().slice(0, 8)}`;
  const { mapUrl, nodeId } = await createNote(page, title);
  const noteUrl = `${mapUrl}/nodes/${encodeURIComponent(nodeId)}/note`;
  try {
    await addIllustration(page);
    await insertTable(page, marker);
    const saved = await request.get(noteUrl);
    expect(saved.ok()).toBe(true);
    const snapshot = NoteSnapshotSchema.parse(await saved.json());
    expect(snapshot.markdown).toContain(marker);
    expect(snapshot.markdown).toContain("## " + heading);
    expect(snapshot.markdown).toContain("计算公式：$S=bh/2$");
    expect(snapshot.assets).toHaveLength(1);
    expect(snapshot.assets[0].missing).toBe(false);
    expect(snapshot.markdown).toContain(snapshot.assets[0].path);

    await page.getByTestId("tab-item").filter({ hasText: title }).getByText("×").click();
    await expect(page.getByTestId("note-viewer")).toHaveCount(0);
    // D3 的图标中心可能落在地图可视区外。验证重开流程，不验证地图的自动居中。
    await page.locator(`svg g[data-node-id="${nodeId}"] .page-indicator-hit`).dispatchEvent("click");
    const rows = page.getByTestId("note-editor").locator("table tr");
    await expect(rows).toHaveCount(3);
    await expect(rows.last().locator("td")).toHaveCount(4);
    await expect(rows.last().locator("td").last()).toHaveText(marker);
    await checkReadingTools(page, marker);
    const afterReading = await request.get(noteUrl);
    expect(NoteSnapshotSchema.parse(await afterReading.json()).revision).toBe(snapshot.revision);

    await expect(page.getByTestId("note-target-reference")).toContainText(title);
    await page.locator("textarea:visible").fill(
      "请调用 read_note 读取当前笔记，只原样回复表格最后一行最后一格的文字，保留大小写。不要修改笔记。",
    );
    await page.getByRole("button", { name: "发送消息" }).click();
    const replies = page.locator(".chat-markdown").filter({ has: page.locator('[data-testid^="write-answer-to-note-"]') });
    await expect(replies.last()).toContainText(marker, { timeout: 150_000 });
  } finally {
    const removed = await request.post(`${mapUrl}/nodes/batch-delete`, { data: { node_ids: [nodeId] } });
    expect(removed.ok()).toBe(true);
    expect((await request.get(noteUrl)).status()).toBe(404);
  }
});
