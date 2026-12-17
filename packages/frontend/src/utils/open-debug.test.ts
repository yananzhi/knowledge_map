import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { openDebugDashboard } from "./open-debug.js";
import * as api from "../services/api/index.js";

vi.mock("../services/api/index.js", () => ({
  apiGetDebugToken: vi.fn(),
  getDefaultBaseUrl: () => "http://localhost:3001",
}));

describe("openDebugDashboard", () => {
  const openSpy = vi.fn();
  const realOpen = window.open;
  let fakeWin: {
    close: ReturnType<typeof vi.fn>;
    closed: boolean;
    location: { href: string };
    opener: unknown;
  };

  /**
   * 忠实模拟真实浏览器的 window.open 语义：features 里带 noopener 时标签页照开，
   * 但返回值恒为 null（HTML 规范）。此前的 mock 无条件返回句柄，正是这份不忠实
   * 让「预开窗口带 noopener → 拿不到句柄 → 兜底分支再开一个标签」的 bug 逃过测试。
   */
  function makeWin(closed = false) {
    fakeWin = { close: vi.fn(), closed, location: { href: "" }, opener: {} };
    openSpy.mockReset().mockImplementation(
      (_url?: string, _target?: string, features?: string) => {
        if (typeof features === "string" && features.includes("noopener")) return null;
        return fakeWin as unknown as Window;
      },
    );
  }

  beforeEach(() => {
    vi.mocked(api.apiGetDebugToken).mockReset();
    makeWin(false);
    window.open = openSpy as unknown as typeof window.open;
  });

  afterEach(() => {
    window.open = realOpen;
  });

  it("有 token 时新标签打开 /debug 并返回 opened", async () => {
    vi.mocked(api.apiGetDebugToken).mockResolvedValue({ token: "tok a/b" });
    const r = await openDebugDashboard();
    expect(r).toBe("opened");
    // 同步先开空窗口占手势（不带 noopener，否则拿不到句柄没法导航/关窗），再导航
    expect(openSpy).toHaveBeenCalledWith("about:blank", "_blank");
    expect(fakeWin.location.href).toBe(
      "http://localhost:3001/debug?token=" + encodeURIComponent("tok a/b"),
    );
    expect(fakeWin.close).not.toHaveBeenCalled();
  });

  it("只开一个标签：预开窗口拿不到句柄时不得补开第二个（否则残留关不掉的空白页）", async () => {
    vi.mocked(api.apiGetDebugToken).mockResolvedValue({ token: "t" });
    const r = await openDebugDashboard();
    expect(r).toBe("opened");
    // 预开窗口一旦带 noopener → 返回 null → 兜底分支用完整 URL 再开一次，
    // 用户就同时看到 about:blank 空白页和 /debug 两个标签。
    expect(openSpy).toHaveBeenCalledTimes(1);
    expect(openSpy).toHaveBeenCalledWith("about:blank", "_blank");
    expect(fakeWin.close).not.toHaveBeenCalled();
  });

  it("预开窗口切断 opener（代替 noopener 的防反向 tabnabbing 手段）", async () => {
    vi.mocked(api.apiGetDebugToken).mockResolvedValue({ token: "t" });
    await openDebugDashboard();
    expect(fakeWin.opener).toBeNull();
  });

  it("无 token 时关空窗口并返回 disabled", async () => {
    vi.mocked(api.apiGetDebugToken).mockResolvedValue({ token: null });
    const r = await openDebugDashboard();
    expect(r).toBe("disabled");
    expect(openSpy).toHaveBeenCalledTimes(1);
    expect(fakeWin.close).toHaveBeenCalledTimes(1);
    expect(fakeWin.location.href).toBe("");
  });

  it("取 token 抛错时关空窗口并返回 failed", async () => {
    vi.mocked(api.apiGetDebugToken).mockRejectedValue(new Error("down"));
    const r = await openDebugDashboard();
    expect(r).toBe("failed");
    expect(fakeWin.close).toHaveBeenCalledTimes(1);
  });

  it("预开窗口被拒（返回 null，如 Electron 外部打开 / 弹窗拦截）时用完整 URL 补开一次", async () => {
    vi.mocked(api.apiGetDebugToken).mockResolvedValue({ token: "t" });
    openSpy.mockReturnValue(null);
    const r = await openDebugDashboard();
    expect(r).toBe("opened");
    // 第二次用完整 URL 补开。桌面端 Electron 走 setWindowOpenHandler(action:"deny")
    // 交给系统浏览器打开，正是靠这条分支，不能删。
    expect(openSpy).toHaveBeenLastCalledWith(
      "http://localhost:3001/debug?token=t", "_blank", "noopener",
    );
    expect(vi.mocked(api.apiGetDebugToken)).toHaveBeenCalled();
  });

  it("窗口导航后仍停留空白（真拦截）时关窗并返回 failed", async () => {
    vi.mocked(api.apiGetDebugToken).mockResolvedValue({ token: "t" });
    makeWin(true); // closed=true 模拟真拦截
    const r = await openDebugDashboard();
    expect(r).toBe("failed");
    expect(fakeWin.close).toHaveBeenCalled();
  });
});
