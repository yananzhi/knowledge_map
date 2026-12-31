import { expect, test, type Page } from "@playwright/test";

const localPort = process.env.NOTE_EDITOR_PRODUCTION === "1" ? 5195 : 5194;
const localOrigin = `http://127.0.0.1:${localPort}`;

async function blockExternalRequests(page: Page): Promise<string[]> {
  const outsideRequests: string[] = [];
  await page.route("**/*", async (route) => {
    const requestUrl = new URL(route.request().url());
    if (requestUrl.origin !== localOrigin) {
      outsideRequests.push(requestUrl.href);
      await route.abort();
      return;
    }
    await route.continue();
  });
  return outsideRequests;
}

async function openNote(page: Page, path: string): Promise<void> {
  await page.goto(path);
  await expect(page.getByTestId("fixture-state")).toHaveText("Markdown loaded");
  await page.getByRole("button", { name: "Open note" }).click();
  await expect(page.locator('[contenteditable="true"]').first()).toBeVisible();
  await expect(page.getByRole("button", { name: "Apply fixed AI change" })).toBeVisible();
}

async function selectText(page: Page, needle: string): Promise<void> {
  const selected = await page.evaluate((text) => {
    const editorRoot = document.querySelector('[data-testid="note-editor"]');
    if (!editorRoot) return false;
    const walker = document.createTreeWalker(editorRoot, NodeFilter.SHOW_TEXT);
    let current = walker.nextNode();
    while (current) {
      const value = current.textContent ?? "";
      const offset = value.indexOf(text);
      if (offset >= 0) {
        const range = document.createRange();
        range.setStart(current, offset);
        range.setEnd(current, offset + text.length);
        const selection = window.getSelection();
        selection?.removeAllRanges();
        selection?.addRange(range);
        return true;
      }
      current = walker.nextNode();
    }
    return false;
  }, needle);
  expect(selected).toBe(true);
}

/** 只比较 Markdown 的结构内容：源文档切片拼接会在改写/删除处留下额外空行。 */
async function normalizedMarkdown(page: Page): Promise<string> {
  const raw = (await page.getByTestId("markdown-export").textContent()) ?? "";
  return raw.trim().replace(/\n+/g, "\n");
}

test.describe("D0 Markdown editor proof", () => {
  test("undo never clears the loaded note and narrow tools leave table actions visible", async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 800 });
    await openNote(page, "/e2e/fixtures/notes/math/");
    // 窄屏下大纲侧栏默认展开（10rem）会挤压编辑区；折叠后表格操作仍需贴住行右缘。
    const outlineToggle = page.locator(".note-outline-toggle");
    if ((await outlineToggle.getAttribute("aria-expanded")) === "true") {
      await outlineToggle.click();
      await expect(page.locator(".note-outline")).toHaveCount(0, { timeout: 2000 });
    }
    const original = await page.getByTestId("markdown-export").textContent();
    await page.getByRole("button", { name: "撤销", exact: true }).click();
    await expect(page.locator("table")).toHaveCount(1, { timeout: 2000 });
    await expect(page.getByTestId("markdown-export")).toHaveText(original!);
    await expect(page.getByRole("button", { name: "插入表格" })).toBeInViewport({ timeout: 2000 });
    await page.locator("td").first().click();
    const plus = page.getByRole("button", { name: "追加一行" });
    const row = await page.locator("tr").first().boundingBox();
    const button = await plus.boundingBox();
    expect(Math.abs(button!.x - row!.x - row!.width)).toBeLessThan(12);
  });

  test("note10 shows and copies the live Markdown without discarding undo history", async ({ page, context }) => {
    await context.grantPermissions(["clipboard-read", "clipboard-write"]);
    await openNote(page, "/e2e/fixtures/notes/math/");
    await page.locator("h2").click();
    await page.keyboard.press("End");
    await page.keyboard.type("-draft");
    const show = page.getByRole("button", { name: "Markdown 原文" });
    await show.click({ timeout: 3000 });
    const dialog = page.getByRole("dialog");
    const text = await dialog.getByRole("textbox").inputValue();
    expect(text).toContain("公式-draft");
    expect(text).toContain(":::note-callout");
    await dialog.getByRole("button", { name: "复制全文" }).click();
    await expect.poll(() => page.evaluate(async () =>
      (await navigator.clipboard.readText()).replaceAll("\r\n", "\n"),
    )).toBe(text);
    await page.keyboard.press("Escape");
    await page.getByRole("button", { name: "撤销", exact: true }).click();
    await expect(page.locator("h2")).not.toContainText("-draft");
    await page.getByText("Read only", { exact: true }).click();
    await show.click();
    await expect(dialog.getByRole("textbox")).toHaveAttribute("readonly", "");
  });

  test("note09 copies only the requested code block in read-only mode", async ({ page, context }) => {
    await context.grantPermissions(["clipboard-read", "clipboard-write"]);
    await page.route("**/note-roundtrip.md", (route) => route.fulfill({
      body: "~~~js\nfirst()\n~~~\n\n~~~text\nsecond\n  indented\n~~~",
    }));
    await openNote(page, "/e2e/fixtures/notes/math/");
    await page.getByText("Read only", { exact: true }).click();
    const copy = page.getByRole("button", { name: "复制代码" });
    await copy.nth(1).click({ timeout: 3000 });
    await expect.poll(() => page.evaluate(async () =>
      (await navigator.clipboard.readText()).replaceAll("\r\n", "\n"),
    )).toBe("second\n  indented");
    await expect(page.getByTestId("markdown-export")).not.toContainText("复制代码");
  });

  test("note08 creates inline and display math, persists both and locks read-only formulas", async ({ page }) => {
    await openNote(page, "/e2e/fixtures/notes/math/");
    const paragraph = page.getByText("原文甲：底乘高", { exact: true });
    await paragraph.click();
    await page.keyboard.press("End");
    const insert = page.getByRole("button", { name: "插入公式" });
    await insert.click({ timeout: 3000 });
    const dialog = page.getByRole("dialog");
    await dialog.getByRole("textbox").fill("x^2");
    await dialog.getByText("插入", { exact: true }).click();
    await insert.click();
    await dialog.getByLabel("独立公式").check();
    await dialog.getByRole("textbox").fill("a^2+b^2");
    await dialog.getByText("插入", { exact: true }).click();
    await page.getByText("Save and reopen").click();
    await expect(page.getByTestId("reopen-source")).toBeVisible();
    await expect(page.locator("[data-note-inline-math] .katex")).toHaveCount(2);
    await expect(page.locator("[data-note-math-block] .katex-display")).toHaveCount(2);
    await page.getByText("Read only", { exact: true }).click();
    await expect(page.locator("[data-note-math-block] button:enabled, [data-note-inline-math] button:enabled")).toHaveCount(0);
  });

  test("note07 inserts local images through the attachment queue and reopens them", async ({ page }) => {
    await openNote(page, "/e2e/fixtures/notes/math/");
    await page.locator("h2").click();
    const choose = page.getByLabel("选择图片");
    await choose.setInputFiles({ name: "photo.png", mimeType: "image/png", buffer: Buffer.from("fixture") }, { timeout: 3000 });
    const images = page.getByTestId("note-editor").locator("img");
    await expect(images).toHaveCount(2);
    await page.getByText("Save and reopen").click();
    await expect(page.getByTestId("reopen-source")).toBeVisible();
    await expect(images).toHaveCount(2);
    await expect.poll(() => images.first().evaluate((node) => (node as HTMLImageElement).naturalWidth)).toBe(16);
    await page.getByText("Read only", { exact: true }).click();
    await expect(choose).toHaveCount(0);
  });

  test("note06 navigates duplicate headings and refreshes the outline", async ({ page }) => {
    await page.route("**/note-roundtrip.md", (route) => route.fulfill({
      body: "# 同名\n\n" + "正文\n\n".repeat(50) + "## 同名\n\n尾段",
    }));
    await openNote(page, "/e2e/fixtures/notes/math/");
    const outline = page.locator(".note-outline");
    await expect(outline).toBeVisible({ timeout: 3000 });
    await outline.getByRole("button", { name: "同名" }).last().click();
    await expect(page.locator("h2")).toBeInViewport();
    await page.keyboard.press("End");
    await page.keyboard.type("-two");
    await page.getByText("Read only", { exact: true }).click();
    await expect(outline).toContainText("同名-two");

    // 侧栏可折叠/展开（替代旧弹窗）：折叠后隐藏导航，展开后标题仍为最新。
    const toggle = page.locator(".note-outline-toggle");
    await toggle.click();
    await expect(page.locator(".note-outline")).toHaveCount(0);
    await toggle.click();
    await expect(page.locator(".note-outline")).toContainText("同名-two");
  });

  test("note11 drags the outline divider and wraps long headings to the panel width", async ({ page }) => {
    const longHeading = "第一章 狭义相对论管什么，又不管什么？以及为什么我们要讨论这个很长很长的问题";
    await page.route("**/note-roundtrip.md", (route) => route.fulfill({
      body: `# ${longHeading}\n\n正文\n\n## 第二节\n\n正文`,
    }));
    await page.setViewportSize({ width: 1280, height: 900 });
    await openNote(page, "/e2e/fixtures/notes/math/");
    const panel = page.locator(".note-outline-panel");
    const resizer = page.getByRole("separator", { name: "调整大纲宽度" });
    const title = page.locator(".note-outline-item", { hasText: longHeading });
    await expect(title).toBeVisible({ timeout: 3000 });
    await expect(resizer).toBeVisible();

    const initialPanel = await panel.boundingBox();
    expect(initialPanel).not.toBeNull();
    expect(Math.round(initialPanel!.width)).toBe(240);

    const dragDivider = async (deltaX: number) => {
      const box = await resizer.boundingBox();
      expect(box).not.toBeNull();
      const startX = box!.x + box!.width / 2;
      const y = box!.y + Math.min(box!.height / 2, 120);
      await page.mouse.move(startX, y);
      await page.mouse.down();
      await page.mouse.move(startX + deltaX, y, { steps: 6 });
      await page.mouse.up();
    };

    const titleOverflow = async () => title.evaluate((element) => ({
      scrollWidth: element.scrollWidth,
      clientWidth: element.clientWidth,
      whiteSpace: getComputedStyle(element).whiteSpace,
    }));
    const panelOverflow = async () => panel.evaluate((element) => ({
      scrollWidth: element.scrollWidth,
      clientWidth: element.clientWidth,
    }));

    await dragDivider(100);
    await expect.poll(async () => Math.round((await panel.boundingBox())!.width)).toBe(340);
    const wideHeight = (await title.boundingBox())!.height;
    expect((await titleOverflow()).scrollWidth).toBeLessThanOrEqual((await titleOverflow()).clientWidth + 1);

    await dragDivider(-300);
    await expect.poll(async () => Math.round((await panel.boundingBox())!.width)).toBe(192);
    const narrowHeight = (await title.boundingBox())!.height;
    expect(narrowHeight).toBeGreaterThan(wideHeight);
    const narrowTitle = await titleOverflow();
    expect(narrowTitle.whiteSpace).not.toBe("nowrap");
    expect(narrowTitle.scrollWidth).toBeLessThanOrEqual(narrowTitle.clientWidth + 1);
    const narrowPanel = await panelOverflow();
    expect(narrowPanel.scrollWidth).toBeLessThanOrEqual(narrowPanel.clientWidth + 1);

    await dragDivider(600);
    await expect.poll(async () => Math.round((await panel.boundingBox())!.width)).toBe(480);
  });

  test("note05 finds text in the note and replaces all in a single undo step", async ({ page }) => {
    await openNote(page, "/e2e/fixtures/notes/math/");
    await page.locator("h2").click();
    await page.keyboard.press("Control+f");
    await page.getByLabel("查找内容").fill("底乘高", { timeout: 3000 });
    await expect(page.locator(".note-search-hit")).toHaveCount(2);
    await page.getByLabel("查找内容").press("Enter");
    await expect(page.locator("pre .note-search-current")).toHaveText("底乘高");
    await page.getByLabel("替换为").fill("新值");
    await page.getByRole("button", { name: "全部替换" }).click();
    await expect(page.getByTestId("markdown-export")).not.toContainText("底乘高");
    await page.getByRole("button", { name: "撤销", exact: true }).click();
    await expect(page.locator(".note-search-hit")).toHaveCount(2);
    await page.getByText("Read only", { exact: true }).click();
    await expect(page.getByLabel("替换为")).toHaveCount(0);
    await expect(page.locator(".note-search-hit")).toHaveCount(2);
    await page.getByLabel("查找内容").press("Escape");
    await expect(page.locator(".note-search-hit")).toHaveCount(0);
  });

  test("note04 edits a link without changing the selected text and rejects script URLs", async ({ page }) => {
    await openNote(page, "/e2e/fixtures/notes/math/");
    await page.getByText("原文甲：底乘高", { exact: true }).click();
    await selectText(page, "原文甲");
    const linkButton = page.getByRole("button", { name: "链接", exact: true });
    await linkButton.click({ timeout: 3000 });
    const url = page.getByLabel("链接地址");
    await url.fill("javascript:alert(1)");
    await url.press("Enter");
    await expect(page.getByRole("alert")).toBeVisible();
    await url.fill("https://example.com/a");
    await url.press("Enter");
    const link = page.locator("a", { hasText: "原文甲" });
    await expect(link).toHaveAttribute("href", "https://example.com/a");
    await linkButton.click();
    await expect(url).toHaveValue("https://example.com/a");
    await url.fill("https://example.com/b");
    await url.press("Enter");
    await page.getByText("Save and reopen").click();
    await expect(page.getByTestId("reopen-source")).toBeVisible();
    await expect(link).toHaveAttribute("href", "https://example.com/b");
    await page.locator("h2").click();
    await selectText(page, "原文甲");
    await linkButton.click();
    await page.getByRole("button", { name: "移除链接" }).click();
    await expect(link).toHaveCount(0);
    await expect(page.getByTestId("markdown-export")).toContainText("原文甲：底乘高");
  });

  test("note03 formats selections and switches paragraph type with undo", async ({ page }) => {
    await openNote(page, "/e2e/fixtures/notes/math/");
    await page.getByText("原文甲：底乘高", { exact: true }).click();
    await selectText(page, "原文甲");
    await page.getByRole("button", { name: "加粗", exact: true }).click({ timeout: 3000 });
    const output = page.getByTestId("markdown-export");
    await expect(output).toContainText("**原文甲**");
    await page.getByRole("button", { name: "撤销", exact: true }).click();
    await expect(output).not.toContainText("**原文甲**");
    await page.getByRole("button", { name: "重做", exact: true }).click();
    await page.getByLabel("段落格式").selectOption("h3");
    await expect(output).toContainText("### **原文甲**");
    await page.getByText("Save and reopen").click();
    await expect(page.getByTestId("reopen-source")).toBeVisible();
    await expect(page.locator("h3 strong")).toContainText("原文甲");
  });

  test("note02 extends an existing table, edits the selected row and column and undoes", async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 720 });
    await openNote(page, "/e2e/fixtures/notes/math/");
    const rows = page.locator("table tr");
    await rows.last().locator("td").first().click();
    await page.getByRole("button", { name: "追加一行" }).click({ timeout: 3000 });
    await page.getByRole("button", { name: "追加一列" }).click();
    await expect(rows).toHaveCount(3);
    await expect(rows.last().locator("td")).toHaveCount(3);
    await rows.last().locator("td").last().click();
    await page.keyboard.type("corner");
    await page.getByRole("button", { name: "删除当前列" }).click();
    await expect(rows.last().locator("td")).toHaveCount(2);
    await page.keyboard.press("Control+z");
    await expect(rows.last().locator("td").last()).toHaveText("corner");
    await page.getByText("Save and reopen").click();
    await expect(page.getByTestId("reopen-source")).toBeVisible();
    await expect(rows).toHaveCount(3);
    await expect(rows.nth(1)).toContainText("8");
    await expect(rows.last()).toContainText("corner");
    await rows.last().locator("td").last().click();
    await page.getByText("Read only", { exact: true }).click();
    await expect(page.getByRole("button", { name: "追加一行" })).toHaveCount(0);
  });

  test("note01 sizes a table before insertion and keeps the dimensions on reopen", async ({ page }) => {
    await openNote(page, "/e2e/fixtures/notes/math/");
    await page.locator("h2").first().click();
    await page.keyboard.press("End");
    await page.keyboard.type("/table");
    await page.getByRole("listbox").getByRole("option").first().click();
    const dialog = page.getByRole("dialog");
    await dialog.getByRole("spinbutton").first().fill("0", { timeout: 3000 });
    await dialog.getByRole("button", { name: "插入", exact: true }).click();
    await expect(dialog).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(page.locator("table")).toHaveCount(1);
    await page.getByRole("button", { name: "插入表格" }).click();
    await dialog.getByLabel("行数").fill("3");
    await dialog.getByLabel("列数").fill("4");
    await dialog.getByRole("button", { name: "插入", exact: true }).click();
    const table = page.locator("table").first();
    await expect(table.locator("tr")).toHaveCount(3);
    await table.locator("tr").last().locator("td").last().click();
    await page.keyboard.type("final-cell");
    await page.getByText("Save and reopen").click();
    await expect(page.getByTestId("reopen-source")).toBeVisible();
    await expect(table.locator("tr")).toHaveCount(3);
    await expect(table.locator("tr").last().locator("td")).toHaveCount(4);
    await expect(table.locator("td").last()).toHaveText("final-cell");
  });

  test("loads F1, applies and undoes one fixed change, preserves Markdown on reopen, then formats one phrase", async ({ page }) => {
    const outsideRequests = await blockExternalRequests(page);
    const requests: string[] = [];
    page.on("request", (request) => requests.push(request.url()));

    await page.goto("/e2e/fixtures/notes/math/");
    await expect(page.getByTestId("fixture-state")).toHaveText("Markdown loaded");
    expect(requests.some((url) => url.includes("NoteEditorView"))).toBe(false);

    const firstScreenMetrics = await page.evaluate(() => {
      const resources = performance.getEntriesByType("resource") as PerformanceResourceTiming[];
      return {
        resourceCount: resources.length,
        encodedResourceBytes: resources.reduce((total, entry) => total + entry.encodedBodySize, 0),
      };
    });
    console.log(`[D0] First screen metrics ${JSON.stringify(firstScreenMetrics)}`);
    const editorLoadStartedAt = await page.evaluate(() => performance.now());
    await page.getByRole("button", { name: "Open note" }).click();
    await expect(page.locator('[contenteditable="true"]').first()).toBeVisible();
    await expect(page.locator("h2")).toContainText("公式");
    await expect(page.locator("table")).toBeVisible();
    await expect(page.locator('input[type="checkbox"]').first()).toBeVisible();
    await expect(page.locator("[data-note-inline-math] .katex")).toBeVisible();
    await expect(page.locator("[data-note-math-block] .katex-display")).toBeVisible();
    await expect(page.locator("[data-note-protected-markdown] pre")).toContainText(":::note-callout");
    await expect(page.locator("img").first()).toBeVisible();
    await expect.poll(() => page.locator("img").first().evaluate((element) => element instanceof HTMLImageElement && element.complete && element.naturalWidth === 16)).toBe(true);
    await expect(page.getByTestId("markdown-export")).toHaveText(/:::note-callout/);

    const openMetrics = await page.evaluate((startedAt) => {
      const resources = (performance.getEntriesByType("resource") as PerformanceResourceTiming[]).filter((entry) =>
        /NoteEditorView|note-editor-|markdown-codec|blocknote|katex/i.test(entry.name),
      );
      return {
        editorChunkLoadMs: Math.round(performance.now() - startedAt),
        editorResourceCount: resources.length,
        editorEncodedBytes: resources.reduce((total, entry) => total + entry.encodedBodySize, 0),
        editorTransferBytes: resources.reduce((total, entry) => total + entry.transferSize, 0),
      };
    }, editorLoadStartedAt);
    console.log(`[D0] Browser editor load metrics ${JSON.stringify(openMetrics)}`);
    expect(requests.some((url) => url.includes("NoteEditorView"))).toBe(true);

    await page.getByRole("button", { name: "Apply fixed AI change" }).click();
    await expect(page.getByTestId("markdown-export")).toContainText("原文甲：底 × 高 ÷ 2");
    await page.getByRole("button", { name: "Undo" }).click();
    await expect(page.getByTestId("markdown-export")).toContainText("原文甲：底乘高");
    await expect(page.getByTestId("markdown-status")).toHaveText("Markdown ready · 0 changed blocks");

    await selectText(page, "底乘高");
    await page.getByRole("button", { name: "Bold selection" }).click();
    await expect(page.locator("strong").filter({ hasText: "底乘高" }).first()).toBeVisible();
    const savedMarkdown = await page.getByTestId("markdown-export").textContent();
    expect(savedMarkdown).toContain("**底乘高**");
    expect(savedMarkdown).toContain("行内公式 $S=bh/2$。");
    expect(savedMarkdown).toContain("  两个前导空格");
    expect(savedMarkdown).toContain(":::note-callout");

    await page.getByRole("button", { name: "Save and reopen" }).click();
    await expect(page.getByTestId("reopen-source")).toHaveText("Reopened from Markdown only");
    await expect(page.locator("strong").filter({ hasText: "底乘高" }).first()).toBeVisible();
    await expect(page.getByTestId("markdown-export")).toHaveText(savedMarkdown ?? "");
    expect(outsideRequests).toEqual([]);
  });

  test("edits a formula without moving the paragraph, wraps a selection and cancels safely", async ({ page }) => {
    await openNote(page, "/e2e/fixtures/notes/math/");
    const original = await normalizedMarkdown(page);
    const inline = page.getByRole("button", { name: "编辑行内公式" });
    await inline.click();
    const dialog = page.getByRole("dialog", { name: "编辑行内公式" });
    const source = dialog.getByRole("textbox");
    await expect(source).toBeFocused({ timeout: 2500 });
    await expect(inline).toBeVisible();
    await source.selectText();
    await dialog.getByRole("button", { name: "根号" }).click();
    await expect(source).toHaveValue("\\sqrt{S=bh/2}");
    await expect(source).toBeFocused();
    await expect(dialog.locator(".note-math-canvas .sqrt")).toBeVisible();
    await source.fill("\\frac{");
    await expect(dialog.getByRole("status")).toContainText("无法预览");
    await page.keyboard.press("Escape");
    await expect(dialog).toBeHidden();
    expect(await normalizedMarkdown(page)).toBe(original);
  });

  test("narrow math dialog keeps templates, suggestions and actions accessible", async ({ page }) => {
    await page.setViewportSize({ width: 360, height: 568 });
    await openNote(page, "/e2e/fixtures/notes/math/");
    await page.getByRole("button", { name: "编辑独立公式" }).click();
    const dialog = page.getByRole("dialog", { name: "编辑独立公式" });
    const source = dialog.getByRole("textbox");
    await expect(source).toBeFocused({ timeout: 2500 });
    await source.fill("");
    await dialog.getByRole("button", { name: "分式" }).click();
    await page.keyboard.type("a");
    await page.keyboard.press("Tab");
    await page.keyboard.type("b");
    await expect(source).toHaveValue("\\frac{a}{b}");
    await page.keyboard.press("End");
    await page.keyboard.press("Shift+Enter");
    await page.keyboard.type("+\\sqr");
    await expect(dialog.getByRole("option")).toBeInViewport();
    await page.keyboard.press("Enter");
    await page.keyboard.type("x");
    await expect(source).toHaveValue("\\frac{a}{b}\n+\\sqrt{x}");
    await source.fill("x+".repeat(80) + "y");
    await expect(dialog.getByRole("button", { name: "应用" })).toBeInViewport();
    expect(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
    await page.keyboard.press("Enter");
    await expect(dialog).toBeHidden();
    await expect(page.getByTestId("markdown-export")).toContainText("x+".repeat(80) + "y");
  });

  test("touch controls fill both limits and the body of a sum without a keyboard shortcut", async ({ browser }) => {
    const page = await browser.newPage({ viewport: { width: 360, height: 568 }, hasTouch: true });
    try {
      await openNote(page, "/e2e/fixtures/notes/math/");
      await page.getByRole("button", { name: "编辑独立公式" }).tap();
      const dialog = page.getByRole("dialog");
      const source = dialog.getByRole("textbox");
      const next = dialog.getByRole("button", { name: "下一空位" });
      await source.fill("");
      await dialog.getByRole("button", { name: "求和" }).tap();
      await page.keyboard.insertText("i=1");
      await next.tap();
      await page.keyboard.insertText("n");
      await next.tap();
      await page.keyboard.insertText("a_i");
      await expect(source).toHaveValue("\\sum_{i=1}^{n}{a_i}");
      await expect(next).toBeHidden();
      await dialog.getByRole("button", { name: "应用" }).tap();
      await expect(page.getByTestId("markdown-export")).toContainText("\\sum_{i=1}^{n}{a_i}");
    } finally {
      await page.close();
    }
  });

  test("Ctrl+Shift+M without a selection opens math and preserves multiline LaTeX on reopen", async ({ page }) => {
    await page.route("**/note-roundtrip.md", route => route.fulfill({ body: "上段\n\n下段" }));
    await openNote(page, "/e2e/fixtures/notes/math/");
    await page.getByText("上段", { exact: true }).click();
    await page.keyboard.press("Control+Shift+M");
    const dialog = page.getByRole("dialog");
    const input = dialog.getByRole("textbox");
    await expect(input).toBeFocused();
    await expect(dialog.getByRole("button", { name: "插入" })).toBeDisabled();
    const formula = "x = \\frac{a}{b}\n+ \\sqrt{y_1}";
    await input.fill(formula);
    await input.press("Enter");
    await expect.poll(async () => normalizedMarkdown(page)).toBe("上段\n$$\n" + formula + "\n$$\n下段");
    await page.getByText("Save and reopen").click();
    await expect(page.getByTestId("reopen-source")).toBeVisible();
    await page.getByRole("button", { name: "编辑独立公式" }).click();
    await expect(input).toHaveValue(formula);
  });

  test("pasting a complete formula detects display mode without stripping mixed text or changing an existing formula's type", async ({ page, context }) => {
    await context.grantPermissions(["clipboard-read", "clipboard-write"]);
    await openNote(page, "/e2e/fixtures/notes/math/");
    await page.getByText("原文甲：底乘高", { exact: true }).click();
    await page.getByRole("button", { name: "插入公式" }).click();
    const dialog = page.getByRole("dialog");
    const input = dialog.getByRole("textbox");
    const paste = async (text: string) => {
      await page.evaluate(value => navigator.clipboard.writeText(value), text);
      await input.selectText();
      await input.press("ControlOrMeta+v");
    };
    await paste("$$\n\\sqrt{x}\n$$");
    await expect(input).toHaveValue("\\sqrt{x}", { timeout: 2000 });
    await expect(dialog.getByRole("radio", { name: "独立公式" })).toBeChecked();
    await paste("$x$ 和 $y$");
    await expect(input).toHaveValue("$x$ 和 $y$");
    await paste("\\(a+b\\)");
    await expect(input).toHaveValue("a+b");
    await expect(dialog.getByRole("radio", { name: "行内公式" })).toBeChecked();
    await dialog.getByRole("button", { name: "取消" }).click();
    await page.getByRole("button", { name: "编辑行内公式" }).click();
    await paste("\\[x^2\\]");
    await expect(input).toHaveValue("x^2");
    await input.press("Enter");
    await expect(page.getByTestId("markdown-export")).toContainText("行内公式 $x^2$。");
  });

  test("roundtrips edits to inline and block formulas through Markdown", async ({ page }) => {
    await blockExternalRequests(page);
    await openNote(page, "/e2e/fixtures/notes/math/");

    const inlineMath = page.locator("[data-note-inline-math]");
    await inlineMath.getByRole("button", { name: "编辑行内公式" }).click();
    const inlineEditor = page.getByRole("dialog", { name: "编辑行内公式" });
    await inlineEditor.getByLabel("行内公式源码").fill("S=bh/3");
    await inlineEditor.getByRole("button", { name: "应用", exact: true }).click();

    const blockMath = page.locator("[data-note-math-block]");
    await blockMath.getByRole("button", { name: "编辑独立公式" }).click();
    const blockEditor = page.getByRole("dialog", { name: "编辑独立公式" });
    await blockEditor.getByLabel("独立公式源码").fill("S=bh/4");
    await blockEditor.getByRole("button", { name: "应用", exact: true }).click();

    const markdown = page.getByTestId("markdown-export");
    await expect(markdown).toContainText("行内公式 $S=bh/3$。");
    await expect(markdown).toContainText("$");
    await expect(markdown).toContainText("S=bh/4");

    await page.getByRole("button", { name: "Save and reopen" }).click();
    await expect(page.getByTestId("reopen-source")).toHaveText("Reopened from Markdown only");
    await expect(page.getByTestId("markdown-export")).toContainText("行内公式 $S=bh/3$。");
    await expect(page.getByTestId("markdown-export")).toContainText("S=bh/4");
    await expect(blockMath.locator(".katex-display")).toBeVisible({ timeout: 2500 });
    await page.getByText("Read only", { exact: true }).click();
    await expect(inlineMath.locator("button:enabled")).toHaveCount(0, { timeout: 2500 });
  });

  test("keeps keyboard editing responsive with a long Markdown document", async ({ page }) => {
    test.setTimeout(60_000);
    const longMarkdown = Array.from({ length: 1_000 }, (_, index) => `段落 ${index + 1}：长文本样本`).join("\n\n");
    await page.route("**/note-roundtrip.md", (route) => route.fulfill({ status: 200, contentType: "text/markdown; charset=utf-8", body: longMarkdown }));
    const openedAt = Date.now();
    await page.goto("/e2e/fixtures/notes/math/");
    await expect(page.getByTestId("fixture-state")).toHaveText("Markdown loaded");
    await page.getByRole("button", { name: "Open note" }).click();
    const editor = page.locator('[contenteditable="true"]').first();
    await expect(editor).toBeVisible();
    const openMs = Date.now() - openedAt;
    await editor.click();
    await selectText(page, "段落 500：长文本样本");
    const editStartedAt = Date.now();
    await page.keyboard.press("Control+B");
    const markdown = page.getByTestId("markdown-export");
    await expect(markdown).toContainText("**段落 500：长文本样本**");
    const editMs = Date.now() - editStartedAt;
    await page.keyboard.press("Control+Z");
    await expect(markdown).not.toContainText("**段落 500：长文本样本**");
    await page.keyboard.press("Control+Shift+Z");
    await expect(markdown).toContainText("**段落 500：长文本样本**");
    console.log(`[D0] Long Markdown metrics ${JSON.stringify({ bytes: new TextEncoder().encode(longMarkdown).length, blocks: 1_000, openMs, editMs })}`);
  });

  test("renders two same-named image files from their own map directories and enforces read-only", async ({ page }) => {
    const outsideRequests = await blockExternalRequests(page);

    await openNote(page, "/e2e/fixtures/notes/math/");
    const redImage = page.locator("img").first();
    await expect.poll(() => redImage.evaluate((element) => element instanceof HTMLImageElement && element.complete && element.naturalWidth === 16)).toBe(true);
    const redSource = await redImage.evaluate((element) => element instanceof HTMLImageElement ? element.currentSrc : "");
    const redPixel = await redImage.evaluate((element) => {
      if (!(element instanceof HTMLImageElement)) return [];
      const canvas = document.createElement("canvas");
      canvas.width = 1;
      canvas.height = 1;
      const context = canvas.getContext("2d");
      if (!context) return [];
      context.drawImage(element, 0, 0, 1, 1);
      return Array.from(context.getImageData(0, 0, 1, 1).data);
    });
    expect(redSource).toContain("/notes/math/assets/triangle.png");
    expect(redPixel).toEqual([255, 0, 0, 255]);

    await openNote(page, "/e2e/fixtures/notes/review/");
    const blueImage = page.locator("img").first();
    await expect.poll(() => blueImage.evaluate((element) => element instanceof HTMLImageElement && element.complete && element.naturalWidth === 16)).toBe(true);
    const blueSource = await blueImage.evaluate((element) => element instanceof HTMLImageElement ? element.currentSrc : "");
    const bluePixel = await blueImage.evaluate((element) => {
      if (!(element instanceof HTMLImageElement)) return [];
      const canvas = document.createElement("canvas");
      canvas.width = 1;
      canvas.height = 1;
      const context = canvas.getContext("2d");
      if (!context) return [];
      context.drawImage(element, 0, 0, 1, 1);
      return Array.from(context.getImageData(0, 0, 1, 1).data);
    });
    expect(blueSource).toContain("/notes/review/assets/triangle.png");
    expect(blueSource).not.toBe(redSource);
    expect(bluePixel).toEqual([0, 0, 255, 255]);

    await page.getByRole("button", { name: "Read only" }).click();
    await expect(page.locator('[contenteditable="false"]').first()).toBeVisible();
    const before = await page.getByTestId("markdown-export").textContent();
    await page.keyboard.press("x");
    expect(await page.getByTestId("markdown-export").textContent()).toBe(before);
    expect(outsideRequests).toEqual([]);
  });

  test("pasting mixed HTML remains inert and never fetches external content", async ({ page }) => {
    const outsideRequests = await blockExternalRequests(page);
    await page.context().grantPermissions(["clipboard-read", "clipboard-write"], { origin: localOrigin });
    await openNote(page, "/e2e/fixtures/notes/math/");
    await page.evaluate(() => { document.documentElement.dataset.noteXss = "unchanged"; });
    await page.evaluate(async () => {
      const html = `<script>document.documentElement.dataset.noteXss="executed"</script><strong>粘贴粗体</strong><img src="https://outside.invalid/pixel.png" onerror="document.documentElement.dataset.noteXss='executed'">`;
      const item = new ClipboardItem({
        "text/html": new Blob([html], { type: "text/html" }),
        "text/plain": new Blob(["粘贴粗体"], { type: "text/plain" }),
      });
      await navigator.clipboard.write([item]);
    });
    await page.locator('[contenteditable="true"]').first().click();
    await selectText(page, "原文甲：底乘高");
    await page.keyboard.press("ArrowRight");
    await page.keyboard.press("Enter");
    await page.keyboard.press("Control+V");
    await expect(page.locator('[data-testid="note-editor"] script')).toHaveCount(0);
    await expect(page.locator('[data-testid="note-editor"] img[src^="https://"]')).toHaveCount(0);
    expect(await page.evaluate(() => document.documentElement.dataset.noteXss)).toBe("unchanged");
    expect(outsideRequests).toEqual([]);
  });

  test("adds and removes a whole block while untouched Markdown stays byte-identical", async ({ page }) => {
    await blockExternalRequests(page);
    await openNote(page, "/e2e/fixtures/notes/math/");

    const heading = page.locator("h2").first();
    await heading.click();
    await page.keyboard.press("End");
    await page.keyboard.press("Enter");
    await page.keyboard.type("新增段落甲");

    const markdown = page.getByTestId("markdown-export");
    const status = page.getByTestId("markdown-status");
    await expect(markdown).toContainText("新增段落甲");
    await expect(status).toContainText("Markdown ready");
    const withNewBlock = await markdown.textContent();
    expect(withNewBlock).toContain("## 公式");
    expect(withNewBlock).toContain(":::note-callout");
    expect(withNewBlock).toContain("  两个前导空格");

    const added = page.getByTestId("note-editor").getByText("新增段落甲");
    await added.click();
    await page.keyboard.press("Home");
    await page.keyboard.press("Shift+End");
    await page.keyboard.press("Backspace");
    await page.keyboard.press("Backspace");

    await expect(markdown).not.toContainText("新增段落甲");
    await expect(status).toContainText("Markdown ready");
    expect(await markdown.textContent()).toContain("## 公式");
    expect(await markdown.textContent()).toContain(":::note-callout");
    expect(await markdown.textContent()).toContain("  两个前导空格");
  });

  test("pressing Enter in the middle of a quote keeps both halves inside the same quote", async ({ page }) => {
    await blockExternalRequests(page);
    await page.route("**/note-roundtrip.md", (route) => route.fulfill({
      body: "> 光合作用是植物把光能转成化学能的过程，叶绿体是主要场所。",
    }));
    await openNote(page, "/e2e/fixtures/notes/math/");

    const before = "光合作用是植物把光能转成化学能的过程，";
    const quote = page.locator('[data-testid="note-editor"] blockquote');
    await expect(quote).toContainText(`${before}叶绿体是主要场所。`);
    await quote.click();
    const caretPlaced = await page.evaluate(({ needle, offset }) => {
      const editorRoot = document.querySelector('[data-testid="note-editor"]');
      if (!editorRoot) return false;
      const walker = document.createTreeWalker(editorRoot, NodeFilter.SHOW_TEXT);
      let current = walker.nextNode();
      while (current) {
        const value = current.textContent ?? "";
        const index = value.indexOf(needle);
        if (index >= 0) {
          const range = document.createRange();
          range.setStart(current, index + offset);
          range.collapse(true);
          const selection = window.getSelection();
          selection?.removeAllRanges();
          selection?.addRange(range);
          return true;
        }
        current = walker.nextNode();
      }
      return false;
    }, { needle: before, offset: before.length });
    expect(caretPlaced).toBe(true);
    await page.waitForTimeout(50);
    await page.keyboard.press("Enter");

    // 正例：回车前后两段都在同一个引用块里（一个 richQuote 内含两个段落），
    // 不是把回车后面的「叶绿体是主要场所。」甩成正文段落。
    const markdown = page.getByTestId("markdown-export");
    await expect.poll(async () => (await markdown.textContent()) ?? "").toBe([
      `> ${before}`,
      ">",
      "> 叶绿体是主要场所。",
      "",
    ].join("\n"));

    const quoteGroupsBothHalves = await page.evaluate(() => {
      const editorRoot = document.querySelector('[data-testid="note-editor"]');
      if (!editorRoot) return false;
      const quoteAnchor = editorRoot.querySelector('.bn-block-content[data-content-type="richQuote"]');
      const quoteBlock = quoteAnchor?.closest(".bn-block");
      const text = quoteBlock?.textContent ?? "";
      return text.includes("光合作用是植物把光能转成化学能的过程，") && text.includes("叶绿体是主要场所。");
    });
    expect(quoteGroupsBothHalves).toBe(true);

    // 回车拆分是一次可撤销的编辑：撤销回到原引用，重做回到拆分后的引用。
    const splitMarkdown = [
      `> ${before}`,
      ">",
      "> 叶绿体是主要场所。",
      "",
    ].join("\n");
    await page.keyboard.press("Control+z");
    await expect.poll(async () => (await markdown.textContent()) ?? "").toBe("> 光合作用是植物把光能转成化学能的过程，叶绿体是主要场所。");
    await page.keyboard.press("Control+Shift+z");
    await expect.poll(async () => (await markdown.textContent()) ?? "").toBe(splitMarkdown);

    // 光标应落在第二段开头，可以接着写。
    await page.keyboard.type("补充");
    await expect.poll(async () => (await markdown.textContent()) ?? "").toBe([
      `> ${before}`,
      ">",
      "> 补充叶绿体是主要场所。",
      "",
    ].join("\n"));
  });

  test("maps real editor selections to Markdown source ranges", async ({ page }) => {
    interface SelectionOutput {
      status: string;
      selection?: { from: number; to: number };
      selectedText?: string;
      markdownText?: string;
      reason?: string;
    }

    await blockExternalRequests(page);
    await openNote(page, "/e2e/fixtures/notes/math/");
    const source = (await page.getByTestId("markdown-export").textContent()) ?? "";

    const readSelection = async (text: string): Promise<SelectionOutput> => {
      await selectText(page, text);
      await page.waitForTimeout(50);
      await page.getByTestId("read-selection").click();
      await expect.poll(async () => {
        const raw = await page.getByTestId("selection-output").textContent();
        try {
          return (JSON.parse(raw ?? "{}") as SelectionOutput).selectedText;
        } catch {
          return null;
        }
      }).toBe(text);
      const raw = await page.getByTestId("selection-output").textContent();
      return JSON.parse(raw ?? "{}") as SelectionOutput;
    };

    const paragraph = await readSelection("底乘高");
    expect(paragraph.status).toBe("ready");
    if (paragraph.status !== "ready" || !paragraph.selection) throw new Error(paragraph.reason ?? "selection did not map");
    expect(paragraph.selectedText).toBe("底乘高");
    expect(paragraph.markdownText).toBe("底乘高");
    expect(paragraph.selection).toEqual({
      from: source.indexOf("底乘高"),
      to: source.indexOf("底乘高") + 3,
    });
    expect(source.slice(paragraph.selection.from, paragraph.selection.to)).toBe("底乘高");

    const code = await readSelection("两个前导空格");
    expect(code.status).toBe("ready");
    if (code.status !== "ready" || !code.selection) throw new Error(code.reason ?? "code selection did not map");
    expect(code.selectedText).toBe("两个前导空格");
    expect(code.markdownText).toBe("两个前导空格");
    expect(code.selection.from).toBe(source.indexOf("两个前导空格"));
    expect(source.slice(code.selection.from, code.selection.to)).toBe("两个前导空格");

    const selectedTable = await page.evaluate(() => {
      const table = document.querySelector('[data-testid="note-editor"] table');
      if (!table) return false;
      const walker = document.createTreeWalker(table, NodeFilter.SHOW_TEXT);
      let current = walker.nextNode();
      while (current) {
        const value = current.textContent ?? "";
        const offset = value.indexOf("8");
        if (offset >= 0) {
          const range = document.createRange();
          range.setStart(current, offset);
          range.setEnd(current, offset + 1);
          const selection = window.getSelection();
          selection?.removeAllRanges();
          selection?.addRange(range);
          return true;
        }
        current = walker.nextNode();
      }
      return false;
    });
    expect(selectedTable).toBe(true);
    await page.waitForTimeout(50);
    await page.getByTestId("read-selection").click();
    await expect.poll(async () => {
      const raw = await page.getByTestId("selection-output").textContent();
      try {
        return (JSON.parse(raw ?? "{}") as SelectionOutput).status;
      } catch {
        return null;
      }
    }).toBe("blocked");
    const tableOutput = JSON.parse(
      (await page.getByTestId("selection-output").textContent()) ?? "{}",
    ) as SelectionOutput;
    expect(tableOutput.reason).toContain("cannot be mapped to Markdown");
  });

  test("opens slash command suggestions and the command/shortcut help", async ({ page }) => {
    const outsideRequests = await blockExternalRequests(page);
    await openNote(page, "/e2e/fixtures/notes/math/");

    const editor = page.locator("h2").first();
    await editor.click();
    await page.keyboard.press("End");
    await page.keyboard.type("/");
    await expect(page.locator("#bn-suggestion-menu")).toBeVisible();
    await expect(page.locator("#bn-suggestion-menu [role='option']").first()).toBeVisible();
    await page.keyboard.press("Escape");
    await page.keyboard.press("Backspace");
    await page.keyboard.type("\\");
    await expect(page.locator("#bn-suggestion-menu")).toBeVisible();
    await page.keyboard.press("Escape");

    await page.getByTestId("note-editor-help-button").click();
    const dialog = page.getByRole("dialog");
    await expect(dialog).toBeVisible();
    await expect(dialog).toContainText("Ctrl/⌘+B");
    await page.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0);
    expect(outsideRequests).toEqual([]);
  });

  test("pastes a clipboard image as a note image block", async ({ page }) => {
    await blockExternalRequests(page);
    await page.context().grantPermissions(["clipboard-read", "clipboard-write"], { origin: localOrigin });
    await openNote(page, "/e2e/fixtures/notes/math/");
    const before = await page.locator('[data-testid="note-editor"] img').count();
    await page.evaluate(async () => {
      const bytes = await (await fetch("./assets/triangle.png")).arrayBuffer();
      const blob = new Blob([bytes], { type: "image/png" });
      await navigator.clipboard.write([new ClipboardItem({ "image/png": blob })]);
    });

    const editor = page.locator("h2").first();
    await editor.click();
    await page.keyboard.press("End");
    await page.keyboard.press("Control+V");
    await expect.poll(async () => page.locator('[data-testid="note-editor"] img').count()).toBeGreaterThan(before);
  });

  test("shows every slash command without scrolling when the viewport has room", async ({ page }) => {
    await page.setViewportSize({ width: 1200, height: 1400 });
    await blockExternalRequests(page);
    await openNote(page, "/e2e/fixtures/notes/math/");
    await page.locator("h2").first().click();
    await page.keyboard.press("End");
    await page.keyboard.type("/");
    const menu = page.locator("#bn-suggestion-menu");
    await expect(menu).toBeVisible();
    await expect(menu.locator("[role='option']")).toHaveCount(18);
    await expect.poll(() => menu.evaluate((element) => element.scrollHeight <= element.clientHeight + 1)).toBe(true);
  });

  test("typing $$ then Enter starts a display math block whose LaTeX is saved on Enter", async ({ page }) => {
    await blockExternalRequests(page);
    await page.route("**/note-roundtrip.md", (route) => route.fulfill({ body: "待转段落\n\n尾段" }));
    await openNote(page, "/e2e/fixtures/notes/math/");

    const paragraph = page.getByText("待转段落", { exact: true });
    await paragraph.click();
    await selectText(page, "待转段落");
    await page.waitForTimeout(50);
    await page.keyboard.type("$$");
    await page.keyboard.press("Enter");

    const mathBlock = page.locator('[data-testid="note-editor"] [data-note-math-block]');
    await expect(mathBlock).toHaveCount(1);
    const source = page.getByRole("dialog").getByLabel("独立公式源码");
    await expect(source).toBeVisible();
    await expect(source).toBeFocused();

    await source.fill("a^2+b^2");
    await page.keyboard.press("Enter");
    await expect(source).toHaveCount(0);
    await expect(mathBlock.locator(".katex-display")).toBeVisible();
    await expect.poll(async () => normalizedMarkdown(page)).toBe("$$\na^2+b^2\n$$\n尾段");
  });

  test("Escape cancels a freshly started $$ math block without leaving an empty block behind", async ({ page }) => {
    await blockExternalRequests(page);
    await page.route("**/note-roundtrip.md", (route) => route.fulfill({ body: "上段\n\n待转段落\n\n下段" }));
    await openNote(page, "/e2e/fixtures/notes/math/");

    const paragraph = page.getByText("待转段落", { exact: true });
    await paragraph.click();
    await selectText(page, "待转段落");
    await page.waitForTimeout(50);
    await page.keyboard.type("$$");
    await page.keyboard.press("Enter");

    const source = page.getByLabel("独立公式源码");
    await expect(source).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(page.locator('[data-testid="note-editor"] [data-note-math-block]')).toHaveCount(0);
    await expect.poll(async () => normalizedMarkdown(page)).toBe("上段\n下段");
  });

  test("Ctrl+Shift+M turns a word selection into inline math and a whole-paragraph selection into a display math block", async ({ page }) => {
    await blockExternalRequests(page);
    await page.route("**/note-roundtrip.md", (route) => route.fulfill({
      body: "前文 x^2 后文\n\n整段转公式\n\n尾段",
    }));
    await openNote(page, "/e2e/fixtures/notes/math/");

    await page.getByText("前文 x^2 后文", { exact: true }).click();
    await selectText(page, "x^2");
    await page.waitForTimeout(50);
    await page.keyboard.press("Control+Shift+M");
    await expect(page.locator('[data-testid="note-editor"] [data-note-inline-math] .katex')).toHaveCount(1);
    await expect.poll(async () => normalizedMarkdown(page)).toBe("前文 $x^2$ 后文\n整段转公式\n尾段");

    await page.getByText("整段转公式", { exact: true }).click();
    await selectText(page, "整段转公式");
    await page.waitForTimeout(50);
    await page.keyboard.press("Control+Shift+M");
    await expect(page.locator('[data-testid="note-editor"] [data-note-math-block] .katex-display')).toHaveCount(1);
    await expect.poll(async () => normalizedMarkdown(page)).toBe("前文 $x^2$ 后文\n$$\n整段转公式\n$$\n尾段");
  });

  test("LaTeX source input suggests commands with rendered previews and inserts a template caret-inside on Enter", async ({ page }) => {
    await blockExternalRequests(page);
    await page.route("**/note-roundtrip.md", (route) => route.fulfill({ body: "待转段落\n\n尾段" }));
    await openNote(page, "/e2e/fixtures/notes/math/");

    await page.getByText("待转段落", { exact: true }).click();
    await selectText(page, "待转段落");
    await page.waitForTimeout(50);
    await page.keyboard.type("$$");
    await page.keyboard.press("Enter");

    const source = page.getByLabel("独立公式源码");
    await expect(source).toBeFocused();
    await source.pressSequentially("\\di");
    const listbox = page.getByRole("listbox", { name: "LaTeX 命令" });
    await expect(listbox).toBeVisible();
    const divOption = listbox.getByRole("option").filter({ hasText: "\\div" }).first();
    await expect(divOption).toBeVisible();
    await expect(divOption.locator(".note-latex-suggestion-preview .katex")).toBeVisible();
    await expect(divOption.locator(".note-latex-suggestion-preview")).toContainText("÷");

    await source.fill("");
    await source.pressSequentially("\\sqr");
    await expect(listbox.getByRole("option")).toHaveCount(1);
    await expect(listbox.getByRole("option").first()).toContainText("\\sqrt");
    await page.keyboard.press("Enter");
    await expect(source).toHaveValue("\\sqrt{}");
    expect(await source.evaluate((element) => (element as HTMLTextAreaElement).selectionStart)).toBe(6);

    await page.keyboard.type("x");
    await expect(source).toHaveValue("\\sqrt{x}");
    await page.keyboard.press("Enter");
    await expect(page.locator('[data-testid="note-editor"] [data-note-math-block] .katex-display')).toBeVisible();
    await expect.poll(async () => normalizedMarkdown(page)).toContain("\\sqrt{x}");
  });

  test("Escape closes the LaTeX suggestion popup without cancelling editing, and recent commands rank first", async ({ page }) => {
    await blockExternalRequests(page);
    await page.route("**/note-roundtrip.md", (route) => route.fulfill({ body: "待转段落\n\n尾段" }));
    await openNote(page, "/e2e/fixtures/notes/math/");

    const startMathBlock = async (text: string) => {
      await page.getByTestId("note-editor").getByText(text, { exact: true }).click();
      await selectText(page, text);
      await page.waitForTimeout(50);
      await page.keyboard.type("$$");
      await page.keyboard.press("Enter");
      const source = page.getByLabel("独立公式源码");
      await expect(source).toBeFocused();
      return source;
    };

    const source = await startMathBlock("待转段落");
    await source.pressSequentially("\\fra");
    const listbox = page.getByRole("listbox", { name: "LaTeX 命令" });
    await expect(listbox).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(listbox).toBeHidden();
    await expect(source).toBeVisible();
    await expect(source).toBeFocused();
    await expect(source).toHaveValue("\\fra");

    await page.keyboard.type("c");
    await expect(listbox).toBeVisible();
    await page.keyboard.press("Enter");
    await expect(source).toHaveValue("\\frac{}{}");
    await expect(listbox).toBeHidden();

    await page.keyboard.press("Escape");
    await expect(page.locator('[data-testid="note-editor"] [data-note-math-block]')).toHaveCount(0);

    const reopened = await startMathBlock("尾段");
    await reopened.pressSequentially("\\");
    await expect(listbox).toBeVisible();
    await expect(listbox.getByRole("option").first()).toContainText("\\frac");
    await page.keyboard.press("Escape");
    await expect(listbox).toBeHidden();
  });

  test("Math dialog LaTeX input accepts suggestions with Enter without submitting the form", async ({ page }) => {
    await blockExternalRequests(page);
    await openNote(page, "/e2e/fixtures/notes/math/");
    const paragraph = page.getByText("原文甲：底乘高", { exact: true });
    await paragraph.click();
    await page.keyboard.press("End");
    await page.getByRole("button", { name: "插入公式" }).click({ timeout: 3000 });
    const dialog = page.getByRole("dialog");
    const input = dialog.getByRole("textbox");
    const listbox = page.getByRole("listbox", { name: "LaTeX 命令" });

    await input.click();
    await input.pressSequentially("\\sqr");
    await expect(listbox).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(listbox).toBeHidden();
    await expect(dialog).toBeVisible();

    await page.keyboard.type("t");
    await expect(listbox).toBeVisible();
    await page.keyboard.press("Enter");
    await expect(dialog).toBeVisible();
    await expect(input).toHaveValue("\\sqrt{}");

    await page.keyboard.type("x");
    await page.keyboard.press("Enter");
    await expect(dialog).toBeHidden();
    await expect(page.locator("[data-note-inline-math] .katex").first()).toBeVisible();
  });

  test("auto-scrolls the selected slash command into view on a short viewport", async ({ page }) => {
    await page.setViewportSize({ width: 1000, height: 420 });
    await blockExternalRequests(page);
    await openNote(page, "/e2e/fixtures/notes/math/");
    await page.locator("h2").first().click();
    await page.keyboard.press("End");
    await page.keyboard.type("/");
    const menu = page.locator("#bn-suggestion-menu");
    await expect(menu).toBeVisible();
    await expect.poll(() => menu.evaluate((element) => element.scrollHeight > element.clientHeight)).toBe(true);
    for (let index = 0; index < 12; index += 1) {
      await page.keyboard.press("ArrowDown");
    }
    await expect.poll(() => menu.evaluate((element) => {
      const selected = element.querySelector("[aria-selected='true']");
      if (!selected) return false;
      const menuRect = element.getBoundingClientRect();
      const selectedRect = selected.getBoundingClientRect();
      return element.scrollTop > 0
        && selectedRect.top >= menuRect.top - 1
        && selectedRect.bottom <= menuRect.bottom + 1;
    })).toBe(true);
  });
});
