# 任务：修复长程任务批次的「节点管理能力缺口」

> 把以下整段内容作为 prompt 交给负责修改的 AI coding agent。仓库：knowledge_map（TypeScript，npm workspaces，backend Fastify + Agent 编排）。

---

## 一、你的任务

修复一个已在生产环境复现的长程任务（batch）缺陷：**批量链路里没有任何角色能执行「删除 / 移动 / 链接知识节点」，导致含这类要求的批次必然失败并陷入重试循环**。

请先读代码定位，再**先写失败测试**，再实现修复，最后跑回归。不要基于猜测改代码。

## 二、系统架构速览（先建立心智模型）

- 聊天主 agent（main，`packages/backend/src/agents/agent-flow.ts`）**有地图管理工具**：`create_node` / `delete_node` / `move_node` / `create_link_node`（`packages/backend/src/agents/tools/map-tools.ts`，分别约在 `:645`、`:722`、`:535`）。
- 主 agent 可触发**后台长程任务**（batch）：Orchestrator（`packages/backend/src/agents/orchestrator/orchestrator.ts`）→ **planner**（`planner-turn.ts`）用编排工具（`orchestration-tools.ts`：`read_task_batch` / `write_subtask_spec` / `retry_task` / `dispatch_pending` / `read_subtask_result` / `request_review` / `finalize_batch`）拆任务。
- 子任务类型：`page-gen` / `explore` / `review` / `generic` / `animation-gen`。
  - `page-gen` 子 agent 的工具集**只有建页相关**（`create_node` / `edit_html` / `self_check` 等，见 `packages/backend/src/agents/sub-agent/page-gen-spec.ts`），**没有**删除/移动/建链工具。
  - `generic` 子 agent 只有 4 个只读/半写工具：`search_bounded` / `read_bounded` / `read_visual_report` / `edit_html`（`generic-spec.ts:77`），系统 Skill 白名单当前只有 `review-v2`（`generic-spec.ts:39`）。
- `page-gen` 可通过 `dispatch_child`（`packages/backend/src/agents/sub-agent/dispatch-child-tool.ts`）派生嵌套子任务，`childSpec.type` 允许 `generic`（`:97`），`constraints` 是任意 record（`:101-106`）。

## 三、生产事故现场（已证实）

服务器：`http://180.76.60.240:5173`，批次 `batch-55543_w7hu3z`（2026-11-04）。

1. 用户要求把一个旧页面（节点 `intro10`）拆成多个有前后依赖的节点，并「原来的文档就不要了」。
2. planner 拆出 9 个 `page-gen`（`pressure-two-sources`、`liquid-pressure-depth`、…、`pressure-routes-summary`、`pressure-review`）+ 2 个收尾任务。**9 个页面全部成功交付**（HTML 49–63KB）。
3. 收尾任务要求「删除旧节点 `intro10` + 把 3 个页面挂到 `pressure-routes-summary` 下」。`page-gen` 没有这些工具，于是用 `dispatch_child` 派 `generic` 子任务：
   - 第一次 `childSpec.inputs.constraints.skill = "html-authoring"` → 运行时炸：
     `子任务执行异常: generic subagent: unknown skill "html-authoring"（available：review-v2）。`
   - 重试时 skill 丢失 → 派发前炸：
     `子任务派发异常: generic subagent: inputs.constraints.skill 缺失（当前可用：review-v2）。`
   - 改成合法 `review-v2` 后 → generic 只有 4 个只读工具，子 agent 只能如实报告：
     `❌ 无法修复（工具缺失，未做任何修改）… 不存在 create_link_node，也没有任何等价工具`。
4. planner 的 Review 铁律「page-gen/animation-gen 零交付却 status=completed 不得 accept」导致它反复 `retry_task`；任务树从 10 个膨胀到 25+，批次进入重试循环（Review 上限 `safety < 5`，见 `orchestrator.ts:938-940`），最终人工暂停批次、由主 agent（有地图工具）完成收尾后取消。

**关键结论**：这不是 LLM 能力问题，是**能力错配 + 缺少 fail-fast 校验 + 不可重试失败被当成可重试**。

## 四、根因（三条，均有代码证据）

### R1. `dispatch_child` 不校验 childSpec 的 skill / 必填字段
`dispatch-child-tool.ts:97-113` 只校验结构，不校验 `type === "generic"` 时 `constraints.skill` 是否存在且在白名单内。非法 spec 会先落进任务树，直到 `runSubAgent` 运行时才抛错——等于把校验错位到最贵的位置（与 2026-11-04 已修的 page-gen nodeId 写时校验同源问题，那次修复见 `orchestration-tools.ts` 的 `A2c` 段，可作为实现范式）。

### R2. 批量链路缺少「节点管理」能力归属
- planner：只有编排工具，没有地图工具；
- page-gen：只有建页工具；
- generic：只有只读工具；
- 主 agent：有地图工具，但批次是后台异步跑，批次内拿不到主 agent 的工具。

因此「删旧节点 / 建链接 / 移动节点」这类要求，**在批次内无论怎么重试都不可能成功**。

### R3. Review 把「能力缺失」当成可重试失败
`planner-turn.ts:45-46` 的审核铁律只按「零交付」判断，没有区分「模型没做好（可重试）」与「环境根本没有这个工具（不可重试）」。于是 planner 反复重试，浪费 20+ 子任务和大量 token，还会把已完成的页面重新生成（本次 `page-b3` / `page-d2` 被重跑，取消时被记为 failed，尽管页面早已交付）。

## 五、需要你做的修复（按优先级）

### P0-1 `dispatch_child` 写时白名单校验（必须）
- 当 `childSpec.type === "generic"`：`inputs.constraints.skill` 必须存在且属于 generic 的 `SYSTEM_SKILLS`；否则**不要落任务**，工具直接返回 error，文案里给出可用 skill 列表和正确示例（照抄 `orchestration-tools.ts` 的 A2c 文案风格）。
- 其它 type：至少校验该 type 的必填 `inputs`（复用 registry / spec 的校验逻辑，不要复制第三份规则）。
- 把 `SYSTEM_SKILLS` 从 `generic-spec.ts` 导出（或抽到独立模块）作为唯一真相源，避免 dispatch 校验与运行时注册表漂移。
- 测试（先红后绿）：
  1) unknown skill → error，batch 任务树不新增 child；
  2) skill 缺失 → error + 列表；
  3) 合法 `review-v2` → 通过；
  4) 回归：现有 `dispatch-child-tool.test.ts` / `dispatch-child-e2e.test.ts` 全绿。

### P0-2 明确能力归属（先给方案对比，再实施）
三选一，**默认推荐 A**；若你认为 B 更合适，先给出对比（改动面 / 风险 / 测试成本）再动手：

- **A（推荐）**：批次只建页面。planner 提示词明确「删除/移动/链接节点不属于批次任务，不要写进 batch，也不要派 generic 去做」；批次终态时（`batch-terminal-followup.ts`）把「待主 agent 收尾」的动作清单写进终态报告/会话消息，由主 agent 在批次结束后执行。
- **B**：新增 `node-ops` 子 agent 类型，只挂 `create_link_node` / `delete_node` / `move_node`（最小权限 + 白名单 + 审计日志），page-gen 只允许派它做节点管理。
- **C**：给 page-gen 直接挂地图管理工具（**不推荐**，越权且破坏职责边界）。

无论选哪个，都必须保证：**二次运行时不会重复建页 / 不会重复删节点**（幂等），并保留 trace 可观测。

### P0-3 Review 区分「不可重试」失败
- 给失败原因加分类：`capability_missing`（工具/skill 不存在、unknown skill、工具缺失）→ **不可重试**；其余（生成质量、超时、校验不通过）→ 可重试。
- planner 收到 `capability_missing` 时不要 `retry_task`；在终态报告里列出「需要主 agent 处理的收尾动作」。
- 测试：mock 一个 `capability_missing` 失败 → 断言不会再次 dispatch、任务数不膨胀、批次能收敛到终态。

## 六、验收标准（Definition of Done）

1. 单测：P0-1 四类用例、P0-3 收敛用例全绿。
2. 集成（mock）：构造「拆页 + 删除旧节点」批次，断言：
   - 不产生 doomed 的 generic 子任务；
   - 批次在有限步内收敛（completed 或 completed-with-needs-main-agent），**不进入重试循环、任务数不膨胀**；
   - 终态报告明确写出「哪些动作需要主 agent 收尾」。
3. 真机（按仓库 CLAUDE.md 要求，修改 Agent 行为必须加 `src/test-real/` 用例）：
   - 新增或扩展一个真实 LLM 用例，覆盖「拆页并删除旧页面」场景；
   - 用 `npm run test:real:record` 录制回放缓存，提交 `recorded-responses.json`。
4. 回归：`node scripts/test.mjs smoke` 全绿；`tsc --noEmit` 通过。
5. 生产可观测：不改数据 schema；若需要主 agent 收尾，`GET /api/debug/batches/:userId` 能看到「needs-main-agent」摘要。

## 七、约束与红线

- **先写失败测试**（TDD）：修复前必须有一条能稳定复现的 red。
- 不要用「把 generic 的 ALL_TOOLS 扩成写工具」来绕过——review-v2 是只读审核，扩权会破坏审核可信度。
- 不要只在提示词里喊「不要派」，必须有代码层校验（prompt 会被模型忽略，校验不会）。
- 双模式（desktop IPC / server HTTP）不得互伤；共享层改动要双模式验证。
- 最小权限：任何新增给子 agent 的写工具都必须有白名单、审计日志和拒权测试。
- 不改 `node.json` / `map.json` / `config.json` 字段 → 不需要 bump `CURRENT_DATA_VERSION`。
- 错误日志要可搜索（`logWarn` / `req.log.error`，带 userId/batchId/taskId），禁止空 catch。
- 中文注释/文案，遵守仓库现有风格。

## 八、建议阅读顺序

1. `packages/backend/src/agents/sub-agent/dispatch-child-tool.ts`
2. `packages/backend/src/agents/sub-agent/generic-spec.ts`（`SYSTEM_SKILLS`、`ALL_TOOLS`）
3. `packages/backend/src/agents/sub-agent/page-gen-spec.ts`（工具集、`buildDispatchChildTool` 注册、prompt 里对 dispatch_child 的说明）
4. `packages/backend/src/agents/tools/map-tools.ts`（`delete_node` / `create_link_node` / `move_node`）
5. `packages/backend/src/agents/orchestrator/orchestrator.ts`（Review 循环 `safety < 5`）、`planner-turn.ts`（审核铁律）、`batch-terminal-followup.ts`（终态报告）
6. `packages/backend/src/agents/tools/index.ts`（主 agent 工具装配）

## 九、复现方式（本地）

1. 起 dev 服务（`scripts/start.sh` / `start.bat`），选一个叶子节点。
2. 发消息：「把这个节点的内容拆成多个有前后依赖的节点，拆完把旧节点删掉」。
3. 观察：planner 是否派 `generic` 收尾任务 → 报 `unknown skill` / `skill 缺失` / `工具缺失` → Review 是否反复 retry、任务数是否膨胀。
4. 或直接用单元测试复现：构造 `childSpec.type="generic"` 且 `constraints.skill="html-authoring"` 调 `dispatch_child`，断言当前会落任务（修复后应拒绝）。

## 十、交付物

- 代码改动（含测试）
- 一段简短的根因/修复说明（写进 `plan/bug追踪/`）
- 修复前后对比证据（red → green 的测试输出；如能跑生产复现，附批次 debug 截图/接口响应）
