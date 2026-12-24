/**
 * page-gen-node-type.test.ts — page-gen 建页 node_type 的**金标**（golden test）。
 *
 * 现场事故（DEV 2026-10-05，预构建批次）：
 *  · 分数批 `prebuild-muv20vjl-zyuoaj` 的 4 个 exercise/quiz 页 → node.json 全是 `page:intro`
 *  · 力学批 `batch-16580_8wi457` 的 6 个 exercise 页 → node.json 全是 `page:quiz`
 *  同一套代码、两种错法。
 *
 * 根因不在提示词（提示词已用最强措辞要求「必须原样填」），而在**唯一写入点把模型传的值
 * 原样落盘**：`create_node` 的 schema 把 node_type 硬编码 `.default("page:intro")`，
 * execute 直接 `node_type: args.node_type`。于是：
 *  · 模型**漏传** → zod default 补成 page:intro（分数批）
 *  · 模型**传错** → 原样落盘（力学批，exercise 页落成 page:quiz）
 *
 * spec 本身已经通过 inputs.constraints.node_type 声明了正确体裁，却没有任何一处强制它。
 * node_type 驱动前端渲染（PageViewer / 判分控件 / tab 分类），错体裁 = 整页行为错。
 *
 * 金标契约：**目标节点的 node_type 由 spec 说了算，模型的传值一律不采信**。
 * 父占位节点与 spec 未声明体裁的场景不在此契约内，必须保持原行为（回归防护）。
 */

import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import fse from "fs-extra";
import { pageGenSpec } from "./page-gen-spec.js";
import { createMockModel } from "../mock-llm.js";
import { MapService } from "../../services/map-service.js";
import { removeDirWithRetry } from "../../_test-utils.js";
import type { SubAgentRunInput } from "./types.js";

const TEST_DIR = path.join(process.cwd(), `data-test-pagegen-nodetype-${process.pid}`);

function buildInput(overrides?: Partial<SubAgentRunInput>): SubAgentRunInput {
  return {
    taskId: "pg-nt-1",
    type: "page-gen",
    description: "为概念「分数基本概念」生成练习页",
    inputs: { parentId: "math", nodeId: "math-fraction-exercise" },
    ctx: { userId: "u1", dataDir: TEST_DIR },
    model: createMockModel({ text: "done" }),
    runtime: { selfCheckMode: "off" },
    ...overrides,
  };
}

type CreateNodeTool = { execute: (args: Record<string, unknown>) => Promise<string> };

function createNodeToolOf(input: SubAgentRunInput): CreateNodeTool {
  const tools = pageGenSpec.buildTools(input);
  return tools.create_node as unknown as CreateNodeTool;
}

async function readNodeType(nodeId: string): Promise<string | undefined> {
  const node = await new MapService(TEST_DIR).readNode("u1", nodeId);
  return node.node_type;
}

describe("page-gen 建页 node_type 由 spec 强制（金标）", () => {
  beforeEach(async () => { await removeDirWithRetry(TEST_DIR); });
  afterEach(async () => { await removeDirWithRetry(TEST_DIR); });

  // ===========================================================================
  // 契约 1：模型传错 → 必须纠正为 spec 声明的体裁
  // ===========================================================================

  it("模型把题页传成 page:intro → 落盘必须是 spec 声明的 page:quiz", async () => {
    await new MapService(TEST_DIR).initUser("u1", [{ id: "math", label: "数学" }]);
    const createNode = createNodeToolOf(buildInput({
      inputs: {
        parentId: "math",
        nodeId: "math-fraction-exercise",
        constraints: { node_type: "page:quiz", difficulty: "intermediate" },
      },
    }));

    await createNode.execute({
      parent_id: "math",
      node_id: "math-fraction-exercise",
      label: "分数练习",
      node_type: "page:intro", // ← 模型传错
      // 注：题页结构契约要求正文含 data-q-id（零题会被拒）；本用例测的是体裁纠正，给合规正文。
      html: '<div class="question" data-q-id="Q1"><p>题面</p></div>',
    });

    assert.equal(await readNodeType("math-fraction-exercise"), "page:quiz",
      "目标节点的 node_type 必须取 spec 声明值，不能取模型传值");
  });

  it("page-gen 拒绝 spec 声明已删除的 page:exercise（合法值只剩 page:quiz 等）", async () => {
    const createNode = createNodeToolOf(buildInput({
      inputs: {
        parentId: "math",
        nodeId: "math-fraction-legacy",
        constraints: { node_type: "page:exercise" },
      },
    }));
    const result = await createNode.execute({
      parent_id: "math",
      node_id: "math-fraction-legacy",
      label: "旧练习页",
      node_type: "page:exercise",
      html: '<div class="question" data-q-id="Q1"><p>题面</p></div>',
    });
    assert.match(result, /非法|error|失败/i);
    assert.equal(await fse.pathExists(path.join(TEST_DIR, "u1", "nodes", "math-fraction-legacy")), false);
  });

  // ===========================================================================
  // 契约 2：模型漏传 → 不得回落到 schema 硬编码的 page:intro
  // ===========================================================================

  it("模型漏传 node_type → 落盘必须是 spec 声明的 page:quiz（分数批同款事故）", async () => {
    await new MapService(TEST_DIR).initUser("u1", [{ id: "math", label: "数学" }]);
    const createNode = createNodeToolOf(buildInput({
      inputs: {
        parentId: "math",
        nodeId: "math-fraction-quiz",
        constraints: { node_type: "page:quiz" },
      },
    }));

    await createNode.execute({
      parent_id: "math",
      node_id: "math-fraction-quiz",
      label: "分数测验",
      // 注：同上，题页正文必须含 data-q-id，否则契约拒建页与本用例意图无关。
      html: '<div class="question" data-q-id="Q1"><p>题面</p></div>',
      // ← 故意不传 node_type
    });

    assert.equal(await readNodeType("math-fraction-quiz"), "page:quiz",
      "漏传时必须落 spec 声明值，不能落到 schema 默认的 page:intro");
  });

  // ===========================================================================
  // 契约 3：介绍页也照此纠正（page:intro 是声明值，不是"默认值"）
  // ===========================================================================

  it("spec 声明 page:intro 时，模型传 page:quiz 同样被纠正", async () => {
    await new MapService(TEST_DIR).initUser("u1", [{ id: "math", label: "数学" }]);
    const createNode = createNodeToolOf(buildInput({
      inputs: {
        parentId: "math",
        nodeId: "math-fraction-intro",
        constraints: { node_type: "page:intro" },
      },
    }));

    await createNode.execute({
      parent_id: "math",
      node_id: "math-fraction-intro",
      label: "分数介绍",
      node_type: "page:quiz",
      html: "<p>讲解</p>",
    });

    assert.equal(await readNodeType("math-fraction-intro"), "page:intro");
  });

  // ===========================================================================
  // 回归防护 1：父占位节点不受强制（它不是目标节点）
  // ===========================================================================

  it("父占位节点的 node_type 仍取模型传值，不被目标节点的 spec 覆盖", async () => {
    await new MapService(TEST_DIR).initUser("u1", [{ id: "math", label: "数学" }]);
    const createNode = createNodeToolOf(buildInput({
      inputs: {
        parentId: "fractions",
        nodeId: "fractions-exercise",
        constraints: { node_type: "page:quiz" },
      },
    }));

    await createNode.execute({
      parent_id: "root",
      node_id: "fractions", // ← 父占位
      label: "分数",
      node_type: "knowledge", // 占位节点应保持 knowledge
      html: "<p>占位</p>",
    });

    assert.equal(await readNodeType("fractions"), "knowledge",
      "父占位节点不是目标节点，必须保持原行为");
  });

  // ===========================================================================
  // 回归防护 2：spec 未声明体裁时不得越权改写
  // ===========================================================================

  it("spec 未声明 node_type 时，保留模型传的值（框架不猜体裁）", async () => {
    await new MapService(TEST_DIR).initUser("u1", [{ id: "math", label: "数学" }]);
    const createNode = createNodeToolOf(buildInput({
      inputs: { parentId: "math", nodeId: "math-free-page" },
    }));

    await createNode.execute({
      parent_id: "math",
      node_id: "math-free-page",
      label: "自由页",
      node_type: "page:reference",
      html: "<p>内容</p>",
    });

    assert.equal(await readNodeType("math-free-page"), "page:reference",
      "spec 没声明时框架不该替模型决定体裁");
  });

  // ===========================================================================
  // 回归防护 3：spec 声明了非法体裁时不得写脏数据
  // ===========================================================================

  it("spec 声明的 node_type 非法 → 拒绝建页，不落脏数据", async () => {
    await new MapService(TEST_DIR).initUser("u1", [{ id: "math", label: "数学" }]);
    const createNode = createNodeToolOf(buildInput({
      inputs: {
        parentId: "math",
        nodeId: "math-bad-exercise",
        constraints: { node_type: "page:不存在的体裁" },
      },
    }));

    const result = await createNode.execute({
      parent_id: "math",
      node_id: "math-bad-exercise",
      label: "坏体裁",
      node_type: "page:quiz",
      html: "<p>x</p>",
    });

    assert.ok(result.includes("创建节点失败"), `非法体裁应拒绝建页，实际: ${result}`);
    assert.ok(!await fse.pathExists(path.join(TEST_DIR, "u1", "nodes", "math-bad-exercise", "node.json")),
      "非法体裁不得落盘");
  });
});
