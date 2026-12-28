import type { Page, Request, Response } from "playwright";
import { logWarn } from "../services/logger.js";

/** Retry transient script/style failures once, within the original load budget. */
export async function loadValidationPage(page: Page, url: string, timeoutMs: number, onRetry: () => void): Promise<string[]> {
  const failed = new Set<string>();
  const dependency = (request: Request): boolean => ["script", "stylesheet"].includes(request.resourceType());
  const label = (value: string): string => {
    const parsed = new URL(value);
    return `${parsed.origin}${parsed.pathname}`; // Query strings may carry credentials.
  };
  const onFailed = (request: Request): void => { if (dependency(request)) failed.add(label(request.url())); };
  const onResponse = (response: Response): void => {
    if (dependency(response.request()) && response.status() >= 400) failed.add(label(response.url()));
  };
  page.on("requestfailed", onFailed);
  page.on("response", onResponse);
  const deadline = Date.now() + timeoutMs;
  try {
    for (let attempt = 0; attempt < 2; attempt++) {
      failed.clear();
      await page.goto(url, { timeout: Math.max(1, deadline - Date.now()), waitUntil: "load" });
      if (failed.size === 0 || attempt === 1 || Date.now() >= deadline) break;
      logWarn("validate-html: retrying failed page dependencies", { resources: [...failed] });
      onRetry();
    }
    return [...failed];
  } finally {
    page.off("requestfailed", onFailed);
    page.off("response", onResponse);
  }
}
