/**
 * page-gen-spec.test.ts — page-gen spec 骨架单测（S7c）。
 *
 * S7c 只验证 spec 结构（注册/buildTools 工具集/buildSystemPrompt 含流程提示），
 * 不跑真实 LLM 生成（那是 S7d 端到端的事）。
 */

import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { pageGenSpec } from "./page-gen-spec.js";
import { getSubAgentSpec } from "./registry.js";
import { createMockModel } from "../mock-llm.js";
import { runSubAgentLoop } from "./runner.js";
import type { SubAgentRunInput } from "./types.js";
import path from "node:path";
import fse from "fs-extra";
import { removeDirWithRetry } from "../../_test-utils.js";
import { MapService } from "../../services/map-service.js";
import { tool as aiTool, zodSchema } from "ai";
import { z } from "zod";

const TEST_DIR = path.join(process.cwd(), `data-test-pagegen-spec-${process.pid}`);

function buildInput(overrides?: Partial<SubAgentRunInput>): SubAgentRunInput {
  return {
    taskId: "pg-1",
    type: "page-gen",
    description: "生成分数介绍页",
    inputs: { parentId: "math", nodeId: "math-fraction-intro" },
    ctx: { userId: "u1", dataDir: TEST_DIR },
    model: createMockModel({ text: "done" }),
    runtime: { selfCheckMode: "auto" },
    ...overrides,
  };
}

/** 造一个带 HTML（含 <style> 块）的节点，供 get_node include_style 测试 */
async function setupNodeWithStyle(userId: string, nodeId: string): Promise<void> {
  const nodeDir = path.join(TEST_DIR, userId, "nodes", nodeId);
  await fse.ensureDir(nodeDir);
  const html = `<!DOCTYPE html><html><head><title>${nodeId}</title>
<style>
  body { background: #1a1a2e; color: #eee; }
  .card { backdrop-filter: blur(4px); background: rgba(255,255,255,0.1); }
</style>
</head>
<body>
  <div class="card"><h1>${nodeId} 介绍</h1><p>内容段落</p></div>
</body></html>`;
  await fse.writeFile(path.join(nodeDir, `${nodeId}.html`), html);
  await fse.writeJson(path.join(nodeDir, "node.json"), {
    id: nodeId, label: nodeId, parent: "root", children: [],
    status: "need_review", node_type: "page:intro", html_files: [`${nodeId}.html`],
  });
}

describe("page-gen spec (S7c 骨架)", () => {
  beforeEach(async () => { await removeDirWithRetry(TEST_DIR); });
  afterEach(async () => { await removeDirWithRetry(TEST_DIR); });

  it("spec 已注册到 registry，type=page-gen", () => {
    const spec = getSubAgentSpec("page-gen");
    assert.ok(spec, "page-gen spec 应已注册");
    assert.equal(spec?.type, "page-gen");
  });

  it("spec 基本字段：maxSteps=500 / readOnly=false / callType=SUBAGENT_PAGE_GEN", () => {
    assert.equal(pageGenSpec.maxSteps, 500);
    assert.equal(pageGenSpec.readOnly, false);
    assert.equal(pageGenSpec.callType, "SUBAGENT_PAGE_GEN");
    assert.equal(pageGenSpec.toolNameForTiming, "page_gen");
    assert.equal(pageGenSpec.thinkingMode, undefined, "page-gen 需思考，不禁用");
    assert.equal(pageGenSpec.allowNesting, true, "S9b-2：page-gen 支持 dispatch_child");
  });

  it("页面生成超过旧的 25 步后仍可继续并正常结束", async () => {
    const calls: number[] = [];
    const schema = z.object({ index: z.number() });
    const rounds = Array.from({ length: 26 }, (_, index) => ({
      toolCalls: [{ toolName: "echo", args: { index } }],
    }));
    const model = createMockModel({ multiRound: [...rounds, { text: "页面已完成" }] });
    const spec = {
      ...pageGenSpec,
      wantsClassifier: false,
      buildTools: () => ({
        echo: aiTool({
          inputSchema: zodSchema(schema),
          execute: async ({ index }: z.infer<typeof schema>) => { calls.push(index); return "ok"; },
        }),
      }),
    };
    const result = await runSubAgentLoop(buildInput({ model }), spec);
    assert.equal(calls.length, 26);
    assert.equal(result.metrics.steps, 27);
    assert.equal(result.report, "页面已完成");
  });

  it("buildSystemPrompt 含 plan→create→edit→self_check 流程 + 派 animation-gen 段落", () => {
    const prompt = pageGenSpec.buildSystemPrompt(buildInput());
    assert.ok(prompt.includes("plan"), "prompt 应含 plan 阶段");
    assert.ok(prompt.includes("create"), "prompt 应含 create 阶段");
    assert.ok(prompt.includes("edit"), "prompt 应含 edit 阶段");
    assert.ok(prompt.includes("self_check"), "prompt 应含 self_check 阶段");
    assert.ok(prompt.includes("animation-container"), "prompt 应提 animation-container CSS 类");
    assert.ok(prompt.includes("dispatch_child"), "S9b-2：prompt 应教何时派 animation-gen");
    assert.ok(prompt.includes("animation-gen"), "prompt 应提 animation-gen 子任务类型");
  });

  it("buildSystemPrompt 告知答题状态持久化 + 清除按钮（页面含测试/练习时）", () => {
    const prompt = pageGenSpec.buildSystemPrompt(buildInput());
    assert.ok(prompt.includes("clearQuizState()"), "prompt 应提 clearQuizState() 清除按钮钩子");
    assert.ok(prompt.includes("localStorage"), "prompt 应说明答题状态持久化到 localStorage");
  });

  it("buildUserPrompt 含父节点 + 节点 ID + 验收标准", () => {
    const prompt = pageGenSpec.buildUserPrompt(buildInput({
      acceptanceCriteria: ["页面含动画", "公式正确"],
    }));
    assert.ok(prompt.includes("math-fraction-intro"), "应含节点 ID");
    assert.ok(prompt.includes("math"), "应含父节点");
    assert.ok(prompt.includes("页面含动画"), "应含验收标准");
  });

  // ===========================================================================
  // B2/B3：buildUserPrompt 注入 styleSpec + styleReferenceNodeId（风格一致性）
  // ===========================================================================

  it("B2: buildUserPrompt 注入 inputs.constraints.styleSpec", () => {
    const prompt = pageGenSpec.buildUserPrompt(buildInput({
      inputs: {
        parentId: "math", nodeId: "math-fraction-intro",
        constraints: { styleSpec: "深色宇宙背景，配色 #1a1a2e，卡片用半透明玻璃态" },
      },
    }));
    assert.ok(prompt.includes("风格规格") || prompt.includes("风格"), "应含风格规格段");
    assert.ok(prompt.includes("#1a1a2e"), "应含 styleSpec 配色内容");
    assert.ok(prompt.includes("深色宇宙背景"), "应含 styleSpec 文本");
  });

  it("B3: buildUserPrompt 注入 styleReferenceNodeId 指令（提示 get_node include_style）", () => {
    const prompt = pageGenSpec.buildUserPrompt(buildInput({
      inputs: {
        parentId: "math", nodeId: "math-fraction-intro",
        constraints: { styleReferenceNodeId: "solar-system" },
      },
    }));
    assert.ok(prompt.includes("solar-system"), "应含 styleReferenceNodeId");
    assert.ok(prompt.includes("get_node"), "应提示用 get_node 读基准");
    assert.ok(prompt.includes("include_style"), "应提示 include_style=true");
  });

  it("B2/B3: 无 constraints 时 buildUserPrompt 不注入风格段（不回归）", () => {
    const prompt = pageGenSpec.buildUserPrompt(buildInput());
    assert.ok(!prompt.includes("风格规格"), "无 styleSpec 时不应有风格规格段");
    assert.ok(!prompt.includes("styleReferenceNodeId"), "无 styleReferenceNodeId 时不应有参考指令");
  });

  // ===========================================================================
  // D1：题页分支（page:exercise / page:quiz）——「批量出题偏简单」的修复处
  //
  // 修复前：page-gen 跑在独立 turn，**看不到** quiz Skill 的题页规范，
  // 用户没提要求时就是随手出几道简单题；这里锁住规范 + 难度档位确实进了 prompt。
  // ===========================================================================

  const quizInput = (constraints: Record<string, unknown>): Partial<SubAgentRunInput> => ({
    inputs: { parentId: "math", nodeId: "math-fraction-exercise-basic", constraints },
  });

  it("D1: 题页注入题页规范（data-q-id / data-answer / data-explanation / 提交按钮）", () => {
    const prompt = pageGenSpec.buildUserPrompt(buildInput(quizInput({ node_type: "page:exercise" })));
    assert.ok(prompt.includes("本页题页规范"), "题页应注入规范段");
    assert.ok(prompt.includes("data-q-id"), "应含题号标识规范");
    assert.ok(prompt.includes("data-answer"), "应含答案键规范");
    assert.ok(prompt.includes("data-explanation"), "应含解析规范");
    assert.ok(prompt.includes("checkAnswers()"), "应含提交按钮");
  });

  it("D1: page:quiz 同样注入规范（与 page:exercise 同一分支）", () => {
    const prompt = pageGenSpec.buildUserPrompt(buildInput(quizInput({ node_type: "page:quiz" })));
    assert.ok(prompt.includes("本页题页规范"), "测验页应注入规范段");
  });

  it("D1: 介绍页不注入题页规范（不浪费 token、不污染讲解页）", () => {
    const prompt = pageGenSpec.buildUserPrompt(buildInput());
    assert.ok(!prompt.includes("本页题页规范"), "非题页不应有题页规范段");
    assert.ok(!prompt.includes("data-q-id"), "非题页不应出现题号标识");
  });

  it("D1: constraints.difficulty 决定本页档位，且写明不混档", () => {
    const cases: Array<[string, string]> = [
      ["basic", "基础"],
      ["intermediate", "中等"],
      ["advanced", "难"],
      ["challenge", "挑战"],
    ];
    for (const [value, label] of cases) {
      const prompt = pageGenSpec.buildUserPrompt(buildInput(quizInput({ node_type: "page:exercise", difficulty: value })));
      assert.ok(prompt.includes(`本页难度档位：${label}`), `difficulty=${value} 应定档到「${label}」`);
      assert.ok(prompt.includes("不要混入其它档"), `difficulty=${value} 应写明不混档`);
    }
  });

  it("D1: 档位缺省时禁止回落最简单档（默认偏简单的病根）", () => {
    const noDifficulty = pageGenSpec.buildUserPrompt(buildInput(quizInput({ node_type: "page:exercise" })));
    assert.ok(noDifficulty.includes("本页难度档位：未定"), "缺档位应显式标未定");
    assert.match(noDifficulty, /禁止默认按最简单的档出题/, "应禁止默认最简单");

    // 解析不出档位（如 planner 填了乱码）也不能悄悄钉 basic
    const junk = pageGenSpec.buildUserPrompt(buildInput(quizInput({ node_type: "page:exercise", difficulty: "随便" })));
    assert.ok(junk.includes("本页难度档位：未定"), `乱值应回落未定而非 basic，实际:\n${junk.slice(0, 400)}`);
  });

  it("D1: 难度档位带推理/易错题/跨领域应用题要求（用户原话诉求）", () => {
    const advanced = pageGenSpec.buildUserPrompt(buildInput(quizInput({ node_type: "page:exercise", difficulty: "advanced" })));
    const challenge = pageGenSpec.buildUserPrompt(buildInput(quizInput({ node_type: "page:exercise", difficulty: "challenge" })));
    assert.match(advanced, /易错题/, "难档应要求易错题");
    assert.match(challenge, /跨领域应用题/, "挑战档应要求跨领域应用题");
    assert.match(challenge, /易错题/, "挑战档应要求易错题");
  });

  it("D1: node_type 进 prompt（题页曾因缺省落成 page:intro）", () => {
    const quiz = pageGenSpec.buildUserPrompt(buildInput(quizInput({ node_type: "page:exercise" })));
    assert.match(quiz, /页面类型 node_type：page:exercise/, "应显式给出页面类型");
    assert.match(quiz, /不要填默认的 page:intro/, "题页应警示不要用默认 intro");

    const intro = pageGenSpec.buildUserPrompt(buildInput());
    assert.match(intro, /页面类型 node_type：page:intro（调用方未指定）/, "未指定时应有兜底说明");
  });

  it("D1: system prompt 交代题页规范与不混档（防子 agent 忽略 user prompt 段落）", () => {
    const prompt = pageGenSpec.buildSystemPrompt(buildInput());
    assert.ok(prompt.includes("本页题页规范"), "system prompt 应指向题页规范段");
    assert.match(prompt, /随手出几道简单题/, "应点名「偏简单」这个失败模式");
    assert.match(prompt, /不要把简单档或挑战档的题混进来/, "应要求按档位出题");
  });

  it("buildTools 返回 6 工具（selfCheckMode=auto 时含 self_check）", () => {
    const tools = pageGenSpec.buildTools(buildInput({ runtime: { selfCheckMode: "auto" } }));
    const toolNames = Object.keys(tools);
    assert.ok(tools.get_node, "应含 get_node");
    assert.ok(tools.create_node, "应含 create_node");
    assert.ok(tools.edit_html, "应含 edit_html");
    assert.ok(tools.search_html, "应含 search_html");
    assert.ok(tools.read_html_range, "应含 read_html_range");
    assert.ok(tools.self_check, "selfCheckMode=auto 时应含 self_check");
  });

  it("buildTools selfCheckMode=off 时不注册 self_check", () => {
    const tools = pageGenSpec.buildTools(buildInput({ runtime: { selfCheckMode: "off" } }));
    assert.ok(!tools.self_check, "selfCheckMode=off 时不应有 self_check");
    assert.ok(tools.get_node, "其他工具仍应有");
  });

  it("buildTools 有 batchId 时注册 dispatch_child（S9b-2）", () => {
    const tools = pageGenSpec.buildTools(buildInput({ batchId: "batch-1" }));
    assert.ok(tools.dispatch_child, "有 batchId 时应注册 dispatch_child");
  });

  it("buildTools 无 batchId 时不注册 dispatch_child（非嵌套场景）", () => {
    const tools = pageGenSpec.buildTools(buildInput());
    assert.ok(!tools.dispatch_child, "无 batchId 时不注册 dispatch_child");
  });

  it("runtime 缺 selfCheckMode → 回落默认 auto（嵌套直调不再抛错）", () => {
    // 曾断言抛错（旧行为）；方向 B 决策后改为回落，与 animation-gen 对齐。
    const tools = pageGenSpec.buildTools(buildInput({ runtime: {} }));
    assert.ok(tools.create_node, "回落后工具集应正常返回");
    assert.ok(tools.self_check, "回落 auto 应注册 self_check");
  });

  it("嵌套直调无 runtime 应回落默认 auto 而非抛错（dispatch_child 路径）", () => {
    // dispatch_child 直调 runSubAgent 不填 runtime（见 dispatch-child-tool.ts:252）。
    // 今天这里抛错 → 嵌套 page-gen 100% 秒失败。期望：回落 auto（与 animation-gen 对齐）。
    const tools = pageGenSpec.buildTools(buildInput({ runtime: undefined }));
    assert.ok(tools.create_node, "回落后工具集应正常返回（含 create_node）");
    assert.ok(tools.self_check, "回落 auto 应注册 self_check（与 auto 行为一致）");
  });

  // ===========================================================================
  // B3：get_node include_style 返回基准页 CSS + body 骨架（风格参考）
  // ===========================================================================

  it("B3: get_node include_style=true 返回 CSS + body 骨架", async () => {
    await setupNodeWithStyle("u1", "ref-page");
    const tools = pageGenSpec.buildTools(buildInput());
    const getNode = tools.get_node as { execute: (args: unknown) => Promise<string> };
    // include_style=true 时应返回 HTML 里的 <style> 内容 + body 骨架
    const result = await getNode.execute({ node_id: "ref-page", include_style: true });
    assert.ok(result.includes("#1a1a2e"), "应含 CSS 配色内容");
    assert.ok(result.includes(".card"), "应含 CSS 类名");
    assert.ok(result.includes("backdrop-filter"), "应含 CSS 规则");
    assert.ok(result.includes("ref-page 介绍"), "应含 body 骨架标题");
  });

  it("B3: get_node 不传 include_style 时只返回 node.json 摘要（不读 HTML，不回归）", async () => {
    await setupNodeWithStyle("u1", "ref-page2");
    const tools = pageGenSpec.buildTools(buildInput());
    const getNode = tools.get_node as { execute: (args: unknown) => Promise<string> };
    const result = await getNode.execute({ node_id: "ref-page2" });
    assert.ok(result.includes("ref-page2"), "应含节点 ID");
    assert.ok(result.includes("label"), "应含 label 摘要");
    assert.ok(!result.includes("#1a1a2e"), "不含 include_style 时不应返回 CSS 内容");
  });

  it("B3: get_node node_id 非法（含路径遍历）时返回失败不读文件", async () => {
    const tools = pageGenSpec.buildTools(buildInput());
    const getNode = tools.get_node as { execute: (args: unknown) => Promise<string> };
    const result = await getNode.execute({ node_id: "../../etc/passwd", include_style: true });
    assert.ok(result.includes("非法"), `应返回格式非法提示，实际: ${result}`);
    // 没有进入读 HTML 分支（不返回风格参考段），证明校验在 readNode/readFile 前拦截
    assert.ok(!result.includes("基准页风格参考"), `非法 node_id 不应进入读 HTML 分支，实际: ${result}`);
    // 路径遍历的目标文件不应被读取（/etc/passwd 不存在于此测试环境，但确保没返回其内容）
    assert.ok(!result.includes("root:"), "不应读到遍历路径的文件内容");
  });

  it("B3: get_node include_style 时 CSS 超大被截断", async () => {
    // 造一个含超大 CSS（>5000 字符）的节点
    const nodeDir = path.join(TEST_DIR, "u1", "nodes", "big-css");
    await fse.ensureDir(nodeDir);
    const bigCss = "body { background: #1a1a2e; }\n" + ".x { padding: 0; }\n".repeat(600); // 远超 5000
    const html = `<!DOCTYPE html><html><head><title>big</title><style>${bigCss}</style></head><body><h1>big</h1></body></html>`;
    await fse.writeFile(path.join(nodeDir, "big-css.html"), html);
    await fse.writeJson(path.join(nodeDir, "node.json"), {
      id: "big-css", label: "big-css", parent: "root", children: [],
      status: "need_review", node_type: "page:intro", html_files: ["big-css.html"],
    });
    const tools = pageGenSpec.buildTools(buildInput());
    const getNode = tools.get_node as { execute: (args: unknown) => Promise<string> };
    const result = await getNode.execute({ node_id: "big-css", include_style: true });
    assert.ok(result.includes("CSS 截断"), `超大 CSS 应被截断提示，实际: ${result.slice(0, 100)}`);
  });

  it("P7: create_node node_id 非法时返回失败不创建节点", async () => {
    const tools = pageGenSpec.buildTools(buildInput());
    const createNode = tools.create_node as { execute: (args: unknown) => Promise<string> };
    const result = await createNode.execute({
      parent_id: "math", node_id: "BadID", label: "坏ID", node_type: "page:intro", html: "<p>x</p>",
    });
    assert.ok(result.includes("失败") || result.includes("非法"), `非法 node_id 应失败，实际: ${result}`);
    // 节点不应被创建
    assert.ok(!await fse.pathExists(path.join(TEST_DIR, "u1", "nodes", "BadID", "node.json")), "非法 ID 不应落盘");
  });

  it("runner 能驱动 page-gen spec（stub LLM 直接返回文本）", async () => {
    // 验证 spec 能被 runner 消费（不抛类型/运行时错误）
    const model = createMockModel({ text: "页面生成完成" });
    const result = await runSubAgentLoop(buildInput({ model }), pageGenSpec);
    assert.equal(result.status, "completed");
    assert.ok(result.report.includes("页面生成完成"));
  });

  // ===========================================================================
  // V1-R2：create_node id 强制 + 真实上报（防自创 id 分叉/翻倍）
  // ===========================================================================

  it("V1R2: create_node 自创 id 被拒（非 spec/parent），不落盘", async () => {
    await new MapService(TEST_DIR).initUser("u1", [{ id: "math", label: "数学" }]);
    const tools = pageGenSpec.buildTools(buildInput());
    const createNode = tools.create_node as { execute: (args: unknown) => Promise<string> };
    const result = await createNode.execute({
      parent_id: "math", node_id: "my-own-page", label: "自创页",
      node_type: "page:intro", html: "<p>x</p>",
    });
    assert.ok(result.includes("必须用任务指定"), `自创 id 应被拒，实际: ${result}`);
    assert.ok(!await fse.pathExists(path.join(TEST_DIR, "u1", "nodes", "my-own-page", "node.json")), "自创 ID 不应落盘");
  });

  it("V1R2: create_node 父占位 id 放行（父缺失自建场景）", async () => {
    await new MapService(TEST_DIR).initUser("u1", [{ id: "math", label: "数学" }]);
    const tools = pageGenSpec.buildTools(
      buildInput({ inputs: { parentId: "newparent", nodeId: "newpage" } }),
    );
    const createNode = tools.create_node as { execute: (args: unknown) => Promise<string> };
    const result = await createNode.execute({
      parent_id: "root", node_id: "newparent", label: "新学科",
      node_type: "page:intro", html: "<p>占位</p>",
    });
    assert.ok(result.includes("已创建"), `父占位应放行，实际: ${result}`);
  });

  it("V1R2: resultParser 上报真实创建（去重保序），零创建即零交付", async () => {
    assert.ok(pageGenSpec.resultParser, "page-gen 应有自定义 resultParser");
    const parse = (created: string[]) => pageGenSpec.resultParser!({
      text: "ok", usage: undefined, finishReason: "stop",
      input: buildInput({ runtime: { selfCheckMode: "auto", createdNodeIds: created } }),
      spec: pageGenSpec, stepCount: 1, durationMs: 5,
    });
    assert.deepEqual(parse(["a", "a", "b"]).artifacts.updatedNodeIds, ["a", "b"]);
    assert.deepEqual(parse([]).artifacts.updatedNodeIds, [], "零创建即零交付（review 铁律可开火）");
  });
});
