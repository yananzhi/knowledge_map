import { beforeEach, describe, expect, it } from "vitest";
import type { Tab } from "../../components/TabBar/TabBar.js";
import {
  buildCurrentContextPayload,
  clearCurrentContext,
  configureCurrentContextStore,
  getCurrentContextSnapshot,
  recordOpenedTab,
  resetCurrentContextStoreForTests,
  selectCurrentContext,
  candidateKey,
  subscribeCurrentContextStore,
} from "./current-context-store.js";

const NOTE_UID = "67ed3562-4cc8-47fe-8c7a-7a6b44c87ced";

function noteTab(id = "note-tab-1", nodeId = "area-notes", title = "面积课笔记"): Tab {
  return {
    id,
    title,
    type: "note",
    noteScope: { userId: "u1", mapId: "m1" },
    noteNodeId: nodeId,
    noteUid: NOTE_UID,
    mapNodeId: nodeId,
  };
}

function pageTab(id: string, nodeId: string, htmlFile: string, title: string, nodeType?: string): Tab {
  return {
    id,
    title,
    type: "page",
    url: `/api/pages/u1/${nodeId}/${htmlFile}`,
    mapNodeId: nodeId,
    ...(nodeType ? { nodeType } : {}),
  };
}

describe("current-context-store", () => {
  beforeEach(() => {
    localStorage.clear();
    resetCurrentContextStoreForTests();
    configureCurrentContextStore("u1", "m1");
  });

  it("records note / learning page / exam into three independent slots", () => {
    recordOpenedTab(noteTab());
    recordOpenedTab(pageTab("page-1", "relativity", "time.html", "时间膨胀", "page:intro"));
    recordOpenedTab(pageTab("page-2", "relativity-quiz", "quiz.html", "相对论基础小测", "page:quiz"));

    const snap = getCurrentContextSnapshot();
    expect(snap.note?.title).toBe("面积课笔记");
    expect(snap.page?.title).toBe("时间膨胀");
    expect(snap.page?.nodeType).toBe("page:intro");
    expect(snap.exam?.title).toBe("相对论基础小测");
    expect(snap.exam?.nodeType).toBe("page:quiz");
    expect(snap.note?.scope).toEqual({ userId: "u1", mapId: "m1" });
    // page slot never receives a quiz node
    expect(snap.recent.page.map((p) => p.nodeId)).toEqual(["relativity"]);
    expect(snap.recent.exam.map((p) => p.nodeId)).toEqual(["relativity-quiz"]);
  });

  it("ignores map / help / wrongbook / preview / dependency-graph tabs and does not overwrite slots", () => {
    recordOpenedTab(pageTab("page-1", "relativity", "time.html", "时间膨胀", "page:intro"));
    recordOpenedTab({ id: "map", title: "知识地图", type: "map" });
    recordOpenedTab({ id: "help-1", title: "帮助", type: "help", url: "/manual/faq.html" });
    recordOpenedTab({ id: "wb-1", title: "错题本", type: "wrongbook", wrongbookNodeId: "n1" });
    recordOpenedTab({ id: "prev-1", title: "历史预览", type: "preview", url: "/api/pages/u1/old/old.html" });
    recordOpenedTab({ id: "dep-1", title: "依赖图", type: "dependency-graph" });

    const snap = getCurrentContextSnapshot();
    expect(snap.page?.title).toBe("时间膨胀");
    expect(snap.note).toBeNull();
    expect(snap.exam).toBeNull();
  });

  it("clear keeps slot empty; sending payload stays null and only a new opened tab refills it", () => {
    recordOpenedTab(noteTab());
    clearCurrentContext("note");
    expect(getCurrentContextSnapshot().note).toBeNull();
    expect(buildCurrentContextPayload(getCurrentContextSnapshot()).note).toBeNull();
    expect(getCurrentContextSnapshot().recent.note).toHaveLength(1);

    // opening a different kind does not refill note
    recordOpenedTab(pageTab("page-1", "relativity", "time.html", "时间膨胀", "page:intro"));
    expect(getCurrentContextSnapshot().note).toBeNull();

    // opening/activating a note tab refills note slot
    recordOpenedTab(noteTab("note-tab-2", "new-notes", "新笔记"));
    expect(getCurrentContextSnapshot().note?.title).toBe("新笔记");
    expect(getCurrentContextSnapshot().note?.tabId).toBe("note-tab-2");
  });

  it("manual selection switches slot without touching other slots; recent list dedupes and newest first", () => {
    recordOpenedTab(noteTab("note-tab-1", "n1", "旧笔记"));
    recordOpenedTab(noteTab("note-tab-2", "n2", "新笔记"));
    recordOpenedTab(pageTab("page-1", "relativity", "time.html", "时间膨胀", "page:intro"));

    let snap = getCurrentContextSnapshot();
    expect(snap.note?.title).toBe("新笔记");
    expect(snap.recent.note.map((n) => n.title)).toEqual(["新笔记", "旧笔记"]);

    const oldKey = candidateKey(snap.recent.note[1]!);
    selectCurrentContext("note", oldKey);
    snap = getCurrentContextSnapshot();
    expect(snap.note?.title).toBe("旧笔记");
    expect(snap.page?.title).toBe("时间膨胀");

    selectCurrentContext("note", null);
    expect(getCurrentContextSnapshot().note).toBeNull();
  });

  it("persists slots and recent lists per user+map and restores them after reconfigure", () => {
    recordOpenedTab(noteTab());
    recordOpenedTab(pageTab("page-1", "relativity", "time.html", "时间膨胀", "page:intro"));
    clearCurrentContext("page");

    // simulate reload / another module instance
    resetCurrentContextStoreForTests();
    configureCurrentContextStore("u1", "m1");
    const restored = getCurrentContextSnapshot();
    expect(restored.note?.title).toBe("面积课笔记");
    expect(restored.page).toBeNull();
    expect(restored.recent.page).toHaveLength(1);

    // different map has its own bucket
    configureCurrentContextStore("u1", "m2");
    expect(getCurrentContextSnapshot().note).toBeNull();
    expect(getCurrentContextSnapshot().page).toBeNull();
  });

  it("builds current_context payload with all three keys (null for empty) and no revision/tabId leaks", () => {
    recordOpenedTab(noteTab());
    recordOpenedTab(pageTab("page-1", "relativity", "time.html", "时间膨胀", "page:intro"));
    recordOpenedTab(pageTab("page-2", "relativity-quiz", "quiz.html", "相对论基础小测", "page:quiz"));
    const payload = buildCurrentContextPayload(getCurrentContextSnapshot());
    expect(payload).toEqual({
      note: { nodeId: "area-notes", noteUid: NOTE_UID, title: "面积课笔记" },
      page: { nodeId: "relativity", htmlFile: "time.html", title: "时间膨胀", nodeType: "page:intro" },
      exam: { nodeId: "relativity-quiz", htmlFile: "quiz.html", title: "相对论基础小测", nodeType: "page:quiz" },
    });
    expect(JSON.stringify(payload)).not.toContain("tabId");
    expect(JSON.stringify(payload)).not.toContain("revision");
  });

  it("notifies subscribers on changes and stops after unsubscribe", () => {
    let count = 0;
    const unsub = subscribeCurrentContextStore(() => { count++; });
    recordOpenedTab(noteTab());
    expect(count).toBe(1);
    unsub();
    recordOpenedTab(pageTab("page-1", "relativity", "time.html", "时间膨胀", "page:intro"));
    expect(count).toBe(1);
  });
});
