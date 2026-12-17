# Study-Plan + Profile 实验计划（分支 tudy-plan-profile）

> 分支：`tudy-plan-profile`（建于 2026-08-30，基线 `dev`）
> 目标：验证“按真实学科知识生成 Profile/Plan”是否可行，替代当前“画像 = 地图镜像”的实现。纯实验性质，不追求全学科覆盖，跑通一条小闭环即可。

## 0. 背景与问题

当前实现（`profile-service.ts:236 buildSubject` / `learning-planner.ts:369 decompose`）：

- Profile 的 `knowledge_tree` 直接由 `map.json children[].label` + `mastery.json concepts` 镜像而来。地图里有什么，画像就有什么。
- 导致：`test-verify-123`、游戏节点、整张试卷节点都会成为“知识点”；不同节点考同一概念时无法聚合；无法回答“某知识点考了几次/掌握如何”。
- LearningPlan 的拆解已是 LLM 生成骨架，但 Profile 仍是镜像，两者在概念名上弱对齐（`conceptEquals`），没有“学科真值”做锚。

用户提出两种思路，本实验以后者为主：用户说“我要学 X”→ 生成该知识所需的知识点清单，学段（小学/初中/高中）决定深度，初期可粗后期细化。

## 1. 实验目标（小闭环）

输入：用户一句话“我要学一元一次方程”（或分数、勾股定理等），+ `student.level`（primary/middle/high）。

输出：

1. 一份**固定**学习计划（`learning-plan.json` 的一个 plan），含 3-8 个子知识点 + **不限数量的前置概念**（按真实学科依赖展开，不做 2-5 硬性限制）+ 1+ 个综合应用，DAG 合法，可被 `LearningPlanService.computeNext` 推进。若用户目标过大（如“学完初中数学”），**不直接生成大计划**，改为返回 `goal_scope=too_broad` 的 `narrowing_suggestions`，建议缩小到紧耦合教学单元后再生成。
2. 一份**按学科真值生成的 Profile 片段**（`profile.json` 中对应学科的 `knowledge_tree`），不再逐字抄地图，而是抄“该学科应掌握的知识点清单”，地图节点仅作证据源。能回答：该知识点掌握度 + 考过几次。

验证点：上述两份产物的正确性与稳定性，以及与现有 reconcile / evidence 链路的兼容性。

## 2. 非目标

- 不做全学科内置题库，不追求“软件内置所有知识点”。
- 不改 `CURRENT_DATA_VERSION`，新文件/兼容字段策略。
- 不一次性解决导入导出、分发、阻塞强锁等产品化问题。
- 不在实验阶段引入多轮细化交互的复杂状态机，先跑通“一次生成固定计划”这一档。

## 3. 假设与判定

| 假设 | 若成立 | 若不成立 |
|---|---|---|
| H1 LLM 能对“中小学单教学单元”稳定拆出前置依赖树（近 80% 拓扑合法） | 走一次调用生成计划即可 | 需加 curated Registry 校验或改多轮对话 |
| H2 学科真值可用“最小 Registry + 生成时对齐”近似 | 实验只需内置 1 个**跨学科**小图（15-25 概念，含数学→物理/化学的跨科边） | 回退到纯生成，需接受抖动 |
| H3 考试可拆到概念级证据 | Profile 可回答“考过几次” | 仍只能按节点回答 |

## 4. 方案：固定计划 + 学科真值 Profile

### 4.1 总体流

```
用户： "我想学一元一次方程" + level=middle
        │
        ▼
  decomposeLearningGoal (learning-planner.ts)
   - 已有 prompt：overview/prerequisites/concepts/applications
   - 新增约束：按 level 裁剪深度（primary 只到“等式含义”，high 可带“坐标系关联”）；prerequisites 不限数量
   - 输出：骨架（concepts 3-8，prereqs 不限数量）—— 本实验要求“固定”，即一次生成后不再随 reconcile 漂移；若 goal 过大则走 too_broad 分支返回 narrowing_suggestions 而非骨架
        │
        ▼
  LearningPlanService.createPlan → learning-plan.json plans[] 新增一条
  status=probing → 前置检查（chat 问答，复用 probe 工具）
        │
        ▼
  Profile 侧：不再用 map 镜像建 knowledge_tree
   - **跨学科 Registry**（小图，见 4.2）提供真实认知依赖的有向无环图（DAG），边可跨学科（如 物理.速度 → 数学.一元一次方程）
   - 生成的 plan concepts 与 Registry 对齐（命中即复用 Registry 节点，未命中保留为 probe 来源）；`depends_on` 保留跨科引用 `ref: {plan_id, concept}`
   - 证据仍从三源采集（mastery/quiz/wrongbook），但只挂到“标准概念叶子”上
   - 地图节点仅作 source_label，不再创造新叶子
   - **前置门槛分级**：每条依赖边分 `mastered 才放行` vs `learning 即可放行`（实验期简化为：`weak` 阻塞、`learning` 放行，门槛后续由问卷结果定）
```

### 4.2 最小 Registry（实验范围）

**必须是跨学科 DAG**，不能是单学科章节表。实验期只内置一个 15-25 概念的小图，覆盖“数学→理化”的典型跨科依赖：

- 示例概念（含跨科边）：
  - 数学：`分数运算 → 去括号 → 等式性质 → 一元一次方程 → 正比例函数`
  - 物理：`速度 = 路程/时间` 依赖 `数学.一元一次方程`（learning 即可）、`分数运算`（需 mastered）
  - 化学：`化学方程式配平` 依赖 `数学.最小公倍数/等式性质`
- 前置不是同科章节顺序，**而是真实认知依赖**（如学物理速度必须会数学方程，学化学配平必须会数学通分）。问卷探测时要按此图逐条探测。
- **门槛分级**：每条边标注 `required_mastery: "mastered" | "learning"`（实验期先硬编码：基础运算类为 mastered，变形/建模类为 learning），用于判定“掌握够哪一些就能学下一知识”—— `weak` 阻塞，`learning` 放行，`mastered` 最好。
- 形态：JSON 文件 `packages/backend/data/curriculum/cross-middle.json`（或 `math-middle.json` 先扩为跨科），结构为 `ConceptEntry` 子集 `{ concept, subject, prerequisites: [{concept, required_mastery}], level }`，人工可改。
- 作用：decompose 后做对齐校验，不作为生成器的唯一来源。若 LLM 漏掉强前置（如“等式性质”）或漏掉跨科边（如物理→数学），实验日志告警但不阻断。

### 4.3 与现有设计的衔接

- `profile-service.ts:buildSubject` 需加分支：实验开关开启时，`treeNames` 来自跨科 Registry 而非 `map.children`；`resolveLeaf` 未命中 Registry 的概念才创建 `source=probe` 叶子；`profile.json` 的 `subjects` 仍按 `subject` 分组展示，但依赖边可跨 subject。
- `learning-planner.ts:buildPrompt` 加 `studentLevel` 已有参数，实验中收紧到“按学段限深 + 允许跨科前置”指令（prompt 明确“前置可来自数学/语文等其他学科”）。
- 考试节点过滤：`node_type === "page:quiz"/"page:wrongbook"` 的节点不作为 knowledge_tree 茎，证据仍采集但不自成知识点（解决“一次考试不是知识点”）。
- `learning-planner.ts:normalizeAndValidate` 去掉“前置 2-5”硬校验，改为“前置不限数量 + depends_on 可跨科”；`LearningPlanService.sanitizeConcepts` 保留跨科 `depends_on` 的环检测。

## 5. 交互与状态（小实验固定为一次生成）

```
t0 用户发“我想学一元一次方程”
t1 Agent 调 decomposeLearningGoal → 得骨架
t2 调 create_learning_plan（status=probing）→ 落盘，返回复用判定
t3 前置检查：对 prerequisites 逐一 chat 问答（probe_concept_mastery + assess_probe_answer）
t4 根据探测结果标 prereqs done/weak，probing → active，computeNext 指向首个 concepts
t5 用户按 plan 学，quiz 证据回写到 Profile 标准叶子上，reconcile 可观测“考过几次”
```

多次细化（粗→细）不在本实验做，仅记录“若需细化应触发二次 decompose 并 merge”的口子。

## 6. 评测

### 6.1 功能评测（mock 可做）

- 脏节点不入树：建含 `test-verify-123`/游戏/quiz 页的地图，reconcile 后 Profile 不含这些叶子。
- 试卷拆概念：同一概念被多试卷考察，evidence 窗口正确聚合，`stats.quizzes` 与概念级计数一致。
- 概念名对齐：LLM 生成的 concept 命中 Registry 时不重复建叶；跨科概念（如物理依赖数学）对齐到数学 subject 的叶子。
- 跨科依赖：物理/化学的前置含数学概念时，`depends_on` 保留跨科引用且 DAG 无环。
- 计划固定性：同 goal 重复 create 复用同一 plan，不清进度（`LearningPlanService:162 reuse`）。

### 6.2 真实 LLM 评测（test-real）

沿用 `08-实验原型.md` 的 3 用例框架，新增 1 个方程用例：

| 用例 | goal | 预期前置包含 | 断言 |
|---|---|---|---|
| 勾股定理 | 学习勾股定理 | 直角三角形/角度 | 复用已有 |
| 分数加法 | 学习分数加法 | 通分/约分 | 复用已有 |
| 光合作用 | 学习光合作用 | 植物结构/能量 | 复用已有 |
| 一元一次方程 | 学习一元一次方程 | 分数/去括号/等式性质 | 新增，验证 H1 |
| 速度（跨科） | 学习物理速度 | 一元一次方程/分数运算（跨到数学） | 新增，验证跨科前置 |

断言同 `learning-planner.test.ts`：concepts 3-8、前置不限数量（仅校验引用完整性与 DAG 无环）、引用悬空为 0、目标在末、isFallback=false；too_broad 用例断言 `narrowing_suggestions` 非空。新增“学段限深”对照：同一 goal 在 primary vs high 下前置不同。

### 6.3 人审

- 计划可读性：前置是否真为前置，综合应用是否交叉。
- Profile 可解释性：对 weak 叶子能否追到 `evidence[]` 来源。

## 7. 实施步骤

1. 本计划评审通过（即本文）。
2. 建最小跨科 Registry：`curriculum/cross-middle.json` 15-25 概念（含数学→物理/化学跨科边，带 required_mastery 门槛）。
3. 改造 `learning-planner.ts` prompt：按 level 限深 + 允许跨科前置（小改，去 2-5 限制）。
4. 改造 `profile-service.ts`：实验开关 `USE_CURRICULUM_PROFILE=1` 时走跨科 Registry 对齐分支 + 试卷节点过滤 + 门槛分级判定。
5. 补测试：`profile-service.test.ts` 脏节点过滤/跨科对齐 + `learning-planner.test.ts` 方程/速度用例。
6. `test-real` 录制：`npm run test:real:record` 跑 5 用例（含跨科“速度”），提交 `recorded-responses.json`。
7. 跑 `node scripts/test.mjs smoke` 全绿，写实验结论回 `08-实验原型.md §5`。

## 8. 风险与回退

- LLM 拆解不稳：已有一级 fallback（目标本身），实验重点是统计失效率并决定是否加 Registry 强校验。
- Registry 维护成本：实验期只维护 1 个学科，不扩面。
- 与现有 map 镜像不兼容：用环境开关隔离，主链路不受影响，实验分支可随时丢弃。

## 9. 产出

- 本实验计划（本文）。
- 一个可跑的 `tudy-plan-profile` 分支，`USE_CURRICULUM_PROFILE` 开关下 Profile 不再镜像地图。
- 4 个 `test-real` 录制 + 实验结论（成功/失败及下一步是否进 Registry 全量化）。
