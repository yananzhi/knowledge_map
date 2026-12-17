import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ACTIVE_DRAFT_INSTANCE_TTL_MS,
  activeDraftInstanceKey,
  getActiveDraftInstanceIds,
  registerActiveDraftInstance,
} from "./draft-instances.js";

const IDENTITY = {
  userId: "user-1",
  mapId: "map-1",
  noteUid: "67ed3562-4cc8-47fe-8c7a-7a6b44c87ced",
  tabId: "tab-a",
  editorInstanceId: "editor-a",
} as const;

beforeEach(() => {
  localStorage.clear();
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-12-15T12:00:00.000Z"));
});

afterEach(() => {
  vi.useRealTimers();
  localStorage.clear();
});

describe("note draft active instances", () => {
  it("registers a live instance, keeps it fresh, and removes it on cleanup", () => {
    const cleanup = registerActiveDraftInstance(IDENTITY);
    expect(getActiveDraftInstanceIds()).toEqual(new Set(["editor-a"]));

    vi.advanceTimersByTime(8_000);
    expect(getActiveDraftInstanceIds()).toEqual(new Set(["editor-a"]));

    cleanup();
    cleanup();
    expect(getActiveDraftInstanceIds()).toEqual(new Set());
    expect(localStorage.getItem(activeDraftInstanceKey("editor-a"))).toBeNull();
  });

  it("expires records whose heartbeat is older than the TTL", () => {
    const key = activeDraftInstanceKey("crashed-editor");
    localStorage.setItem(key, JSON.stringify({
      ...IDENTITY,
      editorInstanceId: "crashed-editor",
      updatedAt: Date.now() - ACTIVE_DRAFT_INSTANCE_TTL_MS - 1,
    }));

    expect(getActiveDraftInstanceIds()).toEqual(new Set());
    expect(localStorage.getItem(key)).toBeNull();
  });
});
