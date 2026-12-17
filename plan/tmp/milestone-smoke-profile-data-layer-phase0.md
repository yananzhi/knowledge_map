# Milestone Smoke Log — Profile 数据层 Phase 0

- 执行时间：2026-08-18 15:35（Node v20.20.2，npm 10.8.2）
- 命令：`node scripts/test.mjs smoke`
- 结果：**全绿 PASS**（shared 1.1s / backend 437.6s / frontend 87.8s / electron 0.94s / audit 0.08s，总计 527.5s）

## 本任务变更（6 改 + 8 新增）

| 文件 | 动作 | 说明 |
|---|---|---|
| `packages/shared/src/schemas/profile.ts` | 新增 | v2.3 Profile schema：EvidenceRef/Student/SubjectStats/SubjectRecord/KnowledgePointNode（递归，内联 override+evidence+source+overridden）/ConceptOverride（ttl_seconds）/UserProfile（reconcile_at）+ 常量 MAX_EVIDENCE_PER_LEAF=8、OVERRIDE_TTL_DAYS=30、emptyProfile() |
| `packages/shared/src/schemas/learning-plan.ts` | 新增 | 固定 5 阶段模板 schema：LearningTask/ConceptEntry（parent_id DAG）/Overview/Prerequisite（跨 plan ref）/Application/LearningPlan/LearningPlansFile（plans[]） |
| `packages/shared/src/schemas/index.ts` | 改 | 导出 profile.ts / learning-plan.ts |
| `packages/shared/src/schemas/quiz-evaluation.ts` | 改 | QuestionResultSchema 加 `recent_results: z.array(z.boolean()).max(5).default([])`（近五次滚动窗口，向后兼容） |
| `packages/shared/src/schemas/profile.test.ts` | 新增 | schema 正反例/默认值/递归树/常量契约（36 用例） |
| `packages/shared/src/schemas/learning-plan.test.ts` | 新增 | 5 阶段模板/DAG/多 plan/缺省阶段（21 用例） |
| `packages/shared/src/schemas/quiz-evaluation.test.ts` | 改 | 追加 recent_results 默认/边界/max(5)/类型拒绝（5 用例） |
| `packages/backend/src/services/profile-derivations.ts` | 新增 | 纯函数：deriveSignalFromRecentResults / deriveMastery / applyOverride / isOverrideExpired / dedupeAndCapEvidence / conceptEquals |
| `packages/backend/src/services/profile-service.ts` | 新增 | ProfileService：reconcileProfile（三源采集→茎叶建树→additive merge→派生→override 弱覆盖→stats→原子写，per-user 单飞、失败不阻断）+ getProfile(depth/scope/惰性) + patchStudent + setOverride/clearOverride |
| `packages/backend/src/services/profile-service.test.ts` | 新增 | B/C/D/E 维度共 53 用例（派生 5 态/近五次窗口/采集合并/cap/相遇规则/树不交叉/additive/history/stats/原子写/幂等/单飞/失败不阻断/depth1-3/override 生命周期/git 跟踪） |
| `packages/backend/src/agents/path-guard.ts` | 改 | FORBIDDEN_BASENAMES 移除 profile.json（学习数据归 ProfileService 内部白名单） |
| `packages/backend/src/agents/path-guard.test.ts` | 改 | 追加 profile.json / learning-plan.json 放行断言 |
| `docs/数据schema设计/数据格式 兼容升级方案.md` | 改 | 登记 recent_results 兼容扩展 + profile.json/learning-plan.json 新文件不升版本 |
| `plan/tmp/2026-08-18-profile-data-layer-phase0.md` | 新增 | 正交设计文档（Step 2/3） |

Deferred（本任务不做，见正交设计 §4）：learning-plan-service、触发点 wiring（quiz-evaluate/update_status 调 reconcile）、git-state-service includeProfile 回退保护（需 packaged-e2e）、路由/IPC/前端。

## 独立 TDD Code Review（Step 5，无实现偏见上下文）

审查范围：上述全部新增/改动文件。按 6 类高风险逐条怀疑并 TDD 确认。

### 怀疑点与结论

| # | 类别 | 怀疑点 | TDD 结论 |
|---|---|---|---|
| R1 | 边界/幂等 | 同一测验多道题考同一概念、信号不同时，去重键 `source+source_label+at` 把不同题的点折叠成一条，丢信号且二次 reconcile 结果漂移 | **真实 bug，已修复**：去重键加入 `signal`（`source+source_label+at+signal`），不同信号题点各自保留，同信号题点去重；新增 2 个用例（异信号保留 2 点→mastery=learning；同信号去重且幂等） |
| R2 | 状态/一致性 | 整学科从 map 删除后保留为 history，但 node_count/learned_count/quizzes 保留旧值（规范要求"不含 history"，应为 0） | **真实 bug，已修复**：mergeProfile 中 history 学科 stats 的 map 派生计数归零（weak_count 仍由 doReconcile 统一重算）；新增用例断言删除后三计数为 0 |
| R3 | 边界 | 无直接证据的茎节点（概念名==节点 label，相遇规则）setOverride/clearOverride | 非 bug → 转回归用例（override 生效 weak、撤销后 unknown） |
| R4 | 异常路径 | profile.json/quiz/wrongbook 损坏或缺失 | 非 bug：readProfileSafe 吞错返回 null，doReconcile catch 返回 last-known-good/emptyProfile；readQuizEvaluation/readWrongbook 内部 catch；新增"损坏 profile 不 throw"用例已覆盖 |
| R5 | 类型安全 | `(node as KnowledgeNode & Partial<MasteryV3>).concepts` 强转 | 非 bug：readNode 经 `{...nodeData, ...masteryData}` 合并 V3 mastery（含 concepts），readFullMap 经 readNode 加载；`<V3 数据由 ?? [] 兜底`；backend tsc 编译通过 |
| R6 | 并发/时序 | reconcile 单飞 | 非 bug：Map<userId,Promise> 复用进行中 promise，单飞/结果一致用例已覆盖 |
| R7 | 并发/时序（已知限制） | setOverride/clearOverride/patchStudent 在 reconcile 返回后、atomicWrite 前的窗口，若后台 refreshIfStale 并发 reconcile 写盘，理论上可覆盖用户写入 | 未在本任务修复：规范 §4.7 仅要求 reconcile 单飞；触发点 wiring 延至 Phase 1，实际竞态窗口极窄；彻底修复需 per-user 写互斥（设计变更），记为 Phase 1 wiring 时一并加固 |
| R8 | 一致性 | logger/fs-extra/ESM .js 后缀/测试同位 | 非 bug：与 map-service 等既有代码一致；无 console/TODO/as any |
| R9 | 一致性 | path-guard `FORBIDDEN_BASENAMES` 常量定义后未被步骤 4 使用（硬编码比较） | 既有问题（改动前即如此），非本次回归；本次仅从中移除 profile.json，行为与硬编码一致，未扩大改动范围 |

修复文件：`packages/backend/src/services/profile-derivations.ts`（R1）、`packages/backend/src/services/profile-service.ts`（R2）。
新增回归用例：4 个（R1×2、R2、R3），全部纳入 smoke。

## 最终验证

| 套件 | 结果 | 用例 |
|---|---|---|
| shared | PASS（1.1s） | 185 pass / 0 fail |
| backend | PASS（437.6s） | 1665 pass / 0 fail（含 profile-derivations 4 套件 + profile-service 5 套件 + path-guard） |
| frontend | PASS（87.8s） | 662 passed / 2 skipped（既有 skip）/ 0 fail |
| electron | PASS（0.94s） | 20 pass / 0 fail |
| audit | PASS（0.08s） | node_modules 白名单核对通过 |

- TypeScript 编译：`@knowledge-world/shared`、`@knowledge-world/backend` 均 tsc 通过。
- 无 flaky 用例。
- 原始 TAP 输出：`plan/tmp/smoke-phase0-raw.log`。
