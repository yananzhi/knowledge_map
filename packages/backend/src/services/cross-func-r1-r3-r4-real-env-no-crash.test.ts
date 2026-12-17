/**
 * R1 / R3 / R4 — 真实会员数据下不崩验证（INV-4a 程序不崩、不死、能继续响应）
 *
 * 守护不变式：
 *  - INV-4a：真实数据（节点多、层级深、单 HTML 大、relations 跨节点引用密、
 *    含 v7 迁移态数据）下，地图全量读取 / git 历史回退 / agent cancel 大 HTML 编辑
 *    都不崩、不卡死、服务仍可继续响应。
 *
 * 设计原则（来自旬飞，核心要求）：
 *  R 主题唯一守护目标是「程序不崩」。数据对不对是次要的，**不崩是硬指标**。
 *  不断言数据正确、不断言一致。真实数据有合成数据不具备的特征——节点数量大、
 *  层级深、单 HTML 文件大、relations 跨节点引用密、可能含旧版本迁移过的数据。
 *
 * fixture（git tracked 共享资源，测试绝对不修改）：
 *  - 路径：data-test/fixtures/real-env/
 *  - 内容：686 文件，209 节点目录，map.json（_version=7，root + children 标准结构），
 *    nodes/{id}/node.json（v7 形态），多个节点带大 HTML（最大 142KB）
 *  - fixture 无 .git（R3 回退测试需自行 git init + autoCommit 重建历史）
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
import { executeAgentFlow, type AgentFlowInput, type SSEEvent } from "../agents/agent-flow.js";
import { collectSSEEvents, findEvent } from "../agents/sse-helpers.js";
import { removeDirWithRetry } from "../_test-utils.js";

// ---------------------------------------------------------------------------
// fixture / 临时目录
// ---------------------------------------------------------------------------

const FIXTURE = path.join(process.cwd(), "data-test", "fixtures", "real-env");
const TMP_DIR = path.join(process.cwd(), "data-test", "real-env-tmp-r1-r3-r4");
const USER_ID = "default";

// fixture 里带大 HTML 的节点（142KB），R4 用它做 edit_html 目标
const LARGE_HTML_NODE_ID = "recreation-tank-war";

// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------

/**
 * 断言 fn 不抛未捕获异常、不卡死（带超时）。失败时 assert.fail。
 * 返回 fn 的返回值（若有）。
 *
 * R 主题超时给宽一点（120s 默认，git 操作用更长），因为真实数据操作慢
 * （208 节点文件 git add、142KB HTML 读写），且 Windows 高并发 smoke 下偶发慢 4-6 倍。
 */
async function expectNoCrash<T>(
  fn: () => Promise<T>,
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
 * 实现同 cross-func-c1-c2-c3-cancel-revert.test.ts 的 runAgentFlowWithAbort，
 * 但指向真实数据 fixture（经 TMP_DIR 复制）。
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
// R1 — 用真实会员数据刷新地图（readFullMap 全量读取）
// ---------------------------------------------------------------------------

describe("R1: 真实会员数据 readFullMap 全量读取不崩 (INV-4a)", () => {
  it("readFullMap 在合理超时内返回，不抛错，nodes 数量 > 100", async () => {
    const mapService = new MapService(TMP_DIR);

    const fullMap = await expectNoCrash(() => mapService.readFullMap(USER_ID));

    // 真实 fixture 有 209 节点目录，readFullMap 应读到 > 100
    const nodeCount = Object.keys(fullMap.nodes).length;
    assert.ok(
      nodeCount > 100,
      `真实数据 nodes 数量应 > 100，实际 ${nodeCount}`,
    );

    // 不断言数据正确/一致——R 主题只守护「不崩」
  });

  it("readMap 也正常返回，不抛错", async () => {
    const mapService = new MapService(TMP_DIR);

    const map = await expectNoCrash(() => mapService.readMap(USER_ID));

    // map.children 应非空（真实数据有多个 subject）
    assert.ok(
      map.children.length > 0,
      `map.children 应非空，实际 ${map.children.length}`,
    );
  });
});

// ---------------------------------------------------------------------------
// R3 — 真实数据下执行一次历史回退（revertToCommit）
// ---------------------------------------------------------------------------

describe("R3: 真实数据下历史回退 revertToCommit 不崩 (INV-4a/4b)", () => {
  it("ensureRepo + autoCommit 208 节点不崩，revertToCommit 不崩，回退后服务仍可响应", async () => {
    const git = new GitStateService(TMP_DIR);
    const map = new MapService(TMP_DIR);

    // 1. ensureRepo + autoCommit baseline（208 节点文件全 git add）
    //    真实数据 git add 可能慢，超时给 120s
    await expectNoCrash(() => git.ensureRepo(USER_ID), 300000);
    const baseline = await expectNoCrash(
      () => git.autoCommit(USER_ID, "baseline: 真实数据初始态"),
      300000,
    );
    assert.ok(baseline.fullHash, "baseline autoCommit 应返回 fullHash");

    // 2. 做一个小改动：addNode 加一个新节点 + autoCommit
    await expectNoCrash(() =>
      map.addNode(USER_ID, "root", {
        id: "r3-test-node",
        label: "R3测试节点",
        parent: "root",
        status: "unvisited",
        children: [],
        relations: [],
        level: "general",
        tags: [],
      }),
    );
    await expectNoCrash(
      () => git.autoCommit(USER_ID, "change: 加 R3 测试节点"),
      300000,
    );

    // 3. revertToCommit 回到 baseline——不崩、在超时内返回 RevertResult
    const result = await expectNoCrash(
      () => git.revertToCommit(USER_ID, baseline.fullHash),
      300000,
    );
    assert.ok(result.newCommit, "revertToCommit 应返回 newCommit");
    assert.ok(
      result.revertedCommitCount >= 0,
      "revertedCommitCount 应 >= 0",
    );
    assert.ok(Array.isArray(result.warnings), "warnings 应为数组");

    // 4. 回退后服务仍可响应（再调一次 readFullMap 不崩）
    await expectNoCrash(() => map.readFullMap(USER_ID));

    // 不断言 r3-test-node 是否被清除——R 主题只守护「不崩」
  });
});

// ---------------------------------------------------------------------------
// R4 — 真实数据下 cancel 一个正在编辑大 HTML 的 agent
// ---------------------------------------------------------------------------

describe("R4: 真实数据下 cancel 编辑大 HTML 的 agent 不崩 (INV-4a)", () => {
  it("agent edit_html 大 HTML 节点中途 cancel：generator 正常结束，不抛未捕获异常", async () => {
    // 先确认 fixture 里目标节点确实有大 HTML
    const nodeDir = path.join(TMP_DIR, USER_ID, "nodes", LARGE_HTML_NODE_ID);
    const htmlPath = path.join(nodeDir, `${LARGE_HTML_NODE_ID}.html`);
    const exists = await fse.pathExists(htmlPath);
    if (!exists) {
      // fixture 结构变化时跳过，不阻塞 R1/R3
      assert.ok(
        false,
        `fixture 中 ${LARGE_HTML_NODE_ID}.html 不存在，fixture 结构已变化，需更新 R4 用例`,
      );
    }

    const ctx = new TestContext(TMP_DIR);
    // 写入 LLM 配置（agent-flow 需要有效 api_key）
    const configService = new (await import("./config-service.js")).ConfigService(TMP_DIR);
    await configService.addLLMConfig(USER_ID, "mock-llm", VALID_LLM_CONFIG);
    await configService.setActiveLLM(USER_ID, "mock-llm");

    // edit_html 的 old_string 用 body 内确定存在且唯一的子串（edit_html 工具
    // 只在 <body> 内容上做替换，且要求 old_string 唯一），new_string 用大内容
    // 模拟大 HTML 编辑路径
    const oldString = "← 返回</button>\n<h1>坦克战争</h1>\n<p>经典街机坦克大战";
    const largeNewString = "<div>" + "y".repeat(5000) + "</div>";

    const { events, abortFired } = await expectNoCrash(
      () =>
        runAgentFlowWithAbort(
          ctx,
          USER_ID,
          "帮我修改坦克战争页面",
          {
            multiRound: [
              {
                toolCalls: [{
                  toolName: "edit_html",
                  args: {
                    node_id: LARGE_HTML_NODE_ID,
                    old_string: oldString,
                    new_string: largeNewString,
                  },
                }],
              },
              { text: "好的，已修改" },
            ],
          },
          LARGE_HTML_NODE_ID,
          TMP_DIR,
        ),
      60000,
    );

    // abort 在 edit_html 执行后触发
    assert.ok(abortFired, "abort 应在 edit_html 执行后触发（onWriteTool 回调）");

    // generator 正常结束：有 done 事件，不卡死
    const doneEvent = findEvent(events, "done");
    assert.ok(
      doneEvent,
      `应有 done 事件，实际: ${events.map((e) => e.type).join(", ")}`,
    );

    // 不断言 HTML 内容一致性——R 主题只守护「不崩」
    // （HTML 可能已被 edit_html 改了一半，可接受）
  });
});
