import fse from "fs-extra";
import path from "node:path";
import { loadTestConfig, resolveActiveRealLLM } from "./test-config.js";
import { getDirname } from "./path-helpers.js";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface FailureAnalysis {
  caseId: string;
  failureReason: string;
  actualBehavior: string;
  expectedBehavior: string;
  recommendation: "fix_case" | "fix_code" | "unclear";
  recommendationDetail: string;
  suggestedFix?: string;
}

// ---------------------------------------------------------------------------
// Quick pre-check rules (no LLM needed)
// ---------------------------------------------------------------------------

function quickPreCheck(
  caseId: string,
  runResult: any,
  caseDef: any,
): FailureAnalysis | null {
  const step = runResult.steps?.[0];
  if (!step) return null;

  const toolCalls = step.tool_calls ?? [];
  const sseEvents = step.sse_events ?? [];

  // Rule 1: No tool calls + error event → unclear (transient LLM error)
  if (toolCalls.length === 0 && sseEvents.includes("error")) {
    return {
      caseId,
      failureReason: "No tool calls made and error event present",
      actualBehavior: `LLM produced error. AI text: ${step.ai_text?.slice(0, 200) ?? "none"}`,
      expectedBehavior: "Agent should have called appropriate tools",
      recommendation: "unclear",
      recommendationDetail: "LLM error occurred — may be transient, retry recommended",
    };
  }

  // Rule 2: Guard/LoopBreaker rejection → fix_case (case exceeds limits)
  const rejectedCalls = toolCalls.filter(
    (tc: any) => tc.result === "rejected"
  );
  if (rejectedCalls.length > 0) {
    const rejection = rejectedCalls[0];
    return {
      caseId,
      failureReason: `Tool call rejected: ${rejection.tool_name}`,
      actualBehavior: `Tool ${rejection.tool_name} was rejected. Args: ${JSON.stringify(rejection.args).slice(0, 200)}`,
      expectedBehavior: "Tool call should succeed",
      recommendation: "fix_case",
      recommendationDetail: "Guard or LoopBreaker rejected the tool call — the case exceeds system limits. Consider reducing initial_data depth or node creation count.",
      suggestedFix: "Reduce case complexity to fit within guard limits (max 2 create_node per session, max depth 20)",
    };
  }

  return null;
}

// ---------------------------------------------------------------------------
// LLM-based evaluation
// ---------------------------------------------------------------------------

async function evaluateWithLLM(
  caseId: string,
  runResult: any,
  caseDef: any,
  nodeData: Record<string, any>,
  testOutput: string,
): Promise<FailureAnalysis> {
  const testConfig = await loadTestConfig();

  let llmConfig: {
    protocol: string;
    provider: string;
    model: string;
    apiKey: string;
    baseUrl: string;
  };

  // 档案优先（TEST_REAL_LLM_PROFILE）；未设档案时回落到 real_llm，行为与旧版一致。
  const activeLlm = resolveActiveRealLLM(testConfig).model;
  if (activeLlm) {
    llmConfig = {
      protocol: activeLlm.protocol ?? "openai",
      provider: activeLlm.provider ?? "deepseek",
      model: activeLlm.model ?? "deepseek-chat",
      apiKey: activeLlm.api_key ?? "",
      baseUrl: activeLlm.base_url ?? "https://api.deepseek.com",
    };
  } else if (testConfig?.real_llm && typeof testConfig.real_llm === "object") {    const llm = testConfig.real_llm;
    llmConfig = {
      protocol: llm.protocol ?? "openai",
      provider: llm.provider ?? "deepseek",
      model: llm.model ?? "deepseek-chat",
      apiKey: llm.api_key ?? "",
      baseUrl: llm.base_url ?? "https://api.deepseek.com",
    };
  } else {
    llmConfig = {
      protocol: process.env.LLM_PROTOCOL ?? "openai",
      provider: process.env.LLM_PROVIDER ?? "deepseek",
      model: process.env.LLM_MODEL ?? "deepseek-chat",
      apiKey: process.env.LLM_API_KEY ?? "",
      baseUrl: process.env.LLM_BASE_URL ?? "https://api.deepseek.com",
    };
  }

  const prompt = `你是一个测试用例评估专家。你需要分析一个失败的测试用例，判断应该修改测试用例（fix_case）还是修改代码（fix_code）。

## 测试用例定义
${JSON.stringify(caseDef, null, 2)}

## 运行结果快照
${JSON.stringify(runResult, null, 2)}

## 实际节点数据
${JSON.stringify(nodeData, null, 2)}

## 测试失败输出
${testOutput}

## 评估规则
- 如果LLM创建了节点但ID与断言不同（如断言math-decimal但实际创建了math-xiaoshu），属于 fix_case（放宽断言）
- 如果LLM生成了额外的HTML但断言没预期HTML，属于 fix_case（额外行为可接受）
- 如果LLM应该创建节点但只返回了文本，属于 fix_code（agent未调用工具）
- 如果LLM创建了节点但数据结构不对（如缺少必要字段），属于 fix_code
- 如果无法判断，属于 unclear

请返回JSON格式：
{
  "recommendation": "fix_case" | "fix_code" | "unclear",
  "reason": "详细原因",
  "suggested_fix": "具体修复建议"
}`;

  // Call LLM via OpenAI-compatible API
  let url = llmConfig.baseUrl.replace(/\/$/, "");
  // The base_url may already include /v1 (e.g., for huolilink)
  if (!url.endsWith("/v1") && !url.includes("/v1/")) {
    url = `${url}/v1`;
  }
  url = `${url}/chat/completions`;

  const response = await fetch(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${llmConfig.apiKey}`,
    },
    body: JSON.stringify({
      model: llmConfig.model,
      messages: [{ role: "user", content: prompt }],
      temperature: 0,
      response_format: { type: "json_object" },
    }),
  });

  if (!response.ok) {
    const body = await response.text();
    return {
      caseId,
      failureReason: "LLM evaluation failed",
      actualBehavior: `LLM API returned ${response.status}: ${body.slice(0, 200)}`,
      expectedBehavior: "LLM should return analysis",
      recommendation: "unclear",
      recommendationDetail: "Failed to get LLM evaluation — treating as unclear for retry",
    };
  }

  const data = await response.json() as any;
  const content = data.choices?.[0]?.message?.content ?? "";

  try {
    const parsed = JSON.parse(content);
    const rec = parsed.recommendation;
    if (rec !== "fix_case" && rec !== "fix_code" && rec !== "unclear") {
      throw new Error(`Invalid recommendation: ${rec}`);
    }

    const step = runResult.steps?.[0] ?? {};
    return {
      caseId,
      failureReason: testOutput.slice(0, 500),
      actualBehavior: `Tools: ${JSON.stringify(step.tool_calls ?? [])}, AI: ${(step.ai_text ?? "").slice(0, 200)}`,
      expectedBehavior: `Case expected: ${JSON.stringify(caseDef.expected ?? {}).slice(0, 300)}`,
      recommendation: rec,
      recommendationDetail: parsed.reason ?? "No reason provided",
      suggestedFix: parsed.suggested_fix,
    };
  } catch {
    return {
      caseId,
      failureReason: "Failed to parse LLM evaluation response",
      actualBehavior: content.slice(0, 500),
      expectedBehavior: "Valid JSON with recommendation field",
      recommendation: "unclear",
      recommendationDetail: "LLM response was not valid JSON — treating as unclear for retry",
    };
  }
}

// ---------------------------------------------------------------------------
// Main evaluation entry point
// ---------------------------------------------------------------------------

export async function evaluateFailure(
  caseId: string,
  testOutput: string,
): Promise<FailureAnalysis> {
  // Find the case directory — runner is at src/test-cases/_runner/, cases are at src/test-cases/
  const runnerDir = getDirname(import.meta.url);
  const casesDir = path.resolve(runnerDir, "..");
  const caseDir = path.join(casesDir, caseId);
  const caseDef = await fse.readJson(path.join(caseDir, "case.json"));

  // Find the run result
  const dataRootDir = path.join(process.cwd(), "data-test");
  const dataDir = path.join(dataRootDir, caseId);

  let runResult: any = {};
  try {
    runResult = await fse.readJson(path.join(dataDir, "run-result.json"));
  } catch {
    // run-result.json may not exist if test crashed before writing it
  }

  // Quick pre-check
  const quickResult = quickPreCheck(caseId, runResult, caseDef);
  if (quickResult) return quickResult;

  // Read actual node data for the LLM evaluation context
  const nodeData: Record<string, any> = {};
  const userId = runResult.user_id ?? `case-${caseId}`;
  const nodesDir = path.join(dataDir, userId, "nodes");
  try {
    const entries = await fse.readdir(nodesDir);
    for (const entry of entries) {
      if (entry.startsWith("_")) continue;
      const nodeJsonPath = path.join(nodesDir, entry, "node.json");
      try {
        nodeData[entry] = await fse.readJson(nodeJsonPath);
      } catch { /* skip */ }
    }
  } catch { /* no nodes dir */ }

  // LLM-based evaluation
  return evaluateWithLLM(caseId, runResult, caseDef, nodeData, testOutput);
}

// ---------------------------------------------------------------------------
// CLI entry point
// ---------------------------------------------------------------------------

if (process.argv[1]?.includes("evaluate-failure")) {
  const caseId = process.argv[2];
  if (!caseId) {
    console.error("Usage: evaluate-failure <caseId> [testOutput]");
    process.exit(1);
  }
  const testOutput = process.argv[3] ?? "Test failed (no output captured)";
  const result = await evaluateFailure(caseId, testOutput);
  console.log(JSON.stringify(result, null, 2));
}
