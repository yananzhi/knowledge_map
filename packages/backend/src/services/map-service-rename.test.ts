import { describe, it, beforeEach, afterEach } from "node:test";
import { removeDirWithRetry } from "../_test-utils.js";
import assert from "node:assert/strict";
import fse from "fs-extra";
import path from "node:path";
import { MapService } from "./map-service.js";
import { NODE_ID_RE } from "./node-id-utils.js";

const TEST_DIR = path.join(process.cwd(), "data-test-map-service-rename");

describe("MapService rename (renameNodeLabel / renameNodeId)", () => {
  let service: MapService;

  beforeEach(async () => {
    await removeDirWithRetry(TEST_DIR);
    service = new MapService(TEST_DIR);
    // Root-level subject "math" with one child "math-fraction".
    await service.initUser("user1", [{ id: "math", label: "数学" }]);
    await service.addNode("user1", "math", {
      id: "math-fraction",
      label: "分数",
      parent: "math",
    });
  });

  afterEach(async () => {
    await removeDirWithRetry(TEST_DIR);
  });

  describe("renameNodeLabel", () => {
    it("changes node.json label for a non-root node", async () => {
      await service.renameNodeLabel("user1", "math-fraction", "真分数");
      const node = await service.readNode("user1", "math-fraction");
      assert.equal(node.label, "真分数");
    });

    it("syncs map.json label for a root-level node", async () => {
      await service.renameNodeLabel("user1", "math", "高等数学");
      const map = await service.readMap("user1");
      const entry = map.children.find((c) => c.id === "math");
      assert.equal(entry?.label, "高等数学");
      const node = await service.readNode("user1", "math");
      assert.equal(node.label, "高等数学");
    });

    it("rejects unknown nodeId", async () => {
      await assert.rejects(
        () => service.renameNodeLabel("user1", "nope", "x"),
        /not found/i,
      );
    });
  });

  describe("renameNodeId", () => {
    it("moves node directory and updates node.json id", async () => {
      await service.renameNodeId("user1", "math-fraction", "math-proper");
      const oldExists = await fse.pathExists(
        path.join(TEST_DIR, "user1", "nodes", "math-fraction"),
      );
      assert.equal(oldExists, false);
      const node = await service.readNode("user1", "math-proper");
      assert.equal(node.id, "math-proper");
      assert.equal(node.label, "分数"); // label unchanged when newLabel omitted
      assert.equal(node.parent, "math");
    });

    it("updates parent.children reference (old id replaced by new id)", async () => {
      await service.renameNodeId("user1", "math-fraction", "math-proper");
      const parent = await service.readNode("user1", "math");
      assert.deepEqual(parent.children, ["math-proper"]);
    });

    it("parent 字段缺失的节点改名后仍在树上（按 children 反查真实父节点）", async () => {
      // addNode 不写 parent（F8）：旧逻辑只看 node.parent，会把这类节点判成一级节点，
      // 父节点的 children 永远不改 → 改名后节点从 readFullMap 消失。
      await service.addNode("user1", "math", { id: "math-noparent", label: "无父字段" });
      await service.renameNodeId("user1", "math-noparent", "math-renamed");
      const parent = await service.readNode("user1", "math");
      assert.deepEqual(parent.children, ["math-fraction", "math-renamed"]);
      const full = await service.readFullMap("user1");
      assert.ok(full.nodes["math-renamed"], "改名后节点必须仍在整图里");
      assert.equal(full.nodes["math-noparent"], undefined);
    });

    it("updates map.json root children entry for root-level rename", async () => {
      await service.renameNodeId("user1", "math", "advanced-math");
      const map = await service.readMap("user1");
      assert.equal(map.children.some((c) => c.id === "math"), false);
      const entry = map.children.find((c) => c.id === "advanced-math");
      assert.ok(entry);
      assert.equal(entry?.ref, "nodes/advanced-math/node.json");
    });

    it("updates child node parent field when renaming a parent", async () => {
      // math -> math-fraction (child). Rename math → advanced-math.
      await service.renameNodeId("user1", "math", "advanced-math");
      const child = await service.readNode("user1", "math-fraction");
      assert.equal(child.parent, "advanced-math");
    });

    it("updates relations references across the tree", async () => {
      // Add a third node that references math-fraction via relations.
      await service.addNode("user1", "math", {
        id: "math-decimal",
        label: "小数",
        parent: "math",
        relations: ["math-fraction"],
      });
      await service.renameNodeId("user1", "math-fraction", "math-proper");
      const relNode = await service.readNode("user1", "math-decimal");
      assert.deepEqual(relNode.relations, ["math-proper"]);
    });

    it("rewrites /api/pages URLs in html_files", async () => {
      await service.addHtmlFile(
        "user1",
        "math-fraction",
        "page.html",
        `<a href="/api/pages/user1/math-fraction/x">link</a>`,
      );
      await service.renameNodeId("user1", "math-fraction", "math-proper");
      const content = await fse.readFile(
        path.join(TEST_DIR, "user1", "nodes", "math-proper", "page.html"),
        "utf-8",
      );
      assert.ok(content.includes("/api/pages/user1/math-proper/x"));
      assert.ok(!content.includes("math-fraction"));
    });

    it("rewrites wrongbook.json parent_node_id reference", async () => {
      const wbDir = path.join(TEST_DIR, "user1", "nodes", "math-fraction");
      await fse.writeJson(path.join(wbDir, "wrongbook.json"), {
        parent_node_id: "math-fraction",
        entries: [],
      });
      await service.renameNodeId("user1", "math-fraction", "math-proper");
      const wb = await fse.readJson(
        path.join(TEST_DIR, "user1", "nodes", "math-proper", "wrongbook.json"),
      );
      assert.equal(wb.parent_node_id, "math-proper");
    });

    it("applies newLabel atomically with id change", async () => {
      await service.renameNodeId("user1", "math-fraction", "math-proper", "真分数");
      const node = await service.readNode("user1", "math-proper");
      assert.equal(node.label, "真分数");
    });

    it("rejects illegal new id (contains digits)", async () => {
      await assert.rejects(
        () => service.renameNodeId("user1", "math-fraction", "math-2"),
        /illegal|invalid/i,
      );
    });

    it("rejects new id that already exists", async () => {
      await assert.rejects(
        () => service.renameNodeId("user1", "math-fraction", "math"),
        /exists|conflict/i,
      );
    });

    it("rejects unknown old id", async () => {
      await assert.rejects(
        () => service.renameNodeId("user1", "nope", "something"),
        /not found/i,
      );
    });

    it("all produced ids still match NODE_ID_RE", async () => {
      await service.renameNodeId("user1", "math-fraction", "math-proper");
      await service.renameNodeId("user1", "math", "advanced-math");
      const map = await service.readFullMap("user1");
      for (const id of Object.keys(map.nodes)) {
        assert.ok(NODE_ID_RE.test(id), `id "${id}" not legal after rename`);
      }
    });
  });
});
