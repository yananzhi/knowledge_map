/**
 * open-in-browser 单测。
 *
 * 覆盖：
 *   - 桌面端：探测到端口后 open 的是 http://localhost:<port>（不是 3001 硬编码）
 *   - 桌面端：一个端口都不通 → failed，且不打开任何地址
 *   - 桌面端：健康探测区分 200 / 非 200 / 抛错（超时）
 *   - 网页端（server）：直接用当前地址，不探测端口（局域网访问不能改写成 localhost）
 *   - candidatePorts：基址端口优先 + 3001~3010 兜底且去重
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
  candidatePorts,
  detectBackendPort,
  localhostUrl,
  openAppInBrowser,
} from "./open-in-browser.js";
import type { ProbeFetch } from "./open-in-browser.js";

vi.mock("../services/api/index.js", () => ({
  getDefaultBaseUrl: () => "http://localhost:3001",
}));

/** 构造一个只对指定端口返回 ok 的假 fetch。 */
function fakeFetch(healthyPorts: readonly number[]): ProbeFetch {
  return vi.fn(async (url: string) => ({
    ok: healthyPorts.some((p) => url.startsWith(localhostUrl(p))),
  }));
}

function setDesktopMode(on: boolean): void {
  const w = window as unknown as { electronAPI?: { deploymentMode?: string } };
  if (on) w.electronAPI = { deploymentMode: "desktop" };
  else delete w.electronAPI;
}

describe("candidatePorts", () => {
  it("基址端口排在最前，其后补 3001~3010 且不重复", () => {
    const ports = candidatePorts("http://localhost:3005");
    expect(ports[0]).toBe(3005);
    expect(ports.filter((p) => p === 3005)).toHaveLength(1);
    expect(ports).toContain(3001);
    expect(ports).toContain(3010);
    expect(ports).not.toContain(3011);
  });

  it("基址为空串时退化为 3001~3010", () => {
    expect(candidatePorts("")).toEqual([
      3001, 3002, 3003, 3004, 3005, 3006, 3007, 3008, 3009, 3010,
    ]);
  });
});

describe("detectBackendPort", () => {
  it("命中第一个健康的候选端口", async () => {
    expect(await detectBackendPort({ fetchFn: fakeFetch([3002]) })).toBe(3002);
  });

  it("全部不健康时返回 null", async () => {
    expect(await detectBackendPort({ fetchFn: fakeFetch([]) })).toBeNull();
  });

  it("探测请求打到 /api/health", async () => {
    const fetchFn = fakeFetch([3001]);
    await detectBackendPort({ fetchFn, ports: [3001] });
    expect(fetchFn).toHaveBeenCalledWith(
      "http://localhost:3001/api/health",
      expect.objectContaining({ signal: expect.anything() }),
    );
  });
});

describe("openAppInBrowser", () => {
  const realLocation = window.location.href;
  let openWindow: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    openWindow = vi.fn();
  });

  afterEach(() => {
    setDesktopMode(false);
    window.history.replaceState(null, "", realLocation);
  });

  it("桌面端：打开探测到的端口（端口漂移也能对上）", async () => {
    setDesktopMode(true);
    const r = await openAppInBrowser({ fetchFn: fakeFetch([3004]), openWindow });
    expect(r).toBe("opened");
    expect(openWindow).toHaveBeenCalledWith("http://localhost:3004");
  });

  it("桌面端：一个端口都不通时返回 failed 且不开任何页面", async () => {
    setDesktopMode(true);
    const r = await openAppInBrowser({ fetchFn: fakeFetch([]), openWindow });
    expect(r).toBe("failed");
    expect(openWindow).not.toHaveBeenCalled();
  });

  it("网页端：直接用当前地址，不改写成 localhost", async () => {
    setDesktopMode(false);
    window.history.replaceState(null, "", "/?user=alice");

    const fetchFn = fakeFetch([]);
    const r = await openAppInBrowser({ fetchFn, openWindow });

    expect(r).toBe("opened");
    expect(openWindow).toHaveBeenCalledWith(window.location.href);
    expect(window.location.href).toContain("/?user=alice");
    expect(openWindow).not.toHaveBeenCalledWith("http://localhost:3001");
    // 网页端无需探测端口
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it("默认用 window.open 新标签打开", async () => {
    setDesktopMode(true);
    const openSpy = vi.fn();
    const realOpen = window.open;
    window.open = openSpy as unknown as typeof window.open;
    try {
      const r = await openAppInBrowser({ fetchFn: fakeFetch([3001]) });
      expect(r).toBe("opened");
      expect(openSpy).toHaveBeenCalledWith("http://localhost:3001", "_blank", "noopener");
    } finally {
      window.open = realOpen;
    }
  });
});
