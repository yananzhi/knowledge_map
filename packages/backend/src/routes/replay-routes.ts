import type { FastifyInstance, FastifyRequest } from "fastify";
import { config, DEFAULT_TIMEOUT_SECONDS } from "../config.js";
import { ConfigService } from "../services/config-service.js";
import { GitStateService } from "../services/git-state-service.js";
import { ReplayLogService } from "../services/replay-log-service.js";
import { executeAgentFlow, type AgentFlowInput } from "../agents/agent-flow.js";
import { logWarn } from "../services/logger.js";
import {
  mapScopeOf,
  markMapScoped,
  requestConfigService,
  requestDataDir,
  requestGitService,
  requestReplayLogService,
  scopedOr,
} from "./request-scope.js";

const configService = new ConfigService(config.dataDir);
const gitStateService = new GitStateService(config.dataDir);
const replayLogService = new ReplayLogService(config.dataDir);

export async function replayRoutes(app: FastifyInstance): Promise<void> {
  // P2-3c：回放读写接地图范围（显式地址 /api/users/u/maps/m/replay/…）。
  markMapScoped(app);
  // Guard: replay API requires ENABLE_REPLAY_API=true
  app.addHook("preHandler", async (req, reply) => {
    if (!config.enableReplayApi) {
      return reply.code(403).send({ error: "Replay API is disabled. Set ENABLE_REPLAY_API=true to enable." });
    }
  });

  const gitServiceFor = (req: FastifyRequest): GitStateService =>
    scopedOr(req, gitStateService, requestGitService);
  const replayLogServiceFor = (req: FastifyRequest): ReplayLogService =>
    scopedOr(req, replayLogService, requestReplayLogService);

  // List user steps
  app.get("/api/replay/:userId/steps", async (req) => {
    const { userId } = req.params as { userId: string };
    const { offset = "0", limit = "20" } = req.query as { offset?: string; limit?: string };
    const steps = await replayLogServiceFor(req).getUserStepsRange(userId, parseInt(offset), parseInt(limit));
    const allSteps = await replayLogServiceFor(req).readUserSteps(userId);
    return { steps, total: allSteps.length };
  });

  // Get step detail
  app.get("/api/replay/:userId/steps/:stepId", async (req) => {
    const { userId, stepId } = req.params as { userId: string; stepId: string };
    const step = await replayLogServiceFor(req).getStepById(userId, stepId);
    if (!step || step.step_type !== "user") {
      return { step: null, debug_steps: [], diff: null };
    }

    const debugSteps = await replayLogServiceFor(req).readDebugStepsForUserStep(userId, stepId);

    let diff: string | null = null;
    if (step.pre_commit_hash && step.post_commit_hash && step.pre_commit_hash !== step.post_commit_hash) {
      try {
        diff = await gitServiceFor(req).diff(userId, step.pre_commit_hash, step.post_commit_hash);
      } catch (err) {
        // diff may fail if commits are missing/corrupted — non-critical
        logWarn("replay: GET step detail — diff computation failed (non-critical)", { userId, stepId, err: err instanceof Error ? err.message : String(err) });
        diff = null;
      }
    }

    return { step, debug_steps: debugSteps, diff };
  });

  // Get step diff
  app.get("/api/replay/:userId/steps/:stepId/diff", async (req) => {
    const { userId, stepId } = req.params as { userId: string; stepId: string };
    const step = await replayLogServiceFor(req).getStepById(userId, stepId);
    if (!step || step.step_type !== "user") {
      return { diff: null };
    }

    if (!step.pre_commit_hash || !step.post_commit_hash) {
      return { diff: null, error: "No commit hash available for this step" };
    }

    if (step.pre_commit_hash === step.post_commit_hash) {
      return { diff: "" };
    }

    try {
      const diff = await gitServiceFor(req).diff(userId, step.pre_commit_hash, step.post_commit_hash);
      return { diff };
    } catch {
      return { diff: null };
    }
  });

  // Reset to step — create a test branch and checkout pre-commit state
  app.post("/api/replay/:userId/reset-to-step", async (req, reply) => {
    const { userId } = req.params as { userId: string };
    const { step_id, branch_name } = req.body as { step_id: string; branch_name?: string };

    if (!(await gitServiceFor(req).isGitAvailable())) {
      return reply.code(503).send({ error: "Git is not installed", code: "GIT_NOT_INSTALLED" });
    }

    const step = await replayLogServiceFor(req).getStepById(userId, step_id);
    if (!step || step.step_type !== "user") {
      return reply.code(404).send({ error: "Step not found" });
    }

    if (!step.pre_commit_hash) {
      return reply.code(400).send({ error: "Step has no pre_commit_hash — cannot reset" });
    }

    await gitServiceFor(req).ensureRepo(userId);

    // Auto-generate branch name if not provided
    let branchName = branch_name;
    if (!branchName) {
      const branches = await gitServiceFor(req).listBranches(userId);
      const testBranches = branches.filter((b) => b.startsWith("test_"));
      const maxNum = testBranches.reduce((max, b) => {
        const num = parseInt(b.replace("test_", ""), 10);
        return isNaN(num) ? max : Math.max(max, num);
      }, 0);
      branchName = `test_${maxNum + 1}`;
    }

    await gitServiceFor(req).createTestBranch(userId, branchName, step.pre_commit_hash);
    await gitServiceFor(req).resetToCommit(userId, step.pre_commit_hash);

    return { branch: branchName, commit_hash: step.pre_commit_hash };
  });

  // Replay a single step
  app.post("/api/replay/:userId/replay-step", async (req, reply) => {
    const { userId } = req.params as { userId: string };
    const { step_id, user_message } = req.body as { step_id: string; user_message?: string };

    const step = await replayLogServiceFor(req).getStepById(userId, step_id);
    if (!step || step.step_type !== "user") {
      return reply.code(404).send({ error: "Step not found" });
    }

    const message = user_message ?? step.user_message;

    // Pre-commit
    const preCommit = await gitServiceFor(req).autoCommitIfAvailable(userId, `pre-replay: ${message.slice(0, 80)}`);

    // SSE headers
    reply.raw.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
    });

    // Abort stream when client disconnects
    const streamAbortController = new AbortController();
    const onClientClose = () => { streamAbortController.abort(); };
    req.raw.on("close", onClientClose);

    const agentInput: AgentFlowInput = {
      userId,
      userMessage: message,
      selectedNodeId: step.selected_node_id,
      dataDir: scopedOr(req, config.dataDir, requestDataDir),
      llmConfig: await resolveEffectiveLlmConfig(req, userId),
      gitStateService: gitServiceFor(req),
      replayLogService: replayLogServiceFor(req),
      enableDebugCommits: config.enableDebugCommits,
      userStepId: replayLogServiceFor(req).generateUserStepId(),
      abortSignal: streamAbortController.signal,
      timeoutSeconds: DEFAULT_TIMEOUT_SECONDS,
    };

    const replayUserStepId = agentInput.userStepId!;

    let traceId: string | undefined;
    let toolCallCount = 0;
    const updatedNodes: string[] = [];

    try {
      for await (const event of executeAgentFlow(agentInput)) {
        reply.raw.write(`data: ${JSON.stringify(event)}\n\n`);
        if (event.type === "tool_call_end") toolCallCount++;
        if (event.type === "done") {
          traceId = (event as any).trace_id;
          if ((event as any).updated_nodes) updatedNodes.push(...(event as any).updated_nodes);
        }
      }
    } catch (err) {
      const isTimeout = err instanceof Error && (err.name === "AbortError" || /timeout|timed out/i.test(err.message));
      reply.raw.write(`data: ${JSON.stringify({
        type: "error",
        content: isTimeout ? `请求超时，AI服务${DEFAULT_TIMEOUT_SECONDS}秒内未返回数据，请稍后重试` : "Replay failed",
        errorType: isTimeout ? "timeout" : "provider_error",
      })}\n\n`);
      reply.raw.write(`data: ${JSON.stringify({ type: "done", error: true, trace_id: "unknown" })}\n\n`);
    }

    // Post-commit + replay log
    const postCommit = await gitServiceFor(req).autoCommitIfAvailable(userId, `post-replay: ${message.slice(0, 80)}`);
    await replayLogServiceFor(req).appendUserStep(userId, {
      step_id: replayUserStepId,
      step_type: "user",
      trace_id: traceId ?? "unknown",
      pre_commit_hash: preCommit?.fullHash ?? "unknown",
      post_commit_hash: postCommit?.fullHash ?? "unknown",
      user_message: message,
      selected_node_id: step.selected_node_id,
      llm_model: (await resolveEffectiveLlmConfig(req, userId)).model,
      timestamp: new Date().toISOString(),
      tool_call_count: toolCallCount,
      updated_nodes: updatedNodes,
    });

    req.raw.removeListener("close", onClientClose);
    reply.raw.end();
  });

  // Replay from step — sequential replay of all subsequent steps
  app.post("/api/replay/:userId/replay-from-step", async (req) => {
    const { userId } = req.params as { userId: string };
    const { step_id } = req.body as { step_id: string };

    const step = await replayLogServiceFor(req).getStepById(userId, step_id);
    if (!step || step.step_type !== "user") {
      return { error: "Step not found" };
    }

    if (!step.pre_commit_hash) {
      return { error: "Step has no pre_commit_hash — cannot replay from this step" };
    }

    const stepsToReplay = await replayLogServiceFor(req).getStepsFromCommit(userId, step.pre_commit_hash);

    // Return the plan — actual execution is asynchronous
    return {
      task_id: `replay_${Date.now()}`,
      total_steps: stepsToReplay.length,
      steps: stepsToReplay.map((s) => ({
        step_id: s.step_id,
        user_message: s.user_message,
      })),
      note: "Use /api/replay/:userId/replay-step to replay each step individually",
    };
  });

  // List branches
  app.get("/api/replay/:userId/branches", async (req) => {
    const { userId } = req.params as { userId: string };
    await gitServiceFor(req).ensureRepo(userId);
    const branches = await gitServiceFor(req).listBranches(userId);
    const current = await gitServiceFor(req).getCurrentBranch(userId);
    return { branches, current };
  });

  // Delete test branch
  app.delete("/api/replay/:userId/branch/:branchName", async (req, reply) => {
    const { userId, branchName } = req.params as { userId: string; branchName: string };

    if (!branchName.startsWith("test_")) {
      return reply.code(400).send({ error: "Only test_ prefixed branches can be deleted" });
    }

    try {
      await gitServiceFor(req).deleteBranch(userId, branchName);
      return { ok: true };
    } catch (err) {
      return reply.code(400).send({ error: err instanceof Error ? err.message : "Failed to delete branch" });
    }
  });

  // Export step as test case
  app.post("/api/replay/:userId/export-step", async (req) => {
    const { userId } = req.params as { userId: string };
    const { step_id, case_id } = req.body as { step_id: string; case_id?: string };

    const step = await replayLogServiceFor(req).getStepById(userId, step_id);
    if (!step || step.step_type !== "user") {
      return { error: "Step not found" };
    }

    // Read the state at pre_commit_hash
    const mapJson = step.pre_commit_hash
      ? await gitServiceFor(req).readFileAtCommit(userId, step.pre_commit_hash, "map.json")
      : null;

    return {
      step_id,
      pre_commit_hash: step.pre_commit_hash,
      post_commit_hash: step.post_commit_hash,
      user_message: step.user_message,
      selected_node_id: step.selected_node_id,
      state_preview: mapJson ? JSON.parse(mapJson) : null,
      note: "Full export to test case format will be implemented in Phase 5",
    };
  });

  // DebugStep diff — diff between pre and post commit of a single tool call
  app.get("/api/replay/:userId/debug-steps/:stepId/diff", async (req) => {
    const { userId, stepId } = req.params as { userId: string; stepId: string };
    const step = await replayLogServiceFor(req).getStepById(userId, stepId);
    if (!step || step.step_type !== "debug") {
      return { diff: null, error: "DebugStep not found" };
    }
    if (!step.pre_commit_hash || !step.post_commit_hash) {
      return { diff: null, error: "No commit hash available for this step" };
    }
    if (step.pre_commit_hash === step.post_commit_hash) {
      return { diff: "", note: "No filesystem change in this step" };
    }
    try {
      const diff = await gitServiceFor(req).diff(userId, step.pre_commit_hash, step.post_commit_hash);
      return { diff, step };
    } catch {
      return { diff: null, error: "Failed to compute diff" };
    }
  });
}

async function resolveEffectiveLlmConfig(req: FastifyRequest, userId: string) {
  // V1 的 LLM 配置在空间共享区（space/settings），不能按 dirKey=mapId 读地图目录。
  const target = mapScopeOf(req)
    ? requestConfigService(req)
    : { service: configService, dirKey: userId };
  const llmConfig = await target.service.getEffectiveLLMConfig(target.dirKey);
  return {
    protocol: llmConfig.protocol,
    provider: llmConfig.provider,
    model: llmConfig.model,
    apiKey: llmConfig.api_key,
    baseUrl: llmConfig.base_url,
    max_tokens: llmConfig.max_tokens,
    thinking_effort: llmConfig.thinking_effort,
  };
}
