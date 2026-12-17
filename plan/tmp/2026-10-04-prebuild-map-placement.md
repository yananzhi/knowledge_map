# 学习计划批量建页：地图层级与顺序修复

- 状态：**待评审，未动代码**
- 日期：2026-10-04
- 触发：DEV 实例 `default` 用户「系统学习初中物理力学（含小学科学基础）」计划批量建页后，知识地图里 16 个页面全部平铺在「力学」下，且顺序与计划不一致（截图 1）
- 前置约束：**另一个 session 正在同一个工作树（`dev`）改代码**，本计划评审通过前不得开工；开工前必须先做「§9 执行前置条件」的重叠检查

---

## 1. 问题复现（实测，非推测）

数据：`packages/backend/data/default/`（就是截图那份）

计划 `learning-plan.json`：`plan-mut8jt6n-eokha6`，goal_concept = `力学`，10 个核心概念，
数组序 = `motion-desc, force-concept, gravity-mass, newton-laws, density, pressure, …`，全部 `parent_id = null`。

地图实际（`plan-parent` = 力学，`children` 共 16 个，顺序如下）：

| 位次 | 节点 id | label | 计划位次 |
|---|---|---|---|
| 1 | `intro2` | 力的概念 | 2 |
| 2 | `intro` | 机械运动与运动的描述 | 1 |
| 3 | `exercise2` | 力的概念 · 练习 | — |
| 4 | `exercise` | 机械运动与运动的描述 · 练习 | — |
| 5 | `quiz` | 力的概念 · 闯关测验 | — |
| 6 | `intro3` | 重力与质量 | 3 |
| 7 | `intro4` | 二力平衡与牛顿第一定律 | 4 |
| 8 | `intro6` | 压强 | **6** |
| 9 | `exercise3` | 重力与质量·练习 | — |
| 10 | `quiz2` | 重力与质量 · 闯关小测验 | — |
| 11 | `exercise4` | 二力平衡与牛顿第一定律·练习 | — |
| 12 | `quiz3` | 二力平衡与牛顿第一定律 · 测验 | — |
| 13 | `intro5` | 密度 | **5** |
| 14 | `exercise6` | 压强 · 练习闯关 | — |
| 15 | `quiz5` | 压强小测验 | — |
| 16 | `intro9` | 杠杆与滑轮 | 9 |

- `intro2`（力的概念）`children` 为空 —— 练习/闯关测验是它的**兄弟**，不是子节点。
- 位次 1/2 互换、压强(8) 跑到密度(13) 前面 —— 顺序问题。

---

## 2. 根因

### 2.1 结构平铺：`parentIdOf` 是个没实现的槽位

`PrebuildSlotResolvers.parentIdOf` 的类型签名本来是按槽位算的（`packages/backend/src/services/learning-prebuild-service.ts:33`）：

```ts
parentIdOf: (slot: { kind: "concept" | "application" | "extension"; concept: string }) => string;
```

但两处实现都直接返回常量「计划母节点」（`learning-prebuild-service.ts:429`、`learning-prebuild-service.ts:564`）：

```ts
resolvers: { slugOf, parentIdOf: () => parentNodeId }
```

注释自己写着「S3 按存放规则实现：核心与扩展收拢母节点、前置看耦合散放」，实际 S3 交的是常量。
后果：一批 16 个 spec 的 `inputs.parentId` 全是 `plan-parent`，page-gen 子 agent 只能全挂在力学下。

补充：通用批量路径（planner LLM 规划）本来是要求嵌套的（`packages/backend/src/agents/orchestrator/planner-turn.ts:69-71`），但 `materializePrebuildAfterPlanning` 在 planning 与派发之间**把 planner 的任务树整棵替换**成快照树（`learning-prebuild-service.ts:568-573`），所以这条保护在「学习计划 → 预构建」路径上从未生效。

### 2.2 顺序错：三个原因叠加，且没有任何一处补正

1. **数据结构里没有「顺序」这一位**。地图兄弟顺序 = `children` 数组插入顺序（`packages/backend/src/services/map-service.ts:432` `parent.children.push(node.id)`），无排序键、无 seq 字段；批次结束后也没有任何按计划顺序重排的收尾（全库无 reorder 逻辑）。
2. **插入顺序 = 并发子 agent 抢着调 `create_node` 的顺序**，与计划顺序无关。建节点发生在 page-gen 子 agent 内部（`packages/backend/src/agents/sub-agent/page-gen-spec.ts:279`），派发并发度 2（`packages/backend/src/agents/orchestrator/orchestrator.ts:337`），取任务用首个就绪 pending（`orchestrator.ts:374`）。谁先跑完谁先进数组。
3. **依赖边把计划顺序打散成波次**。练习/测验 `dependsOn` 同概念讲解页（`learning-prebuild-service.ts:178-181`），排程天然「讲解先、练习测验随后」；就绪只看依赖，不看计划顺序。密度 `depends_on` 重力与质量，压强 `depends_on` 力的概念 ⇒ 压强先就绪，插到密度前面（实测位次 8 vs 13 正是这个原因）。

### 2.3 相关但本次不做（记录以免误伤）

- 节点 label 由子 agent 自拟（`page-gen-spec.ts:281` 用 `args.label`），未从计划透传 → `力的概念 · 练习` / `重力与质量·练习` / `压强小测验` 三种风格，且与计划 concept 名对不齐。
- `MapService.addNode` 不写 `node.parent`（`map-service.ts:400-437`），只有 `moveNode` 会写（`map-service.ts:911`）；而垃圾桶/删除/校验都依赖 `node.parent`（如 `map-service.ts:1704`）。实测 `plan-parent` 的 `parent` 为空却被挂在 `math-probe-…` 下。本次只顺带修「被摆位器搬动过的节点」（走 `moveNode` 即自动补上），不做全量回填。

---

## 3. 已确认的产品决策（用户已答）

1. **目标结构**：练习/闯关测验挂到**本概念的讲解页**下（`力的概念` 讲解页作为父节点）。不为每个概念另建 knowledge 母节点。
2. **顺序语义**：顶层按**计划 concept 顺序**排，同概念内按 `intro → exercise → quiz` 排。
3. **存量数据**：**先不动**；等新代码验证过再决定是否做一次性修复。

---

## 4. 方案设计

拆成两件互相独立、可分别验证的事：

- **结构**（问题 1）：谁来决定「练习页挂在讲解页下」
- **顺序**（问题 2）：谁来保证兄弟数组等于计划序

### 4.0 两个候选（需要拍板，推荐 A）

**方案 A（推荐）：结构交给确定性摆位器，spec 的 `parentId` 保持不变**

- spec 里 `inputs.parentId` 仍是计划母节点 → **page-gen 子 agent 行为零变化、prompt 零变化**，`create_node` 永远能成功（不存在「父节点没了导致练习页连带失败」的失败放大）。
- 节点建完后，由新增的确定性摆位器 `moveNode` 到意图父节点，并按计划序重排兄弟。
- 好处：不碰 LLM 行为、不放大失败半径；坏处：节点创建到摆位之间有毫秒级窗口，位置短暂不对；且**依赖摆位器真的被调用**（未调用 = 降级为现状，不是崩溃）。

**方案 B（备选）：spec 直接指定意图父 + 兜底**

- spec 里练习/测验的 `parentId` = 同概念讲解页 nodeId（`dependsOn` 已保证讲解页先生成），并额外带 `inputs.constraints.fallbackParentId` = 计划母节点；page-gen 的 `create_node` 在意图父不存在时改挂兜底并记 warn。
- 好处：一次到位、无窗口；坏处：改了 page-gen 建页语义（新增兜底分支），且**讲解页任务失败会把失败半径从 1 放大到 3**（练习/测验的父节点不存在 ⇒ create_node 失败），必须靠兜底分支才不回归。

> 本计划后续步骤按**方案 A** 展开；若选 B，§5 的改动清单要追加 page-gen 与约束字段两项。

### 4.1 结构：侧车记录意图父 + 摆位器落地

1. `PrebuildSlot` 增加两个字段（`learning-prebuild-service.ts:37`）：`task_type?: LearningTaskType`、`parent_node_id?: string`。
   - 生成规则：`intro` → 计划母节点；同概念 `exercise` / `quiz` / `application` 任务 → **该概念 intro 槽位的 nodeId**（`introNodeOf` 已有现成映射，`learning-prebuild-service.ts:132/177`）。
   - `application` / `extension` 保持计划母节点（对齐「核心与扩展收拢母节点」的既有设计）。
   - 兜底：概念没有 `intro` 任务（或 `intro` 被 `review`-only 掉）→ 回落计划母节点，并在 slot 上如实记录。
2. `PrebuildSidecar` 增加 `plan_parent_node_id?: string`（`learning-prebuild-service.ts:47`），供缺父时的兜底归位与审计。
3. 侧车是**内部文件**（`tasks/{batchId}.prebuild.json`），不参与导出 ZIP（全库无 share 侧读取），因此加字段**不需要 bump `CURRENT_FORMAT_VERSION` / `CURRENT_DATA_VERSION`**，也没有 migrator。旧侧车缺字段 → 摆位器走「跳过 + 计数」分支（§4.3）。

### 4.2 顺序：`mergeSiblingOrder` + `MapService.reorderChildren`

新增纯函数（放 `learning-prebuild-service.ts` 或新文件 `learning-prebuild-placement.ts`）：

```ts
/** 位置保持合并：current 中「属于本组」的位置按 orderedGroup 重新填，非本组节点原位不动。 */
export function mergeSiblingOrder(current: readonly string[], orderedGroup: readonly string[]): string[]
```

不变量（测试要逐条钉住）：
- 返回数组是 `current` 的**排列**（元素集合不变、长度不变）；
- 非本组 id 的下标**逐个不变**；
- 本组 id 按 `orderedGroup` 顺序填入这些下标；
- `orderedGroup` 里 `current` 没有的 id（任务失败未建）直接忽略；
- 已符合期望 → 返回等值数组（供「无变化不写盘」判断）。

`MapService` 新增方法（`map-service.ts`，与既有 `moveNode` 同构，写锁 + fail-closed）：

```ts
/** 重排某父节点 children 的顺序。desiredOrder 必须与现有 children 是同一集合（排列），否则拒绝且不落盘；
 *  与现状等值时 no-op（不写盘，避免 git 噪声 / 写风暴）。 */
async reorderChildren(userId: string, parentId: string, desiredOrder: readonly string[]): Promise<boolean>
```

### 4.3 摆位器（service 层，确定性、幂等）

```ts
/** 单个槽位落地：① 意图父与当前父不一致 → moveNode 归位（顺带补 node.parent）；
 *  ② 该父的兄弟按侧车槽位序重排（位置保持合并）。永不抛错给调用方（后台路径契约）。 */
export async function placePrebuildSlot(deps, sidecar, slot): Promise<PlaceOutcome>
```

- 判据与兜底：
  - `slot.parent_node_id` 缺失（旧侧车）→ **no-op + 计数 `legacy` + logWarn**（不猜、不动存量）；
  - `slot.parent_node_id` 指向的节点不存在（讲解页任务失败）→ 不移动，节点留在计划母节点下 + 计数 `missingParent` + logWarn（**不产生悬空 children**）；
  - 节点当前父 == 意图父 → 只做重排。
- 触发点（三处，都是幂等的）：
  1. `packages/backend/src/agents/prebuild-followup.ts` `handlePrebuildProgressEvent`（每页完成即摆位）→ `PrebuildFollowupDeps` 增加 `mapService`；
  2. 同文件 `replayPrebuildBackfill`（重启/续跑回放路径）→ 回填后逐个摆位；
  3. （可选，建议做）`handlePrebuildBatchDone` 收尾对全部槽位做一次 sweep，覆盖取消/中断/漏事件的批次。
- 调用点接线：`packages/backend/src/agents/orchestrator/unified-batch.ts:115-126`（已有 `new MapService(opts.dataDir)`，复用它）、`packages/backend/src/agents/orchestrator/resume.ts:320-342`。

### 4.4 顺序口径（需要确认）

- 采用**侧车 `slots` 数组序**（= 冻结快照的 `topoOrder(plan.concepts)` × 概念内 `intro→exercise→quiz`）作为地图顺序。
- 理由：确定性、快照语义（不受计划后续编辑影响）、不读活计划；且与本数据集下前端计划面板的展示序（`orderConceptsDfs`，见 `packages/backend/src/services/share/plan-links.ts:28` 与 `packages/frontend/src/components/LearningPlanPanel/LearningPlanPanel.tsx:37`）**一致**。
- 已知分歧场景：计划 `concepts` 数组序 / `parent_id` 层级与依赖拓扑序不一致时，地图会跟拓扑（学习先后）走，而面板跟 `parent_id` DFS 走。当前数据全部 `parent_id = null` 且数组已按依赖排好，两者相同。
- 若要**严格对齐面板**：把顺序来源换成冻结时刻的 `orderConceptsDfs(plan.concepts)`，在 slot 上落一个显式 `order_index`（P2，小改，等出现分歧再决定）。

---

## 5. 改动清单（方案 A）

| # | 文件 | 位置 | 改动 |
|---|---|---|---|
| 1 | `packages/backend/src/services/learning-prebuild-service.ts` | `PrebuildSlot`（:37）、`PrebuildSidecar`（:47）、`planToSpecsWithSlots`（:157-190）、`startPrebuildBatch`（:465）、`materializePrebuildAfterPlanning`（:575） | slot 记 `task_type` / `parent_node_id`；sidecar 记 `plan_parent_node_id`；`introNodeOf` 用于推导意图父（**不改 `inputs.parentId`**） |
| 2 | `packages/backend/src/services/learning-prebuild-placement.ts`（新文件） | — | `mergeSiblingOrder`（纯函数）+ `placePrebuildSlot` / `normalizePrebuildPlacement`（摆位器，永不抛） |
| 3 | `packages/backend/src/services/map-service.ts` | `addNode` 附近（:400-437 之后） | 新增 `reorderChildren`（写锁内、fail-closed、等值 no-op）；复用既有 `moveNode`（:895）做归位 |
| 4 | `packages/backend/src/agents/prebuild-followup.ts` | `PrebuildFollowupDeps`（:21）、`handlePrebuildProgressEvent`（:66）、`replayPrebuildBackfill`（:149）、`handlePrebuildBatchDone`（:89，可选 sweep） | 注入 `mapService`；三处调用摆位器；遵守既有「后台路径永不抛错」契约 |
| 5 | `packages/backend/src/agents/orchestrator/unified-batch.ts` | :115-126 | 复用同一 `MapService` 实例构造 followup deps |
| 6 | `packages/backend/src/agents/orchestrator/resume.ts` | :320-342 | 同上 |
| 7 | 测试（§6） | — | 新增/扩展用例 |
| 8 | `scripts/smoke.manifest.json` | 服务段 | 新测试文件登记进 Smoke 圈（新增用例默认落 Smoke Slow，本路径关键，建议进 Smoke） |

**不碰**：`packages/shared/**`（`SubTaskSpec.inputs` 的 zod 是严格对象，`constraints` 是自由 record；方案 A 不需要动它）、前端、`data-migrators`（node.json 字段未变，只是既有字段取值变化 ⇒ 不需要 bump 数据版本/migrator）。

规模估计：生产代码 ≈ 180-260 行，测试 ≈ 250-350 行。

---

## 6. 测试计划（TDD：先写失败用例 → 再改代码 → 再全绿）

> 项目硬规则：bug 修复必须先写复现测试。以下按「先红后绿」顺序执行。

**T1 `mergeSiblingOrder` 纯函数单测**（置入新测试文件）
- 全组乱序 → 按组序重排；非组节点下标不变；空 current / 空 group；`orderedGroup` 含 current 不存在的 id → 忽略；重复 id → 不丢不重；已符合 → 返回值与输入等价（供 no-op 判定）。

**T2 `MapService.reorderChildren` 单测**（`packages/backend/src/services/map-service.test.ts` 或新文件）
- 合法排列 → children 落盘为新序；非排列（多/少/异 id）→ **抛错且盘上文件字节不变**；等值 → 返回 false 且不写盘（用 mtime 或写入计数断言）；与 `moveNode` 的写锁语义一致（并发调用不串写）。

**T3 摆位器集成测试**（新文件，如 `packages/backend/src/services/learning-prebuild-placement.test.ts`）— **本次核心复现用例**
- 场景构造：临时 map 里按「竞速序」建 16/3 个节点（全挂计划母节点、顺序乱），带 `parent_node_id` 的新侧车；
- 断言：
  1. 练习/测验节点成为同概念讲解页的 children，且 `node.parent` == 讲解页 id；
  2. 计划母节点 children == 概念讲解页按 slot 序；讲解页 children == `[exercise, quiz]`；
  3. **幂等**：第二次调用 changed = 0，node.json 字节不变；
  4. 非本批次节点（用户自建，插在中间）下标不变；
  5. 讲解页缺失（模拟任务失败）→ 练习/测验留在计划母节点下、无悬空、计数 `missingParent`；
  6. 旧侧车（无 `parent_node_id`）→ no-op + 计数 `legacy` + logWarn；
  7. 节点被 LLM 挂错父 → 被搬回意图父（即场景 1 的必然结果，单列断言）。

**T4 触发点接线测试**（扩展 `packages/backend/src/agents/prebuild-followup.test.ts`）
- `subtask_end completed` → 摆位器被调用（断言 map 结构变化）；
- 摆位器抛错 → 不影响 `backfillSlot`，不向调用方抛出（后台永不抛契约）；
- `replayPrebuildBackfill` → 同样触发摆位。

**T5 回归锁**（扩展 `packages/backend/src/services/learning-prebuild-service.test.ts`、`v5-prebuild-slots.test.ts`）
- spec 的 `inputs.parentId` **仍是计划母节点**（方案 A 的行为锁，防止后人误改回 B 的一半）；
- slots 的 `parent_node_id` 推导：intro → 计划母节点；exercise/quiz → 同概念 intro；无 intro 的概念 → 计划母节点；
- 既有 `dependsOn` 断言（练习/测验依赖同概念讲解）保持绿；
- `scope=first` 只含首概念、applications/extensions 归属不变。

**T6 真实 LLM 端到端**（`packages/backend/src/test-real/`）
- 项目规则：改动涉及建页链路 ⇒ 补一条真实 LLM 端到端断言（或扩展既有 `85-learn-plan-prebuild-real.test.ts` / `v5c-prebuild-real.test.ts`）：练习页是讲解页的子节点 + 顶层级按计划序。
- 注意：本次**不改 system prompt / 工具 schema**，录制回放理论上不受影响；若断言变化需按 `record` / `refresh` 规则处理（先 `npm run test:real` 看回放是否仍然通过）。

**T7 手动 DEV 验收**（见 §7.3）

---

## 7. 验证步骤

### 7.1 编译与自动测试（Node 必须 v20.19.1）

```powershell
$n20 = "$env:LOCALAPPDATA\nvm\v20.19.1\node.exe"
& $n20 --version                       # 必须 v20.19.1
& $n20 scripts/test.mjs smoke          # 快速圈（本路径关键用例应在圈内）
& $n20 scripts/test.mjs pre-commit     # 提交前全量 mock（≈9 分钟实测）
```

本计划不改 shared，无需 `npm run build -w @knowledge-world/shared`；但若要跑真实 LLM 用例，编译顺序照旧 `shared → backend`。

### 7.2 回归范围
- 受影响：预构建（prebuild）全链路、`map-service` 写锁/结构、计划面板链接（`plan.concepts[].tasks[].node_id` 回填不受影响）。
- 不受影响：通用批量（planner）路径、分享导出/导入、数据迁移。

### 7.3 手动 DEV 验收（成本可控）
1. 确认另一 session 已停止改代码，`bash scripts/start.sh` 起 DEV（`http://localhost:5173`）。
2. 造一个**只有 2 个概念**的小计划（省 token），走「确认计划 → 预构建 scope=full」。
3. 批中/批后看：
   - `packages/backend/data/default/nodes/<概念讲解页>/node.json` 的 `children` 与 `parent`；
   - 计划母节点 `children` 是否严格等于计划（学习）顺序；
   - 前端地图层级与顺序是否符合截图期望（练习/测验折叠在概念下）。
4. 看后台日志：不应出现摆位器的 `legacy` / `missingParent` / 漂移 warn（出现即说明有边界未覆盖）。

---

## 8. 风险与回滚

| 风险 | 影响 | 对策 |
|---|---|---|
| 摆位器没被调用（接线漏） | 结构仍平铺（降级为现状） | T4 接线断言 + §7.3 手动核 |
| 摆位与 page-gen 并发写同一父节点 | children 丢写 | 两侧都走 `withWriteLock`（`moveNode`/`reorderChildren` 均在锁内读改写） |
| 讲解页父节点缺失的边界 | 悬空 children | 生产代码显式不移动 + 计数 + warn（T3-5） |
| 每页完成都读改写父节点 | 事件流变慢 | 只动 1-2 个父节点；等值不写盘；onProgress 本身已是 void 异步 |
| 计划被改过（快照 stale） | 地图顺序与面板当前序不一致 | 快照语义，符合预期（§4.4） |
| 与另一 session 代码冲突 | 改不动 / 改坏 | §9 前置检查 |

**回滚**：无数据迁移、无 schema 变更 ⇒ 回滚只需去掉 followup 的调用点（1 行）或回退新文件；已生成的地图结构不会被回滚破坏（只是不再重排）。回滚安全性高。

---

## 9. 执行前置条件（重要）

1. **等另一 session 收尾**（用户明确说「还有一个 session 正在修改代码」）。
2. 开工前先做重叠检查：
   ```powershell
   git -C D:\work_dir\knowledge_map rev-parse --abbrev-ref HEAD   # 应为 dev
   git -C D:\work_dir\knowledge_map status --porcelain
   git -C D:\work_dir\knowledge_map log --oneline -5
   ```
   当前工作树已有一批未提交改动（`.gitignore`、`knowledge/*.yaml`、`packages/backend/data/seed/**` → `packages/backend/seed/**` 重命名等），**不属于本次任务**，不得夹带。
3. 若 §5 清单里的文件（尤其 `map-service.ts`、`learning-prebuild-service.ts`、`prebuild-followup.ts`）正被另一 session 修改：**停，问用户**，不在脏文件上叠改。
4. 按项目规范：本任务代码只在主工作树（`dev`）做；分支/提交由用户下达指令，Agent 不自行 merge/rebase/cherry-pick。

---

## 10. 明确不做（Out of Scope）

- 不改节点 label 的生成方式（子 agent 自拟 → 从计划透传），单独议题。
- 不修 `addNode` 不写 `node.parent` 的历史缺口（仅被摆位器搬动的节点自然补齐）。
- 不动存量 16 个已平铺节点（用户已决定：等新代码验证过再谈；届时另开一次性修复工具）。
- 不改 shared schema、不改前端、不引入 `node.json` 的 order 字段（避免数据版本升级 + migrator）。
- 不改通用批量（planner）路径的任务树语义。

---

## 11. 待你拍板

1. **§4.0 方案 A（结构交给摆位器，推荐）还是方案 B（spec 直接指定父 + 兜底）？**
2. **§4.4 顺序口径**：按快照 spec 序（当前数据集下与面板序一致，推荐），还是要严格对齐面板 `orderConceptsDfs`（多一个 `order_index` 字段）？
3. §4.3-3 的 **terminal 兜底 sweep** 是否要做（多一道保险，代价是收尾多一次全槽位扫描）？
4. §6-T6 真实 LLM 用例：**新增一条**，还是**扩展既有** prebuild real 用例？
