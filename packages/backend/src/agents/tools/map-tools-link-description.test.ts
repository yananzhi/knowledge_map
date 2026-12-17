import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { removeDirWithRetry } from "../../_test-utils.js";
import { createAgentTools } from "../tools.js";
import { MapService } from "../../services/map-service.js";

const TEST_DIR = path.join(process.cwd(), "data-test-map-tools-link-desc");

/**
 * 线上事故：用户说"建一些引用卡片"，Agent 建了普通真节点 + 独立 HTML 页面
 * （页面正文写"这张卡片只负责指路"），而不是调 create_link_node。
 * 根因在 prompt 层：create_link_node 的 description 只有"前置引用"三个字，
 * 没有用户真实会说的"引用卡片/指路"触发词；create_node 也没有任何互斥说明。
 * 本文件把"选路文案契约"锁死：任一缺失即红。
 */
describe("link 引用选路文案（prompt 契约）", () => {
  beforeEach(async () => {
    await removeDirWithRetry(TEST_DIR);
    await new MapService(TEST_DIR).initUser("user1", [{ id: "math", label: "数学" }]);
  });
  afterEach(async () => {
    await removeDirWithRetry(TEST_DIR);
  });

  it("create_link_node 描述必须含引用卡片触发词，否则 LLM 无法把用户措辞映射到本工具", () => {
    const tools = createAgentTools("user1", TEST_DIR);
    const desc = String(tools.create_link_node.description ?? "");
    for (const word of ["引用卡片", "指路"]) {
      assert.ok(
        desc.includes(word),
        `create_link_node.description 缺少触发词「${word}」，实际: ${desc}`,
      );
    }
  });

  it("create_node 描述必须含指向 create_link_node 的互斥说明，否则 LLM 会为纯引用建真页面", () => {
    const tools = createAgentTools("user1", TEST_DIR);
    const desc = String(tools.create_node.description ?? "");
    assert.ok(
      desc.includes("create_link_node"),
      `create_node.description 缺少指向 create_link_node 的互斥说明，实际: ${desc}`,
    );
  });
});
