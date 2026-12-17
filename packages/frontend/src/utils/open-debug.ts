import { apiGetDebugToken, getDefaultBaseUrl } from "../services/api/index.js";

/**
 * 打开 Debug 仪表盘（/debug 整页路由）。
 *
 * 复用 SettingsPanel 三击“关于”的 token 流程：经 cookie 门禁的 /api/debug-token
 * 取 DEBUG_TOKEN，新标签打开 /debug?token=...。门禁本身不绕过——未配置时返回
 * "disabled"，调用方自行提示（如 sidebar 按钮 alert、设置页 hint）。
 *
 * 先同步开空窗口占住用户手势（异步取 token 后再开会被弹窗拦截器判为非手势）。
 * 该预开窗口**不能**带 noopener：按 HTML 规范，features 含 noopener 时 window.open
 * 恒返回 null（标签页照样开出来），于是我们既拿不到句柄、也关不掉它，只能走下面的
 * 兜底分支再开一个标签——用户会同时看到 about:blank 空白页和 /debug 页两个标签。
 * 防反向 tabnabbing 改在拿到句柄后立刻切断 opener（about:blank 同源，此刻可写）。
 */
export async function openDebugDashboard(): Promise<"opened" | "disabled" | "failed"> {
  // 同步开空窗口占住用户手势（异步取 token 后再开会被弹窗拦截器判为非手势）。
  const w = window.open("about:blank", "_blank");
  if (w) w.opener = null;
  try {
    const { token } = await apiGetDebugToken();
    if (!token) {
      if (w) w.close();
      return "disabled";
    }
    const url = getDefaultBaseUrl() + "/debug?token=" + encodeURIComponent(token);
    if (!w) {
      // 返回 null = 预开窗口被拒（弹窗拦截；桌面端 Electron 的
      // setWindowOpenHandler(action:"deny") 亦走此路，URL 交给系统浏览器打开）。
      // 此时无任何句柄可验证/可关闭，用完整 URL 补开一次并乐观报 opened
      // （被真拦截时用户会看到浏览器的拦截提示，可手动放行）。
      window.open(url, "_blank", "noopener");
      return "opened";
    }
    w.location.href = url;
    // 老实浏览器：给导航一点时间，仍停在 about:blank = 真被拦截，关掉报 failed。
    // 跨域读 href 会抛（= 已离开空白页 = 导航成功），直接当 opened。
    await new Promise((r) => setTimeout(r, 800));
    try {
      if (w.closed || w.location.href === "about:blank") {
        w.close();
        return "failed";
      }
    } catch {
      // 读不到 = 已导航走，成功
    }
    return "opened";
  } catch {
    if (w) w.close();
    return "failed";
  }
}
