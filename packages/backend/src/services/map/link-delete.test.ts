import { describe, it, beforeEach, afterEach } from "node:test";
import { removeDirWithRetry } from "../../_test-utils.js";
import assert from "node:assert/strict";
import path from "node:path";
import fse from "fs-extra";
import { MapService } from "../map-service.js";

const TEST_DIR = path.join(process.cwd(), "data-test", "map-link-delete-test");

async function initDeleteTree(service: MapService): Promise<void> {
  await service.initUser("u1", [
    { id: "math", label: "数学" },
    { id: "physics", label: "物理" },
  ]);
  await service.addNode("u1", "math", {
    id: "math-density",
    label: "密度",
    parent: "math",
    status: "unvisited" as const,
    children: [],
    relations: [],
    level: "general" as const,
    tags: [],
  });
  await service.addHtmlFile("u1", "math-density", "math-density.html", "<h1>密度</h1>");
  await service.addNode("u1", "physics", {
    id: "physics-solid-pressure",
    label: "固体压强",
    parent: "physics",
    status: "unvisited" as const,
    children: [],
    relations: [],
    level: "general" as const,
    tags: [],
  });
  const svc = service as unknown as Record<string, Function>;
  await svc.addLinkNode("u1", "physics-solid-pressure", {
    id: "solid-pressure-density-link",
    label: "前置：密度",
    link_target: "math-density",
  });
}

describe("link-delete: 删 link 只删自身（不变量）", () => {
  let service: MapService;
  let svc: Record<string, Function>;
  beforeEach(async () => {
    await removeDirWithRetry(TEST_DIR);
    service = new MapService(TEST_DIR);
    svc = service as unknown as Record<string, Function>;
  });
  afterEach(async () => {
    await removeDirWithRetry(TEST_DIR);
  });

  it("删 link 后 target 纹丝不动（目录/children/relations/页都在）", async () => {
    await initDeleteTree(service);
    await svc.deleteNode("u1", "solid-pressure-density-link");

    const target = await service.readNode("u1", "math-density");
    assert.equal(target.id, "math-density");
    assert.ok(await fse.pathExists(path.join(TEST_DIR, "u1", "nodes", "math-density", "math-density.html")));
    const pressure = await service.readNode("u1", "physics-solid-pressure");
    assert.ok(!pressure.children.includes("solid-pressure-density-link"));
    const refs = await svc.findReferrers("u1", "math-density");
    assert.deepEqual(refs, []);
  });

  it("删有引用真节点、无 force → 抛 HAS_REFERRERS 且树不写盘", async () => {
    await initDeleteTree(service);
    let err: unknown = null;
    try {
      await svc.deleteNode("u1", "math-density");
    } catch (e) {
      err = e;
    }
    assert.ok(err, "应抛 HAS_REFERRERS");
    assert.equal((err as { code?: string }).code, "HAS_REFERRERS");
    const referrers = (err as { referrers?: Array<{ linkId: string }> }).referrers ?? [];
    assert.equal(referrers.length, 1);
    assert.equal(referrers[0].linkId, "solid-pressure-density-link");
    // dry-run：树不变
    assert.ok(await fse.pathExists(path.join(TEST_DIR, "u1", "nodes", "math-density", "node.json")));
    assert.ok(
      await fse.pathExists(path.join(TEST_DIR, "u1", "nodes", "solid-pressure-density-link", "node.json")),
    );
  });

  it("force删真节点 → 真+link 一并进 trash，幸存 parent 已摘 children", async () => {
    await initDeleteTree(service);
    await svc.deleteNode("u1", "math-density", { force: true });

    assert.ok(!(await fse.pathExists(path.join(TEST_DIR, "u1", "nodes", "math-density"))));
    assert.ok(!(await fse.pathExists(path.join(TEST_DIR, "u1", "nodes", "solid-pressure-density-link"))));
    assert.ok(await fse.pathExists(path.join(TEST_DIR, "u1", "nodes", "_trash", "math-density")));
    assert.ok(await fse.pathExists(path.join(TEST_DIR, "u1", "nodes", "_trash", "solid-pressure-density-link")));
    const pressure = await service.readNode("u1", "physics-solid-pressure");
    assert.ok(!pressure.children.includes("solid-pressure-density-link"));
    const math = await service.readNode("u1", "math");
    assert.ok(!math.children.includes("math-density"));
  });

  it("恢复真节点 → 其 link 一并回来；link 的 target 缺失时恢复 link 被拒", async () => {
    await initDeleteTree(service);
    await svc.deleteNode("u1", "math-density", { force: true });
    const restored = await svc.restoreNode("u1", "math-density");
    assert.equal(restored.restored, true);
    assert.deepEqual(restored.skipped, []);

    assert.ok(await fse.pathExists(path.join(TEST_DIR, "u1", "nodes", "math-density", "node.json")));
    assert.ok(
      await fse.pathExists(path.join(TEST_DIR, "u1", "nodes", "solid-pressure-density-link", "node.json")),
    );
  });

  it("恢复真节点但某 link 的父已不在 → 部分恢复（skipped 列出，未报完全成功）", async () => {
    await initDeleteTree(service);
    await svc.deleteNode("u1", "math-density", { force: true });
    // 把 link 的父（pressure）也送进 trash → link 回捞时父缺失
    await service.moveToTrash("u1", "physics-solid-pressure");
    const restored = await svc.restoreNode("u1", "math-density");
    assert.equal(restored.restored, true, "真节点自身恢复成功");
    assert.deepEqual(restored.skipped, ["solid-pressure-density-link"], "父缺失的 link 必须出现在 skipped");
    assert.ok(
      await fse.pathExists(
        path.join(TEST_DIR, "u1", "nodes", "_trash", "solid-pressure-density-link", "node.json"),
      ),
      "被跳过的 link 仍在 trash",
    );
  });

  it("link 的 target 缺失时恢复 link 被拒；恢复不存在的节点返回 false", async () => {
    await initDeleteTree(service);
    // link 先进 trash，再把 target 彻底删掉（batch 永久删，无后代）
    await svc.deleteNode("u1", "solid-pressure-density-link");
    await service.batchPermanentDelete("u1", ["math-density"], undefined, { force: true });

    let msg = "";
    try {
      await svc.restoreNode("u1", "solid-pressure-density-link");
    } catch (err) {
      msg = err instanceof Error ? err.message : String(err);
    }
    assert.ok(msg.includes("目标") && msg.includes("已不存在"), `恢复孤儿 link 应提示目标已不存在，实际: ${msg}`);
    assert.equal(await service.restoreFromTrash("u1", "no-such-node"), false);
  });

  it("force 传名单：必须覆盖当前全部引用，否则 409 差量（防间隙多删）", async () => {
    await initDeleteTree(service);
    // 间隙新增第二个引用（模拟：409 干跑后、force 重试前树变了）
    await svc.addLinkNode("u1", "math", {
      id: "second-link",
      label: "第二个引用",
      link_target: "math-density",
    });
    let err: unknown = null;
    try {
      await svc.deleteNode("u1", "math-density");
    } catch (e) {
      err = e;
    }
    const referrers = (err as { referrers?: Array<{ linkId: string }> }).referrers ?? [];
    assert.equal(referrers.length, 2);
    // 用户只确认了第一批看到的那个 → 名单不全 → 409 差量，且树不变
    let err2: unknown = null;
    try {
      await svc.deleteNode("u1", "math-density", { force: ["solid-pressure-density-link"] });
    } catch (e) {
      err2 = e;
    }
    assert.ok(err2, "名单不全应再抛 HAS_REFERRERS");
    assert.equal((err2 as { code?: string }).code, "HAS_REFERRERS");
    assert.deepEqual(
      ((err2 as { referrers?: Array<{ linkId: string }> }).referrers ?? []).map((r) => r.linkId),
      ["second-link"],
      "差量 = 间隙新增的未确认引用",
    );
    assert.ok("math-density" in (await service.readFullMap("u1")).nodes, "差量 409 不写盘");
    // 补全名单 → 原子删光，不留悬空 link
    await svc.deleteNode("u1", "math-density", { force: ["solid-pressure-density-link", "second-link"] });
    const full = await service.readFullMap("u1");
    assert.ok(!("math-density" in full.nodes));
    assert.ok(!("solid-pressure-density-link" in full.nodes));
    assert.ok(!("second-link" in full.nodes));
  });

  it("永久删真节点 → 同 trash 内 link 一并彻底删", async () => {
    await initDeleteTree(service);
    await svc.deleteNode("u1", "math-density", { force: true });
    await svc.permanentDeleteNode("u1", "math-density");

    assert.ok(!(await fse.pathExists(path.join(TEST_DIR, "u1", "nodes", "_trash", "math-density"))));
    assert.ok(
      !(await fse.pathExists(path.join(TEST_DIR, "u1", "nodes", "_trash", "solid-pressure-density-link"))),
    );
    // 树上无残留
    const full = await service.readFullMap("u1");
    assert.ok(!("solid-pressure-density-link" in full.nodes));
  });

  it("batchPermanentDelete：外部引用者默认抛 HAS_REFERRERS，force 一并清盘", async () => {
    await initDeleteTree(service);
    // 删 math 子树（density 在内，link 在子树外指进来）
    let err: unknown = null;
    try {
      await service.batchPermanentDelete("u1", ["math"]);
    } catch (e) {
      err = e;
    }
    assert.ok(err, "应抛 HAS_REFERRERS");
    assert.equal((err as { code?: string }).code, "HAS_REFERRERS");
    // dry-run：树不变
    assert.ok(await fse.pathExists(path.join(TEST_DIR, "u1", "nodes", "math-density", "node.json")));

    const result = await service.batchPermanentDelete("u1", ["math"], undefined, { force: true });
    assert.ok(result.deletedIds.includes("math-density"));
    assert.ok(result.deletedIds.includes("solid-pressure-density-link"));
    assert.ok(!(await fse.pathExists(path.join(TEST_DIR, "u1", "nodes", "solid-pressure-density-link"))));
  });
});
