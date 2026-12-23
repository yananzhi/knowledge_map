/**
 * usePersistedState.test.ts — null 值绝不能以字符串 "null" 落盘。
 *
 * 根因记录：挂载 effect 会把初始值写回 localStorage；当值是 null 时，
 * `JSON.stringify(null)` 得到 truthy 字符串 "null"。读方若用 `if (stored)`
 * 判断（如 initialZoom），会把它当成“有持久化值”→ `JSON.parse("null")` 得 null →
 * 后续 `.x` 访问抛错被吞 → 默认分支永远走不到（新浏览器拿不到默认视图）。
 * 修法：null/undefined 一律 removeItem（读方“key 不存在”即回 default，语义等价）。
 */
import { describe, it, expect, beforeEach } from "vitest";
import { renderHook, act } from "@testing-library/react";
import { usePersistedState } from "./usePersistedState.js";

describe("usePersistedState null handling", () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it("挂载（null 默认）不得写入字符串 \"null\"", () => {
    renderHook(() => usePersistedState<string | null>("k", null));
    expect(localStorage.getItem("k")).toBeNull();
  });

  it("节流模式挂载（null 默认）也不得写入 \"null\"", () => {
    renderHook(() => usePersistedState<string | null>("k", null, { throttleMs: 300 }));
    expect(localStorage.getItem("k")).toBeNull();
  });

  it("显式置 null → 删 key；重挂载读回 default", () => {
    const { result } = renderHook(() => usePersistedState<string | null>("k", "dflt"));
    act(() => {
      result.current[1]("x");
    });
    expect(localStorage.getItem("k")).toBe(JSON.stringify("x"));
    act(() => {
      result.current[1](null);
    });
    expect(localStorage.getItem("k")).toBeNull();

    const { result: remount } = renderHook(() => usePersistedState<string | null>("k", "dflt"));
    expect(remount.current[0]).toBe("dflt");
  });

  it("正常值读写不受影响", () => {
    const { result } = renderHook(() => usePersistedState<string[]>("arr", []));
    act(() => {
      result.current[1](["math"]);
    });
    expect(localStorage.getItem("arr")).toBe(JSON.stringify(["math"]));
  });

  it("key 随当前地图切换时读取新键，不把旧图值写进新图键", () => {
    localStorage.setItem("map-a:tabs", JSON.stringify(["a-tab"]));
    localStorage.setItem("map-b:tabs", JSON.stringify(["b-tab"]));
    const { result, rerender } = renderHook(
      ({ key }) => usePersistedState<string[]>(key, []),
      { initialProps: { key: "map-a:tabs" } },
    );
    expect(result.current[0]).toEqual(["a-tab"]);

    rerender({ key: "map-b:tabs" });
    expect(result.current[0]).toEqual(["b-tab"]);
    expect(JSON.parse(localStorage.getItem("map-b:tabs")!)).toEqual(["b-tab"]);
    expect(JSON.parse(localStorage.getItem("map-a:tabs")!)).toEqual(["a-tab"]);

    // 新键无存储：回落默认值，绝不能把上一张图的值写进新键。
    rerender({ key: "map-c:tabs" });
    expect(result.current[0]).toEqual([]);
    const storedC = localStorage.getItem("map-c:tabs");
    expect(storedC === null || storedC === "[]").toBe(true);
  });
});
