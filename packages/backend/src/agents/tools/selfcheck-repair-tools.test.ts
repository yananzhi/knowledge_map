/**
 * selfcheck-repair-tools.test.ts — L3 修复工具单测（mock 层，真服务假数据）。
 *
 * 覆盖：
 *  - archive_page 成功：孤儿归档 + html_files 摘除 + 复检通过 + 回执含快照字段；
 *  - archive_page 拒绝已登记页/展示页、拒绝非法 id；
 *  - backfill_binding 修复 stale 绑定、健康绑定 no-op；
 *  - selfcheck_run 只读返回 markdown + report；
 *  - opt-in 接线：默认 BASE 无自检工具（hash 零影响锁），开 flag 才有。
 */
import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fse from "fs-extra";
import path from "node:path";
import { MapService } from "../../services/map-service.js";
import { GitStateService } from "../../services/git-state-service.js";
import { removeDirWithRetry } from "../../_test-utils.js";
import { createAgentTools } from "./index.js";
import {
  makeSelfcheckRepairTools,
  makeSelfcheckRunTool,
} from "./selfcheck-repair-tools.js";
import type { ToolContext } from "./context.js";

const TEST_DIR = path.join(process.cwd(), "data-test-selfcheck-repair");
const USER = "user1";
const subjects = [{ id: "math", label: "数学" }];

async function seedNode(
  service: MapService,
  nodeId: string,
  registered: string[],
  diskFiles: string[],
  bound: string | null = null,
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
    html_files: [...registered],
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

function makeCtx(service: MapService, git: GitStateService): ToolContext {
  return { userId: USER, dataDir: TEST_DIR, mapService: service, gitStateService: git };
}

describe("自检修复工具", () => {
  let service: MapService;
  let git: GitStateService;

  beforeEach(async () => {
    await removeDirWithRetry(TEST_DIR);
    service = new MapService(TEST_DIR);
    await service.initUser(USER, subjects);
    git = new GitStateService(TEST_DIR);
  });

  afterEach(async () => {
    await removeDirWithRetry(TEST_DIR);
  });

  it("archive_page：孤儿归档 + 复检通过 + 回执含快照字段", async () => {
    await seedNode(service, "demo", ["demo.html"], ["demo.html", "demo-bak.html"]);
    const tools = makeSelfcheckRepairTools(makeCtx(service, git));
    const result = await tools.archive_page.execute({ node_id: "demo", filenames: ["demo-bak.html"] });
    assert.equal(result.success, true);
    assert.ok((result.display ?? "").includes("归档 1 个"));
    assert.ok((result.display ?? "").includes("复检通过"));
    assert.deepEqual(result.data?.recheck_passed, true);
    assert.ok("pre_commit_hash" in (result.data ?? {}));
    const node = await service.readNode(USER, "demo");
    assert.deepEqual(node.html_files, ["demo.html"]);
    assert.equal(await fse.pathExists(path.join(TEST_DIR, USER, "nodes", "demo", "archive", "demo-bak.html")), true);
  });

  it("archive_page：拒绝已登记页，拒绝非法 id", async () => {
    await seedNode(service, "demo", ["demo.html"], ["demo.html", "demo-bak.html"]);
    const tools = makeSelfcheckRepairTools(makeCtx(service, git));
    const refused = await tools.archive_page.execute({ node_id: "demo", filenames: ["demo.html"] });
    assert.equal(refused.success, false);
    assert.ok((refused.display ?? "").includes("非孤儿"));
    const badId = await tools.archive_page.execute({ node_id: "BAD ID!", filenames: ["x.html"] });
    assert.equal(badId.success, false);
    // 拒绝路径未动盘
    assert.equal(await fse.pathExists(path.join(TEST_DIR, USER, "nodes", "demo", "demo.html")), true);
  });

  it("backfill_binding：stale 绑定指回派生页；健康绑定 no-op", async () => {
    await seedNode(service, "demo", ["demo.html"], ["demo.html"], "gone.html");
    const tools = makeSelfcheckRepairTools(makeCtx(service, git));
    const fixed = await tools.backfill_binding.execute({ node_id: "demo" });
    assert.equal(fixed.success, true);
    assert.ok((fixed.display ?? "").includes("gone.html"));
    assert.ok((fixed.display ?? "").includes("复检通过"));
    const node = await service.readNode(USER, "demo");
    assert.equal(node.primary_html_file, "demo.html");

    const noop = await tools.backfill_binding.execute({ node_id: "demo" });
    assert.equal(noop.success, true);
    assert.ok((noop.display ?? "").includes("无需修复"));
  });

  it("selfcheck_run：只读，返回 markdown + report", async () => {
    await seedNode(service, "demo", ["demo.html"], ["demo.html", "demo-bak.html"]);
    const tools = makeSelfcheckRunTool(makeCtx(service, git));
    assert.equal(tools.selfcheck_run.readOnly, true);
    const result = await tools.selfcheck_run.execute({});
    assert.equal(result.success, true);
    assert.ok((result.display ?? "").includes("自检报告"));
    assert.ok((result.display ?? "").includes("A4"));
    const report = result.data?.report as { summary: { total: number } } | undefined;
    assert.ok((report?.summary.total ?? 0) >= 1);
  });

  it("adopt_page：认领展示页孤儿 + 绑定显式化 + 复检通过 + 回执含快照字段", async () => {
    // 登记为空、磁盘只有一页：派生规则已经在展示它（孤儿页最常见的形态——登记没落地）
    await seedNode(service, "demo", [], ["weird.html"]);
    const tools = makeSelfcheckRepairTools(makeCtx(service, git));

    const result = await tools.adopt_page.execute({ node_id: "demo", filenames: ["weird.html"] });

    assert.equal(result.success, true);
    assert.ok((result.display ?? "").includes("认领 1 个"), `实际：${result.display}`);
    assert.ok((result.display ?? "").includes("复检通过"));
    assert.equal(result.data?.recheck_passed, true);
    assert.ok("pre_commit_hash" in (result.data ?? {}));
    assert.deepEqual(result.data?.adopted, ["weird.html"]);
    const node = await service.readNode(USER, "demo");
    assert.deepEqual(node.html_files, ["weird.html"]);
    assert.equal(node.primary_html_file, "weird.html", "顺带把隐式展示显式化");
  });

  it("adopt_page：拒绝已登记页（非孤儿）、拒绝非法 id、拒绝非法文件名", async () => {
    await seedNode(service, "demo", ["demo.html"], ["demo.html", "demo-bak.html"]);
    const tools = makeSelfcheckRepairTools(makeCtx(service, git));

    const registered = await tools.adopt_page.execute({ node_id: "demo", filenames: ["demo.html"] });
    assert.equal(registered.success, false);
    assert.ok((registered.display ?? "").includes("非孤儿"), `实际：${registered.display}`);

    const badId = await tools.adopt_page.execute({ node_id: "BAD ID!", filenames: ["demo-bak.html"] });
    assert.equal(badId.success, false);

    const badName = await tools.adopt_page.execute({ node_id: "demo", filenames: ["../escape.html"] });
    assert.equal(badName.success, false);
    assert.ok((badName.display ?? "").includes("非法文件名"));

    const node = await service.readNode(USER, "demo");
    assert.deepEqual(node.html_files, ["demo.html"], "拒绝路径未动盘");
  });

  it("opt-in 接线：默认 BASE 无自检工具，开 flag 才有", async () => {
    const base = createAgentTools(USER, TEST_DIR);
    assert.equal("selfcheck_run" in base, false);
    assert.equal("archive_page" in base, false);
    assert.equal("adopt_page" in base, false);
    assert.equal("backfill_binding" in base, false);

    const wired = createAgentTools(
      USER,
      TEST_DIR,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      { gitStateService: git },
    );
    assert.ok("selfcheck_run" in wired);
    assert.ok("archive_page" in wired);
    assert.ok("adopt_page" in wired);
    assert.ok("backfill_binding" in wired);
  });
});
