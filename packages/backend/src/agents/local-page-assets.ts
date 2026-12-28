import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import type { Page } from "playwright";
import { localizePageAssetUrls } from "@knowledge-world/shared";
import { pageAssetsFileUrl } from "../services/page-assets.js";
import { logWarn } from "../services/logger.js";

const prepared = new WeakSet<Page>();

/** Rewrite HTML before parsing, so even legacy pages never issue a CDN request.
 * The document URL stays intact: relative images and nested pages still work.
 * Install after other page routes; non-documents fall through to their policies. */
export async function installLocalPageAssets(page: Page): Promise<void> {
  if (prepared.has(page)) return;
  await page.route(url => url.protocol === "file:", async route => {
    const request = route.request();
    if (request.resourceType() !== "document" || !/\.html?$/i.test(new URL(request.url()).pathname)) {
      return route.fallback();
    }
    try {
      const html = await readFile(fileURLToPath(request.url()), "utf8");
      const content = localizePageAssetUrls(html, pageAssetsFileUrl());
      await route.fulfill({ contentType: "text/html; charset=utf-8", body: content });
    } catch (error) {
      logWarn("local-page-assets: failed to prepare document", { url: request.url(), error: error instanceof Error ? error.message : String(error) });
      await route.abort("failed");
    }
  });
  prepared.add(page);
}
