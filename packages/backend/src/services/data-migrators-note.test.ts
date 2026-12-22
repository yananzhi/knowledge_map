import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import fse from "fs-extra";
import path from "node:path";
import { removeDirWithRetry } from "../_test-utils.js";
import { CURRENT_DATA_VERSION } from "@knowledge-world/shared";
import { GitStateService } from "./git-state-service.js";
import { upgradeNodeDataToCurrent } from "./migration/pure.js";
import { upgradeUserData } from "./data-migrators.js";

const TEST_DIR = path.join(process.cwd(), "data-test-note-migration");

async function seedLegacyUser(userId: string, version: 14 | 15 | 16, invalidNode = false, invalidMap = false): Promise<void> {
  const userDir = path.join(TEST_DIR, userId);
  const nodeDir = path.join(userDir, "nodes", "triangle");
  await fse.ensureDir(nodeDir);
  await fse.writeJson(path.join(userDir, "map.json"), {
    _version: version,
    id: "root",
    label: "????",
    children: invalidMap ? [{ id: "triangle", label: "???", ref: 42 }] : [{ id: "triangle", label: "???", ref: "nodes/triangle/node.json" }],
  }, { spaces: 2 });
  await fse.writeJson(path.join(nodeDir, "node.json"), {
    _version: version,
    id: "triangle",
    label: "???",
    parent: "root",
    children: [],
    level: "general",
    grade: "",
    tags: ["??"],
    status: invalidNode ? "invalid-status" : "mastered",
    relations: [],
    node_type: "knowledge",
    html_files: [],
    guidance: null,
    primary_html_file: null,
    ...(version >= 15 ? { link_target: null } : {}),
    ...(invalidNode ? {} : { retained_unknown_field: { value: "??" } }),
  }, { spaces: 2 });
}

void describe("G06 note data migration from V14-V16", () => {
  afterEach(async () => {
    await removeDirWithRetry(TEST_DIR);
  });

  void it("upgrades V14, V15 and V16 without adding note identity and is idempotent", async () => {
    const git = new GitStateService(TEST_DIR);
    for (const version of [14, 15, 16] as const) {
      const userId = "legacy-v" + version;
      await seedLegacyUser(userId, version);
      await git.ensureRepo(userId);

      const result = await upgradeUserData(userId, TEST_DIR, git);
      assert.equal(result.success, true, "V" + version + " upgrade should succeed");
      assert.equal(result.fromVersion, version);
      assert.equal(result.toVersion, CURRENT_DATA_VERSION);

      const map = await fse.readJson(path.join(TEST_DIR, userId, "map.json"));
      const node = await fse.readJson(path.join(TEST_DIR, userId, "nodes", "triangle", "node.json"));
      assert.equal(map._version, CURRENT_DATA_VERSION);
      assert.equal(node._version, CURRENT_DATA_VERSION);
      assert.equal(node.retained_unknown_field.value, "??");
      assert.equal("note_uid" in node, false);

      const firstNode = structuredClone(node) as Record<string, unknown>;
      const second = await upgradeUserData(userId, TEST_DIR, git);
      assert.equal(second.success, true);
      assert.equal(second.fromVersion, CURRENT_DATA_VERSION);
      assert.deepEqual(await fse.readJson(path.join(TEST_DIR, userId, "nodes", "triangle", "node.json")), firstNode);
    }
  });

  void it("rolls back an invalid node or map independently while another map migrates", async () => {
    await seedLegacyUser("broken-node-user", 16, true);
    await seedLegacyUser("broken-map-user", 16, false, true);
    await seedLegacyUser("healthy-user", 16);
    const git = new GitStateService(TEST_DIR);
    for (const userId of ["broken-node-user", "broken-map-user", "healthy-user"]) {
      await git.ensureRepo(userId);
    }

    for (const userId of ["broken-node-user", "broken-map-user"]) {
      const failed = await upgradeUserData(userId, TEST_DIR, git);
      assert.equal(failed.success, false);
      const rolledBackMap = await fse.readJson(path.join(TEST_DIR, userId, "map.json"));
      assert.equal(rolledBackMap._version, 16);
      assert.equal(rolledBackMap._migration_failed, true);
      const rolledBackNode = await fse.readJson(path.join(TEST_DIR, userId, "nodes", "triangle", "node.json"));
      assert.equal(rolledBackNode._version, 16);
      if (userId === "broken-node-user") assert.equal(rolledBackNode.status, "invalid-status");
    }

    const succeeded = await upgradeUserData("healthy-user", TEST_DIR, git);
    assert.equal(succeeded.success, true);
    const healthyMap = await fse.readJson(path.join(TEST_DIR, "healthy-user", "map.json"));
    assert.equal(healthyMap._version, CURRENT_DATA_VERSION);
  });

  void it("upgrades a legacy node through the pure ZIP migration without synthesizing note_uid", () => {
    const legacy = { id: "triangle", label: "???", node_type: "knowledge", _version: 16 };
    const upgraded = upgradeNodeDataToCurrent(legacy, 16);
    assert.equal(upgraded._version, CURRENT_DATA_VERSION);
    assert.equal("note_uid" in upgraded, false);
  });
});
