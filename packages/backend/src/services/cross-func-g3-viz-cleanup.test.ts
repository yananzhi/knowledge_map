import { describe, it, beforeEach, afterEach } from "node:test";
import { removeDirWithRetry } from "../_test-utils.js";
import assert from "node:assert/strict";
import fse from "fs-extra";
import path from "node:path";
import { MapService } from "./map-service.js";

/**
 * 交叉功能测试 G3 — 删除带 viz 文件的节点，孤儿 viz 被清理
 *
 * 守护不变式：INV-6（级联清理完整性——删除节点后无悬空引用，含 viz 文件）
 * 风险：磁盘泄漏
 * 层级：U / 优先级：P1
 *
 * 背景：viz/ 子目录是已废弃的多文件 viz 模式残留（map-service.ts 注释明确：
 * "viz/ directory not copied — multi-file viz pattern is being deprecated"，
 * share-service.ts 导出时也排除 viz/）。但旧用户数据中 viz/ 可能仍存在。
 * 本测试守护的是"即便有旧 viz/ 文件，删节点时也随节点目录一起删除，不残留为孤儿"。
 *
 * 删除路径（batchPermanentDelete）通过 fse.remove(dir) 整体删除节点目录，
 * viz/ 作为子目录随之被删。moveToTrash 通过 fse.move 整体移动节点目录，
 * viz/ 随之进入 _trash/。两者都不应让 viz/ 残留在原位成为孤儿。
 */
const TEST_DIR = path.join(process.cwd(), "data-test-cross-func-g3");

const subjects = [
  { id: "math", label: "数学" },
  { id: "chinese", label: "语文" },
];

/** 在指定节点目录下创建模拟的旧版 viz/ 子目录 + 文件 */
async function seedViz(nodeDir: string): Promise<void> {
  const vizDir = path.join(nodeDir, "viz");
  await fse.ensureDir(vizDir);
  await fse.writeFile(path.join(vizDir, "scene.js"), "// mock scene\n");
  await fse.writeFile(path.join(vizDir, "style.css"), "/* mock css */\n");
}

describe("Cross-func G3 — viz/ cleanup on node delete (INV-6)", () => {
  let service: MapService;

  beforeEach(async () => {
    await removeDirWithRetry(TEST_DIR);
    service = new MapService(TEST_DIR);
  });

  afterEach(async () => {
    await removeDirWithRetry(TEST_DIR);
  });

  it("batchPermanentDelete 删除带 viz/ 的节点时，viz/ 随节点目录一起删除，不残留为孤儿", async () => {
    await service.initUser("user1", subjects);
    await service.addNode("user1", "math", {
      id: "math-fraction",
      label: "分数",
      parent: "math",
      status: "unvisited",
      children: [],
      relations: [],
      level: "general",
      tags: [],
    });

    const fractionDir = service.nodeDir("user1", "math-fraction");
    await seedViz(fractionDir);

    // 前置：viz/ 存在
    assert.equal(await fse.pathExists(path.join(fractionDir, "viz", "scene.js")), true);
    assert.equal(await fse.pathExists(path.join(fractionDir, "viz", "style.css")), true);

    const result = await service.batchPermanentDelete("user1", ["math-fraction"]);

    assert.equal(result.deletedCount, 1);
    // 节点目录整体删除
    assert.equal(await fse.pathExists(fractionDir), false);
    // viz/ 子目录不残留为孤儿（在原位不存在）
    assert.equal(await fse.pathExists(path.join(fractionDir, "viz")), false);
    assert.equal(await fse.pathExists(path.join(fractionDir, "viz", "scene.js")), false);

    // 父节点 children 已清理
    const math = await service.readNode("user1", "math");
    assert.ok(!math.children.includes("math-fraction"));
  });

  it("batchPermanentDelete 删除父节点时，级联删除带 viz/ 的子节点，子节点 viz/ 不残留", async () => {
    await service.initUser("user1", subjects);
    await service.addNode("user1", "math", {
      id: "math-fraction",
      label: "分数",
      parent: "math",
      status: "unvisited",
      children: [],
      relations: [],
      level: "general",
      tags: [],
    });
    await service.addNode("user1", "math-fraction", {
      id: "math-fraction-add",
      label: "分数加法",
      parent: "math-fraction",
      status: "unvisited",
      children: [],
      relations: [],
      level: "general",
      tags: [],
    });

    const fractionDir = service.nodeDir("user1", "math-fraction");
    const addDir = service.nodeDir("user1", "math-fraction-add");
    await seedViz(fractionDir);
    await seedViz(addDir);

    // 删父节点 math，级联删 math-fraction 与 math-fraction-add
    const result = await service.batchPermanentDelete("user1", ["math"]);

    assert.equal(result.deletedCount, 3);
    assert.equal(await fse.pathExists(service.nodeDir("user1", "math")), false);
    assert.equal(await fse.pathExists(fractionDir), false);
    assert.equal(await fse.pathExists(addDir), false);
    // 两个子节点的 viz/ 都不残留为孤儿
    assert.equal(await fse.pathExists(path.join(fractionDir, "viz")), false);
    assert.equal(await fse.pathExists(path.join(addDir, "viz")), false);

    // map.json 根级 math 已移除
    const map = await service.readMap("user1");
    assert.ok(!map.children.some((c) => c.id === "math"));
  });

  it("对照：删除不相关节点时，未删节点的 viz/ 保留在原位", async () => {
    await service.initUser("user1", subjects);
    await service.addNode("user1", "math", {
      id: "math-fraction",
      label: "分数",
      parent: "math",
      status: "unvisited",
      children: [],
      relations: [],
      level: "general",
      tags: [],
    });
    await service.addNode("user1", "math", {
      id: "math-decimal",
      label: "小数",
      parent: "math",
      status: "unvisited",
      children: [],
      relations: [],
      level: "general",
      tags: [],
    });

    const fractionDir = service.nodeDir("user1", "math-fraction");
    await seedViz(fractionDir);

    // 删另一个节点 decimal，fraction 的 viz/ 应保留
    await service.batchPermanentDelete("user1", ["math-decimal"]);

    assert.equal(await fse.pathExists(path.join(fractionDir, "viz", "scene.js")), true);
    assert.equal(await fse.pathExists(path.join(fractionDir, "viz", "style.css")), true);
    // fraction 节点本身仍可读
    const fraction = await service.readNode("user1", "math-fraction");
    assert.equal(fraction.id, "math-fraction");
  });

  it("moveToTrash 带 viz/ 的节点时，viz/ 随节点目录整体移入 _trash/，不残留在原位", async () => {
    await service.initUser("user1", subjects);
    await service.addNode("user1", "math", {
      id: "math-fraction",
      label: "分数",
      parent: "math",
      status: "unvisited",
      children: [],
      relations: [],
      level: "general",
      tags: [],
    });

    const fractionDir = service.nodeDir("user1", "math-fraction");
    await seedViz(fractionDir);

    const ok = await service.moveToTrash("user1", "math-fraction");
    assert.equal(ok, true);

    // 原位 viz/ 不残留为孤儿
    assert.equal(await fse.pathExists(path.join(fractionDir, "viz")), false);
    assert.equal(await fse.pathExists(path.join(fractionDir, "viz", "scene.js")), false);

    // viz/ 随节点目录进入 _trash/（agent delete_node 走此路径，trash 内整体保留符合预期）
    const trashFractionDir = path.join(
      TEST_DIR,
      "user1",
      "nodes",
      "_trash",
      "math-fraction",
    );
    assert.equal(await fse.pathExists(path.join(trashFractionDir, "viz", "scene.js")), true);
    assert.equal(await fse.pathExists(path.join(trashFractionDir, "viz", "style.css")), true);

    // 父节点 children 已清理
    const math = await service.readNode("user1", "math");
    assert.ok(!math.children.includes("math-fraction"));
  });
});
