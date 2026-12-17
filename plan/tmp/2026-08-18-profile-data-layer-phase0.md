# Profile 数据层 Phase 0 — 正交场景设计（dev-with-tdd-review Step 2/3）

> 2026-08-18。依据 `docs/profile/99-session交接-2026-08-17.md` §5.2 + `docs/profile/02-数据模型.md`（v2.3 详设，§3-§8）。
> 本任务范围（用户明确）：**schema + ProfileService + 单测**。下列项**不在此次范围**（记为 Deferred）：
> - `backend/services/learning-plan-service.ts`（另一个 service，另起任务）
> - 触发点 wiring（quiz-evaluate.ts / update_status 的 await 调用）——本期做「失败不阻断」服务层语义 + 单测，实际挂接留 Phase 1
> - `git-state-service.ts` 的 `includeProfile` 回退保护（打包相关文件，另起任务跑 packaged-e2e）
> - 路由 / IPC / 前端

## 0. 基线（Step 1）

`node scripts/test.mjs smoke` 后台运行（任务 b07nsjh0y），结果见 Step 6 验证。

## 1. 独立正交维度

### A. Schema 层（shared）

- **A1 基本解析**：profile/learning-plan 每个 schema 合法输入通过、非法输入拒绝。
- **A2 默认值**：`mastery default "unknown"`、`overridden default false`、`evidence default []`、`override nullable default null`、`source default "map"`、`children default []`、`reconcile_at/updated_at nullable`；learning-plan 的 `overview default purpose:""`、各阶段默认空数组、`LearningPlansFileSchema.plans default []`。
- **A3 版本/类型约束**：datetime 字段校验格式；`ttl_seconds` 正数；`_version` 默认 1。
- **A4 `recent_results` 兼容扩展**（QuestionResultSchema）：无字段旧数据解析默认 `[]`；`max(5)` 边界——正好 5 通过、6 拒绝；类型 boolean。

### B. 派生逻辑（纯函数）

- **B1 近五次窗口 signal**（§4.2）：5 例——空→无点；latest=false→weak；latest=true & false≥2→learning；latest=true & false<2→mastered；窗口满 5 边界 `[F,F,F,F,T]`→learning（防"一次答对掩盖反复错"）。
- **B2 派生 mastery**（§4.3）：evidence 空→unknown/null；latest=weak→weak；latest=learning→learning；latest=mastered & prev=null→mastered；& prev=weak→learning（巩固期）；& prev=mastered→mastered；& prev=learning→mastered；`last_assessed_at=latest.at`。按 `at` 排序后再取最新两条（不信任存储顺序）。
- **B3 override 应用**（§4.4）：null→派生；有效期内→override.mastery+overridden=true；过期→派生+overridden=false；`now == expires_at`→视为过期（>=）。

### C. reconcile（profile-service）

- **C1 证据采集**：mastery.json concepts→点(signal=status,at=last_assessed_at,source=mastery,label=节点label)；quiz question_results 含该 concept 且 recent_results 非空→点(signal=B1,at=taken_at,source=quiz)；wrongbook entries 匹配 concept→点(signal=weak,at=last_wrong_at,source=wrongbook)；缺失/不可读源文件优雅跳过；**concept 匹配=trim 后精确相等**。
- **C2 证据去重与 cap**：`source+source_label+at` 相同视为同一条；合并后只留最新 `MAX_EVIDENCE_PER_LEAF=8`，磁盘存"最新在前"。
- **C3 茎叶分层/树构建**（§3.2）：map 节点 label=茎，mastery/quiz/wrongbook 的 concept=叶；**相遇规则**——concept 名与某 map 节点 label 相同→并入该节点（既作目录又作叶子）；否则作为收集节点的虚拟叶子；同 subject 内 concept 名唯一（**树不交叉**，跨节点重复合并到同一叶，evidence 合并）。
- **C4 merge additive**（§4.5）：subject 按名命中→更新、未命中→新增；map 已删旧条目保留、`source="history"`；叶子 merge 保留 override（含已过期残留）；reconcile 不覆盖 `student`、`mastery_summary`。叶子在 fresh 树中改名/移位后仍按名匹配（树改名不失效）。
- **C5 stats**（§4.6）：node_count=当前 map 节点数（不含 history）；learned_count=status≠"unvisited"；weak_count=叶子 mastery=="weak"（含 override 生效 weak）；quizzes=该 subject 子树含 quiz-evaluation.json 的节点数；`mastery_summary` 不被 reconcile 动。
- **C6 原子写 + 幂等**（§4.7）：tmp 写→rename；同输入两跑输出一致（reconcile_at/updated_at 除外）；无 `.tmp` 残留。
- **C7 单飞并发**（§4.7）：`Map<userId,Promise>`——并发两调复用同一 promise；force 语义。
- **C8 失败不阻断**（§4.1）：数据源损坏/缺失时 reconcile 不 throw，logWarn + 返回上次有效值（或默认 profile）。

### D. 读写接口

- **D1 getProfile depth/scope**（§5）：depth1=student+subjects 名/统计（无树）；depth2+scope.subject=+mastery_summary+统计+主题名（L3 去 evidence/子树）；depth3+scope.subject+topic=+指定子树完整展开；`reconcile:true` 强刷；默认惰性（reconcile_at 超阈值后台 fire-and-forget 刷新）。
- **D2 patchStudent**：合并 patch 进 student；reconcile 不覆盖；写回返回完整 profile。
- **D3 setOverride**：subject+path("分数.通分")定位叶子→写 override(set_at=now,ttl 默认 30d)→mastery=override.mastery、overridden=true；路径不存在→throw；ttlSeconds 可覆盖。
- **D4 clearOverride**：置 null→按 evidence 重算派生 mastery、overridden=false。

### E. 集成/防护

- **E1 path-guard**（§8）：`FORBIDDEN_BASENAMES` 移除 `profile.json`（Profile 为学习数据非敏感凭据，所有权归 ProfileService 白名单）；其余禁止项不变。
- **E2 per-user git 跟踪**：GITIGNORE_CONTENT 不含 profile.json/learning-plan.json → reconcile 写盘后 `git add -A` 自动纳入（现有行为守护测试，不改代码）。

## 2. 用例选取（维度→用例映射）

| 维度 | 用例文件 | 覆盖 |
|---|---|---|
| A1-A3 | `shared/profile.test.ts`、`shared/learning-plan.test.ts` | 每个 schema 正/反例 + 默认值 |
| A4 | `shared/quiz-evaluation.test.ts` 追加 | recent_results 默认/边界/max(5) |
| B1 | `backend/profile-service.test.ts`（或派生模块测试） | 近五次窗口 5 例 + 满窗边界 |
| B2 | 同上 | 派生 7 分支 + 排序鲁棒 + lastAssessedAt |
| B3 | 同上 | 有效期/过期/等于时刻/空 override |
| C1 | 同上 | 三源采集 + 缺失源跳过 + trim 匹配 |
| C2 | 同上 | 去重 + cap 8（>8 条裁到 8）+ 最新在前 |
| C3 | 同上 | 相遇规则 + 虚拟叶 + 树不交叉 |
| C4 | 同上 | additive（map 删旧保留/history）+ override 残留保留 + student 不覆盖 |
| C5 | 同上 | 四 stats 字段 + mastery_summary 保留 |
| C6 | 同上 | 原子写（无 tmp 残留）+ 幂等双跑 |
| C7 | 同上 | 并发单飞 + 结果一致 |
| C8 | 同上 | 坏 map/坏源不 throw |
| D1 | 同上 | depth 1/2/3 + scope + reconcile 强刷 + 惰性 |
| D2-D4 | 同上 | student 合并 / override 设置/撤销/过期重算 / 路径缺失 throw |
| E1 | `backend/agents/path-guard.test.ts` 更新 | profile.json 放行、其余禁止不变 |
| E2 | `backend/services/git-state-service.test.ts` 追加或 profile 测试 | profile.json 被 per-user git 跟踪 |

> 硬门（skill Step 3）：每个独立维度 ≥1 用例；高风险维度（C 系列派生/合并、C7 并发、D 边界）含边界/非法输入用例。

## 3. 实现方案

### 新增/修改文件

| 文件 | 动作 |
|---|---|
| `packages/shared/src/schemas/profile.ts` | 新建：EvidenceRefSchema/StudentSchema/SubjectStatsSchema/SubjectRecordSchema/KnowledgePointNodeSchema/ConceptOverrideSchema/MasteryLevel/UserProfileSchema + MAX_EVIDENCE_PER_LEAF/OVERRIDE_TTL_DAYS |
| `packages/shared/src/schemas/learning-plan.ts` | 新建：LearningTaskType/LearningTaskSchema/LearningConceptEntrySchema/PlanOverviewSchema/PlanPrerequisiteSchema/PlanApplicationSchema/LearningPlanStatus/LearningPlanSchema/LearningPlansFileSchema |
| `packages/shared/src/schemas/index.ts` | 追加导出 profile.ts/learning-plan.ts |
| `packages/shared/src/schemas/quiz-evaluation.ts` | QuestionResultSchema 加 `recent_results: z.array(z.boolean()).max(5).default([])` |
| `docs/数据schema设计/数据格式 兼容升级方案.md` | 版本历史登记 `recent_results` 兼容扩展 |
| `packages/shared/src/schemas/profile.test.ts` | 新建 schema 测试 |
| `packages/shared/src/schemas/learning-plan.test.ts` | 新建 schema 测试 |
| `packages/shared/src/schemas/quiz-evaluation.test.ts` | 追加 recent_results 测试 |
| `packages/backend/src/services/profile-derivations.ts` | 新建纯函数模块：deriveSignalFromRecentResults / deriveMastery / applyOverride / conceptEquals |
| `packages/backend/src/services/profile-service.ts` | 新建 ProfileService（reconcile/getProfile/patchStudent/setOverride/clearOverride） |
| `packages/backend/src/services/profile-service.test.ts` | 新建测试（B/C/D 维度） |
| `packages/backend/src/agents/path-guard.ts` | FORBIDDEN_BASENAMES 移除 profile.json |
| `packages/backend/src/agents/path-guard.test.ts` | 更新：profile.json 不再禁止；其余禁止项断言保留 |

### 关键实现决策（设计未明处的落定）

1. **evidence 存储序**：磁盘"最新在前"（schema 注释），`deriveMastery` 内按 `at` 升序排序容错。
2. **树不交叉归属**：concept 首次出现创建叶，后续出现合并 evidence 到同一叶，parent 以首次出现为准。
3. **merge 按名全局定位**：subject 内维护 name→node 索引；已有叶子在 fresh 树"改名/移位"后仍按概念名命中（override 不失效）。
4. **stats.weak_count** 统计 subject 树内全部叶子（含 history），非仅 source="map"。
5. **reconcile 不 throw**：任何数据错误 catch + logWarn，返回磁盘上次有效值（无则默认 profile）。
6. **now 注入**：constructor 注入 `nowFn`（默认 `() => new Date().toISOString()`）与惰性阈值 `staleMs`（默认 5min），保证测试确定性。
7. **path-guard 移除理由**：profile.json 是学习数据非敏感项，所有权归 ProfileService 内部白名单（工具无 profile.json 读写工具）。

## 4. Deferred（本任务不做，留给后续）

- learning-plan-service（create/read/list/update/advance/防环）
- 触发点 wiring 进 quiz-evaluate.ts / map-tools.ts（reconcile 已具备"失败不阻断"语义，挂接即 await 调用）
- git-state-service `includeProfile` 回退保护（打包相关文件）→ 需 packaged-e2e
- 路由 / IPC / 前端 ProfilePanel / learning plan 工具

## 5. 验证

1. shared/backend 全量编译（shared 先 build）。
2. `node scripts/test.mjs smoke`（含本任务全部新测试 + 原有回归）。
3. Step 5 隔离子 agent TDD Review（6 类高风险 × ≥1 怀疑点）→ 其 TDD 用例并入 smoke。
4. Step 7 存档 `plan/tmp/milestone-smoke-{N}.log`。