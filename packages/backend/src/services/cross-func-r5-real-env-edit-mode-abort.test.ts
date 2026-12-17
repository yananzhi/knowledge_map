/**
 * R5 — 真实数据下编辑模式触发 abort 不崩（INV-4a 程序不崩、不死、能继续响应）
 *
 * 守护不变式：
 *  - INV-4a：真实数据规模下，编辑模式触发的 abort（create_node / update_node 路径）
 *    不崩、不卡死、服务仍可继续响应。
 *
 * 与 R4 的关系：
 *  R4 覆盖「真实数据 + edit_html + abort」链路不崩。R5 与 R4 互补，覆盖
 *  「真实数据 + create_node / update_node + abort」链路。两者 abort 信号链路是
 *  同一条（abortSignal → agent-flow → AI SDK 检测 → abort），差异仅在触发入口
 *  和写工具类型。测试里入口都是构造 AbortController + abort()，到 agent-flow 后
 *  无差异；所以 R5 的价值在于验证真实数据规模下，**不同写工具路径**的 abort 都
 *  不崩（R4 是 edit_html 写大 HTML，R5 是 create_node 建节点 / update_node 改元数据）。
 *
 * 设计原则（同 R 主题，来自旬飞）：
 *  R 主题唯一守护目标是「程序不崩」。不崩是硬指标。不断言数据正确、不断言一致。
 *  真实数据有合成数据不具备的特征——节点数量大（208 节点）、层级深、单 HTML 文件
 *  大、relations 跨节点引用密、含 v7 迁移态数据。
 *
 * fixture（git tracked 共享资源，测试绝对不修改）：
 *  - 路径：data-test/fixtures/real-env/
 *  - 内容：686 文件，208 节点目录，map.json（_version=7，root + 17 children），
 *    nodes/{id}/node.json（v7 形态）
 *  - fixture 无 .git（回退测试需自行 git init + autoCommit 重建历史）
 *  - fixture 无 config.json（测试体内手动写 mock LLM 配置）
 *
 * 测试如何使用 fixture：
 *  beforeEach 把 fixture 复制到独立临时目录 TMP_DIR，MapService / GitStateService
 *  实例化指向 TMP_DIR，userId="default"。fixture 本体绝不被写入。
 */

import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fse from "fs-extra";
import path from "node:path";
import { MapService } from "./map-service.js";
import { GitStateService } from "./git-state-service.js";
import { TestContext } from "../agents/test-context.js";
import { createMockModel } from "../agents/mock-llm.js";
import {
  executeAgentFlow,
  type AgentFlowInput,
  type SSEEvent,
} from "../agents/agent-flow.js";
import { collectSSEEvents, findEvent } from "../agents/sse-helpers.js";
import { removeDirWithRetry } from "../_test-utils.js";

// ---------------------------------------------------------------------------
// fixture / 临时目录
// ---------------------------------------------------------------------------

const FIXTURE = path.join(process.cwd(), "data-test", "fixtures", "real-env");
const TMP_DIR = path.join(process.cwd(), "data-test", "real-env-tmp-r5");
const USER_ID = "default";

// 真实 fixture 中存在的父节点（用于 create_node 的 parent_id）
// math 节点有 12 个 children，是真实数据下的典型组织节点
const PARENT_NODE_ID = "math";

// 真实 fixture 中存在的叶子节点（用于 update_node 改元数据）
// math-geometry 是 math 的子节点之一
const UPDATE_TARGET_NODE_ID = "math-geometry";

// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------

/**
 * 断言 fn 不抛未捕获异常、不卡死（带超时）。失败时 assert.fail。
 * 返回 fn 的返回值（若有）。
 *
 * R 主题超时给宽一点（30s 默认，git 操作 120s），因为真实数据操作慢
 * （208 节点文件 git add、大 HTML 读写）。
 */
async function expectNoCrash<T>(
  fn: () => Promise<T>,
  // 默认 120s：真实数据环境（208 节点 + .git）在 Windows 高并发 smoke 下
  // git add / 大 HTML 读写常被拉长到 30s 以上，30s 默认会 flaky。
  timeoutMs = 120000,
): Promise<T> {
  try {
    const result = await Promise.race<T>([
      fn(),
      new Promise<T>((_, reject) =>
        setTimeout(
          () => reject(new Error(`timeout: operation hung after ${timeoutMs}ms`)),
          timeoutMs,
        ),
      ),
    ]);
    return result;
  } catch (e) {
    assert.fail(`expected no crash but: ${(e as Error).message}`);
  }
}

const VALID_LLM_CONFIG = {
  protocol: "openai" as const,
  provider: "mock",
  model: "mock-model",
  api_key: "test-key",
  base_url: "http://localhost:1234/v1",
};

/**
 * 运行带 abortSignal 的 agent-flow（TestContext.runAgentFlow 不支持传 abortSignal，
 * 所以直接调 executeAgentFlow）。在 onWriteTool 回调里触发 abort。
 *
 * 实现同 cross-func-r1-r3-r4-real-env-no-crash.test.ts 的 runAgentFlowWithAbort，
 * 指向真实数据 fixture（经 TMP_DIR 复制）。
 */
async function runAgentFlowWithAbort(
  ctx: TestContext,
  userId: string,
  userMessage: string,
  mockResponse: Parameters<typeof createMockModel>[0],
  selectedNodeId: string | null,
  dataDir: string,
): Promise<{ events: SSEEvent[]; abortFired: boolean }> {
  const index = await ctx.chatService.readIndex(userId);
  if (!index.active_session_id) {
    await ctx.chatService.createSession(userId);
  }
  const currentIndex = await ctx.chatService.readIndex(userId);
  const sessionId = currentIndex.active_session_id;

  const controller = new AbortController();
  let abortFired = false;

  const model = createMockModel(mockResponse);
  const input: AgentFlowInput = {
    userId,
    userMessage,
    selectedNodeId,
    dataDir,
    llmConfig: VALID_LLM_CONFIG,
    modelOverride: model as unknown as AgentFlowInput["modelOverride"],
    sessionId,
    onWriteTool: () => {
      // 第一个写工具执行完后触发 abort——下一轮 LLM 流式调用时
      // AI SDK 检测到 signal aborted → fullStream 注入 abort part → agent-flow 提前退出
      if (!abortFired) {
        abortFired = true;
        controller.abort();
      }
    },
    abortSignal: controller.signal,
  };

  const generator = executeAgentFlow(input);
  const events = await collectSSEEvents(generator);
  return { events, abortFired };
}

/**
 * 在 TMP_DIR 下构造 TestContext + 写入 mock LLM 配置。
 * real-env fixture 不含 config.json，需手动写入（同 R4 做法）。
 */
async function setupCtxWithMockLLM(): Promise<TestContext> {
  const ctx = new TestContext(TMP_DIR);
  const { ConfigService } = await import("./config-service.js");
  const configService = new ConfigService(TMP_DIR);
  await configService.addLLMConfig(USER_ID, "mock-llm", VALID_LLM_CONFIG);
  await configService.setActiveLLM(USER_ID, "mock-llm");
  return ctx;
}

// ---------------------------------------------------------------------------
// 公共夹具：复制 fixture 到 TMP_DIR
// ---------------------------------------------------------------------------

beforeEach(async () => {
  await removeDirWithRetry(TMP_DIR);
  await fse.copy(FIXTURE, TMP_DIR);
});

afterEach(async () => {
  await removeDirWithRetry(TMP_DIR);
});

// ---------------------------------------------------------------------------
// R5 — 真实数据下编辑模式触发 abort（create_node 路径）不崩
// ---------------------------------------------------------------------------

describe("R5: 真实数据下编辑模式触发 abort 不崩 (INV-4a)", () => {
  it("agent create_node 中途 abort（模拟编辑模式触发）：generator 正常结束，不抛未捕获异常", async () => {
    const ctx = await setupCtxWithMockLLM();
    const git = new GitStateService(TMP_DIR);
    const map = new MapService(TMP_DIR);

    // 1. ensureRepo + autoCommit baseline（208 节点文件全 git add，超时给 120s）
    await expectNoCrash(() => git.ensureRepo(USER_ID), 300000);
    const baseline = await expectNoCrash(
      () => git.autoCommit(USER_ID, "baseline: 真实数据初始态"),
      300000,
    );
    assert.ok(baseline.fullHash, "baseline autoCommit 应返回 fullHash");
    const head = await git.getHeadCommit(USER_ID);
    assert.ok(head?.fullHash, "getHeadCommit 应返回 fullHash");

    // 2. mock model 让 agent 产出 create_node（在 math 下加新节点）
    //    fixture 208 节点，上限 500，不会触 maxNodeCount
    const { events, abortFired } = await expectNoCrash(
      () =>
        runAgentFlowWithAbort(
          ctx,
          USER_ID,
          "帮我创建一个新节点来学习几何证明",
          {
            multiRound: [
              {
                toolCalls: [{
                  toolName: "create_node",
                  args: {
                    node_id: "math-geometry-proof",
                    node_label: "几何证明",
                    parent_id: PARENT_NODE_ID,
                  },
                }],
              },
              { text: "好的，我来帮你创建几何证明节点！" },
            ],
          },
          PARENT_NODE_ID,
          TMP_DIR,
        ),
      60000,
    );

    // abort 在 create_node 执行后触发（证明写工具执行完才 abort）
    assert.ok(abortFired, "abort 应在 create_node 执行后触发（onWriteTool 回调）");

    // generator 正常结束：有 done 事件，不卡死
    const doneEvent = findEvent(events, "done");
    assert.ok(
      doneEvent,
      `应有 done 事件，实际: ${events.map((e) => e.type).join(", ")}`,
    );

    // 3. 操作后服务仍可响应：再调 readFullMap 不崩（INV-4a「能继续响应」）
    await expectNoCrash(() => map.readFullMap(USER_ID));

    // 不断言 create_node 半成品是否落地——R 主题只守护「不崩」
  });

  it("create_node abort 后回退到 baseline：回退不崩，服务仍可响应", async () => {
    const ctx = await setupCtxWithMockLLM();
    const git = new GitStateService(TMP_DIR);
    const map = new MapService(TMP_DIR);

    // baseline 快照
    await expectNoCrash(() => git.ensureRepo(USER_ID), 300000);
    const baseline = await expectNoCrash(
      () => git.autoCommit(USER_ID, "baseline: 真实数据初始态"),
      300000,
    );
    const head = await git.getHeadCommit(USER_ID);
    assert.ok(head?.fullHash, "getHeadCommit 应返回 fullHash");

    // 触发 create_node + abort
    await runAgentFlowWithAbort(
      ctx,
      USER_ID,
      "帮我创建一个新节点",
      {
        multiRound: [
          {
            toolCalls: [{
              toolName: "create_node",
              args: {
                node_id: "math-geometry-proof-2",
                node_label: "几何证明2",
                parent_id: PARENT_NODE_ID,
              },
            }],
          },
          { text: "好的" },
        ],
      },
      PARENT_NODE_ID,
      TMP_DIR,
    );

    // 显式提交混乱态（模拟 routes 层 autoCommitIfAvailable），让回退有 target
    await expectNoCrash(
      () => git.autoCommit(USER_ID, "chaos: create_node 半成品"),
      300000,
    );

    // 回退到 baseline——不崩
    await expectNoCrash(
      () => git.revertToCommit(USER_ID, baseline.fullHash),
      300000,
    );

    // 服务仍可响应（INV-4a「能继续响应」）
    await expectNoCrash(() => map.readFullMap(USER_ID));

    // 不断言树一致——R 主题只守护「不崩」。
    // 真实 fixture baseline 本身含历史脏数据（如 culture-taiji-bagua-intro-2
    // 的 parent 指向 scifi 但 scifi.children 不含它），这是真实会员数据的固有
    // 状态，非 abort/回退造成。回退到 baseline 后树仍是那个 baseline。
  });

  // -------------------------------------------------------------------
  // update_node 路径——与 create_node 互补，验证不同写工具的 abort 都不崩
  // -------------------------------------------------------------------

  it("agent update_node 中途 abort（模拟编辑模式触发）：generator 正常结束，不崩", async () => {
    const ctx = await setupCtxWithMockLLM();
    const git = new GitStateService(TMP_DIR);
    const map = new MapService(TMP_DIR);

    // baseline 快照
    await expectNoCrash(() => git.ensureRepo(USER_ID), 300000);
    const baseline = await expectNoCrash(
      () => git.autoCommit(USER_ID, "baseline: 真实数据初始态"),
      300000,
    );
    assert.ok(baseline.fullHash, "baseline autoCommit 应返回 fullHash");

    // 确认 update 目标节点存在（fixture 结构变化时给清晰错误）
    const targetNode = await map.readNode(USER_ID, UPDATE_TARGET_NODE_ID).catch(() => null);
    if (!targetNode) {
      assert.fail(
        `fixture 中 ${UPDATE_TARGET_NODE_ID} 节点不存在，fixture 结构已变化，需更新 R5 用例`,
      );
    }

    // update_node 改 label（元数据写入路径，与 create_node 建节点互补）
    const { events, abortFired } = await expectNoCrash(
      () =>
        runAgentFlowWithAbort(
          ctx,
          USER_ID,
          "帮我把几何节点改名为几何（更新版）",
          {
            multiRound: [
              {
                toolCalls: [{
                  toolName: "update_node",
                  args: {
                    node_id: UPDATE_TARGET_NODE_ID,
                    label: "几何（更新版）",
                  },
                }],
              },
              { text: "好的，已更新节点名称" },
            ],
          },
          UPDATE_TARGET_NODE_ID,
          TMP_DIR,
        ),
      60000,
    );

    // abort 在 update_node 执行后触发
    assert.ok(abortFired, "abort 应在 update_node 执行后触发（onWriteTool 回调）");

    // generator 正常结束
    const doneEvent = findEvent(events, "done");
    assert.ok(
      doneEvent,
      `应有 done 事件，实际: ${events.map((e) => e.type).join(", ")}`,
    );

    // 服务仍可响应
    await expectNoCrash(() => map.readFullMap(USER_ID));

    // 不断言 label 是否改了一半——R 主题只守护「不崩」
  });

  it("update_node abort 后回退到 baseline：回退不崩，服务仍可响应", async () => {
    const ctx = await setupCtxWithMockLLM();
    const git = new GitStateService(TMP_DIR);
    const map = new MapService(TMP_DIR);

    await expectNoCrash(() => git.ensureRepo(USER_ID), 300000);
    const baseline = await expectNoCrash(
      () => git.autoCommit(USER_ID, "baseline: 真实数据初始态"),
      300000,
    );

    // 触发 update_node + abort
    await runAgentFlowWithAbort(
      ctx,
      USER_ID,
      "帮我更新几何节点",
      {
        multiRound: [
          {
            toolCalls: [{
              toolName: "update_node",
              args: {
                node_id: UPDATE_TARGET_NODE_ID,
                label: "几何（混乱态）",
              },
            }],
          },
          { text: "好的" },
        ],
      },
      UPDATE_TARGET_NODE_ID,
      TMP_DIR,
    );

    // 显式提交混乱态，回退
    await expectNoCrash(
      () => git.autoCommit(USER_ID, "chaos: update_node 半成品"),
      300000,
    );
    await expectNoCrash(
      () => git.revertToCommit(USER_ID, baseline.fullHash),
      300000,
    );

    // 服务仍可响应（INV-4a「能继续响应」）
    await expectNoCrash(() => map.readFullMap(USER_ID));

    // 不断言树一致——R 主题只守护「不崩」（同 create_node 回退用例说明）
  });
});
