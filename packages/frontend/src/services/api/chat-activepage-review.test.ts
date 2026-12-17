import { describe, it, expect, vi } from "vitest";
import type { NoteChatTarget } from "@knowledge-world/shared";
import { apiSendMessage } from "./chat.js";
import type { Transport } from "../transport.js";

// Helper to create mock transport
function mockTransport(): Transport & { last: Record<string, unknown> | null } {
  const t: any = {
    last: null as Record<string, unknown> | null,
    async request() { return {}; },
    async stream(_channel: string, params: Record<string, unknown>) {
      t.last = params;
    },
  };
  return t;
}

describe("REVIEW frontend apiSendMessage: boundary / exception / type / state / concurrency / inconsistency", () => {
  // boundary
  it("boundary: activePage null => no active_page param", async () => {
    const tr = mockTransport();
    await apiSendMessage("u1", "hi", { onChunk: () => {}, onDone: () => {}, onError: () => {} }, null, null, null, tr);
    expect((tr.last as Record<string, unknown>).active_page).toBeUndefined();
    expect((tr.last as Record<string, unknown>).noteTarget).toBeUndefined();
  });

  it("boundary: noteTarget is passed at the 10th arg without changing the legacy arg order", async () => {
    const tr = mockTransport();
    const noteTarget: NoteChatTarget = {
      kind: "existing",
      nodeId: "area-notes",
      noteUid: "67ed3562-4cc8-47fe-8c7a-7a6b44c87ced",
      revision: "R0",
      source: "page",
      intent: "append",
      readOnly: false,
      requestId: "00000000-0000-4000-8000-000000000003",
    };
    await apiSendMessage(
      "u1", "hi", { onChunk: () => {}, onDone: () => {}, onError: () => {} },
      null, null, null, tr, undefined, undefined, noteTarget,
    );
    expect((tr.last as Record<string, unknown>).noteTarget).toEqual(noteTarget);
    expect((tr.last as Record<string, unknown>).active_page).toBeUndefined();
  });

  it("boundary: activePage with tabId and title sends active_page", async () => {
    const tr = mockTransport();
    await apiSendMessage("u1", "hi", { onChunk: () => {}, onDone: () => {}, onError: () => {} }, null, null, { tabId: "t1", title: "hello", type: "page", url: "https://x" }, tr);
    expect((tr.last as Record<string, unknown>).active_page).toEqual({ tabId: "t1", title: "hello", type: "page", url: "https://x" });
  });

  // exception / duck-typing
  it("exception: old signature 6th arg Transport (has request fn) -> active_page null, uses that transport", async () => {
    const tr = mockTransport();
    const callbacks = { onChunk: () => {}, onDone: () => {}, onError: () => {} };
    await apiSendMessage("u1", "hi", callbacks, null, null, tr as unknown as never);
    expect((tr.last as Record<string, unknown>).message).toBe("hi");
    expect((tr.last as Record<string, unknown>).active_page).toBeUndefined();
  });

  it("exception: payload with request string (not function) must NOT be misclassified as Transport", async () => {
    const tr = mockTransport();
    const fakePage = { tabId: "t1", title: "t", request: "something" } as unknown as never;
    await apiSendMessage("u1", "hi", { onChunk: () => {}, onDone: () => {}, onError: () => {} }, null, null, fakePage, tr);
    // Should be treated as activePage, not transport, so tr.last should contain active_page with that object
    expect((tr.last as Record<string, unknown>).active_page).toEqual(fakePage);
  });

  it("exception: transport as 7th arg with activePage 6th", async () => {
    const tr = mockTransport();
    await apiSendMessage("u1", "hi", { onChunk: () => {}, onDone: () => {}, onError: () => {} }, null, null, { tabId: "t1", title: "t" }, tr);
    expect((tr.last as Record<string, unknown>).active_page).toBeDefined();
  });

  it("exception: AbortSignal as 7th arg with default transport fallback (not mock) — just ensure no throw on signal dispatch", async () => {
    const tr = mockTransport();
    const ac = new AbortController();
    // Pass AbortSignal as 7th with custom transport as 8th? Actually 7th is transportOrSignal, 8th is signalMaybe.
    // When 6th is activePage, 7th AbortSignal should fallback to defaultTransport — we test via mocking defaultTransport is not feasible, so test the overload with explicit transport + signal (8th)
    await apiSendMessage("u1", "hi", { onChunk: () => {}, onDone: () => {}, onError: () => {} }, null, null, { tabId: "t1", title: "t" }, tr, ac.signal);
    expect((tr.last as Record<string, unknown>).active_page).toBeDefined();
  });

  it("type safety: isTransportArg must check function type, not just key existence", async () => {
    const tr = mockTransport();
    // object with stream:string should not be transport
    const fake = { tabId: "t1", title: "t", stream: "not fn" } as unknown as never;
    await apiSendMessage("u1", "hi", { onChunk: () => {}, onDone: () => {}, onError: () => {} }, null, null, fake, tr);
    expect((tr.last as Record<string, unknown>).active_page).toEqual(fake);
  });

  // state / inconsistency: url with query should be preserved as-is (backend parses)
  it("inconsistency: url with query/hash preserved", async () => {
    const tr = mockTransport();
    const url = "/api/pages/u/n/file.html?x=1#h";
    await apiSendMessage("u1", "hi", { onChunk: () => {}, onDone: () => {}, onError: () => {} }, null, null, { tabId: "t1", title: "t", url }, tr);
    expect(((tr.last as Record<string, unknown>).active_page as Record<string, unknown>).url).toBe(url);
  });

  // concurrency: rapid calls isolate params
  it("concurrency: two rapid calls have isolated active_page", async () => {
    const tr1 = mockTransport();
    const tr2 = mockTransport();
    await Promise.all([
      apiSendMessage("u1", "hi1", { onChunk: () => {}, onDone: () => {}, onError: () => {} }, null, null, { tabId: "t1", title: "p1" }, tr1),
      apiSendMessage("u1", "hi2", { onChunk: () => {}, onDone: () => {}, onError: () => {} }, null, null, { tabId: "t2", title: "p2" }, tr2),
    ]);
    expect(((tr1.last as Record<string, unknown>).active_page as Record<string, unknown>).tabId).toBe("t1");
    expect(((tr2.last as Record<string, unknown>).active_page as Record<string, unknown>).tabId).toBe("t2");
  });
});
