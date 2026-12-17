import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { authorizeHandoffTool, verifyHandoffEvidence } from "./handoff-verifier.js";
import type { HandoffToolEvidence } from "./handoff-tools.js";

const success = (name: string, args: Record<string, unknown>): HandoffToolEvidence => ({ name, args, result: { success: true, result: "success" } });

describe("交接回执核对", () => {
  it("只允许指定参数的写操作，禁止附加 force 或其他写工具", () => {
    const verification = { tool: "delete_node", args: { node_id: "old" } };
    assert.equal(authorizeHandoffTool(verification, "delete_node", { node_id: "old" }, false), true);
    assert.equal(authorizeHandoffTool(verification, "delete_node", { node_id: "old", force: true }, false), false);
    assert.equal(authorizeHandoffTool(verification, "move_node", { node_id: "old" }, false), false);
    assert.equal(authorizeHandoffTool(verification, "get_node", { node_id: "old" }, true), true);
  });

  it("经确认的删除只能使用用户确认过的引用 ID 列表", async () => {
    const verification = { tool: "delete_node", args: { node_id: "old", force: ["link-a"] } };
    const approved = ["link-a"];
    assert.equal(authorizeHandoffTool(verification, "delete_node", verification.args, false, approved), true);
    assert.equal(authorizeHandoffTool(verification, "delete_node", { node_id: "old", force: true }, false, approved), false);
    const missing = { readNode: async () => { throw Object.assign(new Error("missing"), { code: "ENOENT" }); } };
    assert.equal(await verifyHandoffEvidence(verification, [success("delete_node", verification.args)], missing, approved), true);
    assert.equal(await verifyHandoffEvidence(verification, [success("delete_node", verification.args)], missing), false);
  });
  it("移动必须有匹配工具成功证据且节点确实在目标父节点下", async () => {
    const verification = { tool: "move_node", args: { node_id: "a", new_parent_id: "b" } };
    const reader = { readNode: async () => ({ parent: "b", link_target: null }) };
    assert.equal(await verifyHandoffEvidence(verification, [], reader), false);
    assert.equal(await verifyHandoffEvidence(verification, [success("move_node", { node_id: "a", new_parent_id: "other" })], reader), false);
    assert.equal(await verifyHandoffEvidence(verification, [success("move_node", verification.args)], reader), true);
    assert.equal(await verifyHandoffEvidence(verification, [success("move_node", verification.args)], { readNode: async () => ({ parent: "other" }) }), false);
  });

  it("删除需要实际成功且节点不存在，读取错误不能误认不存在", async () => {
    const verification = { tool: "delete_node", args: { node_id: "old" } };
    const evidence = [success("delete_node", { node_id: "old" })];
    const missing = { readNode: async () => { throw Object.assign(new Error("missing"), { code: "ENOENT" }); } };
    assert.equal(await verifyHandoffEvidence(verification, evidence, missing), true);
    assert.equal(await verifyHandoffEvidence(verification, [], missing), false);
    assert.equal(await verifyHandoffEvidence(verification, [success("delete_node", { node_id: "old", force: true })], missing), false);
    await assert.rejects(() => verifyHandoffEvidence(verification, evidence, { readNode: async () => { throw new Error("disk failed"); } }), /disk failed/);
  });

  it("链接必须匹配固定 ID、父节点与目标；其他工具仍可通过明确的成功证据验证", async () => {
    const verification = { tool: "create_link_node", args: { link_id: "link-a", parent_id: "parent", target_id: "target" } };
    const reader = { readNode: async () => ({ parent: "parent", link_target: "target" }) };
    assert.equal(await verifyHandoffEvidence(verification, [success("create_link_node", verification.args)], reader), true);
    assert.equal(await verifyHandoffEvidence({ tool: "create_link_node", args: { parent_id: "parent", target_id: "target" } }, [success("create_link_node", verification.args)], reader), false);
    assert.equal(await verifyHandoffEvidence({ tool: "get_node", args: { node_id: "a" } }, [success("get_node", { node_id: "a" })], reader), true);
    assert.equal(await verifyHandoffEvidence(undefined, [success("get_node", {})], reader), false);
  });
});
