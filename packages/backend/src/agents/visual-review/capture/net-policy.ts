/**
 * net-policy.ts — 页面渲染时的出站网络白名单（D-1 决策的落地）。
 *
 * 背景：页面 body 由 LLM 生成，**也可以从分享 ZIP 导入**。HTML 里可以出现任意
 * `<img src="https://…">` / `<script src>` / CSS `@import`。于是"渲染"这个动作会：
 *  1. **隐私外泄**——把"这个页面被渲染了"当 beacon 打到第三方
 *  2. **内网探测（SSRF）**——`<img src="http://192.168.x.x/…">`
 *  3. **离线失败**——外部资源加载不到 → 截图缺样式 → 视觉审核假阳性
 *
 * 取舍（张力点）：全断网最安全，但 `html-templates.ts:52-57` 的 KaTeX/MathJax 走
 * `cdn.jsdelivr.net`，断了公式就渲染不出来 → 更严重的假阳性。
 * **所以决策是白名单**：只放行已知的 CDN 域，其余一律 abort。
 *
 * ⚠️ 安全要点：判定必须**解析 URL 取 hostname** 再比对。用 `includes("cdn.jsdelivr.net")`
 * 之类的字符串匹配，会让 `https://evil.example/?x=cdn.jsdelivr.net` 误放行。
 */

import type { Page, Route } from "playwright";

/** 允许出站的远端主机（精确匹配 hostname，不匹配子串）。 */
export const ALLOWED_REMOTE_HOSTS: readonly string[] = ["cdn.jsdelivr.net"];

/** 视为"本地/内联"、无需出站的协议。 */
const LOCAL_PROTOCOLS: readonly string[] = ["file:", "data:", "blob:", "about:"];

/**
 * 单个请求 URL 是否放行。
 *
 * 判定顺序：本地协议 → 放行；远端协议 → 仅白名单 hostname 放行；其余（含解析失败）→ 拒绝。
 * **解析失败一律拒绝**（fail-closed）：宁可多拦一个畸形 URL，也不放行一个看不懂的目标。
 */
export function isAllowedRequestUrl(rawUrl: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return false;
  }
  if (LOCAL_PROTOCOLS.includes(parsed.protocol)) return true;
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
  return ALLOWED_REMOTE_HOSTS.includes(parsed.hostname.toLowerCase());
}

/** 一次渲染中被拦下的请求（供 trace / debug 用，说明"页面想访问什么"）。 */
export interface BlockedRequest {
  readonly url: string;
  readonly resourceType: string;
}

/**
 * 给 page 挂上网络策略。返回一个可读的被拦列表（引用同一个可变数组，
 * 调用方在渲染结束后读取即可）。
 *
 * 必须在 `goto` **之前**调用，否则首个文档请求不受管。
 */
export async function applyNetPolicy(page: Page): Promise<BlockedRequest[]> {
  const blocked: BlockedRequest[] = [];
  await page.route("**/*", (route: Route) => {
    const request = route.request();
    const url = request.url();
    if (isAllowedRequestUrl(url)) return route.continue();
    blocked.push({ url, resourceType: request.resourceType() });
    return route.abort();
  });
  return blocked;
}

/**
 * 给 page 挂上离线桩：所有 http(s) 请求瞬间 fulfill 空响应（按资源类型给
 * content-type），本地协议（file/data/blob）正常放行。返回被桩掉的 URL 列表。
 *
 * **仅测试用**（`stubRemoteRequests` 开关透传）：真种子页拉 cdn.jsdelivr.net 的
 * KaTeX，`waitUntil: load` 要等 CDN 到达——CI/高负载下 CDN 一慢就 15s 导航超时
 * → S7 随机红。桩让加载 hermetic：公式不渲染（空库），但 S7 断言的是管线贯通/
 * 编码/落盘，不依赖公式像素。生产永远走 `applyNetPolicy`，此函数不得在生产启用。
 *
 * 必须在 `goto` **之前**调用，否则首个文档请求不受管。
 */
export async function applyRemoteStub(page: Page): Promise<string[]> {
  const stubbed: string[] = [];
  await page.route("**/*", (route: Route) => {
    const request = route.request();
    const url = request.url();
    if (!url.startsWith("http://") && !url.startsWith("https://")) {
      return route.continue();
    }
    stubbed.push(url);
    const resourceType = request.resourceType();
    const contentType =
      resourceType === "stylesheet" ? "text/css"
      : resourceType === "script" ? "text/javascript"
      : resourceType === "image" ? "image/png"
      : "text/plain";
    return route.fulfill({ status: 200, body: "", contentType });
  });
  return stubbed;
}
