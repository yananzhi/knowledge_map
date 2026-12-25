/**
 * map-tools-quiz-contract.test.ts — 题页结构契约入口校验（线上练习页事故）。
 *
 * 事故：html-authoring 执行轮建的 page:quiz 正文零 data-q-id，
 * create_node 直接包裹落盘 → localStorage 持久化与评估通道静默失效。
 * 契约：node_type 为 page:quiz/page:quiz 且传入 html 时，
 * 正文必须含 ≥1 个 data-q-id 元素，且 body 不得覆盖框架核心函数。
 */
import { describe, it, before, after, beforeEach, afterEach, mock } from "node:test";
import assert from "node:assert/strict";
import fse from "fs-extra";
import path from "node:path";
import { createAgentTools } from "../tools.js";
import { MapService } from "../../services/map-service.js";
import { ProfileService } from "../../services/profile-service.js";
import { removeDirWithRetry } from "../../_test-utils.js";
import { pageGenSpec } from "../sub-agent/page-gen-spec.js";
import type { SubAgentRunInput } from "../sub-agent/types.js";
import { createMockModel } from "../mock-llm.js";

const TEST_DIR = path.join(process.cwd(), `data-test-quiz-contract-${process.pid}`);
const pendingReconciles = new Set<ReturnType<ProfileService["reconcileProfile"]>>();
const reconcileProfile = ProfileService.prototype.reconcileProfile;

async function drainProfileReconciles(): Promise<void> {
  while (pendingReconciles.size > 0) await Promise.all([...pendingReconciles]);
}

// 线上事故复现体（与 quiz-guard.test.ts 同构，保持同步）
const EXERCISE_BAD_BODY = `<h1>特殊小数与分数互化·练习</h1>
<div id="quiz">
  <div class="q" data-a="0.125"><p>1. 1/8 化成小数是 ______。</p><input type="text" class="ans"></div>
  <div class="q" data-a="B"><p>2. 下面哪个分数能化成有限小数？</p><input type="text" class="ans"></div>
</div>
<button class="submit-btn" onclick="checkAnswers()">提交答案</button>
<script>
function checkAnswers() {
  var qs = document.querySelectorAll('#quiz .q');
}
</script>`;

// 合规题页：Q2 开放问答无 data-answer（合法，必须放行）
const QUIZ_GOOD_BODY = `<h1>特殊小数与分数互化·完整考试</h1>
<div class="question" data-q-id="Q1" data-answer="B" data-concepts="分数化小数"><h3>Q1. 1/4 化成小数是？</h3><label><input type="radio" name="Q1" value="A"> A. 0.14</label><label><input type="radio" name="Q1" value="B"> B. 0.25</label></div>
<div class="question" data-q-id="Q2" data-concepts="应用"><h3>Q2. 说说理由。</h3><textarea name="Q2" rows="2"></textarea></div>
<button class="submit-btn" onclick="checkAnswers()">提交答案</button>
<button id="evaluate-btn" class="evaluate-btn" style="display:none" onclick="evaluateAnswers()">评估并录入错题本</button>`;

function makeTools() {
  // 走生产 runN 同一通道：BASE＋html-authoring 槽位（edit_html 已移出 BASE，见 tools.test.ts）
  return createAgentTools(
    "user1", TEST_DIR,
    undefined, undefined, undefined, undefined, undefined, undefined, undefined,
    undefined,
    undefined, // learningModelOverride
    undefined, // selectedNodeId
    {
      batchJobDeps: { userId: "user1", dataDir: TEST_DIR, llmConfig: {} },
      toolGroups: ["html-authoring"],
      withActivateSkillTool: false,
    },
  );
}

/**
 * P0-1 门：先读后写。quiz 契约用例的 edit_html 调用前先 search 建观察
 * （生产链路模型本就先读后写；门只验"读过"，不改变契约判定本身）。
 */
async function observeForEdit(
  tools: ReturnType<typeof makeTools>,
  nodeId: string,
  query: string,
): Promise<void> {
  const searched = await tools.search_html.execute!({ node_id: nodeId, query });
  assert.equal(searched.success, true, `观察前置 search 应成功，实际: ${searched.display}`);
}

function nodeJsonPath(nodeId: string): string {
  return path.join(TEST_DIR, "user1", "nodes", nodeId, "node.json");
}

function htmlPath(nodeId: string, file?: string): string {
  return path.join(TEST_DIR, "user1", "nodes", nodeId, file ?? `${nodeId}.html`);
}

function pageGenInput(nodeId: string): SubAgentRunInput {
  return {
    taskId: "pg-qc-1",
    type: "page-gen",
    description: "生成练习页",
    inputs: { parentId: "math", nodeId, constraints: { node_type: "page:quiz" } },
    ctx: { userId: "user1", dataDir: TEST_DIR },
    model: createMockModel({ text: "done" }),
    runtime: { selfCheckMode: "off" },
  };
}

// Raw tool executors in this file assert legacy compat quiz-contract behavior
// without an Agent turn observation context; domain observation is covered by
// stage2 / E2 tests. Pin this file to compat explicitly.
const previousConcurrencyMode = process.env.KW_CONCURRENCY_MODE;
before(() => {
  process.env.KW_CONCURRENCY_MODE = "compat";
  // Tools intentionally return before profile reconciliation finishes. Track
  // the real work so fixture deletion cannot remove an active journal payload.
  mock.method(ProfileService.prototype, "reconcileProfile", function (
    this: ProfileService,
    ...args: Parameters<ProfileService["reconcileProfile"]>
  ) {
    const pending = reconcileProfile.apply(this, args);
    pendingReconciles.add(pending);
    void pending.then(
      () => pendingReconciles.delete(pending),
      () => pendingReconciles.delete(pending),
    );
    return pending;
  });
});
after(() => {
  mock.restoreAll();
  if (previousConcurrencyMode === undefined) delete process.env.KW_CONCURRENCY_MODE;
  else process.env.KW_CONCURRENCY_MODE = previousConcurrencyMode;
});

describe("题页结构契约入口校验", () => {
  beforeEach(async () => {
    await removeDirWithRetry(TEST_DIR);
    await new MapService(TEST_DIR).initUser("user1", [{ id: "math", label: "数学" }]);
  });

  afterEach(async () => {
    await drainProfileReconciles();
    await removeDirWithRetry(TEST_DIR);
  });

  it("create_node 建 page:quiz 但正文零 data-q-id → 必须拒绝且不落盘", async () => {
    const tools = makeTools();
    const result = await tools.create_node.execute!({
      node_id: "math-special-exercise",
      node_label: "特殊小数练习",
      parent_id: "math",
      node_type: "page:quiz",
      html: EXERCISE_BAD_BODY,
    });

    assert.equal(result.success, false, "题页零 data-q-id 必须拒绝建页");
    assert.match(result.display ?? "", /data-q-id/, "拒绝信息必须点名缺失 data-q-id");
    assert.match(result.display ?? "", /activate_skill\(quiz\)/, "拒绝信息必须给出恢复指引");
    assert.equal(await fse.pathExists(nodeJsonPath("math-special-exercise")), false, "拒绝后不得落盘");
  });

  it("create_node 建 page:quiz 但正文零 data-q-id → 必须拒绝", async () => {
    const tools = makeTools();
    const result = await tools.create_node.execute!({
      node_id: "math-special-quiz",
      node_label: "特殊小数考试",
      parent_id: "math",
      node_type: "page:quiz",
      html: "<h1>考试</h1><div class=\"q\">第一题</div>",
    });

    assert.equal(result.success, false);
    assert.equal(await fse.pathExists(nodeJsonPath("math-special-quiz")), false);
  });

  it("update_node 给已存在的 page:quiz 写入零 data-q-id 正文 → 必须拒绝且原文件不变", async () => {
    const tools = makeTools();
    const created = await tools.create_node.execute!({
      node_id: "math-keep-exercise",
      node_label: "保持练习",
      parent_id: "math",
      node_type: "page:quiz",
      html: QUIZ_GOOD_BODY,
    });
    assert.equal(created.success, true, "前置：合规题页应建页成功");
    const before = await fse.readFile(htmlPath("math-keep-exercise"), "utf-8");

    const result = await tools.update_node.execute!({
      node_id: "math-keep-exercise",
      html: EXERCISE_BAD_BODY,
    });

    assert.equal(result.success, false, "坏正文更新必须拒绝");
    assert.equal(await fse.readFile(htmlPath("math-keep-exercise"), "utf-8"), before, "拒绝后原文件字节不变");
  });

  it("update_node 把 intro 页改体裁为 exercise ＋坏正文 → 必须拒绝", async () => {
    const tools = makeTools();
    const created = await tools.create_node.execute!({
      node_id: "math-change-type",
      node_label: "改体裁",
      parent_id: "math",
      node_type: "page:intro",
      html: "<h1>讲解</h1><p>内容</p>",
    });
    assert.equal(created.success, true);

    const result = await tools.update_node.execute!({
      node_id: "math-change-type",
      node_type: "page:quiz",
      html: EXERCISE_BAD_BODY,
    });

    assert.equal(result.success, false, "体裁转移＋坏正文必须拒绝");
    const node = await new MapService(TEST_DIR).readNode("user1", "math-change-type");
    assert.equal(node.node_type, "page:intro", "拒绝后体裁不得变更");
  });

  it("page-gen wrapper 建 page:quiz 用零 data-q-id 正文 → 必须拒绝", async () => {
    const tools = pageGenSpec.buildTools(pageGenInput("math-pg-exercise"));
    const createNode = tools.create_node as unknown as {
      execute: (args: Record<string, unknown>) => Promise<string>;
    };
    const result = await createNode.execute({
      parent_id: "math",
      node_id: "math-pg-exercise",
      label: "批量练习",
      node_type: "page:quiz",
      html: "<h1>练习</h1><div class=\"q\">题</div>",
    });

    assert.match(result, /data-q-id/, `应拒绝并点名 data-q-id，实际: ${result.slice(0, 200)}`);
    assert.equal(await fse.pathExists(path.join(TEST_DIR, "user1", "nodes", "math-pg-exercise", "node.json")), false);
  });

  it("主链路 edit_html 在 page:quiz 节点覆盖 checkAnswers → 必须拒绝", async () => {
    const tools = makeTools();
    const created = await tools.create_node.execute!({
      node_id: "math-edit-quiz",
      node_label: "编辑考试",
      parent_id: "math",
      node_type: "page:quiz",
      html: QUIZ_GOOD_BODY,
    });
    assert.equal(created.success, true);

    await observeForEdit(tools, "math-edit-quiz", "特殊小数");
    const result = await tools.edit_html.execute!({
      node_id: "math-edit-quiz",
      old_string: "<h1>特殊小数与分数互化·完整考试</h1>",
      new_string: "<h1>特殊小数与分数互化·完整考试</h1><script>function checkAnswers() { return 1; }</script>",
    });

    assert.equal(result.success, false, "覆盖核心函数必须拒绝");
    assert.match(result.display ?? "", /checkAnswers/);
  });

  it("合规题页 create_node 成功（开放题无 data-answer 照样过）", async () => {
    const tools = makeTools();
    const result = await tools.create_node.execute!({
      node_id: "math-good-quiz",
      node_label: "合规考试",
      parent_id: "math",
      node_type: "page:quiz",
      html: QUIZ_GOOD_BODY,
    });

    assert.equal(result.success, true);
    const disk = await fse.readFile(htmlPath("math-good-quiz"), "utf-8");
    assert.ok(disk.includes('data-q-id="Q1"'), "正文应原样落盘");
  });

  it("page:intro 传任意 html 不受契约影响", async () => {
    const tools = makeTools();
    const result = await tools.create_node.execute!({
      node_id: "math-free-intro",
      node_label: "自由讲解",
      parent_id: "math",
      node_type: "page:intro",
      html: "<h1>讲解</h1><div class=\"q\">巧合文本</div>",
    });

    assert.equal(result.success, true);
  });

  it("无 html 的纯元数据 update_node 不受契约影响", async () => {
    const tools = makeTools();
    await tools.create_node.execute!({
      node_id: "math-meta-quiz",
      node_label: "元数据",
      parent_id: "math",
      node_type: "page:quiz",
      html: QUIZ_GOOD_BODY,
    });

    const result = await tools.update_node.execute!({
      node_id: "math-meta-quiz",
      label: "元数据改名",
    });

    assert.equal(result.success, true);
  });

  it("主链路 edit_html 在题页改 CSS 成功", async () => {
    const tools = makeTools();
    await tools.create_node.execute!({
      node_id: "math-css-quiz",
      node_label: "样式考试",
      parent_id: "math",
      node_type: "page:quiz",
      html: QUIZ_GOOD_BODY,
    });

    await observeForEdit(tools, "math-css-quiz", "特殊小数");
    const result = await tools.edit_html.execute!({
      node_id: "math-css-quiz",
      old_string: "<h1>特殊小数与分数互化·完整考试</h1>",
      new_string: "<h1>特殊小数与分数互化·完整考试（修订版）</h1>",
    });

    assert.equal(result.success, true);
  });

  it("主链路 edit_html 在非题页覆盖 checkAnswers 成功（守卫不激活）", async () => {
    const tools = makeTools();
    await tools.create_node.execute!({
      node_id: "math-plain-intro",
      node_label: "普通讲解",
      parent_id: "math",
      node_type: "page:intro",
      html: "<h1>讲解</h1><p>内容</p>",
    });

    await observeForEdit(tools, "math-plain-intro", "内容");
    const result = await tools.edit_html.execute!({
      node_id: "math-plain-intro",
      old_string: "<p>内容</p>",
      new_string: "<p>内容</p><script>function checkAnswers() { return 1; }</script>",
    });

    assert.equal(result.success, true, "非题页不受守卫约束");
  });

  it("同一拒绝调用执行两次仍拒绝且无落盘（幂等）", async () => {
    const tools = makeTools();
    const args = {
      node_id: "math-twice-exercise",
      node_label: "两次练习",
      parent_id: "math",
      node_type: "page:quiz",
      html: EXERCISE_BAD_BODY,
    };

    assert.equal((await tools.create_node.execute!(args)).success, false);
    assert.equal((await tools.create_node.execute!(args)).success, false);
    assert.equal(await fse.pathExists(nodeJsonPath("math-twice-exercise")), false);
  });

  it("update_node 纯改体裁 intro→exercise 但盘上正文零题 → 必须拒绝且体裁不变（隔离评审 S1）", async () => {
    const tools = makeTools();
    const created = await tools.create_node.execute!({
      node_id: "math-type-only-bad",
      node_label: "纯改体裁坏",
      parent_id: "math",
      node_type: "page:intro",
      html: "<h1>讲解</h1><p>内容</p>",
    });
    assert.equal(created.success, true);

    const result = await tools.update_node.execute!({
      node_id: "math-type-only-bad",
      node_type: "page:quiz",
    });

    assert.equal(result.success, false, "体裁转 quiz 但盘上正文零题，必须拒绝");
    assert.match(result.display ?? "", /data-q-id/);
    const node = await new MapService(TEST_DIR).readNode("user1", "math-type-only-bad");
    assert.equal(node.node_type, "page:intro", "拒绝后体裁不得变更");
  });

  it("update_node 纯改体裁 intro→exercise 且盘上正文已有题 → 放行（隔离评审 S1b）", async () => {
    const tools = makeTools();
    await tools.create_node.execute!({
      node_id: "math-type-only-good",
      node_label: "纯改体裁好",
      parent_id: "math",
      node_type: "page:intro",
      html: QUIZ_GOOD_BODY,
    });

    const result = await tools.update_node.execute!({
      node_id: "math-type-only-good",
      node_type: "page:quiz",
    });

    assert.equal(result.success, true, "盘上正文已有题，转体裁应放行");
    const node = await new MapService(TEST_DIR).readNode("user1", "math-type-only-good");
    assert.equal(node.node_type, "page:quiz");
  });

  it("page-gen edit_html 删光全部 data-q-id → 必须拒绝且盘上正文不变（隔离评审 S2）", async () => {
    const tools = pageGenSpec.buildTools(pageGenInput("math-pg-edit-guard"));
    const createNode = tools.create_node as unknown as {
      execute: (args: Record<string, unknown>) => Promise<string>;
    };
    const editHtml = tools.edit_html as unknown as {
      execute: (args: Record<string, unknown>) => Promise<string>;
    };
    const r1 = await createNode.execute({
      parent_id: "math",
      node_id: "math-pg-edit-guard",
      label: "编辑守卫",
      node_type: "page:quiz",
      html: QUIZ_GOOD_BODY,
    });
    assert.match(r1, /已创建/);
    const before = await fse.readFile(htmlPath("math-pg-edit-guard"), "utf-8");

    const r2 = await editHtml.execute({
      old_string: "data-q-id",
      new_string: "data-qid",
      replace_all: true,
    });

    assert.match(r2, /编辑被拒绝/, `删题编辑应被契约拒绝，实际: ${r2.slice(0, 200)}`);
    assert.match(r2, /题页结构校验失败/);
    assert.match(r2, /data-q-id/);
    assert.equal(await fse.readFile(htmlPath("math-pg-edit-guard"), "utf-8"), before, "拒绝后盘上正文不变");
  });

  it("page-gen create 在 spec 未声明体裁时按 intro 放行（undefined 不误拦）", async () => {
    const input = pageGenInput("math-pg-untyped");
    input.inputs = { parentId: "math", nodeId: "math-pg-untyped", constraints: {} };
    const tools = pageGenSpec.buildTools(input);
    const createNode = tools.create_node as unknown as {
      execute: (args: Record<string, unknown>) => Promise<string>;
    };
    const result = await createNode.execute({
      parent_id: "math",
      node_id: "math-pg-untyped",
      label: "无体裁",
      html: "<h1>讲解</h1><p>内容</p>",
    });

    assert.match(result, /已创建/, `非题页不得被契约拦截，实际: ${result.slice(0, 200)}`);
    const node = await new MapService(TEST_DIR).readNode("user1", "math-pg-untyped");
    assert.ok(
      node.node_type !== "page:quiz" && node.node_type !== "page:quiz",
      `spec 未声明体裁时 effective 类型非题页，契约不触发（实际: ${node.node_type}）`,
    );
  });

  it("主链路 edit_html 在 node.json 缺 node_type 时跳过守卫不崩溃（类型安全）", async () => {
    const tools = makeTools();
    await tools.create_node.execute!({
      node_id: "math-untyped-edit",
      node_label: "无类型编辑",
      parent_id: "math",
      node_type: "page:quiz",
      html: QUIZ_GOOD_BODY,
    });
    const njPath = nodeJsonPath("math-untyped-edit");
    const nj = await fse.readJson(njPath) as Record<string, unknown>;
    delete nj.node_type;
    await fse.writeJson(njPath, nj);

    await observeForEdit(tools, "math-untyped-edit", "特殊小数");
    const result = await tools.edit_html.execute!({
      node_id: "math-untyped-edit",
      old_string: "<h1>特殊小数与分数互化·完整考试</h1>",
      new_string: "<h1>特殊小数与分数互化·完整考试（修订版）</h1>",
    });

    assert.equal(result.success, true, "类型未知时守卫跳过、编辑照常成功");
  });

  it("主链路 edit_html 在 node.json node_type 被污染为非字符串时不崩溃且下游拒写（类型安全）", async () => {
    const tools = makeTools();
    await tools.create_node.execute!({
      node_id: "math-corrupt-type",
      node_label: "污染类型",
      parent_id: "math",
      node_type: "page:quiz",
      html: QUIZ_GOOD_BODY,
    });
    const njPath = nodeJsonPath("math-corrupt-type");
    const nj = await fse.readJson(njPath) as Record<string, unknown>;
    nj.node_type = 123;
    await fse.writeJson(njPath, nj);

    // 守卫 isQuizNode(123) 视为非题页跳过（不抛错）；下游持久层 zod 拒写污染数据。
    // 关键：返回规整 ToolResult（非抛错）。注：此断言只锁"不崩溃＋最终 success=false"，
    // 不锁字节不变——已腐坏 node.json 上的部分写是 map-service 既有行为（评审范围外，见报告）。
    // P0-1 门：node.json 污染后 search 因 readNode zod 失败建不了观察（search 先读节点元数据），
    // 门按 FS_NOT_OBSERVED 拒绝，同样 fail-closed。断言锁"门不崩溃＋最终 success=false"，
    // display 二选一（门拒绝 / 下游拒写），与"不崩溃"主旨一致。
    await observeForEdit(tools, "math-corrupt-type", "特殊小数").catch(() => undefined);
    const result = await tools.edit_html.execute!({
      node_id: "math-corrupt-type",
      old_string: "<h1>特殊小数与分数互化·完整考试</h1>",
      new_string: "<h1>特殊小数与分数互化·完整考试（修订版）</h1>",
    });

    assert.equal(result.success, false, "污染数据应被 fail-closed 拒写（门或下游）");
    assert.match(result.display ?? "", /node_type|FS_NOT_OBSERVED|先用 search_html/);
  });
});
