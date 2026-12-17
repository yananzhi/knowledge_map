# Profile 驱动的个性化学习 — Agent 设计

> **文档状态：✅ 架构设计已批准**（2026-08-17），Phase 1 实现中；已含 **v2.1 ToDoList 归属模型**（多 plan 并存、plan 作为 session 上下文）+ **v2.2 Plan 结构**（固定 5 阶段模板 + DAG）
> **关联**：`02-数据模型.md`（schema）、`packages/backend/src/agents/tools/`（现有工具）

## 1. 新工具清单（挂 `createAgentTools`）

新文件：`packages/backend/src/agents/tools/learning-tools.ts`，`makeLearningTools(ctx)` 返回工具字典，在 `tools/index.ts` 的 `createAgentTools`（L36）中装配。

| 工具 | 作用 | 元数据 |
|---|---|---|
| `decompose_learning_goal` | planner LLM 把"学X"拆成概念级依赖树（前置概念+顺序） | readOnly（产出供后续规划） |
| `probe_concept_mastery` | 对未知概念发起聊天内轻量探测（生成 1-2 题问用户），产出探测问题 | readOnly |
| `assess_probe_answer` | 评估用户对探测问题的回答 → 更新概念掌握度 + 回写 Profile | mapDirty（写 profile） |
| `create_learning_plan` | 根据探测结果生成/更新 TopicPlan（两级任务树），**新建或复用同 goal plan** | mapDirty |
| `advance_learning_plan` | 标记当前任务 done/skipped，推进到下一任务，回写 Profile + plan 状态 | mapDirty |
| `get_learning_plan` | 读指定 plan（传 plan_id）——前端展示 + Agent 决策 | readOnly/silent |
| `list_learning_plans` | 读全部进行中 plan 摘要（目标 + 进度 + 下一步）——session 上下文注入、多 plan 总览 | readOnly/silent |

### 1.1 `decompose_learning_goal`

**输入**：`goal`（如"学习勾股定理"）、`known_concepts`（来自 Profile 的已掌握概念名，用于提示 LLM 不必拆已会的）。

**输出**（Plan 骨架：overview + prerequisites + concepts + applications，v2.2）：
```ts
{
  overview: { purpose: "勾股定理用于测量直角三角形的边长，如测量旗杆高度" },
  prerequisites: [
    { concept: "角度", ref: null, probe_type: "chat" },
    { concept: "直角三角形", ref: null, probe_type: "chat" },
  ],
  concepts: [
    { concept: "角度", is_prerequisite: true, parent_id: null, depends_on: [] },
    { concept: "直角三角形", is_prerequisite: true, parent_id: null, depends_on: ["角度"] },
    { concept: "勾股定理", is_prerequisite: false, parent_id: null, depends_on: ["直角三角形"] },
  ],
  applications: [
    { title: "勾股定理的实际测量", involves: ["角度", "直角三角形", "勾股定理"] },
  ],
}
```

**实现**：一次 `streamText` + `generateText`，JSON 输出，Zod 校验（复用 `LearningPlanSchema` 概念部分），失败走 fallback（返回目标概念本身，不带前置）。

**范围约束（prompt 硬要求）**：
- 子知识点（concepts）3-8 个，前置 2-5 个——**不大不小、紧耦合**
- goal 太大（如整个学科）→ 提示拆分或分层
- 前置概念尽量匹配已有节点 label / 已有 plan 的概念（可 cross-ref）

**与 `plan_intro_page` 的区别**：`plan_intro_page`（`plan-tools.ts:94`）管**单页结构/动画**；`decompose_learning_goal` 管**学习顺序/概念依赖**。不同层面，互不替代。

### 1.2 `probe_concept_mastery`

**输入**：`concepts`（未知/需确认的概念列表）、`probe_type`（light——1-2 题）。

**输出**：探测问题列表（聊天内展示给用户）：
```ts
{
  probes: [
    { concept: "直角三角形", question: "一个三角形，有一个角是90°，它叫什么？", hint_concepts: ["直角", "三角形"] }
  ]
}
```

**流程**：查 Profile 已有概念跳过（已 mastered/weak 不重复问）；对 unknown 概念生成生活化判断题优先。

### 1.3 `assess_probe_answer`

**输入**：`concept`、`user_answer`、`probe_question`（可选，追溯）。

**输出**：掌握度判定：
```ts
{ concept: "直角三角形", mastery: "mastered", note: "正确回答了90°角的定义", next_action: "continue" }
```

**判定规则**（prompt 中明确）：答对=mastered、模糊/部分=learning、明显不会=weak。判定后写回 `profile.concepts`（`ProfileService`）。

### 1.4 `create_learning_plan`

**输入**：`goal`、Plan 骨架（overview + prerequisites + concepts + applications）、`plan_id?`（可选，指定更新已有 plan）。

**输出**：完整 `TopicPlan`（固定 5 阶段模板，缺的跳过）：
- **阶段 0 用途概览**：`overview.purpose` → 生成用途介绍页（plan 的开篇）
- **阶段 1 前置检查**：`prerequisites[]` → 每个前置聊天内轻量问答探测；`ref` 指向的 plan 概念已 `done` → 直接 `skipped`，不重复问
- **阶段 2 核心知识点**：已掌握（mastered）的前置 → `status: skipped`；未掌握 → 排序进入学习序列（depends_on 拓扑），每个展开页面级子任务 `[intro, exercise, quiz]`；目标概念最后，含 quiz
- **阶段 3 综合应用**：`applications[]` → 生成综合应用页（跨概念应用题），答题走 `evaluate_quiz_answers`，mastery 按涉及概念归因

**plan 归属**：**按主题归属、不绑定 session**。`plan_id` 指定则更新该 plan；缺省时**优先复用同 `goal` 的进行中 plan**（active/paused，避免重复规划丢进度），无则新建。`goal` 粒度不限——用户说"学勾股定理"是小 plan，说"初中数学"可建大范围 plan（`concepts` 内部仍是概念依赖树）。

**防环**：创建/更新时构建全局依赖图检测环；成环的引用（ref/depends_on）降级为聊天探测，不强制依赖。

**落盘**：`LearningPlanService.createPlan/updatePlan`，写入 `learning-plan.json` 的 `plans[]`（单文件多 plan，跨 session 常驻）。

### 1.5 `advance_learning_plan`

**输入**：`plan_id`、`concept`/`task` 标识、`action`（done/skipped/pause）。

**输出**：更新后的计划 + 下一步提示：
```ts
{ plan: LearningPlanSummary, next: { concept: "角度", task_type: "intro" }, progress: { done: 1, total: 3 } }
```

**副作用**：标记任务 done；若某概念所有任务 done → 概念 done；若某概念 mastery=unknown 且从未学习 → 回写 `mastery.concepts`；推进后调用 `ProfileService.reconcileProfile`。**plan 状态回写 `learning-plan.json`**——也就是更新了"这是个 session 上下文"，后续该 session 及新 session 都能读到最新进度。

### 1.6 `get_learning_plan`

**输入**：`plan_id`（必传——多 plan 并存下无"缺省 active"一说）。

**输出**：`LearningPlanSummary`（两级任务树 + 进度 + 下一任务）。readOnly/silent，不触发 LLM。

### 1.7 `list_learning_plans`

**输入**：`status?`（过滤，缺省进行中的 active/paused）。

**输出**：`LearningPlanSummary[]`——每个 plan 的 goal + 进度 + 下一任务（不展开完整任务树，省 token）。用于：session 上下文注入总览、前端面板"全部进行中主题"、Agent 决策"当前有哪些进行中计划"。

## 2. 上下文注入

### 2.1 AgentContext 扩展（`agents/tools/context.ts`）

**plan 作为 session 上下文**：`learning-plan.json` 不属任何 session，而是**跨 session 的持久上下文输入**——每个 session 构建 AgentContext 时注入相关 plan 摘要，用户学习动作完成后再写回。注入策略是**按需聚焦**（总览常驻 + 详情按需展开），不用单 active 概念。

```ts
interface AgentContext {
  // ...现有字段
  selected_node;
  recent_actions;
  map_summary;
  // 新增
  student_profile?: UserProfileSummary;      // 全局画像摘要
  plans_summary?: LearningPlansSummary[];    // 进行中 plan 摘要列表（多 plan 并存）
  focused_plan?: LearningPlanSummary;        // 当前聚焦的 plan 详情（用户说"继续学X"时加载）
}
```

### 2.2 system prompt 新增区块（`context-prompts.ts`）

在 `buildSystemPrompt` 的动态"## 当前上下文"后追加：

```
## 学生画像
- 年级：4年级（或未设置）
- 偏好难度：简单
- 全局掌握：已掌握 12 个概念，3 个薄弱概念
- 薄弱概念：通分、分数比较大小、最简分数
- 有效解释方式：用蛋糕打比方解分数
- 常犯错误：分数加法忘记通分

## 当前学习计划
- 进行中计划（多 plan 并存）：
  - 目标：勾股定理（第 2/3 概念）→ 当前任务[角度]阅读介绍页 → 下一步[直角三角形]做测验
  - 目标：初中数学（第 5/12 概念）…（用户新开大范围 plan，同时推进）
- 聚焦计划：勾股定理（本 session 正在学）
- 计划模板进度：用途概览[已完成] → 前置检查[2/2 已学] → 核心知识点[第 2/3 概念] → 综合应用[待开始]
```

### 2.3 刷新策略

| 字段 | 何时刷新 | 原因 |
|---|---|---|
| `student_profile` | 惰性——每次 buildAgentContext 时 `ProfileService.getProfile({reconcile:false})`（读缓存摘要）；`assess_probe_answer`/`advance_learning_plan` 写后主动刷新 | Profile 更新低频，读时取最新即可 |
| `plans_summary` | 每次 buildAgentContext 时 `LearningPlanService.listPlans()`（只读摘要）；`create_learning_plan`/`advance_learning_plan` 写后主动刷新 | plan 是跨 session 持久上下文，多 plan 并存需总览 |
| `focused_plan` | 用户显式聚焦（"继续学分数"）、或当前对话涉及某 plan 概念时 `get_learning_plan(plan_id)` 加载；推进/评估后主动刷新 | 聚焦 plan 详情需最新，否则重复生成/错位推进 |

## 3. Prompt 关键要求

### 3.1 分解 prompt

- 明确要求输出**前置概念**（该知识所依赖、用户需先会的更基础概念）→ 顺序
- 概念名用通俗中文，尽量匹配地图已有节点 label（`search_nodes` 可查）
- 示例给"勾股定理→直角三角形→角度"
- 限制：前置概念 2-5 个，过深递归不展开（不把"角度"再拆到"几何学基础"）
- 遵循项目规范：JSON 输出 + Zod 校验 + fallback；简单任务禁用 thinking（`experimental_thinking: {type: "disabled"}`）；maxOutputTokens ≥ 4096

### 3.2 探测 prompt

- 每概念 1-2 题、生活化、判断题/选择题优先（好判定）
- 题目带 `hint_concepts`（评估时参考）
- 判定规则明确：答对=mastered、模糊=learning、明显不会=weak

### 3.3 评估/推进 prompt

- `assess_probe_answer` 一次只评一个概念，避免多概念混评漂移
- `advance_learning_plan` 不产生 LLM 文本输出（确定性操作），由 `get_learning_plan` 提供展示数据

## 4. 与长程编排的关系

| 场景 | 机制 | 说明 |
|---|---|---|
| MVP 学习计划推进 | **Agent 工具驱动**：LLM 在对话里调 `create_learning_plan`/`advance_learning_plan`，逐步生成页面 | 简单可控、跨 session、用户掌握节奏 |
| 进阶批量生成（一次规划 N 页介绍页） | **Orchestrator**：`dependsOn` 拓扑排序已支持，走 TaskBatch + page-gen 子 agent | 复用长程编排，重任务不阻塞对话 |

**边界**：学习计划（TopicPlan）是"用户学习节奏"的编排，由用户行为驱动、跨 session 持久化（多 plan 并存）；Orchestrator 是"一次批量生成任务"的编排，自动派发。两者可串联——TopicPlan 的某个概念需要批量生成多页时，可 dispatch 给 Orchestrator。
