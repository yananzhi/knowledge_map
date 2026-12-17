# 引导式学习 Skill 化·详细设计（C系列，待 review）

> 日期：2026-09-10 ｜ 状态：设计稿，未实施 ｜ 基线：`batch-skill-done-guided-hardcoded`（dev，3013e1c）
> 上游：`plan/Agent核心流程重构/总体方案-v1.md`（Phase2后半 + Phase4）、`长程Skill纵切计划.md`（B0-B4 方法学）、`plan/tmp/2026-09-09-validation-loop-log.md`（R3 收官）
> 原则：每一切片独立可验证、可回滚；`guided_learning` 开关全程双轨，最后才退役；已有 V1-V5 + 取消选路 harness 每片必跑

## 0. 现状一句话

引导式仍是硬编码：`guidedLearning` 开关 → 整块准则 + 8 工具全量装配（`agent-flow.ts:488,537`、`tools/index.ts:125`、`context.ts:442,616`）；
Batch 已是 Skill。`advance(prebuild)` 能起批量（`learning-prebuild-service.ts:303` 预置任务树 + `prebuild-runner.ts:63` 同一 `runOrchestrator`），
但触发是代码写死的动作类型，不是 LLM 自主选 Skill；无冻结快照、无跨 turn 确认持久化、无失败清单自动追加——属于“旧引擎调新 Job”，不是 Skill 化。

## 1. 先回答：还需要技术探针吗？

需要，但比 B 系列小。P0（两级循环）/ P1（Job 剥离）/ P2（决策持久化 mock）已验证，C 系列真正的未知只有 4 个，全部限时、全部先探后排：

| 探针 | 问题 | 方法（最小可跑） | 通过阈值 |
|---|---|---|---|
| C-S1 双 Skill 共存循环 | 现在委托链只支持 batch 单 Skill（`skillBatchActive:"batch"` 字面量，`agent-flow.ts:158,1432` 写保护/工具加载全硬编码 BATCH）。LLM 能否同 turn 先 activate learning、再 activate batch（run1→run2→run3）？`yield*` 递归几层收敛？ | mock 双激活：run1 调 `activate_skill(learning)` → run2 载学习工具后调 `activate_skill(batch)` → run3 载 batch 工具调 `start_batch`；断言三 run 工具集不同、历史续跑、写保护每 run 正确 | 三 run 工具集各不同且历史递增；写保护：run1 全拦、run2 放学习工具、run3 放 batch 四句柄 |
| C-S2 plans_summary 策略 + 选路集 | `buildAgentContext` 无条件读 plans（`context.ts:209`，开关关也读 IO），渲染 only-if-开（`616`）。Skill 化后：前 5 常驻 vs 完全懒加载，对“继续学 X”续学意图和过度触发的影响 + token 差 | 真 LLM 20 条（沿 B3a 方法）：系统学习×5、续学×4（“继续学勾股定理”）、单题/闲聊不激活×8、取消意图×3；两种注入策略各跑一遍 | 准确率 ≥85% 且两种策略差 <10% 则选 token 小的；过度触发（闲聊开 plan）= 0 容忍 FAIL |
| C-S3 prebuild 收敛形状 | prebuild 预置任务树 + sidecar（`tasks/{id}.prebuild.json`）vs 通用 `startBatchJob` 现场规划：能否收敛到同一 Job 句柄（query/cancel 统一命名空间），还是保持双入口？ | 代码级原型：让 `advance(prebuild)` 改调 `startBatchJob` + 外挂 slots/sidecar，对比 cancel/query/失败回调用例行为 | cancel 能停 prebuild 批次且文案一致；query 真相一致；`followup.onDone` 回填不丢 |
| C-S4 AdvanceAction 对齐 + hash 影响 | 后端工具白名单 10 种含 `prebuild`（`learning-tools.ts:259`），shared 仅 9 种无 prebuild（`learning-plan.ts:161`），面板发 prebuild 必 400。SKILL.md 抽取时补 shared 还是双轨注释？ | 无 LLM：改 shared + 跑 hash/录制影响计数（58 录制 + `guided-learning-hash`） | 明确重录范围（预期：Phase5 唯一一次集中重录，之前双轨不动 hash） |

C-S4 是机械活可并行；C-S1 是生死项（决定 C2 形状），必须先做。持久化 Decision 不用新探针（P2 已 5 断言通过，复用）。

## 2. 切片计划（C0→C6）

### C0 学习 Skill 定义（不接线）

- 做：`agents/skills/learning/definition.ts`（LEARNING_SKILL：manifest 从 `GUIDED_LEARNING_CRITERIA_PROMPT` 提炼 ~15 行描述 + 防过度触发规则；instructions：何时用/8 工具用法/续学先 list/get/“单题不建 plan”负样本）+ 双 Skill 注册单测（registry 含 batch+learning，`buildManifestSection` 双行）。
- 验：定义内容断言 + loader 单测；现有 mock 全绿（未接线，零影响）。
- 回滚：删新增文件即回。

### C1 八工具懒加载（opt-in，双轨）

- 做：`createAgentTools` 加第 15 参 `skillLearning` opt-in（默认关，沿 B3a 第 14 参先例；位置参数脆弱有专测 `tools.test.ts:1522`，加参同步更新）；`guidedLearning=true` 旧路径纹丝不动；run-case hash 双轨（skill 开时 manifest 段已支持，`run-case.ts:361`）。
- 验：opt-in 开/关两套工具集断言；旧开关路径测试全绿；录制零新增失效。
- 回滚：不传参即回。

### C2 双 Skill 主循环（agent-flow 手术，C-S1 转正）

- 做：`skillBatchActive:"batch"` 泛化为多 Skill（最小改：`"batch"｜"learning"` + 委托条件按激活集；写保护按 run 分级：run1 全拦 / learning-run 放 8 学习工具 / batch-run 放 4 句柄）；`buildNextRunSystem` 已通用（`skill-loop.ts:15`），调用点从 `[BATCH_SKILL]` 改为按激活集；旧 `guidedLearning` 早返保留做 fallback。
- 验：C-S1 mock 三 run 全链路转永久回归 + 双 Skill 同会话共存（先 learning 后 batch）mock 断言；V1-V5 mock 件全绿。
- 回滚：fallback 开关仍在，切回零成本。

### C3 plans_summary 策略 + 选路集（C-S2 转正）

- 做：按 C-S2 结论定常驻前 5 还是懒加载；20 条选路集（真 LLM，≥85%）；token 对比（全量 vs 披露）留档。
- 验：选路集达标；非学习请求不携带学习工具定义（Phase5 收缩预检）。
- 回滚：策略是纯 prompt/注入逻辑改动，revert 单 commit。

### C4 prebuild 收敛 + AdvanceAction 对齐（C-S3/C-S4 转正）

- 做：`advance(prebuild)` 改走统一 Job 句柄（query/cancel 命名空间统一，sidecar/slots 保留做回填）；shared 补 `prebuild` 分支或文档化双轨（按 C-S4 结论；若补 shared，迁移参考数据格式兼容升级方案，重录推迟到 Phase5）。
- 验：V5a/V5b mock 全绿 + prebuild 真机（V5c 口径）回归；面板 `advance(prebuild)` 不再 400（若补了 shared）。
- 回滚：旧 `startPrebuildBatch` 直调保留做 fallback。

### C5 Bridge 黄金链（Phase4 出口，真机）

- 做：`learning-to-batch.ts`（冻结快照 planId+version+conceptsHash → 一页一 spec，`node_type` 经 constraints 透传）+ 持久化 Decision（`WAITING_FOR_USER`，挂 plan 旁，复用 P2 原子写）+ 面板“生成中”占位 + 失败清单自动追加聊天（融合 §4 八条，一字不改）。
- 验：真实 LLM + mock 各一条 e2e：“系统学 X，页面都建好”一次说完 → plan/probe → 确认 → Batch → 回填 node_id → 占位 → 失败清单齐备。
- 回滚：Bridge 是新增模块，不注册即回；旧 prebuild 链路保留。

### C6 旧开关退役（仅引导式部分）

- 做：`guided_learning` 标 deprecated（先藏 UI 开关，不断字段）→ 58 录制唯一一次集中重录 + hash 重基线 → smoke 全绿。
- 验：全量 smoke + 后端 mock；`batch_mode` 已退役状态不受影响。
- 回滚：恢复 UI 开关显示即回（字段未删）。

## 3. E2E 回归矩阵（每片必跑，用户要求）

| 组 | 用例 | 形态 | 何时跑 |
|---|---|---|---|
| 存量 | V3a/V4a/V5a/V5b mock + V1/V2/V3b/V4b/V5c 真机 | 现有 harness 不动 | C0→C6 每片全跑；V1 红则停跑（基线门） |
| 存量 | 取消选路 U1-U6 + 选路小探针（~10 条） | `cancel-routing-real` + `skill-routing-probe-real` | 改 manifest/instructions 的片（C0/C2/C3）必跑 |
| 新增 | L1 系统学习自然触发（无 hint，断言 activate learning、无直建 plan 工具乱调） | mock + 真机各一 | C2 起跑 |
| 新增 | L2 续学（有进行中 plan 时“继续学 X”走 list/get 不另起炉灶） | mock + 真机各一 | C3 起跑 |
| 新增 | L3 probe→plan 全链（摸底卷→判分回写→plan 落盘） | mock 确定性 | C2 起跑 |
| 新增 | L4 组合黄金链（C5 出口，见 §2 C5） | mock + 真机各一 | C5 跑 |
| 新增 | L5 负样本（闲聊/单题/停动画不激活 learning） | 真机探针并入选路集 | C3 起跑 |

判定口径沿用验证 Loop：工具序列 / 任务树终态 / 页面落袋 / 失败清单 / trace 可读 / debug 页 / warn+ 零容忍（白名单逐条声明）/ 转移合法 / node-id 合法。真机串行、间隔 20s+、429 backoff 不记 fail。

## 4. 非目标与禁区（本次不碰）

- 不合并 `TaskBatch` 与 `LearningPlan` 双存储；不动 `TaskBatch` 版本号；C5 前不动 `TRANSITIONS/computeNext` 语义。
- 不新增 TodoWrite 通用工具；不新增 quiz-gen 子 agent 类型。
- 融合 §4 八条冻结需求：Skill 化只改变触发方式，不改变产品语义。
- Phase5 收缩（BASE 瘦身、58 全量重录）集中到 C6 一次做，之前各片保持双轨避免反复重录。

## 5. 给 review 的确认清单

1. C-S1→C-S4 四个探针的范围与阈值是否接受（尤其 C-S1 先行）。【已跑：C-S1/C-S4 通过，见 `plan/Agent核心流程重构/C-S1-实验报告-双Skill共存.md`；第2条随之关闭，C2 按 run 链施工】
2. ~~C2 委托链形状~~（C-S1 关闭：run1→run2→run3 多 run 链）。
3. C4 收敛方向：prebuild 并入通用 Job（推荐，query/cancel 统一）vs 双入口长期共存。
4. L1-L5 新增用例与 prompt 逐字稿策略（无 hint 自然触发是否同样要求）。
5. 本设计批准后下一 session：~~先跑 C-S1 探针~~，再按 C0→ 顺序实施。
6. 附录 A 的 LEARNING_SKILL 逐字稿（manifest + instructions）是否批准；措辞一改 = 选路输入变，C-S2 要重跑。

## 附录 A：LEARNING_SKILL 定义逐字稿（待批准，未接线）

> 来源：`GUIDED_LEARNING_CRITERIA_PROMPT`（`context-prompts.ts:380-393`）提炼 + 8 工具 description 原样引用。
> 风格对标 `BATCH_SKILL`（`skills/batch/definition.ts`）：manifest 1 段可发现 + instructions 分节。
> 批准后原样落入 `agents/skills/learning/definition.ts`，一字不改。

```ts
export const LEARNING_SKILL_NAME = "learning";

export const LEARNING_SKILL: SkillDefinition = {
  manifest: {
    name: LEARNING_SKILL_NAME,
    description:
      "系统学习某个主题（定目标、摸底诊断、建学习计划、分步讲解）。用户说系统学/从零学/规划学习/继续学时用；" +
      "续学先查已有计划，不另起炉灶。单题、单个知识点问答、闲聊、单个页面、改样式、停动画/停音乐等不要用。" +
      "只给成体系的大目标建计划（一两页能讲清的小目标不建，见规模门槛）。",
    version: 1,
  },
  instructions: [
    "## Learning Skill 使用说明",
    "### 何时用",
    "用户要系统学习一个主题（定目标、摸底、建计划、分步学）时用。已有进行中计划且用户说“继续学X”时同样激活（续学走查询对接链路，不新建）。",
    "### 不要用（负样本，命中任一律不得激活）",
    "出一道题/讲一道题、单个知识点一句话问答、闲聊打招呼、只建单个页面、改颜色改样式、停动画/停音乐等非学习“停下”——这些走普通对话或对应 Skill，禁止进本 Skill，更禁止为它们建学习计划。",
    "### 规模门槛（是否值得建计划）",
    "计划只给成体系的大目标：有前置知识依赖、含多个概念/子主题、需分多步学、能与其他概念交叉（如勾股定理体系、三角函数、分数运算单元）。",
    "两路触发：① 用户显式要求（建学习计划/规划学习/系统学X）→ 直接用，用户说了算，不做规模判断；" +
    "② 自动探测（用户没说计划，但目标像成体系）→ 同时满足“前置依赖 + 多概念 + 一两页讲不清”才建，任一不满足就不建。",
    "一两页能讲清的小目标（单个概念如线段/直线、单个公式、单个操作步骤）→ 不建计划，走普通单页或问答解决。",
    "边界模糊时不建计划：先按小目标处理（单页讲清），收尾带一句“需要的话我可以为X建学习计划系统学”，把选择权还给用户。",
    "### 标准流程（原则驱动，非固定步骤，按上下文自主选）",
    "目标明确（如“学勾股定理”）可直接 create_learning_plan 单概念兜底，不必先分解；范围不确定或过宽时调 decompose_learning_goal，以返回的 goal_scope 为准。",
    "画像充足可跳过探测：probe_concept_mastery 返回 profile_coverage{total,pass,gap,unknown}，unknown≤1 且 gap≤1 时不发卷直接开学；不确定时再 probe（末项固定“我不会（还没学过）”）。",
    "判分用 assess_probe_answers（mastered/weak/learning 写画像；失败不写画像直接报错，可重答）。",
    "计划是可变对象：不合理用 update_learning_plan 调整，不必 abandon 重建；推进用 advance_learning_plan（仅 start/pause/resume/abandon 是状态转移）。",
    "### 续学对接（查询在先，禁止重复建计划）",
    "用户说继续学/接着学时：先调 list_learning_plans 找进行中计划，再调 get_learning_plan 读全量对接；同 goal 的进行中计划会自动复用保留进度。无进行中计划才新建，并如实告诉用户是新开的。",
    "### 缺口与范围约束",
    "goal_scope=too_broad（学科级/学期级如“数学”“初中物理”）→ 不直接建计划，结合 narrowing_suggestions 和画像给 2-4 个候选方向引导细化，最多 2 轮仍不收敛就选最合适方向开始。",
    "有缺口明确告知（哪个概念、错在哪题）并建议先补：缺口≤2且同科强相关→留在当前 plan 首学前置；缺口≥3且跨学科或可独立成单元→建议为前置新开计划让用户选；用户拒绝补→同样 start；用户自认已会→用 set_concept_mastery 标记。",
    "出题失败（fallback=true）在聊天里逐概念提问；测验链接/路径问题（打不开/404）禁止重走 decompose/create，复用已有 quiz_link 重发或用 search_html/edit_html 修复。",
    "推进前置状态用 done/active/skipped，别用 passed（已兼容为 done）。",
    "### 批量建页协作（Bridge 建成前按此执行）",
    "用户确认计划后要一次建多页（全量 scope=full / 首批 scope=first），调 advance_learning_plan(prebuild)：后台跑即时返回，先回用户一句“已在后台生成”，不要干等。",
    "建页需求出现时优先走“先 plan/probe 再批量”顺序；单纯批量建页（无学习计划上下文）转 batch Skill，不在本 Skill 内拼凑。",
  ].join("\n"),
};
```

### A.1 与原文的对照（防提炼走样）

| 逐字稿行 | 来源 |
|---|---|
| 续学先 list/get、不重复建 | 准则 `385` + `create` 描述“同 goal 自动复用” |
| 画像充足跳 probe（unknown≤1 且 gap≤1） | 准则 `386` + probe 描述 |
| 目标明确直接建 / 过宽先分解 | 准则 `387` + decompose 描述 |
| 缺口告知与分流（≤2 留 / ≥3 新开） | 准则 `388` |
| too_broad 2-4 候选、最多 2 轮 | 准则 `391` |
| fallback 聊天提问 / quiz_link 复用不重建 | 准则 `392` |
| passed 归一 done | 准则 `393` + advance 描述 |
| 8 工具名与一句话用法 | 各工具 `description` 首句（`learning-tools.ts:370/440/604/699/832/885/990/1015`） |
| 负样本（单题/闲聊/单页/改样式/停动画） | 新增（原开关时代无此问题；B3a 选路 19/20 与取消 U5 的教训） |
| 规模门槛（大目标才建/两路触发/模糊不建） | 新增（用户要求：有前置+多概念+交叉才成体系；小目标如线段/直线一页搞定。C-S2 选路集须加大小目标对照样本） |
| prebuild 确认后才调、先回话不干等 | advance 描述 + BATCH 协作节同构 |
