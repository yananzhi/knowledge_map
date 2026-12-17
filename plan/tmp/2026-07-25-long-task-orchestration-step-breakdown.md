# 长程任务编排 + 通用子 Agent 框架 — 逐步实现拆分

> **状态**：拆分定稿（待执行）。本文件是 [plan/长程任务编排-设计文档.md](../长程任务编排-设计文档.md) §11「分阶段实现路线」的落地细化版。
> **日期**：2026-07-25
> **关联**：
> - 总设计：[plan/长程任务编排-设计文档.md](../长程任务编排-设计文档.md)
> - 审查子 agent：`docs/核心agent设计/11-审查子Agent设计.md`
> - 并发底座：`docs/架构/并发互斥状态机与异常分析.md`、`plan/agent-core/并发问题.md`、`plan/tmp/2026-07-12-方案B-粗粒度并发控制实现.md`

## 0. 本文件的目的

总设计文档已定稿三层架构（Orchestrator / 父 LLM / SubAgentRunner）和 0–7 八阶段路线。本文件把八阶段切成 **14 个独立、可验证、可回滚的小步**，每步标注：

- **产出**：这一步交付什么
- **验证**：用什么 real/test 用例证明它 work（验证尺度：尽量细，每步可 real 验证）
- **依赖**：前置步骤

打 ★ 的步有现成 test-real 锚点，验证成本最低，是早期安全网。

---

## 1. 现状摸底结论（拆分的起点）

两个探查 agent 已摸清现状，关键结论如下。

### 1.1 现有子 agent 是「硬编码在工具 execute 回调里」的模式，不是编排框架

| 文件 | 角色 |
|---|---|
| `packages/backend/src/agents/agent-flow.ts` | 主 agent 单层循环，`maxSteps=30`，无嵌套雏形 |
| `packages/backend/src/agents/review-animation-agent.ts` | 读写子 agent（664 行），直接调 `streamText`，自带 prompt/工具/计时/raw-log |
| `packages/backend/src/agents/explore-html-agent.ts` | 只读子 agent，硬编码 |
| `packages/backend/src/agents/sub-agent/shared-html-tools.ts` | 唯一的子 agent 基础设施——工具工厂 `buildSubAgentHtmlTools`，不是 runner |
| `packages/backend/src/agents/tools/html-tools.ts` | 父 agent 工具注册，含 `explore_html`、`review_animation` |
| `packages/backend/src/agents/tools/context.ts` | `ToolContext`，含 `reviewModelOverride`/`reviewAnimationMode` |
| `packages/backend/src/services/debug/turn-registry.ts` | `SubagentBreakdown`/`SubagentStepTiming` 计时归因类型 |

- 子 agent 对主循环只是一个 `tool-call` → `tool-result` 对，内部多步循环全封装在子 agent 自己的 `streamText` 调用里。
- **不存在** SubAgentRunner / 注册表 / 任务拆分 / 嵌套 agent。
- **可复用资产**：`shared-html-tools.ts` 工厂模式、`SubagentBreakdown` 类型、两个子 agent 的 Input/Result 接口、`stepCountIs(maxSteps)` 模式。

### 1.2 review-animation-agent 有个已修的 bug，收编时守卫必须带过去

子 agent 曾在 `<body>` 末尾追加 IIFE `<script>` 覆盖 `<head>` 里的考试核心函数（`checkAnswers`/`evaluateAnswers` 等），破坏 LLM 评估通道。修复是「方案C」——代码守卫（`detectProtectedFunctionOverrides` 正则检测覆盖模式并拒绝编辑）+ 提示词约束双保险。收编 review 时这个守卫要迁入 review 工具集，且有现成 BUG 复现测试当 TDD 锚点。

### 1.3 现状是「全串行」设计，长程必须走多 turn 编排

| 约束 | 现状值 | 位置 | 对长程的影响 |
|---|---|---|---|
| **maxSteps** | 30（AI SDK 硬限制） | `agent-flow.ts` → `chatStream()` | 单次 `streamText` 绕不过去 → 长程必须拆多 turn |
| **maxToolCalls** | 50，跨轮累计 | `tool-call-limiter.ts` | 长程会撞顶 → 子 agent 要独立配额 |
| **LoopBreaker** | `consecutive=30, identical=2` | `loop-breaker.ts` | 子 agent 可能需重复操作 → 独立 breaker |
| **LLM 并发 Semaphore** | `maxParallelLlmCalls=1`，全局串行 | `llm-concurrency.ts` | 子 agent 并发受此限 → **这是现成的并发总闸** |
| **toolQueue** | 单 agent 内串行 | `tool-queue.ts` | 子 agent 要并行 → 各自独立 queue |
| **WriteLock** | per-user，纯内存，无限持有，AsyncLocalStorage 可重入 | `services/concurrency/write-lock.ts` | 无持久化锁 → resume 要重新设计 |
| **Turn 级锁** | 60s 等待 + 无限持有 | `chat-send-routes.ts` | 长 turn 饿死其他 turn（BUG-V），长程不能占这个锁 |

### 1.4 核心判断（决定拆分策略）

1. **长程 ≠ 单 turn 突破 maxSteps**。maxSteps 是 AI SDK 层面硬限制，绕不过去。长程 = **多 turn 编排**：每 turn 受 maxSteps 约束，跨 turn 状态持久化在 TaskBatch。Orchestrator 驱动多个独立 turn（planner turn + 各子 agent turn），而非一个超长 turn。
2. **Orchestrator 并发池应复用 Semaphore 作总闸**，不另起并发原语。子 agent 各自独立 toolQueue + LoopBreaker + ToolCallLimiter，共享 LLM Semaphore 防速率超限。WriteLock 继续兜底 map 写互斥。
3. **子 agent 独立配额是隔离的核心**：独立 toolQueue/LoopBreaker/ToolCallLimiter/maxSteps，否则父的 50 次 tool 上限会被子 agent 吃掉。

---

## 2. 定稿拆分（14 步）

| # | 步骤 | 产出 | 验证（real） | 依赖 |
|---|---|---|---|---|
| **S0** ★ | trace.ts 嵌套扩展 | 加 `spanId/parentSpanId/depth/taskId` 字段，向后兼容（旧字段保留） | 新增单测：构造嵌套 span 断言树形 + 旧 trace 仍能读 | 无 |
| **S1** | SubAgentSpec 类型 + 注册表空壳 | `SubAgentSpec`/`SubAgentRunInput`/`SubAgentRunResult` 类型 + 空 registry + `runSubAgent()` 抛「未注册」 | 单测：注册 stub spec，跑通 run→返回 stub 结果 | 无 |
| **S2** | SubAgentRunner 核心循环 | `runSubAgent` 实现：隔离上下文 `streamText` + 独立 toolQueue/LoopBreaker/ToolCallLimiter + `stepCountIs(spec.maxSteps)` + 子 trace span + raw-log 关联 | 单测：stub LLM + stub 工具，断言隔离（父子上下文不互见）、独立配额、trace 嵌套正确 | S0/S1 |
| **S3** ★ | 收编 explore → explore spec（只读、最简单，验证框架的最小实例） | `explore` spec 注册，`explore-html-agent.ts` 改薄壳调 `runSubAgent`，`explore_html` 工具走 runner | **现有 explore test-real 回归**（行为等价） | S2 |
| **S4** ★ | 收编 review-animation → review spec（拆 3 小步） | 见 S4a/S4b/S4c | | S2 |
| S4a | review spec + 三种 reviewType 参数化 | spec 注册，prompt/工具集参数化（animation/quiz/full-page） | review test-real（animation 分支）回归 | S4 |
| S4b | 方案C 守卫迁移 + 独立回归测试 | `detectProtectedFunctionOverrides` 迁入 review 工具集，BUG 复现测试（TDD：先写失败测试） | 守卫单测 + review test-real（quiz/full-page 分支）回归 | S4a |
| S4c | onTiming/rawLog 迁入 runner | `SubagentBreakdown` 计时归因走 runner | review test-real 全分支回归 | S4b |
| **S5** | TaskBatch schema + service（shared） | `schemas/task-batch.ts` Zod + `_version:1` + `task-batch-service.ts` 读写/resume 扫描 | 单测：round-trip 读写 + 版本字段存在（首版无 migrator） | S0 |
| **S6** | Orchestrator 状态机 + 串行派发（不并发不恢复） | `agents/orchestrator/`：状态机 `planning→running→reviewing→completed` + 串行派发 + 父 LLM Plan/Review 编排工具集 | **新增 real 用例**：规划 3 页→串行生成→审核→finalize，断言任务树 + 报告不含 HTML | S2/S5 |
| **S7** ★ | page-gen spec + selfCheckMode 开关 | `page-gen` spec（plan→create→edit→self_check）+ 新增 `selfCheckMode`（off/auto/always）配置 + Playwright 自检走它 | **59-animation-completion 回归**（验证提前停止消失）+ 新 page-gen real 用例 | S6 |
| **S8** | 并发池 | Orchestrator 并发池（可配置 N）+ 子 agent await child 时释放槽位 + 复用 Semaphore 作总闸 | real 用例：并发跑 5 页，断言并发数生效 + 无竞态（map 写靠 WriteLock 兜底） | S7 |
| **S9** | dispatch_child 嵌套 | `dispatch_child` 工具 + spec-hash 缓存 + 最大深度限制 | real：page-gen 派 animation-gen 难动画，断言挂起/回填 + 缓存命中 | S7/S8 |
| **S10** | checkpoint/resume | TaskBatch 落盘时机 + 启动扫描 + interrupted 节点重跑 + spec-hash 缓存复用 | 模拟中断（kill 进程）→重启→断言续跑 + 已完成 child 不重算 | S6/S8/S9 |
| **S11** | 前端进度 SSE + BatchProgressPanel | 新 SSE 事件 + 组件（桌面/移动双布局，遵循 `Layout.tsx` 的 `isMobile` 分支） | e2e：批次跑时主界面看到任务树实时更新 | S8 |
| **S12** | Debug 工具 | 暂停/单步/重放/强制重跑 + `/api/ln/batches` 端点 | 手动验证 | S10 |

---

## 3. 拆分时的关键决策（与总设计 §11 八阶段的差异）

1. **S0 trace 放最前**——它是 S2/S5/S6 共同依赖，纯单测可验证，零风险起手。
2. **S3 explore 收编在 S4 review 之前**——explore 只读、无守卫、最简单，是验证 runner 框架的「最小实例」。先拿它证明框架可用，再啃 664 行的 review。
3. **S4 review 拆 3 小步**——它有守卫（方案C）、三种 reviewType、onTiming，是收编里最重的，必须拆。守卫单独一步（S4b）是因为它有现成 BUG 复现测试当 TDD 锚点。
4. **S6 串行优先**——一次只引入「三层解耦」一个复杂度，并发/恢复/嵌套全后面叠。串行能跑通就证明编排模型成立。
5. **S7 page-gen 紧跟 Orchestrator**——它是真正解决「提前停止」症状的关键（59 用例是硬锚点），且要引入 selfCheckMode 新开关。
6. **S8 并发复用 Semaphore**——不另起并发原语，调大或拆分 `maxParallelLlmCalls`，子 agent 共享总闸防 429。
7. **S9 嵌套在 S8 并发之后**——dispatch_child 的挂起/唤醒依赖「槽位=LLM 调用许可」这套机制，得并发池先就位。

---

## 4. 验证策略

- **★ 步**有现成 test-real，验证成本最低，是早期安全网。
- **S0/S1/S2/S5** 用 mock 单测（纯基础设施，real 无意义）。
- **S6/S7/S8/S9/S10** 新增 real 用例（mixed-cache-test 模式录制回放，CI 不烧 token）。新增用例后立即 `npm run test:real:record` 生成 `recorded-responses.json`。
- **S11** 用 e2e，**S12** 手动。
- **收编步（S3/S4）的「行为等价」是硬锚点**：现有 explore/review 的 test-real 必须全绿，否则收编失败。

### 数据格式变更注意

- **S5 TaskBatch** 是新数据结构，自带 `_version: 1`，独立于 `CURRENT_DATA_VERSION`（map/node/config schema）和 `CURRENT_FORMAT_VERSION`（ZIP 包）。首版无需 migrator，但 schema 变更时按 [docs/数据schema设计/数据格式 兼容升级方案.md](../数据schema设计/数据格式%20兼容升级方案.md) 走（递增版本 + migrator + 版本化 schema + 升级测试）。
- **S7 selfCheckMode** 是 config.json 新字段，需递增 `CURRENT_DATA_VERSION` + migrator + 升级测试。
- **S8 max_subtask_attempts / subtask_retry_backoff_ms** 进 `guard.config.ini [agent_flow]` 段，新增配置项（见总设计 §8.4）。

---

## 5. 每步的执行约定

进入每一步前，进 plan mode 把该步的实现计划写进 `plan/tmp/{YYYY-MM-DD}-{主题}.md`（遵循 CLAUDE.md 计划模式规范），再动手。每步完成后：

- 跑该步的验证（real/单测）
- 跑 `node scripts/test.mjs smoke` 确认无回归
- 按提交流程 commit（`[测试:smoke:passed]`）

---

## 6. 建议起手步

**从 S0 起手**——零依赖、纯单测、是后续多步的地基，且能先确认对 trace 现状的扩展方向，风险最低。

确定起手步后进 plan mode 细化 S0 的实现计划。
