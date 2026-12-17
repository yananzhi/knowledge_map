import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { instrumentHandoffTools } from "./handoff-tools.js";

describe("主 Agent 交接回执", () => {
  it("没有可验证的执行证据时不得报告完成；成功操作可被验证并关联回执", async () => {
    const seen: string[] = [];
    const tools = instrumentHandoffTools({
      move_node: { description: "移动", inputSchema: {}, execute: async () => ({ success: true, result: "success" }) },
    }, async (report, evidence) => {
      seen.push(report);
      return evidence.some((item) => item.name === "move_node" && item.result.success);
    });
    assert.equal((await tools.finish_handoff.execute({ report: "完成" })).success, false);
    await tools.move_node.execute({ node_id: "a", new_parent_id: "b" });
    assert.equal((await tools.finish_handoff.execute({ report: "已移动" })).success, true);
    assert.equal((await tools.finish_handoff.execute({ report: "重复" })).success, false);
    assert.deepEqual(seen, ["完成", "已移动"]);
  });

  it("工具返回失败时保留真实结果供验证，空回执拒绝", async () => {
    const tools = instrumentHandoffTools({
      delete_node: { description: "删除", inputSchema: {}, execute: async () => ({ success: false, result: "error" }) },
    }, async (_report, evidence) => evidence.some((item) => item.result.success));
    await tools.delete_node.execute({ node_id: "old" });
    assert.equal((await tools.finish_handoff.execute({ report: "已删除" })).success, false);
    assert.equal((await tools.finish_handoff.execute({ report: "" })).success, false);
  });

  it("交接权限不允许的写操作不会执行", async () => {
    let calls = 0;
    const tools = instrumentHandoffTools({
      delete_node: { description: "删除", inputSchema: {}, execute: async () => { calls++; return { success: true }; } },
    }, async () => true, () => false);
    const result = await tools.delete_node.execute({ node_id: "other" });
    assert.equal(result.success, false);
    assert.equal(calls, 0);
  });

  it("把稳定 operationId 注入删除工具并纳入执行证据", async () => {
    let received: Readonly<Record<string, unknown>> | undefined;
    const tools = instrumentHandoffTools({
      delete_node: { description: "删除", inputSchema: {}, execute: async (args) => {
        received = args;
        return { success: true, result: "success" };
      } },
    }, async (_report, evidence) => evidence.some((item) =>
      item.name === "delete_node" && item.args.operation_id === "batch-a/delete-old"),
    undefined, undefined, "batch-a/delete-old");

    await tools.delete_node.execute({ node_id: "old" });
    assert.deepEqual(received, { node_id: "old", operation_id: "batch-a/delete-old" });
    assert.equal((await tools.finish_handoff.execute({ report: "已删除" })).success, true);
  });
});
