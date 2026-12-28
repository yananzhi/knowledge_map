import { describe, it } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import os from "node:os";
import fse from "fs-extra";
import { TestContext } from "./test-context.js";
import { executeAgentFlow, type SSEEvent } from "./agent-flow.js";
import { createMockModel, type MockLLMResponse } from "./mock-llm.js";
import { HTML_AUTHORING_RUNN_VARIANTS, resolveRunNVariants } from "./skills/html-authoring/variants.js";

const config = { protocol: "openai" as const, provider: "mock", model: "mock", api_key: "test-key", base_url: "http://localhost:1234/v1" };
const original = '<div class="animation-container"><svg width="160" height="60"><rect id="keep-blue" width="80" height="60" fill="blue"/></svg></div>';
const repaired = '<div class="animation-container" data-viz-intent="蓝色占长方形的一半" data-viz-kind="diagram"><svg width="160" height="60"><rect id="keep-blue" width="80" height="60" fill="blue"/></svg></div>';

describe("HTML validation production regression", () => {
  it("HTML 校验限定 single-file，视觉检查在两种模式均运行", async () => {
    for (const mode of ["simple", "single-file"] as const) {
      const dir = await fse.mkdtemp(path.join(os.tmpdir(), "kw-html-mode-"));
      const ctx = new TestContext(dir);
      await ctx.initUser("regression", [{ id: "math", label: "数学" }]);
      const nodeId = "math-mode-check";
      await ctx.mapService.addNode("regression", "math", { id: nodeId, label: "模式检查", parent: "math", children: [], relations: [], level: "general", tags: [], node_type: "page:intro" });
      await ctx.mapService.addHtmlFile("regression", nodeId, "bound.html", "<html><body><h1>旧标题</h1></body></html>");
      const main = createMockModel({ multiRound: [
        { toolCalls: [{ toolName: "activate_skill", args: { skill: "html-authoring", reason: "修改标题" } }] },
        { text: "进入编辑。" },
        { toolCalls: [{ toolName: "search_html", args: { node_id: nodeId, query: "旧标题" } }] },
        { toolCalls: [{ toolName: "edit_html", args: { node_id: nodeId, old_string: "旧标题", new_string: "新标题" } }] },
        { text: "完成" },
      ], subsequentResponse: { text: "完成" } });
      let checks = 0;
      let visual = 0;
      const session = await ctx.chatService.createSession("regression");
      for await (const _event of executeAgentFlow({ userId: "regression", selectedNodeId: nodeId, userMessage: "修改标题", dataDir: dir, llmConfig: config,
        modelOverride: main, skillBatch: true, introGenerationMode: mode, sessionId: session.id,
        htmlValidationSession: { inspect: async () => { checks++; return { nodeId, filename: "bound.html", status: "passed", rounds: 0, checks: 1, errors: [] }; } },
        visualReview: async () => { visual++; return ""; },
      })) { /* consume the actual production flow */ }
      assert.equal(checks, mode === "single-file" ? 2 : 0);
      assert.equal(visual, 1);
    }
  });
  it("always 页面审核仍要求视觉意图，缺省与校验一致", () => {
    for (const visualReviewMode of [undefined, "auto", "always"] as const) {
      const text = resolveRunNVariants(HTML_AUTHORING_RUNN_VARIANTS, { introGenerationMode: "single-file", reviewAnimationMode: "always", visualReviewMode });
      assert.ok(text.includes("review_page"));
      assert.equal(text.split("data-viz-intent").length - 1, 1);
    }
  });

  it("正常建页后缺意图必须调用修复并复验后再 done", { timeout: 90_000 }, async () => {
    const dir = await fse.mkdtemp(path.join(os.tmpdir(), "kw-html-flow-"));
    const ctx = new TestContext(dir);
    await ctx.initUser("regression", [{ id: "math", label: "数学" }]);
    const session = await ctx.chatService.createSession("regression");
    await ctx.chatService.updateSessionTitle("regression", session.id, "校验回归");
    const rounds: MockLLMResponse[] = [
      { toolCalls: [{ toolName: "activate_skill", args: { skill: "html-authoring", reason: "生成学习页" } }] },
      { text: "下一轮创建页面。" },
      { toolCalls: [{ toolName: "get_node", args: { node_id: "math" } }] },
      { toolCalls: [{ toolName: "create_node", args: { node_id: "math-paper-halves", node_label: "一张纸的一半", node_type: "page:intro", parent_id: "math", html: `<h1>一张纸的一半</h1>\n${original}` } }] },
      { text: "页面已写入。" },
    ];
    let repairCalls = 0;
    const main = createMockModel({ multiRound: rounds, subsequentResponse: { text: "完成" } });
    const fix = createMockModel({ multiRound: [
      { toolCalls: [{ toolName: "search_html", args: { query: "animation-container" } }] },
      { toolCalls: [{ toolName: "edit_html", args: { old_string: original, new_string: repaired } }] },
      { text: "已补充意图。" },
    ], onCallOptions: () => { repairCalls++; } });
    const events: SSEEvent[] = [];
    for await (const event of executeAgentFlow({ userId: "regression", selectedNodeId: "math", userMessage: "创建一张纸的一半学习页", dataDir: dir, llmConfig: config, modelOverride: main, introModelOverride: main, reviewModelOverride: fix, skillBatch: true, sessionId: session.id, introGenerationMode: "single-file", reviewAnimationMode: "always", visualReviewMode: "auto" })) events.push(event);
    const file = path.join(dir, "regression/nodes/math-paper-halves/math-paper-halves.html");
    assert.ok(await fse.pathExists(file), JSON.stringify(events.filter(e => e.type === "tool_call_end")));
    assert.ok((await fse.readFile(file, "utf8")).includes('data-viz-intent="蓝色占长方形的一半"'));
    assert.ok(repairCalls >= 2, "必须实际读写，不能只改已结束的 systemPrompt");
    assert.equal(await fse.pathExists(path.join(path.dirname(file), "_validation.json")), false);
    const final = events.findIndex(e => e.type === "html_validation_warning" && e.status === "fixed");
    assert.ok(final >= 0 && final < events.findIndex(e => e.type === "done"));
    assert.ok(!events.some(e => e.type === "html_validation_warning" && Array.isArray(e.errors) && e.errors.length > 0));
  });

  it("连续六次聊天编辑只初检一次；视觉修改后检查新版本", { timeout: 90_000 }, async () => {
    const dir = await fse.mkdtemp(path.join(os.tmpdir(), "kw-html-six-"));
    const ctx = new TestContext(dir);
    await ctx.initUser("regression", [{ id: "math", label: "数学" }]);
    const nodeId = "math-halves";
    await ctx.mapService.addNode("regression", "math", { id: nodeId, label: "一半", parent: "math", children: [], relations: [], level: "general", tags: [], node_type: "page:intro" });
    const head = '<head><title>保留 head</title><style>body{color:rgb(1,2,3)}</style></head>';
    await ctx.mapService.addHtmlFile("regression", nodeId, "bound.html", `<!doctype html><html>${head}<body><h1>标题 0</h1>${original}</body></html>`);
    const session = await ctx.chatService.createSession("regression");
    await ctx.chatService.updateSessionTitle("regression", session.id, "六次编辑");
    const rounds: MockLLMResponse[] = [
      { toolCalls: [{ toolName: "activate_skill", args: { skill: "html-authoring", reason: "修改学习页" } }] },
      { text: "进入页面编辑。" },
    ];
    for (let n = 0; n < 6; n++) {
      rounds.push({ toolCalls: [{ toolName: "search_html", args: { node_id: nodeId, query: `<h1>标题 ${n}</h1>` } }] });
      rounds.push({ toolCalls: [{ toolName: "edit_html", args: { node_id: nodeId, old_string: `<h1>标题 ${n}</h1>`, new_string: `<h1>标题 ${n + 1}</h1>` } }] });
    }
    rounds.push({ text: "六次修改完成。" });
    const main = createMockModel({ multiRound: rounds, subsequentResponse: { text: "完成" } });
    const repairRound: MockLLMResponse[] = [
      { toolCalls: [{ toolName: "search_html", args: { query: "animation-container" } }] },
      { toolCalls: [{ toolName: "edit_html", args: { old_string: original, new_string: repaired } }] },
      { text: "已补属性" },
    ];
    const fix = createMockModel({ multiRound: [...repairRound, ...repairRound] });
    const file = path.join(dir, "regression/nodes", nodeId, "bound.html");
    let visualCalls = 0;
    const events: SSEEvent[] = [];
    for await (const event of executeAgentFlow({
      userId: "regression", selectedNodeId: nodeId, userMessage: "连续修改六次标题", dataDir: dir, llmConfig: config,
      modelOverride: main, introModelOverride: main, reviewModelOverride: fix, skillBatch: true, sessionId: session.id,
      introGenerationMode: "single-file", reviewAnimationMode: "always", visualReviewMode: "auto",
      visualReview: async () => {
        visualCalls++;
        const html = await fse.readFile(file, "utf8");
        assert.ok(html.includes('data-viz-intent="蓝色占长方形的一半"'));
        await fse.writeFile(file, html.replace(repaired, original));
        return "";
      },
    })) events.push(event);
    const edits = events.filter(e => e.type === "tool_call_end" && (e.result as { tool_name?: string; result?: string })?.tool_name === "edit_html");
    assert.equal(edits.length, 6);
    assert.ok(edits.every(e => (e.result as { result: string }).result === "success"));
    assert.equal(visualCalls, 1);
    const reports = events.filter(e => e.type === "html_validation_warning" && e.source === "html");
    assert.equal(reports.length, 1, "只发最终报告，不把中间失败追加进横幅");
    assert.equal(reports[0].checks, 4, "两次初检与两次修后复验，不因六次编辑重复");
    assert.equal(reports[0].repair_rounds, 2);
    assert.ok(reports.every(e => e.status === "fixed"));
    const final = await fse.readFile(file, "utf8");
    assert.ok(final.includes("标题 6") && final.includes('data-viz-intent="蓝色占长方形的一半"'));
    assert.ok(final.includes('id="keep-blue"'));
  });
});
