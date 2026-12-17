import { describe, expect, it } from "vitest";
import type { Tab } from "../TabBar/TabBar.js";
import { markNoteTabsForReload } from "./reload-note-tabs.js";

describe("markNoteTabsForReload", () => {
  it("bumps only note tabs and requires draft confirmation", () => {
    const tabs: Tab[] = [
      { id: "map", title: "Map" },
      {
        id: "note:1",
        title: "Note",
        type: "note",
        noteScope: { userId: "u1", mapId: "m1" },
        noteNodeId: "n1",
        noteUid: "uid-1",
        noteReloadKey: 1,
      },
      { id: "page", title: "Page", type: "page", url: "/x" },
    ];
    const next = markNoteTabsForReload(tabs);
    expect(next[0]).toBe(tabs[0]);
    expect(next[1]).toMatchObject({ noteReloadKey: 2, noteDraftRequireConfirm: true });
    expect(next[2]).toBe(tabs[2]);
    expect(next[1]).not.toBe(tabs[1]);
  });
});
