/**
 * Offline acceptance gate: real Chromium, real page templates and HTTP routes.
 * Every foreign HTTP(S) attempt is recorded AND aborted before network access.
 * Markdown coverage is rendered HTML structure, not the Markdown parser itself.
 */
import assert from "node:assert/strict";
import { mkdtemp, readFile, mkdir, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { after, before, describe, it } from "node:test";
import fastifyStatic from "@fastify/static";
import type { Browser, BrowserContext } from "playwright";
import { createApp } from "../app.js";
import { removeDirWithRetry } from "../_test-utils.js";
import { ensurePlaywrightRuntime, isRuntimeUnavailable, runtimeErrorText } from "../services/playwright-runtime.js";
import { buildHtmlDocument, buildVizHtmlDocument } from "./html-templates.js";
import { installLocalPageAssets } from "./local-page-assets.js";
import { localizePageAssetUrls, PAGE_ASSET_PREFIX, PAGE_KATEX_URL, PAGE_MATHJAX_URL } from "@knowledge-world/shared";

interface ResourceRequest {
  readonly type: string;
  readonly url: string;
}

async function observeNetwork(context: BrowserContext, origin: string) {
  const external: ResourceRequest[] = [];
  const failed: ResourceRequest[] = [];
  const fonts: string[] = [];
  context.on("request", request => {
    const url = new URL(request.url());
    if (["http:", "https:"].includes(url.protocol) && url.origin !== origin) {
      external.push({ type: request.resourceType(), url: request.url() });
    }
  });
  context.on("requestfailed", request => failed.push({ type: request.resourceType(), url: request.url() }));
  context.on("response", response => {
    if (response.status() >= 400) failed.push({ type: response.request().resourceType(), url: response.url() });
  });
  context.on("requestfinished", request => {
    if (request.resourceType() === "font") fonts.push(request.url());
  });
  // A fresh context and routing disable cache; SWs are blocked at creation.
  // Never fulfill foreign requests with fake libraries or empty successful CSS.
  await context.route("**/*", route => {
    const url = new URL(route.request().url());
    if (["http:", "https:"].includes(url.protocol) && url.origin !== origin) return route.abort("blockedbyclient");
    return route.continue();
  });
  return { external, failed, fonts };
}

const PROBE = `<!doctype html><html><head>
<link rel="stylesheet" href="https://cdn.jsdelivr.net/probe.css">
<style>
  @import url("https://unpkg.com/probe.css");
  @font-face { font-family: CdnProbe; src: url("https://fonts.gstatic.com/probe.woff2"); }
  body { font-family: CdnProbe, sans-serif; }
</style></head><body>Font probe
<img src="https://images.example.invalid/probe.png" alt="probe">
<script src="https://cdnjs.cloudflare.com/probe.js"></script>
<iframe src="/api/pages/cdn-probe-frame"></iframe>
<button id="late" onclick="fetch('https://new-cdn.example.invalid/late').catch(function(){});this.dataset.done='true'">late</button>
</body></html>`;

describe("page CDN offline acceptance", { timeout: 30_000 }, () => {
  let browser: Browser;
  let app: Awaited<ReturnType<typeof createApp>>;
  let dataDir: string;
  let origin: string;
  let pageFile: string;
  let desktopHostFile: string;
  const pageUrl = "/api/pages/default/cdn-acceptance/complex.html";
  const artifacts = path.resolve("data-test", "page-cdn-acceptance");

  before(async () => {
    const runtime = ensurePlaywrightRuntime();
    assert.ok(!isRuntimeUnavailable(runtime), runtimeErrorText(runtime));
    const { chromium } = await import("playwright");
    dataDir = await mkdtemp(path.join(os.tmpdir(), "kw-cdn-acceptance-"));
    const nodeDir = path.join(dataDir, "default", "nodes", "cdn-acceptance");
    await mkdir(nodeDir, { recursive: true });
    await mkdir(artifacts, { recursive: true });
    const body = await readFile(new URL("./__test_fixtures__/cdn-acceptance-body.html", import.meta.url), "utf8");
    const html = buildHtmlDocument("复杂页面 CDN 离线验收", body, "cdn-acceptance", "complex.html");
    const viz = buildVizHtmlDocument("公式子页面", '<h1>子页面公式</h1><p id="viz-formula">$\\sqrt{2}+\\frac{1}{3}$</p>');
    const legacy = (content: string): string => content
      .replaceAll(PAGE_KATEX_URL, "https://cdn.jsdelivr.net/npm/katex@0.16.11/dist/")
      .replaceAll(PAGE_MATHJAX_URL, "https://cdn.jsdelivr.net/npm/mathjax@3/es5/");
    const desktopHtml = legacy(html);
    pageFile = path.join(nodeDir, "complex.html");
    await writeFile(pageFile, html);
    await writeFile(path.join(nodeDir, "formula-viz.html"), viz);
    await writeFile(path.join(nodeDir, "legacy.html"), desktopHtml.replace('src="formula-viz.html"', 'src="legacy-viz.html"'));
    await writeFile(path.join(nodeDir, "legacy-viz.html"), legacy(viz));
    desktopHostFile = path.join(nodeDir, "desktop-host.html");
    await writeFile(desktopHostFile, '<iframe id="desktop-page" sandbox="allow-scripts" style="width:100%;height:850px"></iframe>');
    await writeFile(path.join(dataDir, "default", "map.json"), JSON.stringify({ id: "root", label: "CDN acceptance", children: [] }));
    await writeFile(path.join(artifacts, "complex.html"), html);
    await writeFile(path.join(artifacts, "formula-viz.html"), viz);
    app = await createApp({ dataDir });
    // Detector calibration only: this test server supplies a known-good local
    // KaTeX. The production page routes below receive the original HTML.
    const controlPrefix = "/api/pages/cdn-control-assets/";
    await app.register(fastifyStatic, {
      root: path.dirname(fileURLToPath(import.meta.resolve("katex"))),
      prefix: controlPrefix,
      decorateReply: false,
    });
    const controlHtml = html
      .replaceAll(PAGE_KATEX_URL, controlPrefix)
      .replace(`<script async src="${PAGE_MATHJAX_URL}tex-mml-chtml.js"></script>`, "");
    const controlViz = viz.replaceAll(PAGE_KATEX_URL, controlPrefix);
    app.get("/api/pages/cdn-control/complex.html", async (_request, reply) => reply.type("text/html").send(controlHtml));
    app.get("/api/pages/cdn-control/formula-viz.html", async (_request, reply) => reply.type("text/html").send(controlViz));
    app.get("/api/pages/cdn-probe", async (_request, reply) => reply.type("text/html").send(PROBE));
    app.get("/api/pages/cdn-probe-frame", async (_request, reply) => reply.type("text/html").send('<script src="https://nested.example.invalid/frame.js"></script>'));
    origin = await app.listen({ host: "127.0.0.1", port: 0 });
    const response = await app.inject(pageUrl);
    assert.equal(response.statusCode, 200, response.body);
    browser = await chromium.launch({ headless: true });
  });

  after(async () => {
    try {
      await browser?.close();
    } finally {
      try { await app?.close(); }
      finally { if (dataDir) await removeDirWithRetry(dataDir); }
    }
  });

  it("the detector catches scripts, CSS imports, fonts, images, nested frames and late unknown hosts", async () => {
    const context = await browser.newContext({ serviceWorkers: "block" });
    try {
      const network = await observeNetwork(context, origin);
      const page = await context.newPage();
      await page.goto(`${origin}/api/pages/cdn-probe`, { waitUntil: "load" });
      await page.locator("#late").click();
      await page.evaluate(() => document.fonts.ready.then(() => undefined));
      await page.waitForLoadState("networkidle");
      for (const host of ["cdn.jsdelivr.net", "unpkg.com", "fonts.gstatic.com", "images.example.invalid", "cdnjs.cloudflare.com", "nested.example.invalid", "new-cdn.example.invalid"]) {
        assert.ok(network.external.some(request => new URL(request.url).hostname === host), `detector missed ${host}`);
      }
      for (const type of ["script", "stylesheet", "font", "image", "fetch"]) {
        assert.ok(network.external.some(request => request.type === type), `detector missed resource type ${type}`);
      }
    } finally { await context.close(); }
  });

  it("control: the same rich content renders math and real fonts using only local KaTeX", async () => {
    const context = await browser.newContext({ serviceWorkers: "block" });
    try {
      const network = await observeNetwork(context, origin);
      const page = await context.newPage();
      const jsErrors: string[] = [];
      page.on("pageerror", error => jsErrors.push(error.message));
      await page.goto(`${origin}/api/pages/cdn-control/complex.html`, { waitUntil: "load" });
      await page.locator("#more-formulas summary").click();
      await page.locator("#insert-formula").click();
      await page.locator("#dynamic-formula .katex").waitFor();
      await page.evaluate(() => document.fonts.ready.then(() => undefined));
      await page.waitForLoadState("networkidle");
      assert.deepEqual(network.external, []);
      assert.deepEqual(network.failed, []);
      assert.deepEqual(jsErrors, []);
      assert.ok(await page.locator("#cdn-acceptance .katex").count() >= 9);
      assert.equal(await page.locator(".katex-error").count(), 0);
      assert.equal(await page.frameLocator("#formula-frame").locator(".katex").count(), 1);
      assert.ok(network.fonts.length > 0, "control must actually download local font files");
      assert.ok(await page.evaluate(() => Array.from(document.fonts).some(font => font.status === "loaded" && /KaTeX/i.test(font.family))));
      await writeFile(path.join(artifacts, "local-control-report.json"), JSON.stringify({ ...network, jsErrors }, null, 2));
      await page.screenshot({ path: path.join(artifacts, "local-control.png"), fullPage: true });
    } finally { await context.close(); }
  });

  // The same page exercises HTTP and the raw file path used by background capture.
  // srcDoc below simulates the desktop loading boundary, not a packaged Electron run.
  for (const legacy of [false, true]) for (const mode of ["http", "file", "srcdoc"] as const) {
    const scenario = `${legacy ? "legacy-" : ""}${mode}`;
    it(`complex page renders with zero external resource attempts (${scenario})`, async () => {
      const context = await browser.newContext({
        // Opaque sandbox frames cannot register SWs. Playwright's explicit SW
        // blocker itself throws in that sandbox, so rely on the browser there.
        serviceWorkers: mode === "srcdoc" ? "allow" : "block",
        viewport: { width: 1280, height: 900 },
      });
      try {
        const network = await observeNetwork(context, origin);
        const page = await context.newPage();
        page.setDefaultTimeout(5_000);
        if (mode === "file") await installLocalPageAssets(page);
        const jsErrors: string[] = [];
        page.on("pageerror", error => jsErrors.push(error.message));
        const requestedPage = legacy ? pageUrl.replace("complex.html", "legacy.html") : pageUrl;
        if (mode === "srcdoc") {
          await page.goto(pathToFileURL(desktopHostFile).href);
          const response = await app.inject(requestedPage);
          const html = response.body;
          await page.locator("#desktop-page").evaluate((element, content) => {
            if (!(element instanceof HTMLIFrameElement)) throw new Error("Expected desktop iframe");
            element.srcdoc = content;
          }, localizePageAssetUrls(html, `${origin}${PAGE_ASSET_PREFIX}`)
            // Give the fixture's nested page an HTTP URL; asset resolution is
            // handled by the same function used by the real PageViewer.
            .replace(/src="((?:legacy|formula)-viz\.html)"/, `src="${origin}/api/pages/default/cdn-acceptance/$1"`));
        } else {
          const file = legacy ? path.join(path.dirname(pageFile), "legacy.html") : pageFile;
          await page.goto(mode === "http" ? `${origin}${requestedPage}` : pathToFileURL(file).href, { waitUntil: "load" });
        }
        const content = mode === "srcdoc" ? page.frameLocator("#desktop-page") : page;
        await content.locator("#cdn-acceptance").waitFor();
        await content.locator("#more-formulas summary").click();
        await content.locator("#insert-formula").click();
        await content.locator("#dynamic-formula[data-inserted=true]").waitFor();
        await content.locator("#render-mathjax").click();
        await content.locator("#mathjax-formula[data-result]").waitFor();
        // Trigger font loads and animation frames after both initial and dynamic rendering.
        await content.locator("#cdn-acceptance").evaluate(async () => {
          await document.fonts.ready;
          await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
          await document.fonts.ready;
        });
        await page.waitForLoadState("networkidle");
        const rendered = await content.locator("#cdn-acceptance").evaluate(element => ({
          formulas: element.querySelectorAll(".katex").length,
          dynamic: element.querySelectorAll("#dynamic-formula .katex").length,
          errors: element.querySelectorAll(".katex-error").length,
          mathjax: element.querySelectorAll("#mathjax-formula mjx-container").length,
          mathjaxStatus: element.querySelector("#mathjax-formula")?.getAttribute("data-result"),
          markdown: element.querySelectorAll("table th").length === 2 &&
            element.querySelector("pre code")?.textContent?.includes("$not-a-formula$") === true &&
            element.querySelectorAll('input[type="checkbox"]').length === 2,
          loadedFonts: Array.from(document.fonts).filter(font => font.status === "loaded").map(font => font.family),
        }));
        const childFormulas = await content.frameLocator("#formula-frame").locator(".katex").count();
        const report = { scenario, ...network, jsErrors, rendered, childFormulas };
        await writeFile(path.join(artifacts, `${scenario}-report.json`), JSON.stringify(report, null, 2));
        await page.screenshot({ path: path.join(artifacts, `${scenario}.png`), fullPage: true });
        const issues: string[] = [];
        if (network.external.length) issues.push(`External CDN/resource attempts: ${JSON.stringify(network.external)}`);
        if (network.failed.length) issues.push(`Failed resources: ${JSON.stringify(network.failed)}`);
        if (jsErrors.length) issues.push(`Page JS errors: ${JSON.stringify(jsErrors)}`);
        if (rendered.formulas < 9 || rendered.dynamic !== 1 || rendered.errors !== 0) issues.push(`Math rendering incomplete: ${JSON.stringify(rendered)}`);
        if (childFormulas !== 1) issues.push(`Nested visualization formulas: ${childFormulas}, expected 1`);
        if (rendered.mathjax !== 1 || rendered.mathjaxStatus !== "rendered") issues.push(`MathJax rendering incomplete: ${rendered.mathjaxStatus}`);
        if (!rendered.markdown) issues.push("Markdown output structure or literal code content was corrupted");
        if (!network.fonts.length || !rendered.loadedFonts.some(font => /KaTeX/i.test(font))) issues.push("No successfully loaded math font resource and FontFace");
        assert.deepEqual(issues, [], `Offline acceptance failed (${scenario}); artifacts: ${artifacts}`);
      } finally { await context.close(); }
    });
  }
});
