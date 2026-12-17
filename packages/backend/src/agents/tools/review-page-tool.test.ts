/**
 * review-page-tool.test.ts — P2: 新审核工具 `review_page`（通用子 Agent + review-v2）。
 *
 * 开关新语义（定案"只管自动，不管显式要求"）：三档全注册；`off` 时 description
 * 加"禁止主动调用"门（模型自律 + 台账审计），工具本身可见。
 * 老 `review_animation` 不再注册（绑定替换；老 spec/薄壳代码与单测保留）。
 */
import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fse from "fs-extra";
import path from "node:path";
import { MapService } from "../../services/map-service.js";
import { createAgentTools } from "./index.js";
import { createMockModel } from "../mock-llm.js";
import { removeDirWithRetry } from "../../_test-utils.js";

const TEST_DIR = path.join(process.cwd(), "data-test-review-page-tool");

function makeChain(reviewAnimationMode?: "off" | "auto" | "always", extra?: {
  llmConfig?: Record<string, unknown>;
  reviewModelOverride?: unknown;
}) {
  return createAgentTools(
    "user1", TEST_DIR,
    undefined, extra?.llmConfig, undefined, undefined, undefined, undefined,
    extra?.reviewModelOverride,
    reviewAnimationMode,
    undefined, undefined,
    { batchJobDeps: { userId: "user1", dataDir: TEST_DIR, llmConfig: {} }, toolGroups: ["html-authoring"], withActivateSkillTool: false },
  );
}

async function seedNodeWithHtml(nodeId: string, body: string): Promise<void> {
  const mapService = new MapService(TEST_DIR);
  await mapService.addNode("user1", "math", {
    id: nodeId, label: nodeId, node_type: "page:intro", status: "need_review", html_files: [],
  } as never);
  const nodeDir = path.join(TEST_DIR, "user1", "nodes", nodeId);
  await fse.writeFile(path.join(nodeDir, `${nodeId}.html`), `<!DOCTYPE html><html><head><title>${nodeId}</title></head><body>\n${body}\n</body></html>`);
  const nodeJson = await fse.readJson(path.join(nodeDir, "node.json"));
  nodeJson.html_files = [`${nodeId}.html`];
  await fse.writeJson(path.join(nodeDir, "node.json"), nodeJson, { spaces: 2 });
}

describe("review_page tool (P2)", () => {
  beforeEach(async () => {
    await removeDirWithRetry(TEST_DIR);
    await new MapService(TEST_DIR).initUser("user1", [{ id: "math", label: "数学" }]);
  });

  afterEach(async () => {
    await removeDirWithRetry(TEST_DIR);
  });

  it("三档全注册；review_animation 已下线", () => {
    for (const mode of [undefined, "off", "auto", "always"] as const) {
      const tools = makeChain(mode);
      assert.ok(tools.review_page, `${mode ?? "缺席"} 应注册 review_page`);
      assert.equal(tools.review_animation, undefined, `${mode ?? "缺席"} 不应再有 review_animation`);
    }
  });

  it("description 按档：off 加禁止主动调用门，其余档无", () => {
    const offDesc = String(makeChain("off").review_page.description);
    assert.ok(offDesc.includes("禁止主动调用"), "off 应有门禁");
    assert.ok(offDesc.includes("明确要求"), "off 应说明显式要求例外");
    for (const mode of ["auto", "always"] as const) {
      const desc = String(makeChain(mode).review_page.description);
      assert.ok(!desc.includes("禁止主动调用"), `${mode} 不应有门禁`);
    }
    // 参数表恒在。
    assert.ok(offDesc.includes("focus"), "应含 focus 参数");
    assert.ok(offDesc.includes("review-v2"), "应指向 review-v2 Skill");
  });

  it("非法 node_id / 不存在的节点 / 无 HTML 文件 → error", async () => {
    const tools = makeChain("auto", { llmConfig: { api_key: "x" } });
    const badId = await tools.review_page.execute!({ node_id: "Bad_ID", problem: "看看" });
    assert.equal(badId.success, false);
    const noNode = await tools.review_page.execute!({ node_id: "no-such-node", problem: "看看" });
    assert.equal(noNode.success, false);
    // 建无 HTML 的节点。
    await new MapService(TEST_DIR).addNode("user1", "math", {
      id: "bare-node", label: "bare", node_type: "page:intro", status: "need_review", html_files: [],
    } as never);
    const noHtml = await tools.review_page.execute!({ node_id: "bare-node", problem: "看看" });
    assert.equal(noHtml.success, false);
    assert.ok(String(noHtml.display).includes("没有HTML文件"));
  });

  it("无 LLM 配置 → error（子代理跑不起来）", async () => {
    const tools = makeChain("auto");
    await seedNodeWithHtml("rp-node", `<div id="anim-a"></div>`);
    const r = await tools.review_page.execute!({ node_id: "rp-node", problem: "看看" });
    assert.equal(r.success, false);
    assert.ok(String(r.display).includes("LLM"));
  });

  it("成功路：mock 模型报告通过 → passed=true，detail 为报告", async () => {
    const model = createMockModel({ text: "✅ 审核通过\n- 检查项：动态图\n- 结论：无问题" });
    const tools = makeChain("auto", {
      llmConfig: { api_key: "x", protocol: "openai", model: "m", base_url: "http://x/v1", max_tokens: 100 },
      reviewModelOverride: model,
    });
    await seedNodeWithHtml("rp-pass", `<div id="anim-a"></div>`);
    const r = await tools.review_page.execute!({ node_id: "rp-pass", problem: "检查动画" });
    assert.equal(r.success, true);
    assert.equal((r.data as Record<string, unknown>).passed, true);
    assert.ok(String(r.detail).includes("审核通过"));
  });

  it("成功路：报告发现问题 → passed=false，display 含核验指引", async () => {
    const model = createMockModel({ text: "⚠️ 审核发现 1 个问题，已修复 0 个\n- 发现的问题：x" });
    const tools = makeChain("auto", {
      llmConfig: { api_key: "x", protocol: "openai", model: "m", base_url: "http://x/v1", max_tokens: 100 },
      reviewModelOverride: model,
    });
    await seedNodeWithHtml("rp-issue", `<div id="anim-a"></div>`);
    const r = await tools.review_page.execute!({ node_id: "rp-issue", problem: "检查动画" });
    assert.equal(r.success, true);
    assert.equal((r.data as Record<string, unknown>).passed, false);
    assert.ok(String(r.display).includes("核验"), `display 应含核验指引，got: ${r.display}`);
  });

  it("focus 透进子代理 user prompt", async () => {
    let seenPrompt = "";
    const model = createMockModel({
      text: "✅ 审核通过",
      onCallOptions: (options: Record<string, unknown>) => {
        // AI SDK v6: prompt 是消息数组（system + user），user content 可能还是 parts 数组。
        const prompt = options.prompt as Array<{ role?: string; content?: unknown }> | undefined;
        if (Array.isArray(prompt)) {
          for (const m of prompt) {
            if (m.role === "user") seenPrompt += JSON.stringify(m.content);
          }
        }
      },
    });
    const tools = makeChain("auto", {
      llmConfig: { api_key: "x", protocol: "openai", model: "m", base_url: "http://x/v1", max_tokens: 100 },
      reviewModelOverride: model,
    });
    await seedNodeWithHtml("rp-focus", `<div id="anim-a"></div>`);
    const r = await tools.review_page.execute!({ node_id: "rp-focus", problem: "查公式", focus: "latex" });
    assert.equal(r.success, true);
    assert.ok(seenPrompt.includes("latex"), `子代理 prompt 应含 focus，got: ${seenPrompt.slice(0, 200)}`);
  });
});
