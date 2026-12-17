# S5：TaskBatch schema + service

> 所属：plan/tmp/2026-07-25-long-task-orchestration-step-breakdown.md 的第 5 步
> 总设计：plan/长程任务编排-设计文档.md §6

## Context

S0-S4 完成了通用 SubAgentRunner 框架 + 收编 explore/review 两个真实 spec。
S5 起转向「长程任务编排」：Orchestrator 多 turn 编排需要状态持久化层——TaskBatch。
TaskBatch 是任务树（taskId → TaskNode，靠 parentId 串），持久化在 data/{userId}/tasks/{batchId}.json。
S6 Orchestrator 用它驱动 planning→running→reviewing→completed 状态机，S10 用它 resume。

S5 边界：只实现 schema + service（读写/resume 扫描方法），不接 app.ready hook（S10）、不实现 Orchestrator 状态机（S6）。

## 设计决策（已确认）

1. **shared schema 不写 readonly**：Zod 不原生支持 readonly，与现有 map.ts/config.ts 一致（z.object({...})）。backend service 层需要 readonly 时单独定义 interface 或用 Readonly<> 包装。
2. **SubAgentType/SubAgentRunResult 在 shared 重新定义 schema**：shared 不反向依赖 backend。task-batch.ts 独立定义 SubAgentTypeSchema 枚举 + SubAgentRunResultSchema（字段对齐 backend types.ts，但不 import backend）。backend service 层做类型适配（SubAgentRunResult → schema 的结构）。
3. **_version:1 独立版本**：TaskBatch 自带 _version，独立于 CURRENT_DATA_VERSION（数据 schema）和 CURRENT_FORMAT_VERSION（ZIP 包）。首版无 migrator，schema 变更时按 docs/数据schema设计/数据格式 兼容升级方案.md 走。
4. **service 用 fse.readdir/readJson/writeJson**：与 map-service 同模式，无独立 utils。写盘用 fse.writeJson（非原子 rename，与现状 map-service 一致；原子写留后续优化）。
5. **scanForResume 方法纯逻辑**：S5 只写方法（扫描 tasks/*.json + 把 running/suspended 改 interrupted + 返回需重派列表），app.ready hook 接入留给 S10。
6. **测试遵循现有模式**：schema.parse() + 断言字段值/默认值/拒绝无效值（非 round-trip）。service 测试用临时目录 + removeDirWithRetry。

## 数据结构（设计文档 §6.1）

```ts
// data/{userId}/tasks/{batchId}.json
interface TaskBatch {
  _version: 1;
  batchId: string;
  userRequest: string;
  parentSessionId: string;       // 关联 chat session
  status: BatchStatus;           // "planning"|"running"|"reviewing"|"completed"|"failed"|"interrupted"
  concurrency: number;
  rootTaskId: string;
  tasks: Record<string, TaskNode>;  // taskId -> node（树靠 parentId 串）
  createdAt: string;
  updatedAt: string;
  traceId: string;
}

interface TaskNode {
  id: string;
  parentId: string | null;
  type: SubAgentType;            // "page-gen"|"animation-gen"|"review"|"explore"
  spec: SubTaskSpec;
  status: "pending"|"running"|"suspended"|"completed"|"failed"|"interrupted";
  result?: SubAgentRunResult;
  childIds: string[];
  attempt: number;
  createdAt: string;
  startedAt?: string;
  completedAt?: string;
}

interface SubTaskSpec {
  type: SubAgentType;
  description: string;
  acceptanceCriteria: string[];
  inputs: { nodeId?: string; parentId?: string; htmlFilename?: string; constraints?: Record<string, unknown> };
  dependsOn?: string[];
  config?: Record<string, unknown>;  // Partial<SubAgentSpec>，用 Record 避免循环引用
}
```

## 改动清单

| 文件 | 改动 |
|---|---|
| `packages/shared/src/schemas/task-batch.ts`（新） | Zod schema：CURRENT_TASK_BATCH_VERSION=1 + SUPPORTED + SubAgentTypeSchema + SubAgentRunResultSchema + SubTaskSpecSchema + TaskNodeSchema + TaskBatchSchema + BatchStatusSchema；导出类型（z.infer） |
| `packages/shared/src/schemas/task-batch.test.ts`（新） | schema.parse 测试：完整字段解析 + 默认值（status/concurrency/attempt/childIds）+ 拒绝无效 SubAgentType/BatchStatus + _version 字段存在 + 未知 key 被 strip |
| `packages/shared/src/schemas/index.ts` | 加 `export * from "./task-batch.js"` |
| `packages/backend/src/services/task-batch-service.ts`（新） | TaskBatchService：readBatch/writeBatch（fse.readJson/writeJson + schema.parse 校验）/listBatches（readdir）/scanForResume（扫描 status!==completed，running/suspended→interrupted，返回需重派 taskId 列表）/updateTaskStatus（单 task 状态更新 + 原子重写） |
| `packages/backend/src/services/task-batch-service.test.ts`（新） | service 测试：round-trip 读写 + scanForResume 行为 + updateTaskStatus + 路径/版本校验 |

**不改**：backend types.ts（SubAgentRunResult/SubAgentType 保持不变，service 层适配）、agent-flow.ts、runner.ts、sub-agent/*。

## 关键文件
- shared schema 模板：packages/shared/src/schemas/map.ts（CURRENT_DATA_VERSION/SUPPORTED 模式 + z.object 不写 readonly）
- service 模板：packages/backend/src/services/map-service.ts（dataDir 构造 + fse.readJson/writeJson/readdir + path.join）
- 测试模板：packages/shared/src/schemas/map.test.ts（schema.parse + assert）+ packages/backend/src/agents/review-animation-agent.test.ts（captureAppendLog + setupTestNode + removeDirWithRetry）
- app.ready hook（S10 用）：packages/backend/src/server-main.ts:99

## 验证

```bash
cd packages/shared && npm run build -w @knowledge-world/shared 2>&1 | tail -3
cd packages/shared && node --import tsx --test src/schemas/task-batch.test.ts
cd packages/backend && node --import tsx --test src/services/task-batch-service.test.ts
cd packages/backend && npm run build -w @knowledge-world/backend 2>&1 | tail -3
node scripts/test.mjs smoke
```

完成定义：schema + service 单测全绿 + tsc 通过 + smoke 全绿 → commit `[测试:smoke:passed]` → 进 S6
