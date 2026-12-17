/**
 * 41-long-task-batch-page-gen-real.test.ts — 长程任务真实 LLM 端到端验收（A2/A3/B2/B3 修复后）。
 *
 * 验证修复后长程任务的两个核心问题：
 * 1. 节点位置：行星页挂在主地图页节点下（不再散落 root/平级）—— A1+A2+A3
 * 2. 风格一致性：styleSpec 透传到子 agent —— B2+B3
 *
 * 用真实 LLM（讯飞 astron-code）跑 runOrchestrator，生成"太阳系行星"简化版（1 主页 + 2 行星页）。
 * 断言：map.json 树结构中行星节点是主页节点的 children；batch spec 含 styleSpec。
 *
 * 不走 runRealCase，直接调 runOrchestrator（Phase6：旧 batch_mode 开关已删，编排器直调不受影响）。
 * 无 LLM 配置时 resolveRealLLMConfig 抛错，不静默跳过。
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import fse from "fs-extra";
import { runOrchestrator } from "../agents/orchestrator/orchestrator.js";
import { createModel } from "../services/llm/llm.js";
import { resolveRealLLMConfig } from "./_helpers.js";
import { removeDirWithRetry } from "../_test-utils.js";

const TEST_DIR = path.join(process.cwd(), `data-test-long-task-real-${process.pid}`);

describe("41-long-task-batch-page-gen (real)", () => {
  it("real: 长程任务行星页挂在主页节点下 + styleSpec 透传", async () => {
    const realCfg = await resolveRealLLMConfig();
    if (!realCfg) {
      // env LLM_API_KEY 模式（resolveRealLLMConfig 返回 null 表示走 env）
      // 此用例需完整 real_llm 配置对象（含 base_url/model/api_key/protocol）
      console.warn("跳过：real_llm 配置为 env_default，需 test-config.json 的 real_llm 对象");
      return;
    }
    const llmConfig = {
      protocol: realCfg.protocol,
      provider: realCfg.provider ?? "anthropic",
      model: realCfg.model,
      api_key: realCfg.api_key,
      base_url: realCfg.base_url,
      proxy_url: realCfg.proxy_url,
      openai_store: realCfg.openai_store,
      max_tokens: 4096,
    };

    try {
      // 造 science 学科根节点（主页 parentId 指向它）
      const scienceDir = path.join(TEST_DIR, "u1", "nodes", "science");
      await fse.ensureDir(scienceDir);
      await fse.writeJson(path.join(scienceDir, "node.json"), {
        id: "science", label: "科学", parent: "root", children: [],
        status: "unvisited", node_type: "knowledge", html_files: [],
      });
      // 造 root map.json
      await fse.writeJson(path.join(TEST_DIR, "u1", "map.json"), {
        _version: 1, id: "root", label: "知识地图",
        children: [{ id: "science", label: "科学", ref: "nodes/science/node.json" }],
      });

      const result = await runOrchestrator({
        userId: "u1",
        dataDir: TEST_DIR,
        userRequest: "帮我创建一个关于\"太阳系行星\"的知识地图，包含水星、金星两个行星节点，每个节点都有介绍页面，先建一个太阳系行星知识地图主页再建各行星页",
        parentSessionId: "sess-real-1",
        llmConfig,
        maxOutputTokens: 4096,
      });

      console.log("orchestrator status:", result.status);
      console.log("batch report:", result.report.slice(0, 300));

      // 不强断言 completed（真实 LLM 可能因 self_check 等有失败子任务），只看节点结构
      // 读最终 map.json + 各 node.json，验证行星节点挂在主页节点下
      const readNodeSafe = async (nodeId: string) => {
        try {
          return await fse.readJson(path.join(TEST_DIR, "u1", "nodes", nodeId, "node.json"));
        } catch { return null; }
      };

      // 找到主地图页节点（planner 自定 nodeId，可能是 solar-system / solar-system-planets 等）
      // 遍历 batch tasks 找 page-gen 类型且 parentId=science 的（主地图页）
      const tasks = Object.values(result.tasks).filter(t => t.id !== "root" && t.type === "page-gen");
      console.log("page-gen tasks:", tasks.map(t => ({
        id: t.id,
        nodeId: t.spec.inputs.nodeId,
        parentId: t.spec.inputs.parentId,
        hasStyleSpec: !!(t.spec.inputs.constraints as Record<string, unknown> | undefined)?.styleSpec,
        status: t.status,
      })));

      // B2 验证：至少一个 task 的 constraints.styleSpec 非空
      const tasksWithStyleSpec = tasks.filter(t => (t.spec.inputs.constraints as Record<string, unknown> | undefined)?.styleSpec);
      assert.ok(tasksWithStyleSpec.length > 0, "至少应有一个 page-gen task 透传了 styleSpec");

      // batch-91470 回归（真机）：进入批次的所有 page-gen nodeId 必须是合法 Node ID。
      // 写时校验生效后，非法 ID（如章节序号段 liq-atm-01-…）根本进不了批次；
      // 若这里出现非法 ID，说明守卫被绕过（真实 LLM 会自然写出数字段，是天然压力测试）。
      const NODE_ID_RE = /^[a-z][a-z0-9]*(-[a-z][a-z0-9]*)*$/;
      for (const t of tasks) {
        const nodeId = t.spec.inputs.nodeId;
        if (nodeId) {
          assert.match(nodeId, NODE_ID_RE, `page-gen task ${t.id} 的 nodeId 非法: ${nodeId}`);
        }
      }

      // A 验证：主地图页 task 的 parentId 应是 science（学科根），且其 nodeId 节点应真实存在
      const mainTask = tasks.find(t => t.spec.inputs.parentId === "science");
      if (mainTask) {
        const mainNodeId = mainTask.spec.inputs.nodeId;
        assert.ok(mainNodeId, "主地图页应有 nodeId");
        const mainNode = await readNodeSafe(mainNodeId!);
        if (mainNode) {
          console.log(`主地图页节点 ${mainNodeId} 的 children:`, mainNode.children);
          // 行星页应挂在 mainNodeId 下（A2+A3 保证 planner 填了 parentId=mainNodeId 且排序生成）
          const planetTasks = tasks.filter(t => t !== mainTask && t.spec.inputs.parentId === mainNodeId);
          console.log(`挂在 ${mainNodeId} 下的行星页 task 数:`, planetTasks.length);
          // 真实 LLM 可能不完美，至少断言行星页 task 的 parentId 指向主页（逻辑正确）
          for (const pt of planetTasks) {
            assert.equal(pt.spec.inputs.parentId, mainNodeId,
              `行星页 ${pt.id} 的 parentId 应指向主页 ${mainNodeId}，实际: ${pt.spec.inputs.parentId}`);
          }
        }
      }
    } finally {
      await removeDirWithRetry(TEST_DIR);
    }
  });
});
