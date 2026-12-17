import type { ViewStatePutBody } from "@knowledge-world/shared";

/**
 * pagehide / 切后台补推：fetch keepalive 直发。
 *
 * 刻意放在 services/api/ 之外——api/ 层只能走 Transport 接口（见
 * DeploymentModeContext.test.tsx 的 transport-only 约束），而 Transport
 * 没有 keepalive 语义。退出路径 best-effort：同源携带 cookie，desktop 下由
 * 调用方拼 baseUrl。
 */
export function putViewStateBeacon(
  baseUrl: string,
  userId: string,
  body: ViewStatePutBody,
): void {
  try {
    void fetch(`${baseUrl}/api/view-state/${encodeURIComponent(userId)}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      keepalive: true,
    });
  } catch { /* 退出路径 best-effort，不打扰用户 */ }
}
