import assert from "node:assert/strict";
import fse from "fs-extra";
import path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import type { GitStateService } from "../git-state-service.js";
import { MapService } from "../map-service.js";
import { removeDirWithRetry } from "../../_test-utils.js";
import { createTwoMapsV1, FIXTURE_MAP_A, FIXTURE_USER } from "../../test-cases/_fixtures/multi-map/fixtures.js";
import { NoteAssets } from "./note-assets.js";
import { NoteService } from "./note-service.js";
import { NoteStore } from "./note-store.js";

const TEST_DIR = path.join(process.cwd(), "data-test-note-revision-lightweight");
const NOTE_ID = "lightweight-note";
const NOTE_UID = "67ed3562-4cc8-47fe-8c7a-7a6b44c87ced";

let mapDir = "";
let mapsDir = "";

describe("NoteService.readRevision lightweight path", () => {
  beforeEach(async () => {
    await removeDirWithRetry(TEST_DIR);
    const fixture = await createTwoMapsV1(TEST_DIR);
    mapDir = fixture.mapA.dir;
    mapsDir = path.dirname(mapDir);
    const mapService = new MapService(mapsDir);
    await mapService.addNoteNode(FIXTURE_MAP_A, "root", {
      id: NOTE_ID,
      label: "轻量版本号笔记",
      node_type: "page:note",
      note_uid: NOTE_UID,
    });
    await fse.outputFile(path.join(mapDir, "nodes", NOTE_ID, "note.md"), "## 标题\n\n正文\n");
  });

  afterEach(async () => {
    await removeDirWithRetry(TEST_DIR);
  });

  it("returns the same revision as readNote without touching git/history state", async () => {
    const scope = { userId: FIXTURE_USER, mapId: FIXTURE_MAP_A };
    let gitAvailabilityChecks = 0;
    const gitService = {
      isGitAvailable: async () => {
        gitAvailabilityChecks += 1;
        return true;
      },
      ensureRepo: async () => undefined,
    } as unknown as GitStateService;
    const service = new NoteService({
      mapService: new MapService(mapsDir),
      gitService,
      store: new NoteStore(mapsDir, FIXTURE_MAP_A, scope),
      assets: new NoteAssets({ dataDir: mapsDir, dirKey: FIXTURE_MAP_A, scope }),
      dirKey: FIXTURE_MAP_A,
      mapDir,
      scope,
      canWrite: true,
    });

    const snapshot = await service.readNote(NOTE_ID, NOTE_UID);
    assert.equal(gitAvailabilityChecks, 0, "readNote must not query git/history state");
    assert.deepEqual(snapshot.history, { available: false, lastCommit: null, pending: false });

    gitAvailabilityChecks = 0;
    const revision = await service.readRevision(NOTE_ID, NOTE_UID);
    assert.equal(revision.nodeId, snapshot.nodeId);
    assert.equal(revision.noteUid, snapshot.noteUid);
    assert.equal(revision.revision, snapshot.revision);
    assert.equal(revision.changedAt, snapshot.savedAt);
    assert.deepEqual(revision.history, { available: false, lastCommit: null, pending: false });
    assert.equal(gitAvailabilityChecks, 0, "readRevision must not query git/history state");
  });
});
