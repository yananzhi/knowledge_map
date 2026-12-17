import { describe, it, expect, beforeEach } from "vitest";
import type { LastPage } from "@knowledge-world/shared";
import type { Tab } from "../components/TabBar/TabBar.js";
import {
  getViewClientId,
  isScopeNewer,
  pickLastPage,
  readLocalRev,
  writeLocalRev,
  viewStateRevKey,
} from "./view-state-sync.js";

function pageTab(id: string, nodeId: string, file: string): Tab {
  return {
    id,
    title: `title-${id}`,
    url: `/api/pages/u1/${nodeId}/${file}`,
  };
}

describe("isScopeNewer", () => {
  it("server 缺失 → false", () => {
    expect(isScopeNewer(undefined, "2026-09-23T10:00:00.000Z")).toBe(false);
  });

  it("local 缺失 → true（首次同步采纳远端）", () => {
    expect(isScopeNewer("2026-09-23T10:00:00.000Z", undefined)).toBe(true);
  });

  it("按 ISO 时间先后判定", () => {
    expect(isScopeNewer("2026-09-23T10:00:01.000Z", "2026-09-23T10:00:00.000Z")).toBe(true);
    expect(isScopeNewer("2026-09-23T10:00:00.000Z", "2026-09-23T10:00:00.000Z")).toBe(false);
    expect(isScopeNewer("2026-09-22T10:00:00.000Z", "2026-09-23T10:00:00.000Z")).toBe(false);
  });
});

describe("pickLastPage", () => {
  const mapTab: Tab = { id: "map", title: "map" };

  it("active 为 page → 快照当前页（含 nodeId/htmlFile 解析）", () => {
    const tabs = [mapTab, pageTab("page-1", "math-fraction", "intro.html")];
    const got = pickLastPage(tabs, "page-1", null);
    expect(got).toMatchObject({
      tabId: "page-1",
      type: "page",
      nodeId: "math-fraction",
      htmlFile: "intro.html",
    });
  });

  it("active 为 map → 保留上一次", () => {
    const prev: LastPage = { tabId: "page-9", title: "t", type: "page" };
    const tabs = [mapTab, pageTab("page-1", "n", "f.html")];
    expect(pickLastPage(tabs, "map", prev)).toBe(prev);
  });

  it("active 为 wrongbook → 快照错题本", () => {
    const tabs: Tab[] = [mapTab, { id: "w-1", title: "错题", type: "wrongbook", wrongbookNodeId: "math" }];
    expect(pickLastPage(tabs, "w-1", null)).toMatchObject({
      type: "wrongbook",
      wrongbookNodeId: "math",
    });
  });

  it("active 为 note → 快照笔记身份，不携带本机只读选择", () => {
    const tabs: Tab[] = [
      mapTab,
      {
        id: "note-1",
        title: "面积课笔记",
        type: "note",
        noteScope: { userId: "u1", mapId: "map-1" },
        noteNodeId: "area-notes",
        noteUid: "67ed3562-4cc8-47fe-8c7a-7a6b44c87ced",
        noteReadOnly: true,
      },
    ];
    const got = pickLastPage(tabs, "note-1", null);
    expect(got).toEqual({
      tabId: "note-1",
      title: "面积课笔记",
      type: "note",
      noteScope: { userId: "u1", mapId: "map-1" },
      noteNodeId: "area-notes",
      noteUid: "67ed3562-4cc8-47fe-8c7a-7a6b44c87ced",
    });
    expect(got).not.toHaveProperty("noteReadOnly");
  });

  it("active 为 help/preview → 保留上一次", () => {
    const prev: LastPage = { tabId: "page-9", title: "t", type: "page" };
    const tabs: Tab[] = [mapTab, { id: "h-1", title: "help", url: "/manual/zh-CN/index.html", type: "help" }];
    expect(pickLastPage(tabs, "h-1", prev)).toBe(prev);
  });

  it("page url 解析失败 → 保留上一次", () => {
    const prev: LastPage = { tabId: "page-9", title: "t", type: "page" };
    const tabs: Tab[] = [mapTab, { id: "p-x", title: "x", url: "https://example.com/y" }];
    expect(pickLastPage(tabs, "p-x", prev)).toBe(prev);
  });
});

describe("local rev 存取", () => {
  beforeEach(() => {
    localStorage.removeItem(viewStateRevKey("u1"));
  });

  it("缺失 → 默认空", () => {
    expect(readLocalRev("u1")).toEqual({ bySession: {} });
  });

  it("写读往返", () => {
    writeLocalRev("u1", { global: "2026-09-23T10:00:00.000Z", bySession: { s_1: "2026-09-23T09:00:00.000Z" } });
    expect(readLocalRev("u1")).toEqual({
      global: "2026-09-23T10:00:00.000Z",
      bySession: { s_1: "2026-09-23T09:00:00.000Z" },
    });
  });

  it("损坏 → 默认空", () => {
    localStorage.setItem(viewStateRevKey("u1"), "{broken");
    expect(readLocalRev("u1")).toEqual({ bySession: {} });
  });
});

describe("getViewClientId", () => {
  const KEY = "knowledge-world:view-client-id";

  it("同 tab 内稳定，删后重生", () => {
    sessionStorage.removeItem(KEY);
    const first = getViewClientId();
    expect(first.startsWith("tab-")).toBe(true);
    expect(getViewClientId()).toBe(first);
    sessionStorage.removeItem(KEY);
    expect(getViewClientId().startsWith("tab-")).toBe(true);
  });
});
