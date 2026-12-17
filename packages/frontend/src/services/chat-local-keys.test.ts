import { describe, it, expect, beforeEach } from "vitest";
import {
  lastSessionKey,
  resolveLastSessionId,
  writeLastSessionId,
  clearLastSessionId,
} from "./chat-local-keys.js";

const HOST = window.location.hostname;
const LEGACY = `study_ai_last_session_${HOST}`;
const MAP_A = `study_ai_last_session_${HOST}_map-a`;

describe("chat-local-keys: last-session 指针按图分桶", () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it("无地图（V0/测试）沿用全局 legacy key（零回归）", () => {
    expect(lastSessionKey(null)).toBe(LEGACY);
    localStorage.setItem(LEGACY, "s-1");
    expect(resolveLastSessionId(null)).toBe("s-1");
  });

  it("有地图时读写分桶 key，互不干扰", () => {
    writeLastSessionId("map-a", "s-a");
    writeLastSessionId("map-b", "s-b");
    expect(localStorage.getItem(MAP_A)).toBe("s-a");
    expect(resolveLastSessionId("map-a")).toBe("s-a");
    expect(resolveLastSessionId("map-b")).toBe("s-b");
    clearLastSessionId("map-a");
    expect(resolveLastSessionId("map-a")).toBe(null);
    expect(resolveLastSessionId("map-b")).toBe("s-b");
  });

  it("升级认领：分桶空时一次性领养 legacy 值（只领一次，防删除后复活）", () => {
    localStorage.setItem(LEGACY, "s-legacy");
    // 首次：领养并透写到分桶。
    expect(resolveLastSessionId("map-a")).toBe("s-legacy");
    expect(localStorage.getItem(MAP_A)).toBe("s-legacy");
    // 会话被删 → 分桶清空；再次 resolve 不得复活 legacy。
    clearLastSessionId("map-a");
    expect(resolveLastSessionId("map-a")).toBe(null);
    // legacy 本体不动，其它图仍可领养。
    expect(localStorage.getItem(LEGACY)).toBe("s-legacy");
  });

  it("分桶有值时不看 legacy", () => {
    localStorage.setItem(LEGACY, "s-legacy");
    writeLastSessionId("map-a", "s-a");
    expect(resolveLastSessionId("map-a")).toBe("s-a");
  });
});
