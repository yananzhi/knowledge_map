import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  ViewStateSchema,
  SessionViewSchema,
  LastPageSchema,
  ViewStatePutBodySchema,
} from "./view-state.js";

describe("LastPageSchema", () => {
  it("parses a page snapshot", () => {
    const page = LastPageSchema.parse({
      tabId: "page-1727000000000",
      title: "分数加法",
      url: "/api/pages/default/math-fraction/intro.html",
      type: "page",
      nodeId: "math-fraction",
      htmlFile: "intro.html",
    });
    assert.equal(page.type, "page");
    assert.equal(page.nodeId, "math-fraction");
  });

  it("parses a wrongbook snapshot", () => {
    const page = LastPageSchema.parse({
      tabId: "wrongbook-1727000000000",
      title: "错题本",
      type: "wrongbook",
      wrongbookNodeId: "math",
    });
    assert.equal(page.wrongbookNodeId, "math");
  });

  it("rejects help/preview types", () => {
    assert.throws(() =>
      LastPageSchema.parse({ tabId: "x", title: "t", type: "help" })
    );
  });

  it("parses a note snapshot with its frozen scope and identity", () => {
    const note = LastPageSchema.parse({
      tabId: "note:u1:map-1:area-notes:67ed3562-4cc8-47fe-8c7a-7a6b44c87ced",
      title: "面积课笔记",
      type: "note",
      noteScope: { userId: "u1", mapId: "map-1" },
      noteNodeId: "area-notes",
      noteUid: "67ed3562-4cc8-47fe-8c7a-7a6b44c87ced",
    });
    assert.equal(note.type, "note");
    assert.equal(note.noteNodeId, "area-notes");
    assert.equal(note.noteScope?.mapId, "map-1");
  });

  it("rejects a note snapshot without full identity", () => {
    assert.throws(() =>
      LastPageSchema.parse({
        tabId: "note-1",
        title: "笔记",
        type: "note",
        noteScope: { userId: "u1", mapId: "map-1" },
        noteNodeId: "area-notes",
      })
    );
  });
});

describe("ViewStateSchema", () => {
  it("defaults an empty view-state", () => {
    const state = ViewStateSchema.parse({});
    assert.equal(state.version, 1);
    assert.deepEqual(state.collapsedNodeIds, []);
    assert.equal(state.activeSessionId, undefined);
    assert.deepEqual(state.bySession, {});
  });

  it("parses a full snapshot with one session view", () => {
    const state = ViewStateSchema.parse({
      version: 1,
      collapsedNodeIds: ["math"],
      activeSessionId: "s_1",
      globalUpdatedAt: "2026-09-23T10:00:00.000Z",
      bySession: {
        s_1: {
          selectedNodeId: "math-fraction",
          lastPage: null,
          activeTabId: "map",
          updatedAt: "2026-09-23T10:00:00.000Z",
        },
      },
    });
    assert.deepEqual(state.collapsedNodeIds, ["math"]);
    assert.equal(state.bySession["s_1"]?.selectedNodeId, "math-fraction");
  });

  it("strips unknown keys (forward compatibility)", () => {
    const state = ViewStateSchema.parse({ unknownFuture: 1 } as Record<string, unknown>);
    assert.deepEqual(state.bySession, {});
  });
});

describe("SessionViewSchema", () => {
  it("requires server-stamped updatedAt", () => {
    assert.throws(() =>
      SessionViewSchema.parse({
        selectedNodeId: null,
        lastPage: null,
        activeTabId: "map",
      })
    );
  });
});

describe("ViewStatePutBodySchema", () => {
  it("accepts a partial global-only update", () => {
    const body = ViewStatePutBodySchema.parse({ collapsedNodeIds: ["a"] });
    assert.deepEqual(body.collapsedNodeIds, ["a"]);
    assert.equal(body.sessionView, undefined);
  });

  it("accepts clearing the active session pointer", () => {
    const body = ViewStatePutBodySchema.parse({ activeSessionId: null });
    assert.equal(body.activeSessionId, null);
  });

  it("stamps browser fingerprint fields", () => {
    const body = ViewStatePutBodySchema.parse({ clientId: "tab-abc", collapsedNodeIds: [] });
    assert.equal(body.clientId, "tab-abc");
    const view = SessionViewSchema.parse({
      selectedNodeId: null,
      lastPage: null,
      activeTabId: "map",
      updatedAt: "2026-09-23T10:00:00.000Z",
      updatedBy: "tab-abc",
    });
    assert.equal(view.updatedBy, "tab-abc");
    const state = ViewStateSchema.parse({ globalUpdatedBy: "tab-abc" });
    assert.equal(state.globalUpdatedBy, "tab-abc");
  });
});
