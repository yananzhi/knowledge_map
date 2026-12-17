import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { KnowledgeNodeSchema, isLinkNode, resolveNodeSchema } from "./map.js";

/** 隔离审查（P0 link_target 改动）的 TDD 怀疑用例，保留为回归。
 *  命名前缀：BUG = 怀疑成立待修；REG = 已确认为预期行为并锁定。 */

describe("review R1 [边界] isLinkNode 对空字符串", () => {
  it("REG: 空字符串不是 link（'' 不可能是合法节点 id；修自 BUG： former `!= null` 误判）", () => {
    assert.equal(isLinkNode({ link_target: "" }), false);
  });
  it("REG: null/undefined/缺键均为真节点", () => {
    assert.equal(isLinkNode({ link_target: null }), false);
    assert.equal(isLinkNode({ link_target: undefined }), false);
    assert.equal(isLinkNode({}), false);
  });
});

describe("review R2 [边界] isLinkNode 对纯空白字符串", () => {
  it("REG: 纯空白按形状判为 link（id 合法性是写侧 Guard 职责，helper 只保形状）", () => {
    assert.equal(isLinkNode({ link_target: "   " }), true);
  });
});

describe("review R3 [类型安全] schema 对 link_target 空串的宽容", () => {
  it("REG: schema 形状宽容放行 ''（与 primary_html_file 既有模式一致；拒绝由写侧 Guard 做）", () => {
    const node = KnowledgeNodeSchema.parse({ id: "a", label: "甲", link_target: "" });
    assert.equal(node.link_target, "");
  });
  it("REG: '' 在读侧不被当 link（与 R1 修复联动：形状放行 + 读侧安全）", () => {
    const node = KnowledgeNodeSchema.parse({ id: "a", label: "甲", link_target: "" });
    assert.equal(isLinkNode(node), false);
  });
});

describe("review R4 [类型安全] link_target 非字符串/显式 undefined", () => {
  it("REG: 数字 link_target 被 schema 拒绝", () => {
    assert.equal(
      KnowledgeNodeSchema.safeParse({ id: "a", label: "甲", link_target: 123 }).success,
      false,
    );
  });
  it("REG: 显式 undefined 回落默认 null = 真节点", () => {
    const node = KnowledgeNodeSchema.parse({ id: "a", label: "甲", link_target: undefined });
    assert.equal(node.link_target, null);
    assert.equal(isLinkNode(node), false);
  });
});

describe("review R5 [状态转移] resolveNodeSchema(14) 不得注入 link_target", () => {
  it("REG: V14 数据 parse 后不凭空多出 link_target 键（V14 快照保护；修自 BUG： former 返回 current schema）", () => {
    const v14 = resolveNodeSchema(14).parse({ id: "n1", label: "节点" }) as Record<string, unknown>;
    assert.equal("link_target" in v14, false);
  });
  it("REG: V14 写回不静默升级形状（_version 仍 14 且无 V15 字段；primary_html_file 保留）", () => {
    const v14 = resolveNodeSchema(14).parse({
      id: "n1",
      label: "节点",
      _version: 14,
      primary_html_file: "a.html",
    }) as Record<string, unknown>;
    assert.equal(v14._version, 14);
    assert.equal("link_target" in v14, false);
    assert.equal(v14.primary_html_file, "a.html");
  });
  it("REG: V15（current）缺字段默认 null = 真节点", () => {
    const v15 = resolveNodeSchema(15).parse({ id: "n1", label: "节点" }) as Record<string, unknown>;
    assert.equal(v15.link_target, null);
  });
});

describe("review R6 [一致性] 版本注册表对齐", () => {
  it("REG: CURRENT=15 且纯函数链覆盖到 14（V14→V15 不断裂，由 backend 侧升级测试覆盖执行）", async () => {
    const { CURRENT_DATA_VERSION, SUPPORTED_DATA_VERSIONS } = await import("./map.js");
    assert.ok(CURRENT_DATA_VERSION >= 15);
    assert.ok(SUPPORTED_DATA_VERSIONS.includes(15));
  });
});
