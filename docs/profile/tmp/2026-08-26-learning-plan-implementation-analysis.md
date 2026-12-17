# 学习计划现状分析：设计、实现与改进空间

> 分析日期：2026-08-26  
> 分析对象：`docs/profile/00~09` 中的学习计划设计，以及 `packages/backend`、`packages/frontend`、`packages/shared` 的当前实现。  
> 结论口径：本文以“我想学勾股定理”作为贯穿场景；涉及真实落盘数据时引用 `packages/backend/data/default/learning-plan.json`。本次是静态链路走查，不包含运行结果断言。

## 0. 一页结论

当前学习计划已经不是纸面原型，而是一个能创建、探测、持久化、展示、手动推进的 MVP 闭环：

- **已做到**：主题级多计划存储；目标范围判定；前置诊断问卷；诊断结果写入 Profile；五阶段结构落盘；DAG 防环；状态机推进；HTTP/前端双端入口；Agent 与用户都能推进同一份计划。
- **主要缺口**：LLM 拆出的概念通常没有页面级任务；考试评估不会自动完成对应计划任务；跨 plan 引用只保存、不被消费；快照回退仍会连带回退 Profile 和学习计划，和 `05-前端设计.md §7.2` 的既定保护方案不一致。

| 能力 | 成熟度 | 判断 |
|---|---|---|
| 数据模型 / 持久化 | 高 | schema、原子写、损坏备份、并发串行都有实现与测试 |
| 目标拆解 | 中高 | 有范围判定、数量约束、语义校验和 fallback，但 fallback 会静默降级成单概念 |
| 前置诊断 / Profile 回写 | 高 | 画像分流、问卷生成、批量判定、probe evidence 均已接通 |
| 状态机 / UI 推进 | 高 | Agent 工具、HTTP 路由、React 面板共用同一服务语义 |
| 执行闭环 | 低 | “计划任务 → 生成页面 → 考试 → 自动 task_done”缺少确定性联动 |
| 跨 plan 依赖 | 低 | `ref` 字段存在，但计算下一步时基本不消费 |
| 快照一致性 | 缺口 | 设计要求默认豁免 Profile/Plan，代码尚未实现该开关 |

## 1. 基本概念定义

先定义容易混用的单位：

**一次学习意图 = 用户一条“我要学 X / 继续学 X”消息。**  
它不是计划。比如小宇发来“我想学勾股定理”，如果系统判定这是闲聊，就不会产生任何 plan；如果判定为系统学习意图，才会进入后续流程。

**一个 Plan = 一个主题的 ToDoList。**  
例如 `goal="学习勾股定理"` 会生成一个独立 plan。用户可以同时有“分数”“物理光学”“勾股定理”等多个进行中 plan；它们都存在同一个 `learning-plan.json` 的 `plans[]` 里。

**一个 Concept = 计划中的一个知识点节点。**  
在勾股定理例子里，concepts 可以是：`角度 → 直角三角形 → 直角边与斜边 → 数的平方 → 正方形面积 → 勾股定理`。概念之间有两类关系：`parent_id` 表示树状归属，`depends_on` 表示学习依赖。

**一个 Task = 概念下的一次页面级活动。**  
理想任务形如 `intro / exercise / quiz`。但要注意：当前 LLM 拆解器只产出 concept 骨架，不产 tasks；只有 `create_learning_plan` 在完全没有骨架时才补默认三个任务。因此很多真实 plan 是“有概念、无子任务”。

**一次 Advance = 一次确定性状态变更。**  
例如 `{ type:"task_done", concept_id:"角度" }` 会把当前 pending 任务标记 done；若该概念所有任务结束，则概念变 done，再由 `computeNext()` 选择下一个可学概念。

## 2. 用户视角：现在能用成什么样？

### 2.1 开启入口

用户必须在设置里打开 **“引导式系统学习”**，对应配置是：

```json
{ "content_gen": { "guided_learning": true } }
```

默认值是 `false`。关闭时，主 Agent 不注册七个学习工具，也不把 plans summary 注入 prompt，回到快速路径直接生成页面。

桌面端入口在左侧栏的“学习计划”；移动端在更多操作里也有同名入口。两端最终渲染同一个 `LearningPlanPanel`。

### 2.2 典型体验

```text
学生：我想学勾股定理
  │
  ▼ Agent：调用 decompose_learning_goal("学习勾股定理")
  │  返回 suitable + 前置概念 + 核心概念 + 应用题骨架
  │
  ▼ Agent：调用 create_learning_plan(...)
  │  learning-plan.json 出现 status=probing 的新 plan
  │
  ▼ Agent：调用 probe_concept_mastery(["角度","直角三角形",...])
  │  Profile 已掌握的概念跳过；未知概念生成 ≤6 题
  │
  ▼ 学生回答
  │
  ▼ Agent：调用 assess_probe_answers(...)
  │  mastered 写入画像并标记前置 done；weak/learning 只写画像，不误标通过
  │
  ▼ Agent 或用户点击“开始”
     plan probing -> active
```

之后学生能在面板看到：

- 计划卡片：目标、状态、概念完成度；
- 用途概览；
- 前置检查；
- 核心概念 DAG；
- 综合应用；
- 下一步高亮；
- 开始 / 暂停 / 继续 / 放弃按钮；
- 手动完成任务或跳过概念。

### 2.3 体验断点

当前更像“学习计划管理器”，还不完全是“自动助教”。主要断点有三个：

1. **面板不能从任务直接生成或打开页面。** 任务 chip 只有状态和“完成”按钮，没有绑定 `node_id/html_file` 后的打开动作。
2. **做完测验不会可靠地推进计划。** 测验会更新 mastery、quiz-evaluation、wrongbook 和 Profile，但不会自动调用 `advance_learning_plan(task_done)`。
3. **LLM 拆出的概念经常没有 tasks。** 因此“两级混合任务树”里的第二级在很多真实 plan 中缺失，用户只能按概念整体完成或跳过。

## 3. 软件内部流程视角

### 3.1 总体架构

```text
┌────────────┐    chat/SSE     ┌─────────────────┐
│ Frontend   │ ─────────────▶ │ Chat Route       │
│ React      │                │ guided_learning? │
└────────────┘                └─────────────────┘
       │                              │
       │ HTTP/Transport               ▼
       │                       buildAgentContext()
       │                       profile_summary + plans_summary
       │                              │
       │                              ▼
       │                       executeAgentFlow()
       │                              │
       │            ┌────────────────┴────────────────┐
       │            ▼                                 ▼
       │   Learning Tools                      Common Tools
       │   decompose/probe/create...           create_node/quiz...
       │            │                                 │
       │            ▼                                 ▼
       │   LearningPlanService                  MapService
       │            │                                 │
       │            ▼                                 ▼
       │   learning-plan.json                 map/nodes/mastery/quiz/wrongbook
       │                                              │
       │                                              ▼
       │                                      ProfileService
       │                                              │
       └────────────────────────────────────────▶ profile.json
```

关键点是：**Plan 不是 session 的附属物，Profile 也不是地图快照**。两者都以 userId 归属，通过稳定概念名做运行时 join。

### 3.2 一次完整请求的生命周期

以“我想学勾股定理”为例：

```text
t0  用户发送聊天消息
    │
t1  chat-send-routes 读取 content_gen.guided_learning
    │ false => 不进入本流程
    │ true  => executeAgentFlow(..., guidedLearning=true)
    │
t2  buildAgentContext()
    ├─ readProfileSummary()   注入学段、年级、薄弱点等 L1 摘要
    └─ readPlansSummary()     注入最多 5 个进行中 plan 摘要
    │
t3  buildSystemPrompt()
    ├─ 注入“学习请求处理准则”
    ├─ 注入学生画像
    └─ 注入当前学习计划摘要
    │
t4  createAgentTools()
    └─ guidedLearning=true 时装配七工具
    │
t5  LLM 决策
    ├─ decompose_learning_goal
    ├─ create_learning_plan
    ├─ probe_concept_mastery
    └─ assess_probe_answers
    │
t6  LearningPlanService / ProfileService 落盘
    ├─ learning-plan.json
    └─ profile.json
    │
t7  SSE 返回工具可见事件；前端面板下次打开或刷新时拉取最新数据
```

注意：`profile_summary` 即使引导式开关关闭也会注入；`plans_summary` 只在 `guidedLearning=true` 时注入。

### 3.3 目标拆解

`decompose_learning_goal()` 先读取画像：

- depth 2 遍历 subjects，收集所有 `mastery === "mastered"` 的概念名；
- depth 1 读取学生权威字段，缺省时用 AI 推断字段补年级/学段。

随后构造 LLM prompt。真实 fixture 中，模型对“勾股定理”返回过类似结构：

```json
{
  "goal_scope": "suitable",
  "overview": { "purpose": "勾股定理用于已知直角三角形的两条边求第三条边..." },
  "prerequisites": [
    { "concept": "角度" },
    { "concept": "直角三角形" },
    { "concept": "正方形面积" }
  ],
  "concepts": [
    { "concept": "角度", "depends_on": [] },
    { "concept": "直角三角形", "depends_on": ["角度"] },
    { "concept": "正方形面积", "depends_on": ["数的平方"] },
    { "concept": "勾股定理", "depends_on": ["直角三角形", "直角边与斜边", "正方形面积"] }
  ],
  "applications": [
    { "title": "测量旗杆的高度", "involves": ["角度", "直角三角形", "勾股定理"] }
  ]
}
```

归一化层会做这些硬校验：

| 校验 | 行为 |
|---|---|
| `too_broad` 且无建议 | 视为非法，走 fallback |
| `suitable` 但 purpose 为空 | 拒绝，走 fallback |
| concepts 少于 3 或多于 8 | 拒绝 |
| prerequisites 少于 2 或多于 5 | 拒绝 |
| applications 为空 | 拒绝 |
| 引用不存在概念 | 拒绝 |
| depends_on 成环 | 拒绝 |
| parent_id 成环 | 拒绝 |

任何 LLM 网络、JSON、schema、语义错误都会落到 `fallbackResult()`：只保留目标概念本身，`isFallback=true`。这保证了流程不卡死，但也意味着系统可能在用户没明确确认时退化为“无前置、无应用”的单概念计划。

### 3.4 前置诊断与 Profile 回写

```text
decompose 骨架
   │
   ▼
probe_concept_mastery
   ├─ 读 Profile 全树
   ├─ mastered          => known.pass，不再出题
   ├─ weak / learning   => known.gap，不再重测
   └─ unknown           => 待探测
         │
         ▼
generateProbeQuestions()
   ├─ 一次 LLM 出题，≤6 题
   └─ 失败则 fallback=true，让 Agent 聊天内提问
         │
         ▼
assessProbeSubmissions()
   ├─ 答对        => mastered
   ├─ 尝试但答错  => weak
   ├─ 部分/含糊   => learning
   └─ 自述没学过  => learning + note“自述未学”
         │
         ▼
ProfileService.recordProbeEvidence()
   ├─ 先 doReconcile()，拿到最新画像
   ├─ 找不到概念叶则新建 source="probe" 的虚拟叶
   ├─ 追加 EvidenceRef(source="probe")
   ├─ 重算 mastery / override / last_assessed_at
   └─ 原子写 profile.json
```

这里有一个好的边界设计：**判定失败时不写画像**；只有 LLM 给出有效 verdicts 才写入。同时，LLM 漏判的概念会返回 `missing`，提示 Agent 补问。

但前置保障不是强门槛。`start` 动作本身只检查状态机，不检查是否还有 weak/learning/pending 前置。也就是说，系统能提示，也能记录，但不能阻止用户强行开始。

### 3.5 计划创建、复用和推进

`createPlan()` 的规则：

1. 同一 `goal` 字符串完全一致，且旧 plan 处于 `probing/planning/active/paused`，则复用旧 id；
2. 复用时保留 `created_at/status`，并按 id 合并 prerequisites/applications 的状态；
3. concepts 先经过本地 DAG 清洗：自环、悬空依赖、成环边会被剔除并打日志；
4. 同 id concept 保留旧的 concept status 和 task status；
5. completed/abandoned 不能凭空创建，只能由状态机到达。

`advancePlan()` 的固定阶段序是：

```text
overview
  │ purpose 非空且未 done 时阻塞
  │ 任意推进动作会隐式把 overview 置 done
  ▼
prerequisites
  │ 仅在 probing/planning 阶段阻塞
  │ active 后缺口前置继续由 concepts 序列承载
  ▼
concepts（Kahn 拓扑序）
  │ 取第一个依赖全部 done/skipped 的未完成概念
  ▼
applications
  ▼
completed
```

实际数据也印证了多 plan 并存和任务缺失并存。`packages/backend/data/default/learning-plan.json` 中，“系统学习分数”是一个较完整的拆解 plan，但多数 concept 的 `tasks` 是空数组；“学习勾股定理”“物理光学”则是 fallback 式单概念 plan，带有默认 `intro/exercise/quiz` 三个任务。

### 3.6 前端与路由

后端提供三个核心接口：

```text
GET  /api/learning-plans/:userId
GET  /api/learning-plans/:userId/:planId
POST /api/learning-plans/:userId/:planId/advance
```

前端封装为 `apiListLearningPlans()`、`apiGetLearningPlan()`、`apiAdvanceLearningPlan()`。面板打开时拉取列表，展开某个 plan 时重新拉详情，操作成功后同时刷新列表和详情。这个“新鲜度优先”的设计是对的，因为 Agent 可能在聊天侧刚改过同一份计划。

## 4. 功能交叉影响

### 4.1 与 Profile 的关系

Profile 是计划的输入之一，也是探测结果的输出目的地：

```text
mastery.json / quiz-evaluation.json / wrongbook.json
              │
              ▼
      ProfileService.reconcile()
              │
              ├──▶ profile_summary 注入 Agent
              │
              ├──▶ decompose 已掌握概念，减少重复拆解
              │
              ├──▶ probe 分流：mastered 跳过，unknown 出题
              │
              └──◀ probe evidence 写回
```

当前匹配方式主要是 **trim 后精确相等**。这在概念名完全一致时很稳，但地图里出现“勾股定理（知识体系）”这类 label 时，就可能无法命中“勾股定理”。这是文档早已标注的概念归一化风险，目前仍未解决。

### 4.2 与测验 / 考试的关系

现有 quiz 管线已经很强：

```text
PageViewer submit_answers / evaluate_answers
  │
  ▼
前端组装聊天消息
  │
  ▼
evaluate_quiz_answers
  ├─ 更新节点 mastery.concepts
  ├─ 更新 quiz-evaluation.json
  ├─ 更新 wrongbook.json
  └─ await reconcileProfile()
```

但它没有反向更新 plan：

```text
evaluate_quiz_answers
      │
      ▼
profile.json 已更新
      │
      ✕ learning-plan.json 不知道这次测验属于哪个 concept/task
      │
      ▼
plan.tasks 仍是 pending
```

所以“考试通过 → 概念 done → 自动进入下一概念”这条文档中的理想闭环，目前要靠 Agent 额外理解上下文并主动调用 `advance_learning_plan`，或者用户手动点完成。这个联动不稳定，是当前最大的闭环缺口。

### 4.3 与地图 / 页面的关系

设计原则是：Plan 存稳定概念名，`node_id` 只是运行时提示，不能作为权威外键。这个方向是对的，因为地图节点可能改名、删除或导入导出。

但当前执行层缺少“解析层”：

- 创建介绍页后，没有工具回填 `task.node_id`；
- 面板任务没有打开页面动作；
- quiz 提交 payload 只有 `node_id/html_file`，没有 `plan_id/concept_id/task_type`，后端无法可靠反查计划任务。

结果是 Plan、Map、Quiz 三者共享概念名，但没有形成可执行的绑定关系。

### 4.4 与快照 / 版本历史的关系

这是一个明确的实现与设计不一致点。

`GitStateService` 的 `.gitignore` 只排除：

```text
traces/
_trash/
replay-log.jsonl
config.json
```

所以 `profile.json` 和 `learning-plan.json` 都会进 per-user git。这对未来学习时间线很有价值。

问题在回退。`restoreSnapshot()` 当前按目标 commit 文件清单恢复，并删除当前存在但目标不存在的文件；除了 config、git 元数据和回收站文件外，没有对 Profile/Plan 做豁免。也就是说：

```text
用户选择回退到旧地图版本
  │
  ▼
restoreSnapshot(commit)
  ├─ 地图 / nodes / html 回到旧版本
  ├─ profile.json 可能被拉回旧画像
  └─ learning-plan.json 可能被拉回旧计划进度
```

这与 `docs/profile/05-前端设计.md §7.2` 的决策冲突。该节要求默认 `includeProfile=false`，即默认只回退地图，不回退画像和学习计划；只有用户显式勾选时才连带回退。

### 4.5 与导入导出的关系

当前 ZIP 导入导出围绕地图数据，未见携带 `profile.json` 或 `learning-plan.json`。这意味着换设备或导入他人地图时，学习计划和画像不会跟着走。这个行为未必是 bug，但至少应该成为产品约定：导入的是“内容包”，不是“学习者身份”。

### 4.6 与批量模式的关系

`agent-flow.ts` 在 `batchMode=true` 时提前进入 orchestrator 路径，普通主 Agent 流程中的 `guidedLearning` 工具装配不会发生。如果用户同时打开“长程任务模式”和“引导式系统学习”，两个特性的组合语义并不清晰。建议至少做互斥说明，或在 orchestrator 中显式支持学习工具。

### 4.7 与双部署模式的关系

学习计划服务层不关心传输层，路由注册在共享 app 上，Electron fork 模式和 HTTP server 模式都能复用。前端通过 Transport 抽象访问接口。这个分层符合项目“双模式不可互伤”的红线。

## 5. 学习计划在整个 Profile 全流程中的位置

完整生命周期可以分为六层：

```text
①原始证据层
   mastery.json
   quiz-evaluation.json
   wrongbook.json
           │
           ▼
②画像层 profile.json
   student / inferred_student / subject / knowledge_tree / evidence / override
           │
           ▼
③上下文层
   profile_summary
   plans_summary
   selected_node
   map_summary
           │
           ▼
④规划层 learning-plan.json
   overview / prerequisites / concepts / applications / status / next
           │
           ▼
⑤内容执行层
   create_node / edit_html / PageViewer / quiz submit
           │
           ▼
⑥反馈层
   quiz evaluation
   probe assessment
   manual advance
   git snapshot
```

更精确地说：

- **Profile 回答：“用户已经会什么？”**
- **Plan 回答：“为了学会 X，现在该做什么？”**
- **Map 回答：“系统里有哪些内容和页面？”**
- **Quiz 回答：“刚才这次学习效果如何？”**

当前实现中，①→②、②→③、②→④、④→⑤的一部分已经打通；⑤→⑥→②已经打通；⑤→⑥→④还没有稳定打通。

## 6. 设计与实现的差距清单

| # | 设计预期 | 当前实现 | 影响 | 建议 |
|---|---|---|---|---|
| 1 | 概念下应有 intro/exercise/quiz 等页面级任务 | decompose 只产 concepts；仅无骨架 fallback 会补三任务 | 大部分真实 plan 没有二级任务 | service 层为每个 concept 确定性补默认 tasks，或让 planner 输出可选 tasks 后统一校验 |
| 2 | 考试完成后应推进计划 | quiz 只更新 Profile/Map，不更新 Plan | 进度漂移，依赖 Agent 自觉或用户手点 | 在 quiz 提交链路带 `plan_id/concept_id/task_type`，评估成功后确定性调用 `completeTask()` |
| 3 | 前置可跨 plan 引用 | schema 有 `ref`，但 computeNext/probe 不消费 ref | 跨 plan 依赖只是注释性数据 | 实现全局 resolver；先解析 ref 指向的 plan/concept 状态，再做 pass/gap 分流 |
| 4 | 全局防环降级 | 只清洗 plan 内部 depends_on | 跨 plan A→B→A 不会被发现 | 建 global graph，逐条剔除成环边，保留诊断能力 |
| 5 | 默认不回退 Profile/Plan | restoreSnapshot 未提供 includeProfile 豁免 | 地图回退可能破坏学习进度 | 实现 `includeProfile?: boolean` 默认 false，并在 API/UI 增加显式开关 |
| 6 | fallback 应安全降级 | decompose 失败返回单概念 suitable | 可能绕过前置诊断 | fallback 时要求 Agent 明确告知并请用户确认，或禁止自动 create/start |
| 7 | focused_plan / 多 plan 聚焦 | 目前只按最近 updated_at 展开第一个 | 多计划场景可能聚焦错主题 | 增加“最近活跃/用户指定”的聚焦策略，但不要把 plan 绑死 session |
| 8 | 概念名归一化 | trim + exact match | 近似名无法复用画像 | 引入 canonical name / alias 表；先用规则，再考虑 LLM 归一缓存 |

## 7. 如果要继续加强，推荐路线

### P0：先堵住会丢进度的地方

1. **实现快照豁免**
   - `restoreSnapshot()` 增加 `includeProfile=false`；
   - 默认把 `profile.json`、`learning-plan.json` 从恢复和删除清单中排除；
   - history route、前端 API、HistoryPanel 增加显式复选框；
   - 测试断言：地图回退后两份文件字节不变。

2. **建立 Quiz → Plan 的最小联动**
   - 不必一开始做复杂归因；
   - 先允许页面提交上下文携带 `plan_id/concept_id/task_type`；
   - `evaluate_quiz_answers` 成功后，只在达标时把对应 task 置 done；
   - 失败或证据不足时保持 pending。

### P1：把执行体验补齐

1. **给每个 concept 补默认任务**
   - 对 LLM skeleton 统一补 `intro/exercise/quiz`；
   - 允许某些概念省略 exercise，但不允许“有概念却完全无任务”成为常态。

2. **任务绑定页面**
   - schema 增加可选 `node_id/html_file`；
   - Agent 创建页面后回填；
   - 面板任务变成“打开 / 生成 / 完成”三种动作。

3. **SSE 刷新面板**
   - Agent 推进 plan 或生成页面后，通知前端刷新对应 plan；
   - 避免“聊天说已完成，面板还显示 pending”。

### P2：提升智能质量

1. **跨 plan resolver**
   - 探测前先看被引用 plan 的 concept 是否 done；
   - done 直接 pass/skipped；
   - 未完成则按 gap 处理。

2. **概念别名层**
   - 建立 canonical concept；
   - Profile、Map label、Plan concept 都指向 canonical id；
   - 保留显示名，避免中文改名破坏画像。

3. **fallback 治理**
   - 记录 fallback 率；
   - fallback plan 单独标记来源；
   - UI 显示“AI 拆解失败，当前只有最简计划”，避免用户误解为完整规划。

4. **综合应用归因**
   - application 的 `involves` 已经有概念列表；
   - 综合题得分可按 involves 加权回写多个 concept；
   - 同时保留整卷成绩，避免加权误判。

## 8. 关键文件与行为索引

| 位置 | 作用 |
|---|---|
| `packages/shared/src/schemas/learning-plan.ts:12` | Task/Concept/Prerequisite/Application/Plan schema |
| `packages/shared/src/schemas/profile.ts:19` | EvidenceRef 支持 `probe` source |
| `packages/backend/src/services/learning-plan-service.ts:162` | createPlan / 同 goal 复用 |
| `packages/backend/src/services/learning-plan-service.ts:252` | advancePlan / 状态机 |
| `packages/backend/src/services/learning-plan-service.ts:340` | 本地 DAG 清洗 |
| `packages/backend/src/services/learning-plan-service.ts:458` | computeNext 固定阶段序 |
| `packages/backend/src/agents/learning-planner.ts:369` | decompose 主函数 |
| `packages/backend/src/agents/learning-probe.ts:88` | 生成诊断问卷 |
| `packages/backend/src/agents/learning-probe.ts:138` | 批量判定答案 |
| `packages/backend/src/agents/tools/learning-tools.ts:152` | 七个学习工具装配起点 |
| `packages/backend/src/services/profile-service.ts:156` | Profile reconcile 单飞 |
| `packages/backend/src/services/profile-service.ts:525` | recordProbeEvidence |
| `packages/backend/src/routes/learning-plan-routes.ts:35` | 学习计划 HTTP 接口 |
| `packages/backend/src/services/git-state-service.ts:322` | restoreSnapshot 当前无 Profile/Plan 豁免 |
| `packages/backend/src/agents/tools/quiz-tools.ts:28` | evaluate_quiz_answers |
| `packages/frontend/src/components/LearningPlanPanel/LearningPlanPanel.tsx:27` | 前端 DAG 展示排序 |
| `packages/frontend/src/components/Layout/SharedOverlays.tsx:219` | 双端共享面板挂载 |
| `packages/backend/data/default/learning-plan.json` | 真实落盘示例，可看到多 plan 与空 tasks 并存 |

## 9. 总体判断

当前实现已经跨过了“能不能用”的阶段：数据不会随便丢、LLM 输出不合法时有兜底、状态变更集中确定、UI 与 Agent 共享同一事实源。

下一阶段的关键不再是再加一个拆解 prompt，而是补上“计划如何驱动内容，内容结果如何反推计划”的确定性闭环。优先级应该是：

```text
快照保护 > Quiz/Plan 联动 > 任务绑定页面 > 跨 plan resolver > 概念归一化 > 更复杂的个性化生成
```

只要先把前三项做实，学习计划就会从一个可视化 ToDoList，变成真正的学习过程控制器。
