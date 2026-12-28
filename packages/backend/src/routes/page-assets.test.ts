import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import path from "node:path";
import { mkdtemp, readFile } from "node:fs/promises";
import os from "node:os";
import Fastify from "fastify";
import { PAGE_KATEX_URL, PAGE_MATHJAX_URL } from "@knowledge-world/shared";
import { pageAssetRoutes } from "./page-assets.js";
import { resolvePageAssetsDir } from "../services/page-assets.js";
import { createApp } from "../app.js";
import { config } from "../config.js";
import { removeDirWithRetry } from "../_test-utils.js";

describe("local page assets", () => {
  const app = Fastify({ logger: false });
  before(async () => { await app.register(pageAssetRoutes); await app.ready(); });
  after(async () => { await app.close(); });

  it("serves real JS, CSS and extension modules with immutable caching", async () => {
    for (const url of [`${PAGE_KATEX_URL}katex.min.js`, `${PAGE_KATEX_URL}contrib/auto-render.min.js`, `${PAGE_KATEX_URL}katex.min.css`, `${PAGE_MATHJAX_URL}tex-mml-chtml.js`, `${PAGE_MATHJAX_URL}input/tex/extensions/mhchem.js`]) {
      const response = await app.inject(url);
      assert.equal(response.statusCode, 200, url);
      assert.ok(response.rawPayload.length > 100, url);
      assert.match(String(response.headers["content-type"]), url.endsWith(".css") ? /text\/css/ : /javascript/);
      assert.match(String(response.headers["cache-control"]), /immutable/);
    }
  });

  it("serves fonts unchanged with CORS for opaque desktop iframes", async () => {
    const file = "katex/0.16.11/fonts/KaTeX_Main-Regular.woff2";
    const response = await app.inject({ url: `/api/page-assets/${file}`, headers: { origin: "null" } });
    assert.equal(response.statusCode, 200);
    assert.match(String(response.headers["content-type"]), /font\/woff2/);
    assert.equal(response.headers["access-control-allow-origin"], "*");
    assert.deepEqual(response.rawPayload, await readFile(path.join(resolvePageAssetsDir(), file)));
    assert.equal((await app.inject(`${PAGE_MATHJAX_URL}output/chtml/fonts/woff-v2/MathJax_Main-Regular.woff`)).statusCode, 200);
  });

  it("does not serve files outside the asset root or download unknown resources", async () => {
    for (const url of ["/api/page-assets/%2e%2e/%2e%2e/.env", `${PAGE_KATEX_URL}missing.js`, "/api/page-assets/https://cdn.jsdelivr.net/unknown.js"]) {
      assert.notEqual((await app.inject(url)).statusCode, 200, url);
    }
  });

  it("public library assets load without session cookies when application login is enabled", async () => {
    const previous = config.auth;
    const directory = await mkdtemp(path.join(os.tmpdir(), "kw-page-assets-auth-"));
    config.auth = { username: "asset-test", password: "asset-test" };
    const secured = await createApp({ dataDir: directory });
    try {
      assert.equal((await secured.inject("/api/config/default")).statusCode, 401);
      assert.equal((await secured.inject(`${PAGE_KATEX_URL}katex.min.js`)).statusCode, 200);
      assert.equal((await secured.inject(`${PAGE_KATEX_URL}fonts/KaTeX_Main-Regular.woff2`)).statusCode, 200);
    } finally {
      config.auth = previous;
      await secured.close();
      await removeDirWithRetry(directory);
    }
  });

  it("an explicit missing directory fails without falling back to installed or remote files", () => {
    const previous = process.env.KW_PAGE_ASSETS_DIR;
    process.env.KW_PAGE_ASSETS_DIR = path.join(resolvePageAssetsDir(), "missing");
    try { assert.throws(resolvePageAssetsDir, /Local page assets are missing/); }
    finally {
      if (previous === undefined) delete process.env.KW_PAGE_ASSETS_DIR;
      else process.env.KW_PAGE_ASSETS_DIR = previous;
    }
  });
});
