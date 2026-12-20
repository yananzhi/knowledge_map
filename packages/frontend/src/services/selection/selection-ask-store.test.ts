import { describe, it, expect, beforeEach } from "vitest";
import {
  closeSelectionAsk,
  getSelectionAskSnapshot,
  openSelectionAsk,
  resetSelectionAskStore,
  setSelectionAskMode,
  subscribeSelectionAsk,
} from "./selection-ask-store.js";

const context = {
  text: "选中",
  truncated: false,
  source: { type: "page" as const, nodeId: "n1", pageTitle: "页面" },
  location: { headingPath: [] },
};

describe("selection-ask-store", () => {
  beforeEach(() => resetSelectionAskStore());

  it("opens, switches mode, notifies subscribers and closes", () => {
    let calls = 0;
    const unsubscribe = subscribeSelectionAsk(() => { calls += 1; });
    openSelectionAsk({ context, anchor: { x: 10, y: 20 }, mode: "pill" });
    expect(getSelectionAskSnapshot()?.mode).toBe("pill");
    setSelectionAskMode("menu");
    expect(getSelectionAskSnapshot()?.mode).toBe("menu");
    expect(getSelectionAskSnapshot()?.context).toBe(context);
    closeSelectionAsk();
    expect(getSelectionAskSnapshot()).toBeNull();
    expect(calls).toBe(3);
    unsubscribe();
    openSelectionAsk({ context, anchor: { x: 0, y: 0 }, mode: "menu" });
    expect(calls).toBe(3);
  });

  it("no-ops when closing an empty store", () => {
    expect(() => closeSelectionAsk()).not.toThrow();
  });
});
