# 长程任务测试暴露的 agent bug 清单

> 来源：scripts/long-task-e2e/ 20 个用例全量跑（2026-08-04）
> 修复原则：按 CLAUDE.md 的 TDD routine——先写失败测试复现 → 修代码 → 回归
> 每个修复用独立子 agent（Agent 工具 spawn），节省 main session 上下文

## 修复状态（2026-08-04 完成）

| Bug | 状态 | 说明 |
|---|---|---|
| Bug 1（planner 没填 parentId 致 failed） | ✅ 已修 | schema 加 refine + 工具层强校验必填 + prompt 强化 |
| Bug 2（parentId="null" 字符串） | ✅ 已修 | parentIdRefine 拒绝伪 null 字符串 |
| Bug 3（dispatch_child parentId） | ✅ 已修 | 根因纠正：实为 write_subtask_spec 顶层 parentId 问题（同 Bug 2），补充 prompt 指导 + dispatch_child 验证 |
| Bug 4（root type=explore） | ⏭ 不修 | 有意占位（orchestrator.ts:174 注释"root 无实际类型，用 explore 占位"），非 bug |

**验证**：smoke 全绿（513s，shared/backend/frontend/electron/audit 全 PASS），backend mock 1544 测试通过。

## 修复详情

### Bug 1+2 修复（同源，一起修）
- `orchestration-tools.ts`：新增 `PSEUDO_NULL_STRINGS` + `isPseudoNullString()` + `parentIdRefine`，顶层 parentId 和 inputs.parentId 都加 refine 拒绝伪 null 字符串；page-gen 类型 inputs.parentId 工具层强校验必填
- `planner-turn.ts`：prompt 强化，区分顶层 parentId（任务树）和 inputs.parentId（页面挂载），告知 LLM 不要填 "null" 字符串
- `orchestration-tools.test.ts`：4 个复现测试（不传 parentId / "null" 字符串 / 顶层 "null" / 合法通过）
- `orchestrator.test.ts` + `planner-turn.test.ts`：适配旧测试断言

### Bug 3 修复
- 根因纠正：trace 证明 fraction-pie-animation 是 planner write_subtask_spec 创建的顶层子任务（非 dispatch_child 派生），和 Bug 2 同源。dispatch_child 工具本身 parentId=taskId 正确
- `orchestration-tools.ts`：schema describe 增强（区分两种 parentId）
- `planner-turn.ts`：新增顶层 parentId 章节
- `orchestration-tools.test.ts`：3 个回归测试（顶层省略/重试/dispatch_child 嵌套）

### Bug 4 判定
- `orchestrator.ts:174` `type: "explore"` 注释明确"root 无实际类型，用 explore 占位"
- root 任务不实际派发执行（只做规划），SubAgentType 无 "root" 类型
- 有意设计，非 bug，不修

---

## 复现环境

- LLM: 讯飞 xopglm51（test-config.json 的 real_llm）
- 测试框架: `scripts/long-task-e2e/runner.mjs`
- 保留数据: `scripts/long-task-e2e/results/<caseId>/`
- 评估报告: `scripts/long-task-e2e/results/<caseId>/report.json`
- batch.json: `scripts/long-task-e2e/results/<caseId>/<userId>/tasks/*.json`
- trace: `scripts/long-task-e2e/results/<caseId>/<userId>/traces/*.jsonl`

## Bug 1（最高优先级，致任务直接 failed）: planner write_subtask_spec 没填 parentId

**复现用例**: lt-18（英语词汇测验）
**现象**: page-gen 子任务 `english-vocab-quiz` 直接 failed，报错：
```
page-gen 子任务 english-vocab-quiz 缺少必填字段：parentId。
planner 必须在 write_subtask_spec 的 inputs 里填写 parentId（挂载父节点 node-id）和 nodeId（合法节点 ID）。
```
**report.json**: `scripts/long-task-e2e/results/lt-18/report.json`（status=fail, nodeCount=1, dist={failed:1}）
**batch.json**: `scripts/long-task-e2e/results/lt-18/lt-18/tasks/*.json`（看 english-vocab-quiz 任务的 spec.inputs，parentId 应为空）

**根因待查**: planner LLM 调 write_subtask_spec 时没传 parentId。两种可能：
1. planner 的 system prompt / 工具描述没强调 parentId 必填 → LLM 漏填
2. write_subtask_spec 工具的 input schema 把 parentId 设成 optional，但 page-gen 执行时强校验必填 → 两者不一致

**相关代码**:
- `packages/backend/src/agents/orchestrator/orchestration-tools.ts` — write_subtask_spec 工具定义（看 parentId 字段的 schema：optional 还是 required？工具描述有没有强调必填？）
- `packages/backend/src/agents/sub-agent/page-gen-spec.ts` — page-gen 执行时校验 parentId 必填的地方（报错文案在这里）
- `packages/backend/src/agents/orchestrator/planner-turn.ts` — planner turn 的 system prompt（看有没有指示 LLM 必填 parentId）

**TDD 修复方向**:
- 先写测试复现：模拟一个 write_subtask_spec 调用，不传 parentId，看 page-gen 是否 failed（应复现）
- 修法选择：要么 write_subtask_spec schema 把 parentId 设为 required 并在工具层校验拒绝（让 planner LLM 知道必须填），要么在 page-gen 执行前用 planner 的 selected_node / 上下文给 parentId 兜底默认值
- 推荐：schema 层 required + 工具描述强调"page-gen 任务必填 parentId=挂载父节点 node-id"，让 LLM 明确知道。同时 page-gen 兜底：若 parentId 缺失，用 caseDef 的 selected_node_id 或 root 兜底而非直接 failed（更健壮）

---

## Bug 2: parentId 写成字符串 "null" 而非 null

**复现用例**: lt-01（分数运算，status=pass 但数据有问题）
**现象**: `fraction-ops` 任务的 `spec.inputs.parentId` = `"null"`（字符串），不是 null。导致 fraction-ops 没正确挂在 math 节点下。
**batch.json**: `scripts/long-task-e2e/results/lt-01/lt-01/tasks/*.json`（看 fraction-ops 任务的 spec.inputs.parentId）

**根因待查**: planner LLM 在 write_subtask_spec 时把 parentId 写成了字符串 "null"。write_subtask_spec 工具的 input schema 如果 parentId 是 string 类型，LLM 可能传 "null" 字符串而非省略。
**注意**: 这个 bug 和 Bug 1 是同一类——planner 对 parentId 的处理有问题。Bug 1 是完全不填，Bug 2 是填了 "null" 字符串。

**相关代码**: 同 Bug 1（orchestration-tools.ts + planner-turn.ts）

**TDD 修复方向**:
- 写测试：模拟 write_subtask_spec 传 parentId="null"，验证工具层应该把它规范化为真 null 或拒绝
- 修法：write_subtask_spec 工具 execute 时，若 parentId 是字符串 "null" 或空串，规范化为 null（或拒绝并提示 planner）

---

## Bug 3: dispatch_child 派生的子任务 parentId=null（应指向父任务）

**复现用例**: lt-14（分数切饼动画，status=pass 但嵌套关系错）
**现象**: `fraction-pie-animation`（animation-gen，由 page-gen 通过 dispatch_child 派生）的 `parentId` = null。应该指向 `fraction-pie-main`（派生它的 page-gen 父任务）才对，任务树嵌套关系没建立。
**batch.json**: `scripts/long-task-e2e/results/lt-14/lt-14/tasks/*.json`（看 fraction-pie-animation 任务的 parentId）

**根因待查**: dispatch_child 工具提交 childSpec 时，没把当前子任务 id 填为新子任务的 parentId。
**相关代码**:
- `packages/backend/src/agents/sub-agent/dispatch-child-tool.ts` — dispatch_child 工具实现（看提交 childSpec 时有没有填 parentId = 当前 taskId）
- `packages/backend/src/agents/orchestrator/orchestrator.ts` — Orchestrator 接收 dispatch_child 提交、加进任务树的逻辑（看 parentId 是否被正确设置）

**TDD 修复方向**:
- 写测试：模拟 page-gen 子任务调 dispatch_child，验证新子任务的 parentId = 派生者的 taskId
- 修法：dispatch_child 工具或 Orchestrator 在加 child 进任务树时，强制 parentId = 当前子任务 id

---

## Bug 4: root 任务 type=explore（语义不对）

**复现用例**: 所有 20 个用例
**现象**: TaskBatch 的 root 任务 `type` = `"explore"`，但 root 是用户的原始请求，不应该是 explore 类型。
**batch.json**: 任意用例的 tasks.root.type

**根因待查**: Orchestrator 初始化 root 任务时硬编码 type="explore"？还是 SubAgentType 枚举没有合适的 "root"/"batch" 类型？
**相关代码**:
- `packages/backend/src/agents/orchestrator/orchestrator.ts` — 初始化 root 任务的代码（看 type 怎么设的）
- `packages/backend/src/agents/sub-agent/types.ts` — SubAgentType 枚举（有没有 root 类型）
- `packages/shared/src/schemas/task-batch.ts` — TaskNode schema 的 type 字段

**影响评估**: 所有用例都这样但都跑通了，可能只是语义标签不影响功能。优先级最低。
**TDD 修复方向**:
- 若 SubAgentType 无 root 类型：新增 "root" 类型，Orchestrator 初始化 root 用它
- 若有但没用上：改 Orchestrator 初始化逻辑
- 注意：root 任务不实际派发执行（只做规划），改 type 不能影响状态机

---

## 修复顺序建议

1. **Bug 1**（致任务 failed，最严重）—— 先修
2. **Bug 2**（数据不规范，和 Bug 1 同源）—— 一起修（都在 write_subtask_spec / planner prompt）
3. **Bug 3**（嵌套关系错，独立）—— 单独修
4. **Bug 4**（语义，无害）—— 最后修或暂不修

## 修复后验证

每个 bug 修完后：
1. 跑相关单元测试（node scripts/test.mjs smoke 或 backend mock 测试）
2. 重跑对应用例确认修复（如 Bug 1 修完重跑 lt-18 应 pass）：
   ```bash
   LT_E2E_VERBOSE=1 node --unhandled-rejections=strict scripts/long-task-e2e/runner.mjs run --only lt-18
   ```
3. 注意重跑要 ~5-30 分钟（真实 LLM）

## 给子 agent 的提示

每个 bug 派一个独立子 agent（Agent 工具，general-purpose 类型），给它的 prompt 应包含：
- 本 bug 的「复现用例」「现象」「根因待查」「相关代码」「TDD 修复方向」
- 要求：先读相关代码确认根因 → 写失败测试复现 → 修代码 → 跑 smoke 测试
- 要求：遵循 CLAUDE.md（强类型无 any、ESM、path.join、双模式不可互伤、TDD routine）
- 不要求子 agent 跑长程 e2e（太慢），只需单元/集成测试复现 + smoke
