import { afterEach, describe, expect, it } from "vitest";
import type { NoteScope } from "@knowledge-world/shared";
import {
  getActiveNoteChatProvider,
  registerActiveNoteChatProvider,
  resetActiveNoteChatProviders,
  resolveActiveNoteChatTarget,
  subscribeNoteChatProviders,
  type ActiveNoteChatProvider,
  type ActiveNoteChatTarget,
} from "./note-chat-context.js";

const scope: NoteScope = { userId: "user-1", mapId: "map-1" };
const requestId = "00000000-0000-4000-8000-000000000002";

function target(overrides: Partial<ActiveNoteChatTarget> = {}): ActiveNoteChatTarget {
  return {
    kind: "existing",
    nodeId: "area-notes",
    noteUid: "67ed3562-4cc8-47fe-8c7a-7a6b44c87ced",
    revision: "R0",
    source: "page",
    intent: "append",
    readOnly: false,
    ...overrides,
  };
}

function provider(overrides: Partial<ActiveNoteChatProvider> = {}): ActiveNoteChatProvider {
  return {
    tabId: "note-tab-1",
    scope,
    flush: async () => true,
    getTarget: () => target(),
    ...overrides,
  };
}

afterEach(() => {
  resetActiveNoteChatProviders();
});

describe("note chat target provider", () => {
  it("returns none when the active tab has no note provider", async () => {
    expect(await resolveActiveNoteChatTarget("note-tab-1", requestId)).toEqual({ status: "none" });
    expect(getActiveNoteChatProvider()).toBeNull();
  });

  it("only supports the registered tab and clears on unregister", () => {
    const unregister = registerActiveNoteChatProvider(provider());
    expect(getActiveNoteChatProvider("note-tab-1")?.tabId).toBe("note-tab-1");
    expect(getActiveNoteChatProvider("other-tab")).toBeNull();
    expect(getActiveNoteChatProvider()?.tabId).toBe("note-tab-1");

    unregister();
    expect(getActiveNoteChatProvider("note-tab-1")).toBeNull();
    expect(getActiveNoteChatProvider()).toBeNull();
  });

  it("notifies subscribers when a provider registers and unregisters", () => {
    let changes = 0;
    const unsubscribe = subscribeNoteChatProviders(() => {
      changes += 1;
    });
    const unregister = registerActiveNoteChatProvider(provider());
    expect(changes).toBe(1);
    unregister();
    expect(changes).toBe(2);
    unregister();
    expect(changes).toBe(2);
    unsubscribe();
  });

  it("flushes the manual draft before reading the latest saved revision", async () => {
    const calls: string[] = [];
    let revision = "R0";
    registerActiveNoteChatProvider(provider({
      flush: async () => {
        calls.push("flush");
        revision = "R1";
        return true;
      },
      getTarget: () => {
        calls.push("getTarget");
        return target({ revision });
      },
    }));

    const result = await resolveActiveNoteChatTarget("note-tab-1", requestId);
    expect(calls).toEqual(["flush", "getTarget"]);
    expect(result).toEqual({
      status: "ready",
      target: expect.objectContaining({ revision: "R1", requestId, source: "page", intent: "append" }),
    });
  });

  it("does not send when the manual draft cannot be saved", async () => {
    let read = false;
    registerActiveNoteChatProvider(provider({
      flush: async () => false,
      getTarget: () => {
        read = true;
        return target();
      },
    }));

    expect(await resolveActiveNoteChatTarget("note-tab-1", requestId)).toEqual({ status: "not-ready" });
    expect(read).toBe(false);
  });

  it("does not send when the note target is not loaded yet", async () => {
    registerActiveNoteChatProvider(provider({ getTarget: () => null }));
    expect(await resolveActiveNoteChatTarget("note-tab-1", requestId)).toEqual({ status: "not-ready" });
  });

  it("reports an explicit target error after flushing instead of guessing a target", async () => {
    let read = false;
    let errors = 0;
    registerActiveNoteChatProvider(provider({
      getTargetError: () => {
        errors += 1;
        return "选区无法映射";
      },
      getTarget: () => {
        read = true;
        return target();
      },
    }));

    expect(await resolveActiveNoteChatTarget("note-tab-1", requestId)).toEqual({
      status: "blocked",
      reason: "选区无法映射",
    });
    expect(errors).toBe(1);
    expect(read).toBe(false);
  });

  it("passes a mapped selection and its replace intent through the request id", async () => {
    registerActiveNoteChatProvider(provider({
      getTarget: () => target({
        source: "selection",
        intent: "replace-selection",
        selection: { from: 11, to: 14 },
      }),
    }));
    const result = await resolveActiveNoteChatTarget("note-tab-1", requestId);
    expect(result).toEqual({
      status: "ready",
      target: expect.objectContaining({
        source: "selection",
        intent: "replace-selection",
        selection: { from: 11, to: 14 },
        requestId,
      }),
    });
  });

  it("generates a request id for each send when the caller omits one", async () => {
    registerActiveNoteChatProvider(provider());
    const first = await resolveActiveNoteChatTarget("note-tab-1");
    const second = await resolveActiveNoteChatTarget("note-tab-1");
    expect(first.status).toBe("ready");
    expect(second.status).toBe("ready");
    if (first.status !== "ready" || second.status !== "ready") return;
    expect(first.target.requestId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);
    expect(second.target.requestId).not.toBe(first.target.requestId);
  });
});
