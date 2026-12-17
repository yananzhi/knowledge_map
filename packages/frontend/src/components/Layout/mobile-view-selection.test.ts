import { describe, expect, it } from "vitest";
import type { Tab } from "../TabBar/TabBar.js";
import { nextMobileSelectedPageId } from "./mobile-view-selection.js";

const noteTab: Tab = { id: "note-1", title: "面积课笔记", type: "note" };
const pageTab: Tab = { id: "page-1", title: "三角形介绍", type: "page" };

describe("mobile view selection when entering chat", () => {
  it("keeps an open note page mounted while the user is in chat", () => {
    expect(nextMobileSelectedPageId("chat", noteTab.id, [noteTab, pageTab])).toBe(noteTab.id);
  });

  it("does not keep regular pages, missing tabs, or a cleared selection", () => {
    expect(nextMobileSelectedPageId("chat", pageTab.id, [noteTab, pageTab])).toBeNull();
    expect(nextMobileSelectedPageId("chat", "missing", [noteTab, pageTab])).toBeNull();
    expect(nextMobileSelectedPageId("chat", null, [noteTab, pageTab])).toBeNull();
  });

  it("clears the selected page when leaving chat for map or pages", () => {
    expect(nextMobileSelectedPageId("map", noteTab.id, [noteTab])).toBeNull();
    expect(nextMobileSelectedPageId("pages", noteTab.id, [noteTab])).toBeNull();
  });
});
