import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fse from "fs-extra";
import path from "node:path";
import { CURRENT_DATA_VERSION } from "@knowledge-world/shared";
import { GitStateService } from "./git-state-service.js";
import { removeDirWithRetry } from "../_test-utils.js";

const TEST_DIR = path.join(process.cwd(), `data-test-git-restore-tx-${process.pid}`);
const USER = "u1";

describe("GitStateService restoreSnapshot transaction", () => {
  beforeEach(async () => {
    await removeDirWithRetry(TEST_DIR);
  });
  afterEach(async () => {
    await removeDirWithRetry(TEST_DIR);
  });

  it("leaves the working tree and HEAD untouched when the restore transaction fails before commit, then succeeds normally", async () => {
    const svc = new GitStateService(TEST_DIR);
    await svc.ensureRepo(USER);
    const userDir = path.join(TEST_DIR, USER);
    const mapPath = path.join(userDir, "map.json");
    const notesPath = path.join(userDir, "notes.txt");
    const extraPath = path.join(userDir, "extra.txt");
    await fse.writeJson(mapPath, { id: "root", _version: CURRENT_DATA_VERSION, children: [] }, { spaces: 2 });
    await fse.writeFile(notesPath, "v1", "utf-8");
    const c1 = await svc.autoCommit(USER, "c1");

    await fse.writeJson(
      mapPath,
      { id: "root", _version: CURRENT_DATA_VERSION, children: [{ id: "x", label: "X", ref: "nodes/x/node.json" }] },
      { spaces: 2 },
    );
    await fse.writeFile(notesPath, "v2", "utf-8");
    await fse.writeFile(extraPath, "extra", "utf-8");
    const c2 = await svc.autoCommit(USER, "c2");

    const failing = new GitStateService(TEST_DIR, {
      transactionHooks: {
        afterPrepare: () => {
          throw new Error("restore boom");
        },
      },
    });
    await assert.rejects(
      failing.restoreSnapshot(USER, c1.fullHash),
      /restore boom/,
    );
    assert.equal(await fse.readFile(notesPath, "utf-8"), "v2", "deleted/changed file must stay at c2 state");
    assert.equal(await fse.pathExists(extraPath), true, "file absent in target must not be deleted on failed tx");
    assert.deepEqual((await fse.readJson(mapPath)).children, [
      { id: "x", label: "X", ref: "nodes/x/node.json" },
    ]);
    assert.equal((await svc.getHeadCommit(USER)).fullHash, c2.fullHash, "failed restore must not create a commit");

    await svc.restoreSnapshot(USER, c1.fullHash);
    assert.equal(await fse.readFile(notesPath, "utf-8"), "v1");
    assert.equal(await fse.pathExists(extraPath), false);
    assert.deepEqual((await fse.readJson(mapPath)).children, []);
    assert.notEqual((await svc.getHeadCommit(USER)).fullHash, c2.fullHash);
  });
});
