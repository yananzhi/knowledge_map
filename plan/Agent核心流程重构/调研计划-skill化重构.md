# Skill化重构调研计划：长程任务 × 引导式学习由开关驱动改为LLM按需调用

> 日期：2026-09-08 ｜ 状态：阶段一·调研计划（未开始执行）｜ 目标：评估“开关→Skill按需加载”重构的可行性、备选方案、关键验证点与改动清单
>
> **定位声明：本文仅为阶段一（调研阶段）。目标必须完成，不因改动大或影响面广而变更方案。
> 本计划只列出阶段一需要调研的内容，大量细节尚未细化；调研完成后必须输出细化后的实施方案（阶段二），
> 包括但不限于：Skill清单与触发条件、工具拆分粒度、提示词结构、后台任务通道设计、数据迁移与开关废弃策略。**

## 0. 目的（唯一判据，不可妥协）

现状：`batch_mode` 与 `guided_learning` 是两个前端设置页全局手动开关（`shared/schemas/config.ts` → `chat-send-routes.ts: resolveBatchMode/resolveGuidedLearning` → `agent-flow.ts` 入口 `if(batchMode)` / `createAgentTools(...,guidedLearning)` 整组装配），僵硬、互斥、不可组合。

目的：**LLM自主决定何时进入长程编排、何时进入引导式学习，Skill之间可嵌套配合**（如“学勾股定理，全量预构建5页”一次说完，LLM先走引导式做plan/probe，再调长程批量建页）。不执着于作者原方案字面形式，达到目的即可。

---

## 1. 结论先行（经验猜测，待调研验证）

1. **方向可行，且是业界标准解**（Claude Code的 `Task/TodoWrite/Skill` 三件套就是这个形状）。本仓库离目标比看起来近：子Agent运行机制、Planner分解机制、引导式状态机都已存在，缺的是**统一调度入口 + Skill按需暴露机制**。
2. **原方案需修正两处**：
   - a) 长程不能简单做成“同步Tool”。`agent-flow.ts:285-399` 注释已写明原因：AI SDK `fullStream`在tool `execute`期间阻塞、无yield，长程跑几分钟会让前端SSE断流。现在是靠`batchMode`提前`return`+`eventQueue+Promise.race`桥接的。Skill化必须走**后台异步执行（start→poll/subscribe）**，而不是同步tool调用。
   - b) 引导式不能压成“纯prompt Skill + 极薄代码”。`learning-plan-service.ts`的状态机（`TRANSITIONS`、`computeNext`拓扑、`sanitize/cleanExtensionRefs`）、`probe`判分回写画像、`advance`推进语义是 correctness 关键，去掉会退化成LLM自由发挥、面板与地图链接断裂。应保留为 **Skill后端（确定性服务）+ Skill前端（何时调的决策prompt）**。
3. **最大风险不在业务逻辑，在三处基础设施**：SSE/进度通道统一、系统提示词膨胀（34工具全量注入）、录制回放hash全失效（`guided-learning-hash.test.ts` + 全部`recorded-responses.json`）。

## 2. 现状差距（离目标多远）

### 2.1 长程任务：机制已拆好，触发没拆

| 维度 | 现状（源码锚点） | 离Skill化差什么 |
|---|---|---|
| 子Agent运行机制 | 已有通用框架：`sub-agent/registry.ts:runSubAgent`、`runner.ts:runSubAgentLoop`（隔离streamText）、`dispatch-child-tool.ts`（深度守卫+spec-hash缓存+直调防死锁）、并发池`orchestrator.ts:dispatchPendingTasks` + `Semaphore(concurrency=2)` | 基本可用，需从orchestrator内部调用提升为**主Agent可调的后台任务原语** |
| 任务分解 | 已是LLM分解：`planner-turn.ts:buildPlannerSystemPrompt/runPlannerTurn` + 6编排工具（`write_subtask_spec/dispatch_pending/...`），代码只写护栏（parentId校验、dependsOn拓扑、`STALL_LIMIT=50`） | 与用户设想一致，**不需要新增todo机制**；但最小单位是`TaskNode`而非TodoList，是否引入`TodoWrite`风格的轻量分解 solely for prompt还有待验证（见§4 Spike-3） |
| 触发 | 手动开关：`SettingsPanel`→`config.content_gen.batch_mode`→`chat-send-routes.ts:460 resolveBatchMode`→`agent-flow.ts:290 if(batchMode) return`，跳过主`streamText`循环，`guidedLearning`工具不装配 | **核心缺口**：LLM无权决定；且与引导式**语义互斥**，组合路径未定义 |
| 进度/恢复 | SSE推送5事件（`progress-types.ts`）+ `batch-control-routes` pause/resume/step/rerun + `resume.ts`重启续跑 | Skill化后需改为**任务句柄+查询工具**（`get_task_status/read_subtask_result`），现有SSE可保留为通知层 |

### 2.2 引导式学习：流程代码比想象多，不可全删

| 维度 | 现状 | 离Skill化差什么 |
|---|---|---|
| 触发 | 同长程：`guided_learning`开关→`tools/index.ts:100 ...(guidedLearning?makeLearningTools:{})`整组8工具显隐 + `context.ts:439 withGuidedLearningCriteria(BASE)`整块prompt显隐 | 需改为**常驻轻量入口（skill描述+1个路由工具）+ 按需展开8工具/准则块** |
| 代码流程量 | **不少**：状态机`TRANSITIONS`、固定阶段序`computeNext`（overview→prereqs→concepts拓扑→applications→extensions）、`sanitize/cleanExtensionRefs/mergeStatus`、probe出题/判分/画像回写（`learning-probe.ts`）、prebuild后台批量（`prebuild-runner.ts`） | 用户假设“代码流程比较少”**不成立**。这些是护栏，Skill化应保留，只把“何时用”还给LLM |
| LLM自主度 | 开关开后，调哪些工具、调几次、何时开学已由`GUIDED_LEARNING_CRITERIA_PROMPT`原则驱动（已有plan复用/跳过probe/缺口分流规则） | 好消息：Skill内部决策prompt已有雏形，可直接提炼为`SKILL.md` |
| Skill运行时 | 无。无`Skill/`目录、无manifest、无动态import、无按阶段裁剪；最接近的是`get_profile(depth)` L1常驻+L2/L3按需拉取的**数据投影约定** | 需新建Skill加载器（见§5） |

### 2.3 融合设计（已有结论，直接复用）

`docs/核心交互设计/长程任务与引导式学习融合分析.md §4（2026-09-08已确认）`已定：聊天框确认默认全量、一页一TaskNode、诊断卷懒出、冻结骨架+Batch拆解、面板占位、复用并发无熔断、改页真删除、失败清单追加聊天消息。Skill化重构**不得推翻这8条**，只是把“聊天框确认→起Batch”的确定性代码改为“LLM按Skill描述自主发起”。

## 3. 备选方案（若原方案验证不通过）

- **方案A（推荐，原方案修正版）：统一主循环 + 后台任务Skill + 渐进披露**。删两个开关，主Agent常驻；长程=后台`start_batch`工具+状态查询工具；引导式=skill描述+8工具懒加载；Skill间经TaskBatch/learning-plan.json解耦（已是现状）。
- **方案B（低风险过渡）：保留开关做默认，LLM可覆盖（override）**。开关语义改为“用户偏好提示”注入prompt，LLM可按上下文忽略/启用，并记录override供回放断言。改动最小，适合先验证“LLM决策准确率”再全切。
- **方案C（分类器网关）：开关删除，入口加轻量意图分类LLM调用**（cheap model判断chat/plan/batch三类再路由）。确定性强、可测，但多一次LLM延迟，且分类错了比Skill选错更难自纠（Skill选错可在主循环内纠正）。
- **不推荐**：合并`TaskBatch`与`LearningPlan`数据模型。两者生命周期语义正交（一次跑完的流水线 vs 长期陪伴），硬合并会引发迁移与`detach/回填`语义混乱；保持双存储+软关联（concept名/parentId透传）即可。

## 4. 关键技术验证点（Spikes，先做再排期）

按“失败代价×不确定性”排序，每个Spike要求：最小可跑原型 + 真实LLM e2e + 回放影响评估：

1. **Spike-1 后台长程执行通道（最高优，决定方案A生死）**：把`runOrchestrator`包成“启动即返句柄”的后台任务，主循环通过`query_batch_status`轮询。验证：a) `fullStream`阻塞问题是否彻底绕开；b) 前端现有`batch_* SSE`与轮询如何共存（推送vs拉取，见融合分析§0）；c) abort/取消、重启续跑（`resume.ts`）、`BatchControl` pause/step在后台模式下是否可用。原型位置建议：`agents/orchestrator/`新增`background-batch.ts`，复用`TaskBatchService`落盘。
2. **Spike-2 Skill渐进披露与提示词预算**：当前34工具全量注入；Skill化后主循环只见skill描述（~10行/skill），调用后才展开工具schema。验证：a) 构造`SKILL.md`式描述后，LLM在10-20条融合场景query（如“系统学X并建页”“只问一题别建计划”）下的选路准确率；b) token对比（全量vs披露）；c) `prepareStep`动态增删tools是否被AI SDK支持、中途加工具是否污染`messages`历史。参考Claude Code的`Skill(tool)` + `Task(subagent_type)`两层。
3. **Spike-3 TodoWrite是否有必要**：现状`TaskNode+write_subtask_spec`已覆盖分解，长程设计文档§0.3明确“LLM不当长程循环主体”。验证todo-list prompt（纯文本checklist，无执行语义）是否提升planner质量，还是只增加一次LLM调用。若无显著增益，**不引入Todo工具**，避免概念膨胀（`grep todo`现仅注释，无实现）。
4. **Spike-4 引导式Skill切片边界**：把`GUIDED_LEARNING_CRITERIA_PROMPT` + 8工具描述原样抽成`guided-learning/SKILL.md`，`learning-plan-service/probe/planner`原封不动做后端。验证：a) 去掉`guidedLearning`开关后，LLM是否过度触发（如闲聊也开plan）；b) `plans_summary`前5常驻 vs 完全懒加载对选路的影响；c) `update_learning_plan`与`advance`的`prebuild`分支类型不对齐（shared无prebuild分支）是否要在Skill化时顺手修。
5. **Spike-5 双Skill嵌套（融合场景真机）**：用真实LLM跑“学勾股定理→probe→全量预构建”全链，断言：plan冻结快照→Batch一页一TaskNode（`node_type`经`constraints`透传，见融合§4.8缺口）→每页回填`node_id`→面板占位→失败清单追加聊天。验证现有`prebuild-runner.ts`与`orchestrator`是否重复造轮子，能否收敛到同一个后台Batch。
6. **Spike-6 可观测与测试基建影响**：`guided-learning-hash.test.ts`字节一致断言 + `test-cases/*/recorded-responses.json` prompt-hash机制，Skill化必然大面积失效。验证重录成本（`test:real:record`全量时长）、`only-cached` CI策略、trace/raw-logs对后台任务的关联（`traceId↔batchId`）。

每个Spike产出：结论（做/不做）+ 数据（选路准确率、token、延迟）+ 废弃原型说明。不做Spike直接排期=高风险。

### 验证状态（2026-09-08 已做完，原型已删，证据见同目录三份实验报告）

- **Spike-1 → 通过带必修**（`P1-实验报告-AsyncJob.md`）：fire-and-forget/运行中读盘/重启重读/abort 内存终态全成立；挖出 finalize-vs-abort 落盘竞态（5 次 3 复现，根因已定位）与 `batchId` 事前拿不到，转 Phase 3 五条必修。方案 A 生死项通过。
- **Spike-2 → 部分通过**：两级循环成立（`P0-实验报告-两级循环.md`，工具 1,1→2,2，历史 5 条携带），`prepareStep` 不换 tools 的保守路线确认；真 LLM 选路 4/4（`P2-实验报告-选路决策组合.md`），token 对比与 20 条正式选路集留到 Phase 2。
- **Spike-3 → 关闭**：不引入 TodoWrite（`基建影响与Todo结论.md`），约定写进 SKILL.md。
- **Spike-4 → 当前阴性**：4 条 query 无过度触发；`plans_summary` 策略与 prebuild 分支对齐留 Phase 2/4。
- **Spike-5 → mock 通过，真机后移**：快照→spec→编排器 `completed` 2/2（`P2-实验报告-选路决策组合.md`）；真实 LLM 全链为 Phase 4 出口。
- **Spike-6 → 定案**：58 个录制 + hash 基线，Phase 5 唯一一次集中重录（`基建影响与Todo结论.md`）。

## 5. 代码改动清单（调研时逐项核实行号与测试）

**路由/入口层**：
- `backend/src/routes/chat-send-routes.ts`（`resolveBatchMode/resolveGuidedLearning/AgentFlowInput`组装）、`routes/chat.ts`（会话锁与取消）、`routes/batch-control-routes.ts`、`routes/learning-plan-routes.ts`、`app.ts`注册表。
- `backend/src/agents/agent-flow.ts`（`batchMode`早返分支、`buildSystemPrompt/createAgentTools`装配点、`prepareStep`动态system替换、`onStepFinish`统计）。

**工具/Skill层（新建/大改）**：
- 新建`agents/skills/`：`types.ts`（SkillManifest：name/description/inputSchema/lazyTools）、`loader.ts`（读`SKILL.md`+懒展开）、`guided-learning/SKILL.md`、`long-task/SKILL.md`（含todo使用约定）。
- `agents/tools/index.ts`：`guidedLearning?整组开关`改为渐进披露；新增`start_batch/query_batch/cancel_batch`轻量工具（仅句柄+摘要，不暴露6编排工具给主Agent；编排6工具仍只在planner turn内可见）。
- `agents/context-prompts.ts` + `context.ts`：`BASE`瘦身（现状~360行，远超`docs/10`记载145行），准则块从整块`on/off`改为Skill描述常驻+全文懒加载；`plans_summary`注入策略重定。

**执行引擎层（复用为主）**：
- `agents/orchestrator/*`（`orchestrator.ts/dispatchPendingTasks/planner-turn.ts/orchestration-tools.ts/batch-control.ts/resume.ts`）：加后台模式，不动调度语义；补`SubTaskSpec.inputs.node_type`（融合§4.8缺口）。
- `agents/sub-agent/*`（`runner/registry/dispatch-child-tool`）：评估主Agent直调`runSubAgent`（同步短任务） vs 经Batch（长任务）的分界。
- `services/task-batch-service.ts`、`services/learning-plan-service.ts`、`services/learning-prebuild-service.ts`、`agents/prebuild-runner.ts`：收敛prebuild与orchestrator两条批量建页路径。

**契约/前端**：
- `shared/schemas/{task-batch,learning-plan,config}.ts`：`batch_mode/guided_learning`开关字段废弃策略（直接删 vs 标记deprecated做迁移，参考数据格式兼容升级方案）；`AdvanceAction`前后端不对齐修复。
- `frontend`：`SettingsPanel`两开关UI去留、`ChatPanel/batch-progress-reducer`推送改轮询、`LearningPlanPanel`占位「生成中」态（融合§4.4，尚未实现）。
- 测试：`agent-flow-guided-learning.test.ts`、`guided-learning-hash.test.ts`、`chat-send-guided-learning.test.ts`、`test-cases/guided-learning-*/`、`test-real/41-*`、`scripts/long-task-e2e/`全量回归策略。

## 6. 分阶段路线（调研→验证→实施，禁一次性重写）

- **P0 调研（本计划）**：逐文件核实§5清单行号；输出《现状-目标差距矩阵》+《Spike验收标准》；确认融合§4八条不变。
- **P1 Spikes（§4，限时2-4天）**：先Spike-1+Spike-2。Spike的结论只决定**实现路线的选择**（方案A/B/C均为达成同一目标的不同走法），不降低目标、不搁置目标。
- **P2 薄切实施**：a) Skill loader + guided SKILL.md（不删开关，双轨）；b) 后台Batch工具（不删`batchMode`分支，双轨）；c) 一条融合e2e（mock+real各一）打通。
- **P3 收敛**：开关废弃迁移、BASE瘦身、prebuild/orchestrator收敛、重录回放、全量smoke+real。
- **禁区**：P2前不动`TRANSITIONS/computeNext`语义、不动`TaskBatch`版本号、不合并双存储。
- **阶段二（调研完成后细化）**：本计划仅为阶段一，细节尚未展开。调研完成（P0+P1）后必须输出细化实施方案，至少包括：最终Skill清单与触发条件、工具拆分粒度与懒加载时序、系统提示词新结构、后台任务通道详细设计、双存储协同与开关废弃迁移步骤、分批交付顺序与回归策略。细化方案经确认后再进入P2。

## 7. 本调研计划的验收标准（阶段一出口）

- [ ] §2每格都有源码行号证据（非猜测）
- [ ] §4每个Spike有可执行的最小验证步骤与通过阈值（如选路准确率≥X%）
- [ ] §5每项改动标注：复用/新建/删除 + 影响的测试文件
- [ ] 明确回答：原方案可行否、修正点、备选触发条件
