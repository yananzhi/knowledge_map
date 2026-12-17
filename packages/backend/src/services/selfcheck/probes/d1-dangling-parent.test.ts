/**
 * selfcheck/probes/d1-dangling-parent.test.ts — D1 探针单测（纯读）。
 *
 * 语义断言：parent 悬空 ⇒ 1 条 error，无 toolHint（orphan_adopt 缺口），
 * manualGuide 含接回/清理二选一；健康树 ⇒ 0 条。
 * 额外断言 L0 铁律：运行前后 `_orphan.json` 不被创建（detectOrphans 会写盘，
 * 探针绝不能调它）。
 */
import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fse from "fs-extra";
import path from "node:path";
import { MapService } from "../../map-service.js";
import { removeDirWithRetry } from "../../../_test-utils.js";
import { validateFinding } from "../registry.js";
import { runD1Probe } from "./d1-dangling-parent.js";

const TEST_DIR = path.join(process.cwd(), "data-test-selfcheck-d1");
const USER = "user1";
const subjects = [{ id: "math", label: "数学" }];

async function seedNode(service: MapService, nodeId: string, parent: string): Promise<void> {
  await service.addNode(USER, "math", {
    id: nodeId,
    label: nodeId,
    parent,
    status: "unvisited",
    children: [],
    relations: [],
    level: "general",
    tags: [],
    html_files: [],
  });
  const nodeJsonPath = path.join(TEST_DIR, USER, "nodes", nodeId, "node.json");
  const nodeJson = (await fse.readJson(nodeJsonPath)) as Record<string, unknown>;
  nodeJson.parent = parent;
  await fse.writeJson(nodeJsonPath, nodeJson, { spaces: 2 });
}

describe("D1 parent 悬空探针", () => {
  let service: MapService;

  beforeEach(async () => {
    await removeDirWithRetry(TEST_DIR);
    service = new MapService(TEST_DIR);
    await service.initUser(USER, subjects);
  });

  afterEach(async () => {
    await removeDirWithRetry(TEST_DIR);
  });

  it("parent 指向 ghost ⇒ 1 条 error，无 toolHint，有手册", async () => {
    await seedNode(service, "orphan", "ghost");
    const findings = await runD1Probe({ dataDir: TEST_DIR, userId: USER });
    assert.equal(findings.length, 1);
    const [f] = findings;
    assert.equal(f.checkId, "D1");
    assert.equal(f.level, "error");
    assert.ok(f.detail.includes('parent="ghost"'));
    assert.ok(f.detail.includes("nodes/orphan/node.json"));
    assert.deepEqual(validateFinding(f), []);
    assert.equal(f.fix?.fixability, "B");
    assert.equal(f.fix?.toolHint, undefined);
    assert.ok((f.fix?.manualGuide ?? "").includes("moveNode"));
    // L0 铁律：探针禁写盘 —— 运行前后 _orphan.json 内容不变（initUser 会预建空文件）
    const orphanPath = path.join(TEST_DIR, USER, "nodes", "_orphan.json");
    const before = await fse.readFile(orphanPath, "utf-8");
    await runD1Probe({ dataDir: TEST_DIR, userId: USER });
    assert.equal(await fse.readFile(orphanPath, "utf-8"), before);
  });

  it("健康树 ⇒ 0 条", async () => {
    await seedNode(service, "child", "math");
    assert.equal((await runD1Probe({ dataDir: TEST_DIR, userId: USER })).length, 0);
  });
});
