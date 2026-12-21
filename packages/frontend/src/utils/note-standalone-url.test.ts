import { describe, expect, it } from "vitest";
import {
  buildNoteStandaloneQuery,
  buildNoteStandaloneUrl,
  NOTE_STANDALONE_PATH,
  parseNoteStandaloneParams,
} from "./note-standalone-url.js";

const UID = "67ed3562-4cc8-47fe-8c7a-7a6b44c87ced";

describe("note-standalone-url", () => {
  it("builds query with map when mapId is set and omits it when null", () => {
    const withMap = buildNoteStandaloneQuery({ userId: "alice", mapId: "map-1" }, "math-notes", UID);
    expect(withMap).toBe(`user=alice&map=map-1&node=math-notes&uid=${UID}`);

    const legacy = buildNoteStandaloneQuery({ userId: "alice", mapId: null }, "math-notes", UID);
    expect(legacy).toBe(`user=alice&node=math-notes&uid=${UID}`);
  });

  it("url-encodes special characters in params", () => {
    const query = buildNoteStandaloneQuery({ userId: "a b", mapId: "m&1" }, "n/1", UID);
    const params = new URLSearchParams(query);
    expect(params.get("user")).toBe("a b");
    expect(params.get("map")).toBe("m&1");
    expect(params.get("node")).toBe("n/1");
    expect(params.get("uid")).toBe(UID);
  });

  it("returns a relative path when baseUrl is empty and an absolute URL when set", () => {
    const scope = { userId: "alice", mapId: "map-1" };
    expect(buildNoteStandaloneUrl(scope, "n1", UID)).toBe(
      `${NOTE_STANDALONE_PATH}?user=alice&map=map-1&node=n1&uid=${UID}`,
    );
    expect(buildNoteStandaloneUrl(scope, "n1", UID, "http://localhost:3001")).toBe(
      `http://localhost:3001/note?user=alice&map=map-1&node=n1&uid=${UID}`,
    );
    expect(buildNoteStandaloneUrl(scope, "n1", UID, "http://localhost:3001/")).toBe(
      `http://localhost:3001/note?user=alice&map=map-1&node=n1&uid=${UID}`,
    );
  });

  it("round-trips build → parse", () => {
    const location = parseNoteStandaloneParams(
      `?${buildNoteStandaloneQuery({ userId: "alice", mapId: "map-1" }, "n1", UID)}`,
    );
    expect(location).toEqual({
      scope: { userId: "alice", mapId: "map-1" },
      nodeId: "n1",
      noteUid: UID,
    });

    const legacy = parseNoteStandaloneParams(
      `?${buildNoteStandaloneQuery({ userId: "alice", mapId: null }, "n1", UID)}`,
    );
    expect(legacy).toEqual({
      scope: { userId: "alice", mapId: null },
      nodeId: "n1",
      noteUid: UID,
    });
  });

  it("treats empty map as null", () => {
    const location = parseNoteStandaloneParams(`?user=alice&map=&node=n1&uid=${UID}`);
    expect(location?.scope.mapId).toBeNull();
  });

  it("returns null when any required param is missing or blank", () => {
    expect(parseNoteStandaloneParams(`?node=n1&uid=${UID}`)).toBeNull();
    expect(parseNoteStandaloneParams(`?user=alice&uid=${UID}`)).toBeNull();
    expect(parseNoteStandaloneParams("?user=alice&node=n1")).toBeNull();
    expect(parseNoteStandaloneParams("?user=%20%20&node=n1&uid=u")).toBeNull();
    expect(parseNoteStandaloneParams("")).toBeNull();
  });
});
