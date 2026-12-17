# Milestone Smoke Log — learning-planner 最小实验原型（§5.3）

- 执行时间：2026-08-18 16:15（Node v20.20.2）
- 命令：`node scripts/test.mjs smoke`
- 结果：**全绿 PASS**（shared 1.5s / backend 433.4s / frontend 84.1s / electron 0.84s / audit 0.07s，总计 520.0s）

## 本任务变更

| 文件 | 动作 | 说明 |
|---|---|---|
| `packages/backend/src/agents/learning-planner.ts` | 新增 | `decomposeLearningGoal(goal, llmConfig, opts)`：一次 streamText → JSON（overview/prerequisites/concepts/applications）→ Zod 校验 + 引用完整性 + DAG 防环 → fallback（目标概念本身，isFallback=true，永不抛错）。概念名即 DAG id；前置漏列 concepts 时自动补入；anthropic 协议关 thinking；maxOutputTokens≥4096 |
| `packages/backend/src/agents/learning-planner.test.ts` | 新增 | 21 个单测（mock model，0 token）：合法/围栏/夹杂文字 JSON、LLM 抛错/空响应/非 JSON、引用悬空、数量越界、purpose 空、空 goal、knownConcepts 注入、maxOutputTokens、重复概念去重、depends_on/parent_id 成环、involves 空、错误路径 fallback |
| `packages/backend/src/test-real/learning-plan-real.test.ts` | 新增 | 3 个真实 LLM 用例（勾股定理/分数加法/光合作用），自带 fixture 录制/回放：force-real-and-record 真调并写 fixture；mixed-cache-test/only-cached 有 fixture 0-token 回放、无 fixture 则 skip（不阻塞 smoke） |
| `plan/tmp/2026-08-18-learning-planner-prototype.md` | 新增 | 正交设计文档 |

## 独立 TDD Code Review（6 类高风险）

| # | 类别 | 怀疑点 | TDD 结论 |
|---|---|---|---|
| L1 | 边界 | concepts 数量 3-8 / 前置 2-5 / applications≥1 | 非 bug → 转回归用例（越界 fallback） |
| L2 | 边界 | 前置概念列了但 concepts 漏列 | 非 bug（自动补入头部）→ 转回归用例 |
| L3 | 边界 | LLM 返回重复概念名/重复前置 | **真实隐患，已修复**：按名去重（保留首个），避免重复 DAG id |
| L4 | 边界 | depends_on 自引用/成环、parent_id 成环 | **真实隐患，已修复**：DFS 三色检测 depends_on 环 + parent 链环检测，成环 → fallback |
| L5 | 边界 | applications.involves 空数组 | **真实隐患，已修复**：raw schema 加 `.min(1)` |
| L6 | 异常 | createModel 在 try 外，配置异常会抛出而非 fallback | **真实隐患，已修复**：model 构建移入 try，任何构建/调用异常均 fallback |
| L7 | 异常 | LLM 抛错/空响应/非 JSON/结构非法 | 非 bug → 转回归用例（4 个错误路径） |
| L8 | 类型安全 | PlanOverview.status 等 Zod default 字段 | **编译错误，已修复**：统一经 shared schema parse 填充默认值 |
| L9 | 类型安全 | streamTextOptions 动态 providerOptions 类型 | 非 bug（与 quiz-evaluate 一致的 Record<string,unknown> 模式） |
| L10 | 并发 | 无状态函数，无共享可变状态 | 无问题；AbortSignal 透传 streamText |
| L11 | 一致性 | streamText/extractJSONObject/createModel/logger 复用 | 非 bug，与既有 agent 风格一致 |

修复文件：`learning-planner.ts`（L3/L4/L5/L6/L8）。新增回归用例 5 个（单测从 16 增至 21）。

## 最终验证

| 套件 | 结果 | 用例 |
|---|---|---|
| shared | PASS（1.5s） | 185 pass / 0 fail |
| backend | PASS（433.4s） | 1686 pass / 0 fail（含 learning-planner 21 单测） |
| frontend | PASS（84.1s） | 662 passed / 2 skipped（既有）/ 0 fail |
| electron | PASS（0.84s） | 20 pass / 0 fail |
| audit | PASS（0.07s） | node_modules 白名单一致 |

- TypeScript 编译：shared + backend tsc 通过。
- 无 flaky。
- 原始输出：`plan/tmp/smoke-learning-planner-final.log`。

## ⚠️ 未完成项（阻塞于 API key 额度）

真实 LLM 录制未能完成：test-config.json 与 .env 中所有 API key 均返回 `authorization failed`（讯飞 11200）或额度耗尽。
- `learning-plan-real.test.ts` 3 用例在无 fixture 时自动 skip，不阻塞 smoke。
- **待有可用 key 后执行**：`npm run test:real:record`（会真调 LLM 并写入 `src/test-real/fixtures/learning-plan/*.json`），随后：
  1. `npm run test:real` 验证 0-token 回放通过；
  2. 回填 `docs/profile/08-实验原型.md` §5 实验结果表；
  3. 据结果回填 `docs/profile/07-开放问题与风险.md` §1/§4 等决策项。
