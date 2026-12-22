import { describe, it } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import fse from "fs-extra";
import { TestContext } from "../../agents/test-context.js";
import { removeDirWithRetry } from "../../_test-utils.js";
import { deleteNodeWithOperation } from "./node-delete-operation.js";
import { pinCompatConcurrencyMode } from "../../_test-compat-mode.js";

// Legacy operation-credential recovery test injects a crash into the
// sequential moveToTrash path; domain mode deletes via one atomic journal
// transaction, so pin this legacy-path test to compat.
pinCompatConcurrencyMode();

describe("带操作凭据的节点删除恢复", () => {
  it("节点目录已移动但父地图和回收站元数据未写入时补齐", async () => {
    const dir = path.join(process.cwd(), `data-test-delete-operation-move-${process.pid}-${Date.now()}`);
    const ctx = new TestContext(dir);
    try {
      await ctx.initUser("user", [{ id: "target", label: "待删节点" }]);
      const originalMoveToTrash = ctx.mapService.moveToTrash.bind(ctx.mapService);
      let interrupted = false;
      ctx.mapService.moveToTrash = async (userId, nodeId) => {
        if (!interrupted) {
          interrupted = true;
          await fse.ensureDir(path.join(dir, userId, "nodes", "_trash"));
          await fse.move(path.join(dir, userId, "nodes", nodeId), path.join(dir, userId, "nodes", "_trash", nodeId));
          throw new Error("injected crash after directory move");
        }
        return originalMoveToTrash(userId, nodeId);
      };
      await assert.rejects(
        () => deleteNodeWithOperation(ctx.mapService, "user", "target", undefined, "batch/delete-root"),
        /injected crash after directory move/,
      );
      ctx.mapService.moveToTrash = originalMoveToTrash;

      const result = await deleteNodeWithOperation(ctx.mapService, "user", "target", undefined, "batch/delete-root");
      assert.deepEqual(result.trashed, ["target"]);
      const map = await ctx.mapService.readMap("user");
      assert.equal(map.children.some((child) => child.id === "target"), false);
      const trash = await ctx.mapService.readTrash("user");
      assert.equal(trash.entries.some((entry) => entry.id === "target"), true);
    } finally {
      await removeDirWithRetry(dir);
    }
  });

  it("关系清理中断后按原对象快照幂等收尾", async () => {
    const dir = path.join(process.cwd(), `data-test-delete-operation-${process.pid}-${Date.now()}`);
    const ctx = new TestContext(dir);
    try {
      await ctx.initUser("user", [
        { id: "target", label: "待删节点" },
        { id: "relation-a", label: "关系节点 A" },
        { id: "relation-b", label: "关系节点 B" },
      ]);
      for (const id of ["relation-a", "relation-b"]) {
        const node = await ctx.mapService.readNode("user", id);
        node.relations = ["target"];
        await ctx.mapService.writeNode("user", node);
      }

      const originalWriteNode = ctx.mapService.writeNode.bind(ctx.mapService);
      let failedOnce = false;
      ctx.mapService.writeNode = async (userId, node) => {
        if (node.id === "relation-b" && node.relations.length === 0 && !failedOnce) {
          failedOnce = true;
          throw new Error("injected relation write failure");
        }
        await originalWriteNode(userId, node);
      };

      await assert.rejects(
        () => deleteNodeWithOperation(ctx.mapService, "user", "target", undefined, "batch/delete-target"),
        /injected relation write failure/,
      );
      assert.equal((await ctx.mapService.readNode("user", "relation-a")).relations.includes("target"), false);
      assert.equal((await ctx.mapService.readNode("user", "relation-b")).relations.includes("target"), true);

      const recovered = await deleteNodeWithOperation(ctx.mapService, "user", "target", undefined, "batch/delete-target");
      assert.deepEqual(recovered.trashed, ["target"]);
      assert.deepEqual(recovered.relationCleanupNodeIds, ["relation-a", "relation-b"]);
      assert.equal((await ctx.mapService.readNode("user", "relation-b")).relations.includes("target"), false);
      await assert.rejects(() => ctx.mapService.readNode("user", "target"), /ENOENT/);
      await ctx.mapService.restoreFromTrash("user", "target");
      await assert.rejects(
        () => deleteNodeWithOperation(ctx.mapService, "user", "target", undefined, "batch/delete-target"),
        /目标当前重新出现在地图中/,
      );
    } finally {
      await removeDirWithRetry(dir);
    }
  });

  it("日志中的目标 ID 被新对象复用时拒绝继续操作", async () => {
    const dir = path.join(process.cwd(), `data-test-delete-operation-reuse-${process.pid}-${Date.now()}`);
    const ctx = new TestContext(dir);
    try {
      await ctx.initUser("user", [
        { id: "target", label: "待删节点" },
        { id: "relation-a", label: "关系节点 A" },
        { id: "relation-b", label: "关系节点 B" },
      ]);
      const relation = await ctx.mapService.readNode("user", "relation-b");
      relation.relations = ["target"];
      await ctx.mapService.writeNode("user", relation);
      const originalWriteNode = ctx.mapService.writeNode.bind(ctx.mapService);
      ctx.mapService.writeNode = async (userId, node) => {
        if (node.id === "relation-b" && !node.relations.includes("target")) throw new Error("stop before cleanup");
        await originalWriteNode(userId, node);
      };
      await assert.rejects(() => deleteNodeWithOperation(ctx.mapService, "user", "target", undefined, "batch/reuse"), /stop before cleanup/);
      ctx.mapService.writeNode = originalWriteNode;

      await ctx.mapService.restoreFromTrash("user", "target");
      const replacement = await ctx.mapService.readNode("user", "target");
      replacement.label = "后来重建的节点";
      await ctx.mapService.writeNode("user", replacement);
      await assert.rejects(
        () => deleteNodeWithOperation(ctx.mapService, "user", "target", undefined, "batch/reuse"),
        /同 ID 的新节点替换/,
      );
      assert.equal((await ctx.mapService.readNode("user", "target")).label, "后来重建的节点");
    } finally {
      await removeDirWithRetry(dir);
    }
  });
});
