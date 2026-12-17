# Session 交接 — Profile 驱动学习（Phase 0 + §5.3 已完成，待真实 LLM 录制）

> 2026-08-18，工作目录 `D:\work_dir\knowledge_map`，分支 `dev`
> 本文件供下一个 session 快速恢复上下文。

## 1. 已完成内容（两个提交）

### `c72e883` feat(profile): Phase 0 数据层
按 `docs/profile/99-session交接-2026-08-17.md` §5.2 实现，走 dev-with-tdd-review 七步流程。

**新增文件**
- `packages/shared/src/schemas/profile.ts` — v2.3 Profile schema：EvidenceRef / Student / SubjectStats / SubjectRecord / KnowledgePointNode（递归树，内联 override+evidence+source+overridden）/ ConceptOverride（ttl_seconds）/ UserProfile（reconcile_at）+ 常量 MAX_EVIDENCE_PER_LEAF=8、OVERRIDE_TTL_DAYS=30、emptyProfile()
- `packages/shared/src/schemas/learning-plan.ts` — 固定 5 阶段模板：LearningTask / LearningConceptEntry（**id 必填**，DAG）/ PlanOverview / PlanPrerequisite（**id 必填**，ref/probe_type 有默认）/ PlanApplication（**id 必填**）/ LearningPlan / LearningPlansFile
- `packages/backend/src/services/profile-derivations.ts` — 纯函数：deriveSignalFromRecentResults / deriveMastery / applyOverride / isOverrideExpired / dedupeAndCapEvidence / conceptEquals
- `packages/backend/src/services/profile-service.ts` — ProfileService：reconcileProfile（三源采集 mastery/quiz/wrongbook → 茎叶建树 → additive merge → 时间衰减派生 → override 弱覆盖 → stats → 原子写，per-user 单飞、失败不阻断）+ getProfile(depth/scope/惰性) + patchStudent + setOverride/clearOverride
- 对应单测：`profile.test.ts`(36)、`learning-plan.test.ts`(21)、`profile-service.test.ts`(53)
- `plan/tmp/2026-08-18-profile-data-layer-phase0.md`（正交设计）、`plan/tmp/milestone-smoke-profile-data-layer-phase0.md`（验收证据）

**修改文件**
- `packages/shared/src/schemas/quiz-evaluation.ts` — QuestionResult 加 `recent_results: z.array(z.boolean()).max(5).default([])`（近五次窗口，向后兼容）
- `packages/shared/src/schemas/index.ts` — 导出新 schema
- `packages/backend/src/agents/path-guard.ts` — FORBIDDEN_BASENAMES 移除 profile.json（归 ProfileService 内部白名单）
- `docs/数据schema设计/数据格式 兼容升级方案.md` — 登记 recent_results 兼容扩展 + 新文件不升版本
- 对应测试追加

**TDD review 修复的 2 个 bug**
1. `dedupeAndCapEvidence` 去重键 `source+source_label+at` 会把同一测验不同题目的不同信号折叠 → 改为 `source+source_label+at+signal`（`profile-derivations.ts`）
2. 整学科从 map 删除后保留为 history，但 node_count/learned_count/quizzes 保留旧值 → history 学科这三项归零（`profile-service.ts` mergeProfile）

### `5ae79f1` feat(profile): §5.3 最小实验原型
按 `docs/profile/08-实验原型.md` 实现。

**新增文件**
- `packages/backend/src/agents/learning-planner.ts` — `decomposeLearningGoal(goal, llmConfig, opts?)`：一次 streamText → extractJSONObject → Zod 校验 → 引用完整性 + DAG 防环（depends_on 三色 DFS、parent_id 链）→ fallback（目标概念本身，isFallback=true，**永不抛错**）。概念名即 DAG id；前置漏列 concepts 自动补入；重复去重；anthropic 关 thinking；maxOutputTokens≥4096
- `packages/backend/src/agents/learning-planner.test.ts` — **21 个 mock 单测**（0 token）
- `packages/backend/src/test-real/learning-plan-real.test.ts` — **3 个真实 LLM 用例**（勾股定理/分数加法/光合作用），自带 fixture 录制/回放
- `plan/tmp/2026-08-18-learning-planner-prototype.md`、`plan/tmp/milestone-smoke-learning-planner-prototype.md`

**TDD review 加固 5 处**：createModel 移入 try、重复概念去重、depends_on/parent_id 环检测、involves 非空、Zod default 字段经 schema parse 填充。

## 2. 当前测试状态（全绿）

最近一次全量 smoke（`node scripts/test.mjs smoke`，最终代码）：
- shared **185** pass
- backend **1686** pass（Phase 0 时 1665 + learning-planner 21）
- frontend **662** pass / 2 skip（既有）
- electron **20** pass
- audit PASS
- TOTAL PASS 520s

原始日志：`plan/tmp/smoke-learning-planner-final.log`、`plan/tmp/smoke-phase0-raw.log`（未提交，可删）。

## 3. ⚠️ 阻塞项：真实 LLM 录制未完成

所有可用 API key 额度耗尽/失效：
- `packages/backend/src/test-cases/test-config.json` 的 real_llm（讯飞 xopglm51，`maas-coding-api.cn-huabei-1.xf-yun.com/anthropic`）→ `11200 authorization failed`
- `.env` 里的 huolilink GLM-5.1 key 也已用完
- `packages/backend/data/default/config.json` 的 experiment-llm 与 test-config 是同一个 key

`learning-plan-real.test.ts` 在无 fixture 时自动 skip，**不阻塞 smoke**。fixture 目录 `packages/backend/src/test-real/fixtures/learning-plan/` 当前不存在（曾写入 3 个空 fixture，已删除）。

### 有 key 后的恢复步骤
```powershell
cd D:\work_dir\knowledge_map
# 1. 把可用 key 写入 packages/backend/src/test-cases/test-config.json 的 real_llm
#    （或 .env 的 LLM_API_KEY + LLM_BASE_URL + LLM_MODEL，test 优先读 test-config.json）
# 2. 真调录制（会写 fixtures/learning-plan/*.json）
npm run test:real:record -- --scope real
#    或只跑这一个文件：
$env:TEST_REAL_MODE="force-real-and-record"; node --import tsx --test packages/backend/src/test-real/learning-plan-real.test.ts
# 3. 验证 0-token 回放
$env:TEST_REAL_MODE="mixed-cache-test"; node --import tsx --test packages/backend/src/test-real/learning-plan-real.test.ts
# 4. 全量 smoke 确认绿
node scripts/test.mjs smoke
```

录制成功后**必须做的文档回填**（现在不能填，要真实数据）：
1. `docs/profile/08-实验原型.md` §5 实验结果表：3 个用例的拆解结果、前置是否合理、拓扑、schema、概念名稳定度；并写"结论与架构修正"
2. `docs/profile/07-开放问题与风险.md`：§1 概念名归一化、§4 node.json 是否加 prerequisites 等"待实验"项据结果决策
3. 若 LLM 拆解不稳定，按 08 §3 调 prompt（多示例/约束概念名）重跑；5 阶段 schema 不够表达则改 `learning-plan.ts`

## 4. 关键设计约定（下一个 session 必读）

- **构建顺序**：改了 shared 必须 `npm run build -w @knowledge-world/shared`，backend/frontend 解析 `@knowledge-world/shared` 到 `dist/`。
- **测试命令**：`node scripts/test.mjs smoke`（全量）、`node scripts/test.mjs backend`、单文件 `node --import tsx --test <path>`。真实 LLM 测试在 `src/test-real/`，由 `--scope real` 跑，smoke 不包含。
- **dev-with-tdd-review 七步**：基线 → 正交设计(`plan/tmp/{date}-{topic}.md`) → 维度选例 → 实现 → **隔离 TDD review（6 类高风险）** → smoke → 存档(`plan/tmp/milestone-smoke-*.md`)。项目级 skill 在 `.claude/skills/dev-with-tdd-review/SKILL.md`，母本在 `~/.claude/skills/dev-with-tdd-review/SKILL.md`。
- **LLM 调用约定**：用 `streamText`（非 generateText，部分代理兼容差）；anthropic 协议简单任务关 thinking；JSON 提取用 `extractJSONObject`（`agents/llm-text-utils.ts`）；model 用 `createModel(llmConfig)`（`services/llm/llm.ts`）。
- **learning-plan schema 注意**：`LearningConceptEntry`/`PlanPrerequisite`/`PlanApplication` 的 `id` 是**必填**输出字段（Zod default 只作用于输入），代码里构造时必须带 id，或经 schema parse 填充。learning-planner 用概念名做 id。
- **recent_results 触发点未接**：quiz-evaluate.ts 目前还不写 recent_results（Phase 1 挂接），所以现在 quiz 源暂无证据；schema 已就绪，写路径必须 `.slice(-5)`。
- **Phase 0 deferred 项**（见正交设计 §4）：learning-plan-service、触发点 wiring（quiz-evaluate/update_status 调 reconcile）、git-state-service includeProfile 回退保护（需 packaged-e2e）、HTTP/IPC 路由、前端 UI。

## 5. 下一步路线（交接文档 §5.4 起）

§5.3 录制完成并据结果决策后，按 `99-session交接-2026-08-17.md`：
- §5.4 Phase 1：工具层（decompose_learning_goal / probe_concept_mastery / assess_probe_answer / create_learning_plan / advance / list）+ 触发点 wiring + 路由
- §5.5 Phase 2：前端"我的"页面（depth1/2/3 三视图）
- §5.6 Phase 3：掌握度闭环

## 6. 相关文档索引

- `docs/profile/02-数据模型.md` — v2.3 数据模型权威定义（§4 Profile、§7 LearningPlan）
- `docs/profile/03-Agent设计.md` — 工具与 prompt 设计
- `docs/profile/08-实验原型.md` — 本阶段任务书
- `docs/profile/07-开放问题与风险.md` — 待实验决策项
- `docs/profile/99-session交接-2026-08-17.md` — 总体路线图
- `.claude/skills/dev-with-tdd-review/SKILL.md` — 项目测试流程
