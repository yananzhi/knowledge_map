# Profile 驱动的个性化学习 — 架构设计 + 最小实验原型

## Context（为什么做）

产品愿景 `docs/产品构想文档.md:19` 原文："知识地图本身也是用户掌握知识的画像，记录用户学了什么内容、掌握到什么程度，这个信息作为上下文给 LLM，让 LLM 能生成更加适合用户的知识介绍文档。"

**当前系统是纯消息驱动的**：用户说"我想学分数"，Agent 生成介绍页/测验页，但没有基于"用户会什么/不会什么"来安排学习顺序。核心痛点：**学勾股定理前不知道要先学直角三角形**——前置知识由 LLM 在 HTML 页面里自觉提一句，系统不做探测、不排顺序、不保证覆盖。

本次目标：把 Profile 驱动的个性化学习从想法落成**可闭环、可 UI 操作的架构**，并跑一个**最小实验原型**验证最不确定的环节（LLM 能否稳定拆解"学X"的前置概念依赖树）。

**已确认的方向**（用户拍板）：
1. **推进路线**：先打通"学X→探测→ToDoList→执行→考试"的学习计划闭环；全局画像作为闭环副产品自然沉淀。
2. **探测形式**：混合——前置概念用聊天内轻量问答（快、省 token），主题完成用现有考试页（page:quiz）综合检测。
3. **任务粒度**：两级混合——顶层概念级（对齐 mastery.concepts），每个概念展开成页面级子任务（生成介绍页→阅读→测验）。
4. **交付形态**：`docs/profile/` 完整架构文档 + 最小实验原型（真实 LLM 跑"学勾股定理"类用例验证拆解能力）。

---

## 一、探索结论（现状盘点）

### 已有的地基（全部可复用）

| 资产 | 位置 | 作用 |
|---|---|---|
| 概念级掌握度 | `mastery.json concepts[]`（`shared/schemas/map.ts:157-182`） | "用户会/不会什么"的种子，mastered/learning/weak + note + source_exam_node |
| 考试评估管线 | `quiz-evaluate.ts` → `quiz-evaluation.json` + `wrongbook.json` + mastery 更新 | Profile 数据来源，闭环已实现 |
| 节点三态 | `status`: unvisited/need_review/mastered | 基础状态 |
| 引导词系统 | 节点引导 `generate-node-guidance.ts`（`generated_for` 快照 + `needsRegeneration`）+ 聊天引导 | "按当前掌握度动态生成建议"的范本 |
| 长程编排 | Orchestrator + `TaskBatch` 任务树 + SubAgentRunner + planner `dependsOn` 拓扑排序（`orchestrator/planner-turn.ts`） | 嵌套任务树、持久化、排序的现成基座 |
| Agent 上下文 | `AgentContext`（selected_node/map_summary/recent_actions，`agents/tools/context.ts`） | 注入点已存在 |
| StudentProfile 设计 | `docs/核心agent设计/01-上下文设计.md:94-124` | 设计过但未实现；`profile.json` 已在 `path-guard.ts:10` 预留禁用名单 |
| 动作流 | `actions.jsonl`（start_learn/complete_page/quiz_result/review） | 学习行为时间线 |

### 缺失（本次要建）

1. 无全局聚合画像（`profile.json` 不存在，concepts 分散在各节点）
2. 无前置知识模型 / 学习顺序（`prerequisites` 只是 HTML 区块，非调度引擎；无 `prerequisite` 字段）
3. 无学习计划 / ToDoList（唯一显式规划在批量模式 Orchestrator）
4. 无"学 X 前探测前置掌握度"能力
5. 上下文不注入用户画像（AgentContext 无 student_profile 字段）
6. 前端无 Profile 展示 / 学习计划视图 / 前置提示；mastery.concepts / weak_points / latest_score 前端完全不消费（`services/api/types.ts` 只带 V2 KnowledgeNode）

### 关键判断

- **前置知识是"用户相对"的**：同一概念（正方形）对学过平面几何的用户无需先学点线，对新手需要。→ 不宜在 node.json 硬编码 `prerequisites` 字段（需数据迁移 + 对每个用户不准），应**动态探测 + 计划文件持久化**。
- **概念名不统一是已知坑**（考试系统开放问题#1）：不同考试 LLM 产出"通分"vs"分数通分"。→ 规划/探测时概念名优先匹配已有节点 label + profile.concepts，需归一化层。

---

## 二、目标架构

```
                    ┌────────────────────────────────────────────┐
                    │  User Profile（全局画像）                    │
                    │  profile.json：聚合全局已学/掌握/薄弱/偏好    │
                    │  ← ProfileService 事件驱动 + 惰性聚合        │
                    │    （数据源：mastery/quiz/wrongbook/actions/status）│
                    └───────────────▲────────────────────────────┘
                         更新       │       注入（AgentContext + system prompt）
    ┌─────────────┐    ①分解/②探测  │       ┌─────────────────────▼──────┐
    │ 用户说"学X"  │ ───────────────┼─────▶ │  Agent 上下文              │
    └─────────────┘                │        │  + student_profile（画像摘要）│
        │                          │        │  + topic_plan（当前学习计划）  │
        ▼                          │        └────────────────────────────┘
   ③ 学习计划（TopicPlan，两级任务树）                                      ▲
    ─ 顶层概念级条目（对齐 mastery.concepts）                               │ 回写
    ─ 每个概念展开页面级子任务（intro→exercise→quiz）                        │
    ─ 持久化 learning-plan.json（跨 session 续学）                          │
        │                                                               │
        ▼ ④执行（复用现有生成链路）                                          │
   生成前置概念介绍页 → 用户阅读 → 练习 → 测验 ──⑤评估──▶ 更新 mastery.concepts
                                                                        │
        ▲                                                    ⑥推进 ToDoList
        └──────────────────────────── 下一任务 ◀───────────────────────┘
```

### 学习计划闭环（核心，5 步）

1. **① 分解（Decompose）**：planner LLM 把"学X"拆成概念级依赖树（含前置概念 + 顺序）。如"勾股定理"→ `[直角三角形 ← 角度] → 勾股定理`。输出 `LearningConceptEntry[]`，带 `depends_on` 拓扑。
2. **② 探测（Probe）**：对每个概念查全局 Profile——已知（mastered/weak）直接用；未知则聊天内轻量问答 1-2 题确认。产出概念级掌握度（mastered/learning/weak/unknown）。**轻量问答**：Agent 逐概念提问 + 用户文字回答 + LLM 判定（快、省 token，不生成 HTML）。**阶段检测**：一个主题学完用现有 `page:quiz` 考试页综合评估。
3. **③ 计划（Plan）**：根据探测结果生成 `TopicPlan`——已掌握前置标记 done/skipped；未掌握前置排序后进入学习序列。两级任务树：概念级 → 页面级子任务。
4. **④ 执行（Execute）**：按序生成/展示。未学前置 → 先 `create_node` 生成前置概念介绍页（复用现有单文件生成链路）。每个概念完成 intro→exercise→quiz。
5. **⑤ 评估 + ⑥ 推进（Evaluate/Advance）**：测验结果 → `evaluate_quiz_answers` 更新 mastery.concepts → 回写 Profile → 标记当前任务 done → 推进下一任务。

---

## 三、数据模型设计

### 3.1 `profile.json`（新文件，`data/{userId}/profile.json`）

> path-guard.ts:10 已预留，`ProfileService` 读写。聚合摘要，权威数据仍留在分散的 mastery.json（遵循考试系统"权威数据 vs 诊断摘要"原则，避免三处冗余）。

```ts
UserProfileSchema = z.object({
  _version: z.number().default(1),
  // 用户可设置/可推断
  level: z.enum(["primary","middle","high","college","general"]).optional(),  // 学段
  grade: z.string().optional(),                                               // 年级
  preferred_difficulty: z.enum(["easy","medium","hard"]).optional(),
  effective_explanations: z.array(z.string()).default([]),   // 对该用户有效的解释方式（LLM 挖掘）
  struggle_topics: z.array(z.string()).default([]),          // 卡过的知识点
  common_mistakes: z.array(z.string()).default([]),          // 常犯错误类型
  // 聚合（惰性计算/事件更新）
  concepts: z.array(ProfileConceptRecordSchema).default([]), // 全局概念掌握度（跨节点合并）
  subjects: z.array(ProfileSubjectStatSchema).default([]),   // 按学科统计
  stats: z.object({ total_nodes_learned: z.number().default(0),
                    total_quizzes: z.number().default(0),
                    avg_score: z.number().nullable().default(null),
                    last_active_at: z.string().datetime().nullable().default(null) }).default({}),
})

ProfileConceptRecordSchema = z.object({
  concept: z.string(),
  status: z.enum(["mastered","learning","weak"]),
  node_ids: z.array(z.string()).default([]),   // 出现在哪些节点
  last_assessed_at: z.string().datetime().nullable().default(null),
})
```

- **更新机制**：`ProfileService.reconcileProfile(userId)`——读所有节点 mastery.json concepts[] + quiz-evaluation + wrongbook + status，合并生成 concepts 聚合（同一 concept 名跨节点合并，取最可靠 status）。**触发**：考试评估后（`quiz-evaluate.ts` 写 master 后 hook）、`update_status` 后、`advance_learning_plan` 后。惰性（读时也允许重算）。
- **注入上下文**：`buildAgentContext` 加 `student_profile` 字段（复活 `01-上下文设计.md` 的未实现设计），system prompt 输出"## 学生画像"区块（年级、偏好、薄弱概念 top N、最近学习）。

### 3.2 `learning-plan.json`（新文件，`data/{userId}/plans/{planId}.json` 或单文件）

两级任务树，复用长程编排 TaskBatch 的**嵌套任务树/状态机/持久化**思路，但生命周期更长（跨 session 学几天）、推进由用户学习行为触发（非自动派发），故独立 schema、不复用 orchestrator 强耦合。

```ts
LearningPlanSchema = z.object({
  _version: z.number().default(1),
  id: z.string(),                          // plan id
  goal: z.string(),                        // "学习勾股定理"
  goal_node_id: z.string().optional(),     // 目标节点（可能未创建）
  status: z.enum(["probing","planning","active","paused","completed","abandoned"]),
  created_at: z.string().datetime(),
  updated_at: z.string().datetime(),
  concepts: z.array(LearningConceptEntrySchema).default([]),
})

LearningConceptEntrySchema = z.object({
  concept: z.string(),                    // 概念名（对齐 mastery.concepts）
  node_id: z.string().optional(),         // 映射到地图节点（已存在则复用）
  mastery: z.enum(["mastered","learning","weak","unknown"]).default("unknown"),
  is_prerequisite: z.boolean().default(false),
  depends_on: z.array(z.string()).default([]),   // 依赖的 concept 名（拓扑）
  status: z.enum(["pending","active","done","skipped"]).default("pending"),
  tasks: z.array(LearningTaskSchema).default([]), // 页面级子任务
})

LearningTaskSchema = z.object({
  task_type: z.enum(["intro","exercise","quiz","review"]),
  node_id: z.string().optional(),          // 对应页面节点
  status: z.enum(["pending","active","done","skipped"]).default("pending"),
})
```

- **排序**：依赖 `depends_on` 拓扑排序（复用 `orchestrator/planner-turn.ts` 的排序思路）。
- **数据版本**：新文件不影响现有 schema → **不递增 CURRENT_DATA_VERSION**（与 guidance.json 同策略）。但 `profile.json` 需加入 path-guard 的读写白名单/禁用名单梳理。

---

## 四、Agent 设计（新工具 + 上下文注入）

### 4.1 新工具（挂 `createAgentTools`，`agents/tools/` 下新文件 `learning-tools.ts`）

| 工具 | 作用 | 元数据 |
|---|---|---|
| `decompose_learning_goal` | planner LLM 把"学X"拆成概念级依赖树（前置概念+顺序），输出 `LearningConceptEntry[]` | readOnly（产出供后续规划） |
| `probe_concept_mastery` | 对未知概念发起聊天内轻量探测（生成 1-2 题问用户），产出探测问题 | readOnly |
| `assess_probe_answer` | 评估用户对探测问题的回答 → 更新概念掌握度（mastered/learning/weak） | mapDirty（写 profile） |
| `create_learning_plan` | 根据探测结果生成/更新 TopicPlan（两级任务树） | mapDirty |
| `advance_learning_plan` | 标记当前任务 done/skipped，推进到下一任务，回写 profile | mapDirty |
| `get_learning_plan` | 读当前学习计划（前端展示 + Agent 决策） | readOnly/silent |

- `decompose_learning_goal` 与 `plan_intro_page` 是不同层面：前者管**学习顺序/依赖**，后者管**单页结构/动画**，互不替代。
- 生成页面仍复用 `create_node` + `edit_html`（单文件链路）；阶段考试复用 `evaluate_quiz_answers`。

### 4.2 上下文注入（`agents/tools/context.ts` + `context-prompts.ts`）

- `AgentContext` 新增：`student_profile?: UserProfileSummary`、`topic_plan?: LearningPlanSummary`。
- system prompt 新增区块：
  - `## 学生画像`：年级、偏好难度、effective_explanations、薄弱概念 top N。
  - `## 当前学习计划`：若存在 active plan 且涉及当前节点——当前进度（第 N/共 M 概念）、当前任务、下一个要学什么、哪些前置已掌握/未掌握。
- 刷新策略：`topic_plan` 在 `advance_learning_plan`/`evaluate_quiz_answers` 后刷新；`student_profile` 惰性（读时重算 concepts 聚合）。

### 4.3 Prompt 关键要求

- **分解 prompt**：明确"输出前置概念（该知识所依赖的、用户需先会的更基础概念）→ 顺序"，概念名用通俗中文、尽量匹配地图已有节点 label。示例给"勾股定理→直角三角形→角度"。
- **探测 prompt**：每概念 1-2 题、生活化、判断题优先；判定规则明确（答对=mastered、模糊=learning、明显不会=weak）。
- 遵循项目规范：简单任务禁用 thinking、maxOutputTokens ≥4096、结构化 JSON 输出 + Zod 校验 + fallback。

---

## 五、前端设计

### 5.1 LearningPlanPanel（新组件，核心 UI）

- 桌面端：TabBar 新增"学习计划"标签或地图区卡片；移动端：pages 视图内。
- 展示两级 ToDoList：概念级条目（含掌握度徽章 + 勾选进度）+ 展开的页面级子任务（intro/exercise/quiz 按钮，点击打开发对应节点页面）。
- 交互：点"生成介绍页"→ 走聊天让 Agent 生成；点"标记完成/跳过"→ `advance_learning_plan`；显示总进度条（N/M 概念 done）。
- 数据来源：`get_learning_plan` API + SSE 更新（`updated_nodes` 联动）。

### 5.2 探测交互

- **不新增 UI**：复用聊天——Agent 在 ChatPanel 里逐概念提问，用户文字回答，`assess_probe_answer` 评估。探测问题和回答都留在会话历史（可追溯）。
- **阶段考试**：复用现有 `page:quiz` + postMessage 提交流。

### 5.3 Profile 展示（MVP 后置，可选项）

- 一个"我的画像"视图：已学概念、薄弱概念、偏好、统计。`get_learning_plan` / 新增 `get_profile` API。
- 地图节点上可加弱提示（如已学/薄弱标记）——需 `services/api/types.ts` 透出 V3 mastery 字段（`concepts`/`weak_points`/`latest_score`）。

### 5.4 双模式

- 共用组件（LearningPlanPanel）两端复用；状态走 `useLayoutState` 共享；API 走 transport 抽象（HTTP + IPC 双注册，同 guidance 模式）。

---

## 六、执行机制（渐进）

| 阶段 | 执行方式 | 说明 |
|---|---|---|
| MVP | **Agent 工具驱动**：LLM 在普通对话里调 `create_learning_plan` / `advance_learning_plan` 管理 ToDoList，逐步生成页面 | 简单可控、跨 session 持久化、用户掌握节奏 |
| 进阶 | 批量生成挂 **Orchestrator**（`dependsOn` 拓扑排序已支持）：一次"规划 5 页介绍页"走 TaskBatch + page-gen 子 agent | 复用长程编排，重任务不阻塞对话 |

**不做**：前置探测时自动批量生成所有前置页面（应先探测再按用户节奏生成）。

---

## 七、交付物

### 7.1 `docs/profile/` 架构文档（8 篇）

```
docs/profile/
  00-总览.md             # 架构总览：愿景、闭环图、推进路线、名词表
  01-探索发现.md          # 本 session 探索记录（现状/缺失/可复用资产/文档漂移清单）
  02-数据模型.md          # profile.json + learning-plan.json 详细 schema + 更新机制
  03-Agent设计.md         # 新工具、上下文注入、prompt 设计、与长程编排关系
  04-执行机制.md          # 5 步闭环、执行链路、双模式适配、数据版本影响
  05-前端设计.md          # LearningPlanPanel、探测交互、Profile 展示、双布局
  06-分阶段计划.md        # Phase 0~3 + 实验验证计划
  07-开放问题与风险.md     # 概念归一化、探测判定稳定性、计划生命周期、数据版本
  08-实验原型.md          # 最小实验原型的实现、用例、结果、对架构的修正
```

### 7.2 最小实验原型（验证最不确定环节）

**目标**：验证"LLM 能否把'学X'稳定拆成合理的前置概念依赖树 + 两级 schema 是否够表达"。这是整个架构的灵魂，mock 测不了。

- `packages/backend/src/agents/learning-planner.ts`：`decomposeLearningGoal(goal, llmConfig)` → `LearningConceptEntry[]`（含 depends_on）。轻量：一次 `streamText` + Zod 校验 + fallback。
- `packages/backend/src/test-real/learning-plan-{勾股定理,分数加法,光合作用}-real.test.ts`（或 1 个文件 3 用例）：用 `runRealCase` 跑真实 LLM。
- **断言**：输出非空、含合理前置概念（勾股定理用例含"直角三角形/角度/面积"类概念）、`depends_on` 拓扑合法、schema 校验通过、顺序符合认知。
- **运行**：`npm run test:real:record` 生成录制，后续 0 token 回放。

---

## 八、分阶段实现计划（架构文档批准后）

| Phase | 内容 | 关键文件 | 验证 |
|---|---|---|---|
| **0. 数据层** | profile.json schema + `ProfileService.reconcileProfile`；learning-plan schema + `LearningPlanService`（读/写/拓扑排序） | `shared/schemas/profile.ts`, `learning-plan.ts`; `backend/services/profile-service.ts`, `learning-plan-service.ts` | 单元测试：聚合正确、排序正确 |
| **1. 探测闭环** | `decompose_learning_goal` + `probe_concept_mastery` + `assess_probe_answer` 工具；上下文注入 student_profile/topic_plan | `agents/tools/learning-tools.ts`, `context.ts`, `context-prompts.ts` | 工具 mock 测试 + 1 个真实 LLM 用例 |
| **2. 学习计划闭环** | `create_learning_plan` + `advance_learning_plan` + `get_learning_plan`；LearningPlanPanel + API/SSE | 后端 learning-tools + 前端组件 | e2e：学一个主题走完闭环 |
| **3. 个性化生成** | 介绍页/测验页生成 prompt 注入 Profile；按薄弱点出题；Profile 展示 | `context-prompts.ts`, 前端 | real LLM 验证生成页更贴合用户 |

**本次会话范围**：Phase 0 数据层 + 最小实验原型（learning-planner + real 用例）+ 全部 8 篇文档。

---

## 九、验证方式

1. **架构文档**：Review 后定稿进 `docs/profile/`（长期引用），实验原型结果回填 `08-实验原型.md`。
2. **实验原型**：`npm run build -w @knowledge-world/shared` → backend 编译 → `npm run test:real:record -w @knowledge-world/backend`（或 `node scripts/test.mjs backend` 跑 mock + 单独 real）。断言见 7.2。
3. **dev-with-tdd-review 流程**：实现 Phase 0/1 按 Skill 走基线→用例→实现→隔离 TDD Review→smoke。
4. **双模式**：改动共享 services/schemas 时桌面/server 都验证（Electron + HTTP）。

---

## 十、开放问题（进 07 文档，实现阶段定）

1. **概念名归一化**：decompose 产出名 vs 节点 label vs profile.concepts 名对齐策略（精确匹配 + 同义词提示 + LLM 归一化）。
2. **轻量探测判定稳定性**：无 answer key 的聊天问答 LLM 判定漂移风险；是否给探测问题也要求带预期要点。
3. **学习计划生命周期**：跨 session 暂停/恢复 UI；用户中途不学的 abandoned 判定。
4. **node.json 是否需要 `prerequisites` 字段**：MVP 动态规划，实验数据显示"重复规划同主题"质量是否够；够则不加，不够则考虑 V11 迁移加可选字段。
5. **探测/规划的 token 成本**：`max_parallel_llm_calls` 串行限制下，探测+规划+生成串行的延迟控制。
