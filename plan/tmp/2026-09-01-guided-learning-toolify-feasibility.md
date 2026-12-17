# 引导式学习“僵化流程→工具化按需”可行性计划

> 目标：把 `GUIDED_LEARNING_CRITERIA_PROMPT` 的 7 步固定流水线，改成“学习计划是可操作对象，创建/修改/推进/探测都是 tool，提示词只隐含原则、Agent 按上下文按需调用”的灵活引导。
> 关联：`packages/backend/src/agents/context-prompts.ts:366`、`tools/learning-tools.ts:216`、`services/learning-plan-service.ts:80`、`agents/learning-planner.ts:107`

---

## 1. 现状盘点（为什么僵化）

### 1.1 固定阶段模板

`packages/shared/src/schemas/learning-plan.ts:40-98` 定义 5 阶段 `overview → prerequisites → concepts(DAG) → applications`，`learning-plan-service.ts:490 computeNext()` 固定按此序推进。`overview` 甚至要靠 `markOverviewDoneOnProgress` 隐式置 done，否则永远阻塞（`learning-plan-service.ts:466`）。

### 1.2 固定 7 步准则（强顺序）

`context-prompts.ts:366 GUIDED_LEARNING_CRITERIA_PROMPT`：

```
1.意图 → 2.范围(decompose) → 3.诊断(probe) → 4.建plan(probing) → 5.保障前置 → 6.缺口>3换方向 → 7.链接问题禁重走
```

每步“不要跳步”，LLM 被训练成 `decompose → probe_concept_mastery → create_learning_plan → assess → advance(start) → create_node` 的固定链。即使 `profile_summary` 已显示该概念 `mastered`，或 `plans_summary` 已有 `active` 计划且 `progress 3/5`，仍会重走全链。

### 1.3 Probe 已有画像分流，但仍被准则强制

`tools/learning-tools.ts:326` 的 `probe_concept_mastery` 内部已做画像分流：

```ts
mastered → pass（跳过）
weak/learning → gap（不重测）
unknown → toProbe
toProbe==0 → 直接返回无需问卷
```

但准则第 3 步要求“对骨架里的前置概念调 probe…并自动创建 page:quiz”，`generateProbeQuestions` 只要 `toProbe>0` 就必出卷（`learning-probe.ts:120`）。没有“信息充足就跳过探测”的显式原则。

### 1.4 Plan 操作原子但不完备

`learning-tools.ts:533 create_learning_plan` 可复用/合并进度，但在 LLM 视角是“创建”语义；修改计划只能通过 `advance_learning_plan` 的枚举 `start/pause/task_done/skip_concept/set_prerequisite_status`（`learning-tools.ts:123`），没有 `update_learning_plan(增删改概念/重排依赖/改 purpose)`。导致计划一旦建错只能 `abandon` 重建，Agent 倾向“一次定死”而非迭代。

### 1.5 诊断与计划割裂

`assess_probe_answers` 写画像、`probe` 标记 `prerequisites[].status=active`，但 `evaluate_quiz_answers`（`tools/quiz-tools.ts:28`）写 `mastery.json` 后不自动 `advance(task_done)`，靠 LLM 自觉（见 `tmp/2026-08-26-learning-plan-implementation-analysis.md` 已记录的 gap）。

---

## 2. 目标架构（工具化按需）

### 2.1 核心隐喻切换

```
Before: 流程是主语，工具是步骤的执行器
  User "学X" → Intent → Decompose → Probe → Create(probing) → Assess → Start → Create_node

After:  学习计划是对象，工具是动词
  Plan = { overview, prerequisites, concepts(DAG+tasks), applications, status }
  Verbs: create | get | list | update | advance | remove
  Probe = ReadinessCheck（只读+可选写）：查画像 → 按需出卷
  Planner = Scoper（decompose）按需调用，非必经
```

提示词不再写“按以下顺序处理，不要跳步”，而写“你有一组操作计划的工具，遵循以下原则自主决策”。

### 2.2 工具重塑

| 现状 7 工具 | 目标 6-7 工具（对象化） | 说明 |
|---|---|---|
| `decompose_learning_goal` | 保留，改 `readOnly` + 描述弱化为“范围不确定时调用” | 入口可选，非必经 |
| `probe_concept_mastery` | 保留，补 `profile_coverage` 返回，描述加“信息充足时跳过” | 探测是 tool，非关卡 |
| `assess_probe_answers` | 保留（或合入 probe 的第二步） | 维持 |
| `create_learning_plan` | 保留，语义改为 `upsert` | 已有语义检索复用 `findExistingPlanBySemanticGoal` |
| `advance_learning_plan` | 保留但范围收窄为**状态机**（start/pause/resume/abandon） | 进度类剥离 |
| **新增** `update_learning_plan` | **新增** | 增/删/改概念、调 depends_on、改 overview/applications，复用 `updatePlan` + `sanitizeConcepts` |
| `get_learning_plan` / `list_learning_plans` | 保留 | 只读 |
| `task_done/skip_concept/set_*` | 迁入 `update_learning_plan` 或保留为 `report_progress` | 统一“改进度”入口，避免 advance 既管状态又管进度 |

最小新增只有 1 个工具（`update_learning_plan`），其余是描述与提示词重写，风险可控。

### 2.3 信息充足判定（何时不探测）

`probe_concept_mastery` 已返回 `known[{pass,gap}]` + `questions`，但缺“覆盖度”信号。补两处：

1. **Tool 内**：返回 `profile_coverage: { total, pass, gap, unknown }`，LLM 可见。
2. **Context 内**：`buildAgentContext` 已注入 `profile_summary`（L1）+ `plans_summary`（`context.ts:204`）；再给 `probe` 的 `description` 加启发式：
   - `unknown==0` → 无需问卷
   - `unknown==1-2` 且 `gap<=1` → 可不发卷，直接聊天追问或开学
   - `profile.subjects[].stats` 显示该学科 `learned_count` 高且 `weak_count==0` → 倾向跳过

这比“每次必发 page:quiz”省一次模型调用+一次落盘+一次用户打断。

### 2.4 提示词重写（隐含原则，取代显式步骤）

`withGuidedLearningCriteria`（`context-prompts.ts:401`）当前是 7 步指令。重写为 3 段：

**A. 能力清单**（工具是对象操作）：
> 你可通过以下工具操作学习计划：`create/update/get/list/advance`；通过 `probe/assess` 检查前置就绪度；通过 `decompose` 拆解目标范围。

**B. 决策原则**（非步骤）：
> - 已有进行中计划（见“当前学习计划”）优先复用/续学，不重建
> - 画像已有足够信息时不探测；不确定时再用 probe，且末项固定“我不会”
> - 计划是可变对象：发现不合理可 `update_learning_plan` 调整，不必废弃重建
> - 缺口处理与当前一致（≤2同科前置、≥3跨科建议新计划），但由你判断是否新建

**C. 约束**（保留）：
> - `too_broad` 引导细化最多 2 轮
> - 链接问题复用 `quiz_link`，不重走 decompose

字节变化会影响 `guided-learning-hash.test.ts` 的录制 hash，需同步更新 `test-cases/*/recorded-responses.json`（`npm run test:real:record`）。

---

## 3. 序列对比（具象回放）

### 3.1 现状：每次必走全链（即使画像已掌握）

```
User: "学勾股定理"  (profile 已 mastered: 角度, 直角三角形)
  → decompose("勾股定理")  // LLM 调用，尽管用户只是想复习
  → probe(["角度","直角三角形","勾股定理"])  // 画像分流后 toProbe=[勾股定理] 仍出 1-2 题并建页
  → create_learning_plan(probing)  // 建 plan
  → 等用户做完卷 → assess → advance(start) → create_node(intro)
```
浪费 1 次 decompose + 1 次 probe + 1 次建页；用户被迫做无意义问卷。

### 3.2 目标：画像充足时直达

```
User: "学勾股定理"  (profile L1: 数学 已学2/薄弱0, plans_summary: 无进行中同目标)
  Agent 见 profile_coverage.unknown==1 且为目标本身 → 判定无需前置问卷
  → create_learning_plan({goal:"勾股定理", concepts:[...]})  // 直接 probing→ 视作 active
  → advance(start) → create_node(intro: 勾股定理)
```
省 1-2 轮 LLM 调用，首答即开学。

### 3.3 目标：已有计划续学

```
User: "继续学勾股定理"
  Agent 见 plans_summary: [{goal:"勾股定理", status:active, 2/5, next:concept:直角三角形}]
  → get_learning_plan(planId)  // 确认 next
  → create_node(next 概念的 intro/quiz)  // 不调 decompose/probe/create
```
现状准则第1步已要求“续学用 list”，但因准则后紧跟“按顺序处理，不要跳步”，LLM 常仍先 decompose。新提示词把“复用优先”提至原则首条并删“不要跳步”。

### 3.4 目标：探测后动态改计划

```
User: "学分数加减" → decompose → probe(["通分","公分母"]) → 发现 gap=2(通分,公分母)
  现状：advance(start) 后首个 create_node 必须是缺口前置（写死在准则 §5）
  目标：Agent 调用 update_learning_plan({add_concepts:[通分,公分母], reorder: true}) 
        把缺口插到 DAG 前面，再 start
```
`update_learning_plan` 让“把缺口排前面”从提示词硬编码变为工具操作，可审计、可回滚（`updatePlan` 走 `sanitizeConcepts` + `runExclusive`）。

---

## 4. 要改哪些文件（最小集）

| 文件 | 改动 | 风险 |
|---|---|---|
| `context-prompts.ts:366` | 重写 `GUIDED_LEARNING_CRITERIA_PROMPT` 为“能力+原则”式，删“按以下顺序，不要跳步” | hash 失效需重录 |
| `tools/learning-tools.ts:216` | ① `probe_concept_mastery` 返回补 `profile_coverage`；② `description` 改“按需”措辞；③ 新增 `update_learning_plan`（thin wrap `LearningPlanService.updatePlan`） | 新增 1 工具，旧 7 工具保留兼容 |
| `services/learning-plan-service.ts:253` | `updatePlan` 已支持任意 patch，新工具直接透传；补 `sanitizeConcepts` 对 `prerequisites` 的防重 | 无 schema 变更 |
| `agents/context.ts:560` | `plans_summary` 注入保留，但提示词中“当前学习计划”段的引导语改“优先复用” | 显示不变 |
| `agents/learning-planner.ts:107` | 不改；`decompose` 的 `goal_scope` 判定保留，仅调用时机变可选 | 零改 |
| `shared/schemas/learning-plan.ts` | **不改**（不新增字段，避免 `CURRENT_DATA_VERSION` 递增） | 兼容 |
| `agents/agent-flow.ts` | `createAgentTools` 已按 `guidedLearning` 条件注入，新工具自动跟随 | 零改 |

---

## 5. 分步可行性计划（每步可独立验证，小步快跑）

> 每步遵循 `dev-with-tdd-review`：先写失败测试 → 实现 → smoke → 子 agent review → 归档证据。
> 全量编译顺序：`shared → backend → frontend`；提交前 `node scripts/test.mjs smoke`

### Step 1 — 提示词解耦（1-2 天，零新工具，风险最低）

**改动**：
- 重写 `GUIDED_LEARNING_CRITERIA_PROMPT`：删“按以下顺序，不要跳步”，改为 A/B/C 三段（能力/原则/约束）。
- `probe_concept_mastery` 的 `description` 首句加“画像信息充足时可跳过探测”。
- `decompose_learning_goal` 的 `description` 加“目标明确且画像充足时可直接建计划，不必先分解”。

**验证（可实践）**：
- 单测：`buildSystemPrompt(guidedLearning=true)` 包含新原则关键词且不含“不要跳步”（`agent-flow-guided-learning.test.ts` 扩展）。
- 录制：`npm run test:real:record` 更新 hash，`guided-learning-hash.test.ts` 绿。
- 真实 LLM 用例：新增 `test-real/guided-skip-probe-real.test.ts`，预置 `profile: {math:{角度:mastered,直角三角形:mastered}}`，发“学勾股定理”，断言 `realMode=mixed-cache-test` 下未调用 `probe_concept_mastery` 或调用后 `questions.length==0`，且最终 `create_learning_plan` 发生。
- 失败回滚：若真实 LLM 仍必调 probe，收紧原则措辞，不改代码。

**产出**：僵化主因解除 50%，不引入新工具即可让“画像充足跳过探测”生效。

### Step 2 — 计划可变对象化：新增 `update_learning_plan`（2-3 天）

**改动**：
- `makeLearningTools` 新增 `update_learning_plan: { plan_id, patch: { overview?, prerequisites?, concepts?, applications? } }`，透传 `LearningPlanService.updatePlan`（已做 `sanitizeConcepts` + 终态锁定）。
- `advance_learning_plan` 的 `description` 收窄为“仅状态机”，进度类 `task_done/skip_concept` 在描述中标记“建议用 update_learning_plan.report_progress”。
- 前端 `LearningPlanPanel` 已调 `advance`，保持兼容不改。

**验证**：
- 单测：`learning-tools.test.ts` 新增 `update_learning_plan` 用例：创建 plan 后增一概念、删一前置、改 depends_on，断言 `get_learning_plan` 反映变更且 `computeNext` 重算正确；终态 plan 拒绝更新。
- 集成：`learning-plan-service.test.ts` 覆盖 `updatePlan` 对 `concepts` 的 `sanitizeConcepts`（悬空/成环剔除）。
- 真实用例：`update-plan-gap-reorder-real.test.ts`，probe 后 gap=2，断言 Agent 调用 `update_learning_plan` 而非 `abandon+create`。

**产出**：计划从“一次定死”变为可迭代；`advance` 职责单一。

### Step 3 — 探测阈值显式化（1 天）

**改动**：
- `probe_concept_mastery` 返回 `data.profile_coverage = { total, pass, gap, unknown }`。
- `generateProbeQuestions` 保持 ≤6 题不变；`probe` 的 display 文案补“画像已有 X 掌握 Y 待补，Z 未知需探测”。
- 准则原则区加阈值示例（非硬编码）：“unknown≤1 且 gap≤1 时可不发卷”。

**验证**：
- 单测：`learning-probe-modi.test.ts` 断言 `unknown==0` 时 `probe` 返回 `questions:[]` 且不建页。
- 人工：同一“学分数”目标，分别用空画像 vs 满画像跑两次，对比是否发卷。

**产出**：Agent 有可读信号决定是否探测，减少无效问卷。

### Step 4 — 诊断→计划→进度闭环打通（2 天）

**改动**：
- `quiz-tools.ts: evaluate_quiz_answers` 成功后，若 `nodeId` 关联某 `planId`（通过 `quiz_link` 或新增可选 `plan_id` 参数回传），自动 `advance(task_done)` 或 `update_learning_plan` 标记任务完成（`docs/profile/tmp/2026-08-26` 已指出的 gap）。
- 方案：`evaluate_quiz_answers` 入参加可选 `plan_id/concept_id`（LLM 可传，不传则不自动推进，不破坏现有调用）。

**验证**：
- 单测：`quiz-tools.test.ts` 模拟 `evaluate_quiz_answers` 带 `plan_id` 时断言 plan 的 `concept.tasks[quiz].status==done`。
- E2E：建 plan → 生成 quiz 页 → 提交答案 → 轮询 `get_learning_plan` 的 `progress` 递增。

**产出**：做完测验自动推进，不再靠 LLM 自觉。

### Step 5 — 入口可选化：decompose 降级为按需（1 天）

**改动**：
- 提示词原则区加“目标明确（如‘学勾股定理’）可直接 `create_learning_plan` 用单概念兜底，不必先 decompose”。
- `decompose` 保持可用，用于“学数学”“学初中物理”这类 `too_broad` 场景；`create_learning_plan` 的单概念 fallback（`learning-tools.ts:561`）已覆盖无需骨架的场景。

**验证**：
- 真实用例：`direct-create-without-decompose-real.test.ts`，发“学勾股定理”且不预置 decompose 录制，断言 Agent 直调 `create_learning_plan` 且 `isFallback` 路径不触发额外 LLM 费用。
- 对照：发“学数学”仍触发 `decompose → too_broad → 给 narrowing_suggestions`。

**产出**：简单目标省一次 LLM 调用，复杂目标仍走分解。

---

## 6. 风险与回退

| 风险 | 缓解 |
|---|---|
| 提示词重写导致真实 LLM 路径漂移（不调 decompose/probe 但也不建 plan） | Step 1 用真实 LLM 缓存回放锁定；每步录制 `recorded-responses.json` 进 git，`only-cached` 快速回归 |
| `update_learning_plan` 被 LLM 滥用频繁改计划 | `description` 加“仅当发现计划不合理时调用”，`updatePlan` 已有 `runExclusive` + `LearningPlanSchema` 校验 |
| hash 失效导致旧录制全量过期 | Step 1 集中重录一次，后续 Step 2-5 不改提示词则 hash 稳定 |
| 前端 `LearningPlanPanel` 与新工具不一致 | 前端继续走 `advance`，新工具仅 Agent 用，不影响 UI |
| 数据兼容 | `shared` schema 不改，`learning-plan.json` 的 `_version` 不递增，旧文件可直接读 |

**回退策略**：每步保留旧准则文本的 git 历史；若真实 LLM 效果劣化，单文件 `git revert context-prompts.ts` 即可回退到强顺序模式，其余工具保持可用。

---

## 7. 验收标准（何时算“不僵化”）

1. **画像充足跳过探测**：预置 `mastered` 画像后，“学 X” 首轮不发问卷（`probe` 未调或 `questions==0`）。
2. **已有计划复用**：有 `active` 同目标计划时，“继续学 X” 不触发 `decompose/create`，直接 `get` 后 `create_node`。
3. **计划可迭代**：探测发现缺口后，Agent 用 `update_learning_plan` 调整而非 `abandon` 重建。
4. **测验自动推进**：`evaluate_quiz_answers` 带 `plan_id` 时，`progress.done_concepts` 自动 +1，无需额外 `advance`。
5. **简单目标直达**：明确单概念目标可不经 `decompose` 直接建计划，`too_broad` 目标仍走分解引导。

---

## 8. 建议落地顺序

```
Step1 提示词解耦  ──→ 立刻见效，零新工具，必做
  ↓
Step2 update 工具 ──→ 计划对象化，支撑后续灵活改计划
  ↓
Step3 探测阈值    ──→ 信息充足判定显式化
  ↓
Step4 闭环打通    ──→ 测验→进度自动推进
  ↓
Step5 入口可选化  ──→ decompose 按需，省 token
```

每步 1-3 天，独立可发布；Step1 完成后即可小范围灰度（仅改提示词），后续按需递进。
