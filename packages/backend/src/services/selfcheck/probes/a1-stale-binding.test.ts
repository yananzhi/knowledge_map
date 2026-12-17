/**
 * selfcheck/probes/a1-stale-binding.test.ts — A1 探针单测（纯读）。
 *
 * 语义断言：绑定失效 ⇒ 1 条 warn + toolHint 参数为 {nodeId}；
 * 健康绑定 / null 绑定（A2 范畴）⇒ 0 条。
 */
import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fse from "fs-extra";
import path from "node:path";
import { MapService } from "../../map-service.js";
import { removeDirWithRetry } from "../../../_test-utils.js";
import { validateFinding } from "../registry.js";
import { runA1Probe } from "./a1-stale-binding.js";

const TEST_DIR = path.join(process.cwd(), "data-test-selfcheck-a1");
const USER = "user1";
const subjects = [{ id: "math", label: "数学" }];

async function seedNode(
  service: MapService,
  nodeId: string,
  bound: string | null,
  diskFiles: string[],
): Promise<void> {
  await service.addNode(USER, "math", {
    id: nodeId,
    label: nodeId,
    parent: "math",
    status: "unvisited",
    children: [],
    relations: [],
    level: "general",
    tags: [],
    html_files: [...diskFiles],
  });
  const nodeJsonPath = path.join(TEST_DIR, USER, "nodes", nodeId, "node.json");
  const nodeJson = (await fse.readJson(nodeJsonPath)) as Record<string, unknown>;
  nodeJson.primary_html_file = bound;
  await fse.writeJson(nodeJsonPath, nodeJson, { spaces: 2 });
  const dir = path.join(TEST_DIR, USER, "nodes", nodeId);
  for (const f of diskFiles) {
    await fse.outputFile(path.join(dir, f), `<h1>${f}</h1>`);
  }
}

describe("A1 显式绑定失效探针", () => {
  let service: MapService;

  beforeEach(async () => {
    await removeDirWithRetry(TEST_DIR);
    service = new MapService(TEST_DIR);
    await service.initUser(USER, subjects);
  });

  afterEach(async () => {
    await removeDirWithRetry(TEST_DIR);
  });

  it("绑定指向不存在文件 ⇒ 1 条 finding，toolHint 为 backfill_binding{nodeId}", async () => {
    await seedNode(service, "demo", "gone.html", ["demo.html"]);
    const findings = await runA1Probe({ dataDir: TEST_DIR, userId: USER });
    assert.equal(findings.length, 1);
    const [f] = findings;
    assert.equal(f.checkId, "A1");
    assert.equal(f.level, "warn");
    assert.ok(f.detail.includes('primary_html_file="gone.html"'));
    assert.ok(f.detail.includes("已回落"));
    assert.deepEqual(validateFinding(f), []);
    assert.equal(f.fix?.fixability, "A");
    assert.equal(f.fix?.toolHint?.tool, "backfill_binding");
    assert.deepEqual(f.fix?.toolHint?.args, { nodeId: "demo" });
  });

  it("健康绑定 ⇒ 0 条", async () => {
    await seedNode(service, "ok", "ok.html", ["ok.html"]);
    assert.equal((await runA1Probe({ dataDir: TEST_DIR, userId: USER })).length, 0);
  });

  it("null 绑定（A2 半迁移范畴）⇒ A1 不报", async () => {
    await seedNode(service, "half", null, ["half.html"]);
    assert.equal((await runA1Probe({ dataDir: TEST_DIR, userId: USER })).length, 0);
  });
});
