# Profile 接线 — 正交场景设计

> 2026-08-19。任务：把已实现但未接线的 `ProfileService`（`c72e883` 产出）接入运行时——
> ① HTTP 路由（4 端点）② AgentContext 注入（L1 常驻）③ §4.1 精确触发点（quiz-evaluate / update_status / 节点变更）④ 前端 api 层。
> 前端口径：**本次不做 ProfilePanel UI**（Phase 2），只做 API 层双传输封装。UI 用户已确认是"还没做"。
> 后端口径：`ProfileService.reconcileProfile` 已实现 per-user 单飞 + 失败不阻断，接线不改它主体。

## 1. 正交维度

### A. 触发链（数据源 → reconcile 触发）
| 维度 | 变体 |
|---|---|
| A1 触发源 | quiz-evaluate（#1）| update_status（#3）| create_node（#4a）| update_node（#4b）| move_node（#4c）| delete_node（#4d）|
| A2 触发强度 | await（必触发）| fire-and-forget（低优先级）|
| A3 失败隔离 | reconcile 抛错不阻断工具返回；工具返回不阻断 reconcile |
| A4 重复触发 | 同一 turn 多次写 → 单飞合并（per-user inflight）|

### B. 读取链（AgentContext 注入 + 路由）
| 维度 | 变体 |
|---|---|
| B1 深度 | depth1（L1 常驻，student+学科统计）——AgentContext 只用这个 |
| B2 路由存在性 | 无 profile.json → getProfile 触发 reconcile 生成（先有树后有画像）|
| B3 校验 | 非法 userId 格式 / 非法 mastery override 值 / 未命中 override 目标 |
| B4 双模式 | HTTP 路由 + IPC 命名（transport 抽象层一致，前端 api 函数同一签名）|
| B5 只读 | stats/mastery_summary 只读（patchStudent/setOverride 不写它们）|

### C. 注入 token 控制
| 维度 | 变体 |
|---|---|
| C1 上下文大小 | L1 常驻极小；L2/L3 按需（路由 depth scope 控制）|
| C2 失败降级 | buildAgentContext 时 profile 读取失败 → 注入占位/空，不抛错影响 agent 启动 |

## 2. 维度组合 → 最小覆盖集

| 用例 | 维度 | 断言要点 |
|---|---|---|
| U1 考试提交触发 | A1(quiz)+A2(await) | evaluate_quiz_answers 工具后 profile.json 已生成且含该概念叶子 |
| U2 考试提交 profile 更新 | A1(quiz)+B1 | 已有 profile 时 mastery/evidence 被新写入刷新 |
| U3 update_status 触发 | A1(update_status)+A2(await) | 状态变化后 profile 反映 status/mastery |
| U4 create_node 触发 | A1(create)+A2(fire-forget) | 新节点 label 进入知识树 |
| U5 节点变更失败隔离 | A3 | reconcile 抛错（map 损坏）工具仍返回 success |
| U6 同一 turn 多写单飞 | A4 | 连续 create+create 只并发一次 reconcile（inflight 复用）|
| U7 首次无画像 | B2 | GET profile 生成默认画像（subjects 树出现）|
| U8 depth1 形状 | B1+C1 | student + subjects[name,stats], knowledge_tree 空 |
| U9 balance: GET /api/profile 带 depth/scope 参数 | B1+B5 | depth2/depth3 参数生效、只读字段不写 |
| U10 POST/PATCH student | B3+B5 | 合法 patch 生效；非法值 400 |
| U11 PUT override 合法/非法 | B3 | setOverride 后 mastery=override.mastery；非法 mastery 400；未命中 target 404 |
| U12 DELETE override | B3 | clear 后回派生值（overridden=false）|
| U13 AgentContext 注入 | B1+C2 | systemPrompt 含 profile 段；profile 缺失时用占位不抛错 |
| U14 双模式 API | B4 | 前端 apiProfile 函数签名一致：http+ipc 同一 transport.request 通道名 |
| U15 触发点幂等 | A1+A4 | 同一路径两次 reconcile 结果一致（additive 不重复）|

## 3. 高风险边界（Step5 隔离 review 重点）

- B3：userId 校验——路由层用现有 param 模式（`/api/profile/:userId`），对其他路由同款无校验。非法 userId 由 MapService 内部路径制约。需确认路径越权防护（profile.json 读写在 user 目录内）。
- A2 冲突：quiz-evaluate 挂 await reconcile 会延长工具延迟——该点正确性优先（用户刚考试完画像要新）；节点变更 fire-and-forget 不阻塞。
- B1+C2：AgentContext 构建不得引入 profile 读取阻塞主流程——用 `getProfile({depth:1})` 惰性（内部 readProfileSafe + 无牌则缓存）或 `try/catch` 返回 null。
- A4：ProfileService.inflight 是实例级（module 内 single instance per createAgentTools）。多个 createAgentTools 实例 = 多 ProfileService 实例 = 单飞失效。需确认 createAgentTools 每次会话新建实例——**单飞仅在单次 agent 会话内有效**，跨 turn 不合并（可接受：写路径已由 chat lock 串行）。
- C1：AgentContext 注入 token 预算——只注入 depth1 摘要（student + 学科统计），不注入 L3 树。

## 4. 隔离 review 决议与修复记录（2026-08-19）

### 已修复
| 项 | 问题 | 修复 |
|---|---|---|
| 路由错误分类 | review 指出「非法值 400 / 内部 500」用统一 400 会吞掉 fs 错误 | routes/profile.ts 引入 `ZodError` 分类：Zod 校验→400、`illegal override mastery`→400、`override target not found`→404、其余（fs/内部）→500；每个分类补 `req.log.warn/error` 上下文日志 |
| `api/index.ts` | `services/api/profile.ts` 未从 index 导出，前端 `import { apiGetProfile }` 会断 | `export * from "./profile.js"` |
| U5（A3 失败隔离） | 用损坏 map.json 触发 reconcile 抛错——前提错误：`readFullMap` 对损坏 map catch→`initUser` 自愈重建，reconcile「成功」重置 map，测不到失败路径 | 改用损坏 **profile.json**（`readProfileSafe` 失败路径），断言： 工具仍 success + profile 自愈重建 + 重建后学科仍在 |
| U6（A4 多写幂等） | 测试名宣称「单飞合并」但只断言两节点都在树中——无法观测 inflight 合并；且 `waitForProfileContent` 存在时序竞态 | 改名「同一 turn 多写幂等」，断言改为可观测的幂等性质（两次 reconcile 后两节点都在、无 tmp 残留） |
| B5 路由测试 | 只 patch `grade` 未真测 stats 只读 | 增加 `stats` 非法 patch 断言 `deepEqual(math.stats, beforeMath.stats)` + mastery_summary 未被写入 |
| context.ts C2 注释 | 注释「不存在则返回 null 不主动 reconcile」与实现不符（getProfile 会触发一次 reconcile 生成） | 修正注释如实描述惰性生成行为 |

### 已核验（review PASS）
- 无 `require()`（前端/路由层）；双引号字符串无嵌入中文双引号。
- GET 无副作用缓存路径；`depth` 非法值回落 1。
- 两处 PUT/DELETE 目标未命中 404 语义正确。

### 复核结果
- 本文件 §2 用例表：U5、U6 的执行语义已按上方修复对齐设计意图；其余用例照实现保持。

## 5. 验证证据（2026-08-19）

| 步骤 | 命令/范围 | 结果 |
|---|---|---|
| 定向测试 | `node --import tsx --test src/routes/profile.test.ts src/agents/profile-trigger.test.ts src/agents/context.test.ts` | 53/53 pass, fail 0 |
| 全量后端 | `node --import tsx scripts/run-tests.ts`（默认 mock scope） | 1707/1707 pass, fail 0 |
| 编译 | `npm run build -w @knowledge-world/shared && -w backend && -w frontend` | 全绿，无 tsc 错误 |
| smoke 套件 | `node scripts/test.mjs smoke` | 见仓库提交标签/CI 记录 |