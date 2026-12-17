/**
 * session-hint unit tests — the URL handoff used to open a specific chat
 * session in the main UI (Debug self-check report handoff).
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import {
  SESSION_HINT_PARAM,
  readSessionHint,
  sessionHandoffId,
  resolveInitialSession,
  shouldApplyRemoteSession,
  clearSessionHint,
  buildSessionHintHref,
  _resetSessionHandoff,
} from "./session-hint.js";

beforeEach(() => {
  _resetSessionHandoff();
  window.history.replaceState({}, "", "/");
});

afterEach(() => {
  _resetSessionHandoff();
  window.history.replaceState({}, "", "/");
});

describe("readSessionHint", () => {
  it("reads the handoff id from a query string", () => {
    expect(readSessionHint("?session=s_1")).toBe("s_1");
    expect(readSessionHint("?user=default&session=s_2&x=1")).toBe("s_2");
  });

  it("returns null when absent or blank", () => {
    expect(readSessionHint("")).toBeNull();
    expect(readSessionHint("?user=default")).toBeNull();
    expect(readSessionHint("?session=")).toBeNull();
    expect(readSessionHint("?session=%20")).toBeNull();
  });
});

describe("resolveInitialSession", () => {
  it("prefers the URL handoff over the localStorage memory", () => {
    expect(resolveInitialSession({ urlHint: "s_new", localStorageHint: "s_old" })).toBe("s_new");
  });

  it("falls back to the memory, then to nothing", () => {
    expect(resolveInitialSession({ urlHint: null, localStorageHint: "s_old" })).toBe("s_old");
    expect(resolveInitialSession({ urlHint: null, localStorageHint: null })).toBeNull();
  });
});

describe("clearSessionHint", () => {
  it("drops the handoff param and keeps the others", () => {
    window.history.replaceState({}, "", "/?user=default&session=s_1");
    clearSessionHint("s_1");
    expect(window.location.search).not.toContain(SESSION_HINT_PARAM);
    expect(window.location.search).toContain("user=default");
  });

  it("leaves a newer handoff untouched", () => {
    window.history.replaceState({}, "", "/?session=s_2");
    clearSessionHint("s_1");
    expect(readSessionHint()).toBe("s_2");
  });

  it("is a no-op when there is no handoff", () => {
    clearSessionHint("s_1");
    expect(window.location.search).toBe("");
  });
});

describe("sessionHandoffId", () => {
  it("remembers the handoff of this page load after the param is cleaned up", () => {
    window.history.replaceState({}, "", "/?session=s_1");
    expect(sessionHandoffId()).toBe("s_1");
    clearSessionHint("s_1");
    expect(readSessionHint()).toBeNull();
    expect(sessionHandoffId()).toBe("s_1");
  });

  it("stays null for a page load without a handoff", () => {
    expect(sessionHandoffId()).toBeNull();
    window.history.replaceState({}, "", "/?session=s_late");
    expect(sessionHandoffId()).toBeNull();
  });
});

describe("shouldApplyRemoteSession", () => {
  it("allows the remote pointer when this page load had no handoff", () => {
    expect(shouldApplyRemoteSession("s_remote")).toBe(true);
  });

  it("allows the remote pointer when it is the handed-off session", () => {
    window.history.replaceState({}, "", "/?session=s_remote");
    expect(shouldApplyRemoteSession("s_remote")).toBe(true);
  });

  it("refuses to let a stale pointer steal a handed-off session", () => {
    window.history.replaceState({}, "", "/?session=s_report");
    clearSessionHint("s_report"); // 载入后清参数，意图仍在
    expect(shouldApplyRemoteSession("s_stale")).toBe(false);
    expect(shouldApplyRemoteSession("s_report")).toBe(true);
  });
});

describe("buildSessionHintHref", () => {
  it("points at the app root with the session handed off", () => {
    expect(buildSessionHintHref("s_9", "http://localhost:3000/debug?token=t")).toBe("/?session=s_9");
  });

  it("keeps the user param and drops the debug token", () => {
    expect(buildSessionHintHref("s_9", "http://localhost:3000/debug?token=t&user=alice")).toBe(
      "/?user=alice&session=s_9",
    );
  });

  it("defaults to the live URL as its base", () => {
    window.history.replaceState({}, "", "/debug?token=t&user=bob");
    expect(buildSessionHintHref("s_9")).toBe("/?user=bob&session=s_9");
  });
});
