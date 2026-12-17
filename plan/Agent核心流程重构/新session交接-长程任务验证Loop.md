# 交接：长程任务验证 Loop（新 session 起点）

> 日期：2026-09-09 ｜ 上游工作：B0→B4 长程 Skill 化 + B-fix 并发 + DEV 双案修复，全已提交推送（dev 分支干净）

## 1. 当前架构状态（一句话）

长程任务已是 Skill：LLM 经 `activate_skill` 自主决定是否进入，后台 Job 执行，`batch_mode` 开关退为隐藏 fallback。确定性引擎（Orchestrator/TaskGraph/并发/终态机）保留。引导式迁移（C系列）**未开始**。

## 2. 关键 commits（dev 分支，自旧到新）

- `f9d292a` B0：`agents/skills/`（registry/activate_skill）+ `agents/runtime/skill-loop.ts`，未接线
- `a9b5bcc` B1：`orchestrator/background-batch.ts`（start/query）+ 建批次上提 `startFromBatchId`
- `e4b5708` B2：`cancel_batch` + finalize 守卫 + 禁 failed 复活 + root 终态 + scan 跳 failed
- `4bd068b` B3a：`agents/skills/batch/definition.ts`（BATCH_SKILL）+ `createAgentTools` 第14参 opt-in + 选路集 19/20
- `172791b` B3b：agent-flow 双 run（`skillBatch`/`skillBatchActive` + `yield*` 递归）+ manifest 拼装 + 42 号真机通过
- `8e5b970` B4：路由 `skillBatch:true` 常开 + runner opt-in + 开关 UI 隐藏（`guided_learning` 未动）
- `9fc59e7` e2e：`frontend/e2e/skill-batch-trigger.spec.ts` + `scripts/e2e-seed-skill-user.mts`（真后端+真LLM，3.3min 通过）
- `1400b42` B-fix：单例锁表 + tmp+裸rename + 裸写收敛 + 错误转译（修 batch-68480 torn write）
- `b0b42de` DEV 双案：nodeId 去重合法化（math2 风格）+ prebuild traceId 生成/复用/建档

## 3. 约束文档（必读，新 session 先读这三个）

- `plan/Agent核心流程重构/` 全目录（总体方案v1、纵切计划、P0/P1/B3a 实验报告、选路集结果）
- `docs/架构/TaskBatch并发与状态机设计.md`（I1–I5 铁律、转移表、锁 discipline、§8 测试门）
- `docs/node-id约束.md`（math2 风格，`-2` 非法）+ `docs/核心交互设计/长程任务与引导式学习融合分析.md §4`（8 条冻结需求）

## 4. 工作方式（用户铁律）

- dev-with-tdd-review：用户明确要求时才用；默认普通流程，但 bug 修复必须 TDD（先失败测试）。
- 大改动先写设计文档；文档评审可开子 agent（只改文档）；代码评审必须隔离子 agent + TDD 确认。
- 提交流程：commit → rebase origin/dev（无变动则跳过 smoke/amend）→ push；message 带 `[测试:smoke:passed]`。
- smoke：`node scripts/test.mjs smoke`（~150s）；backend 单测：`node --import tsx --test <文件>`（workdir packages/backend）；manifest 新测试文件必须登记 `scripts/smoke.manifest.json`。
- 真 LLM 配置：`packages/backend/src/test-cases/test-config.json` 的 real_llm（muse-spark，经 opencode 中转，易 429，调用间隔 20s+）。
- 禁止用脚本改文件（用 Edit；Windows 行尾陷阱）；`plan/tmp/` 是工作台，`docs/` 是存档。

## 5. 已知坑位（验证 Loop 重点盯）

1. run1 偶发对冲直建（activate 后又直调 create_node×N，无 start_batch 也可能；见 e2e 会话证据）。
2. Skill 路径无 `batch_*` SSE 推送（进度面板仅旧分支可用；Phase 5 缺口）。
3. 58 录制自 584b2a4 起过期（与本线无关；mixed-cache 会走真调；CI 用 only-cached 会 skip）。
4. `chat-service writeSessionFileAtomic` 同款 fse.move 先删后搬（会话文件，另立项）。
5. resolveIdConflicts（分享链路）同款 `-2` 非法（已知，不扩散）。
6. e2e 需预置：`node --import tsx scripts/e2e-seed-skill-user.mts e2eskillbatch`（用户+真LLM配置）；后端 3001 常驻则复用。
7. DEV 数据：`packages/backend/data/default/`（prebuild 批次、traces、chat-sessions）；e2e 数据同目录 `e2eskillbatch/`。

## 6. 下一个任务（用户原话，review 门控）

**先设计 5 个长程任务用例 + 每个用例的观察清单，输出报告给用户 review；用户批准后才进入“跑→分析→修→重跑”Loop。**
- 用例要覆盖：纯批量建页 / 依赖拓扑 / 失败重试（rerun）/ cancel 取消 / 引导式+长程组合（C 系列未做，组合走现有 prebuild 链路）。
- 观察清单至少：工具调用序列（activate→start→query）、任务树终态、页面落袋（map/nodes）、失败清单、trace 可读、debug 页状态。
- 判定标准：过程零瑕疵（warn 级以上日志、失败 task、状态机非法转移都算问题，要根因）。
- 本 session 止于设计报告；执行 Loop 是下一步（用户 gag：每轮修完继续跑同一 5 用例，直到全绿）。
