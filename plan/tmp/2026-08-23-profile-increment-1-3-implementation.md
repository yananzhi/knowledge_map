# Profile 增量 1-3 实现进度（持久化工作台）

> **用途**：`docs/profile/09-学习意图入口与前置诊断设计.md` 拆出的三个独立增量的实现跟踪。
> **若 session 中断，新 session 读本文档续作**——按「状态追踪」表找到当前进行中的增量，读对应小节的正交设计与完成度，继续执行。
> 每个增量走 dev-with-tdd-review 七步（基线→正交设计→用例→实现→隔离子agent review→smoke→存档），完成后独立 commit。

## 0. 全局状态追踪（每次阶段变化后更新此表）

| 增量 | 内容 | 七步进度 | commit |
|---|---|---|---|
| 设计文档 | 09 v1.1/v1.2 入口段设计 | — | ✅ f9efc5e（v1.2 修订随 b35d228） |
| **1** | Profile probe 证据底座 | **✅ 全部完成** | ✅ e6004f2 |
| **2** | decompose goal_scope 扩展 | **✅ 全部完成**（真实 LLM 6/6 录制回放） | ✅ b35d228 |
| **3** | LearningPlanService | **✅ 全部完成** | ✅ 1f05842 |
| **4** | learning-tools 七工具装配 | **✅ 全部完成** | ✅ 30209b4 |
| **5** | 入口 prompt 接线 + 真实 flow | **✅ 全部完成** | ✅ c1698a0 |
| **6** | 路由/IPC + LearningPlanPanel | **✅ 全部完成** | 🔄 本次 commit |

**六个增量全部完成（2026-08-23）。** 09 §13 排期 1a/2 已闭环：schema 扩展 → probe 证据 → goal_scope → PlanService → 七工具 → 入口接线 → 路由 + 面板。真实 LLM 配置已存 `packages/backend/src/test-cases/test-config.json`（gitignored，opencode-go + 18889 代理）。

**基线结果（2026-08-23，commit f9efc5e + 我的测试文件改动）**：shared PASS / frontend PASS / electron PASS / audit PASS / **backend FAIL**。backend 的 2 个失败**均为预存/环境问题，与本增量无关（证据充分）**：
1. `services/llm-logging-fetch.test.ts`（4 子测试 `fetch failed`）：`createLoggingFetch(baseFetch = globalThis.fetch)` 默认参数在创建时捕获真实 fetch，测试 beforeEach 先创建再替换 mock 无效 → 真发请求 `api.test.com`。本沙箱无直连网络必失败；单独跑也失败；与 profile 无关。
2. `agents/cross-func-c1-c2-c3-cancel-revert.test.ts`（'LLM config "mock-llm" already exists'）：**单独跑通过（6 pass）**，全量并发下数据目录污染 → 预存 flaky。
后续 smoke 的 gate 判定：**除上述两项外必须全绿**。

## 1. 环境与命令备忘

- Node **v20.19.1** / npm 10.x（已验证 ✅）；仓库 `D:\work_dir\knowledge_map`，分支 `dev`
- 基线/smoke：`node scripts/test.mjs smoke`（~90s，项目根执行）
- 单包快测：`cd packages/backend && npm test`（mock，不含 real）
- 编译顺序：shared → backend → frontend（改 shared 后必须重编 shared，否则 backend 用旧 dist）
- 真实 LLM（增量 2 用，**key 不进 git**）：
  - 协议 OpenAI 兼容（**Chat Completion，勿用 Responses API**——该模型 Responses 连接测试不通）
  - Base URL `https://opencode.ai/zen/go/v1`，Model `ox-alpha-free`
  - **必须走代理** `http://127.0.0.1:18889`（LLMConfigSchema 有 `proxy_url` 字段）
  - API key：见用户 2026-08-23 消息（写入 `packages/backend/src/test-cases/test-config.json` 的 `real_llm` 字段——该文件 gitignored；或 `.env`）
  - **模型不稳定，测试需多次重试**；配置写入后勿提交
- 提交规范：smoke 绿 → commit（message 带 `[测试:smoke:passed]` 标签）；本次**只 commit 不 push**（用户未要求 push）

## 2. 增量 1：Profile probe 证据底座

**设计依据**：09 文档 §6.3、§9.1、§9.2（v1.1 修订后）。

### 2.1 改动清单

| 文件 | 改动 |
|---|---|
| `packages/shared/src/schemas/profile.ts:21` | `EvidenceRefSchema.source` 加 `"probe"` |
| `packages/shared/src/schemas/profile.ts:66,88` | `KnowledgePointNode.source` 加 `"probe"`（interface + schema） |
| `packages/backend/src/services/profile-service.ts:556` | mergeSubject 保留叶：`kept.source = prevLeaf.source === "map" ? "history" : prevLeaf.source` |
| `packages/backend/src/services/profile-service.ts:606` | markHistory 条件改写：仅 `map` 来源降级 `history`，`probe` 保持 |
| `packages/backend/src/services/profile-service.ts` | 新公开方法 `recordProbeEvidence`（见 2.2 API） |
| `packages/shared/src/schemas/__tests__`（EvidenceRef/KnowledgePointNode 的 schema 测试处） | probe 枚举用例 |
| `packages/backend/src/services/profile-service.test.ts` | 新 describe 块（2.4 用例） |

### 2.2 recordProbeEvidence API 设计

```ts
export interface ProbeEvidenceEntry {
  concept: string;                              // 概念名（trim 后匹配，conceptEquals 语义）
  signal: "mastered" | "learning" | "weak";
  note?: string | null;                         // 如 "自述未学"、"问卷第1题未答对"
  source_label?: string;                        // 默认 "前置诊断"
}
export interface RecordProbeEvidenceOptions {
  subject: string;                              // 学科名（Agent 按学科归属表传入）
  entries: ProbeEvidenceEntry[];
  at?: string;                                  // 证据时间，默认 nowFn()
}
class ProfileService {
  async recordProbeEvidence(userId: string, opts: RecordProbeEvidenceOptions): Promise<UserProfile>
}
```

**行为规则**：
1. entries 空 → no-op 返回当前 profile（不写盘不 bump updated_at）
2. 读 profile（`readProfileSafe`，null → `emptyProfile()`——**不主动 reconcile**，保持轻量；后续 reconcile 兜底）
3. subject 定位：命中已有学科 → 用之；未命中 → 新建 `SubjectRecord`（stats 全 0、空树）
4. 逐 entry：`concept.trim()` 后在**该学科全树**（含茎）按 `conceptEquals` 找节点
   - 命中（叶或茎）→ push evidence `{source:"probe", source_label, at, signal, note}`，`dedupeAndCapEvidence`，该节点 mastery/last_assessed_at 用 `deriveMastery`+`applyOverride` 重算
   - 未命中 → 学科根新建虚拟叶 `{name, source:"probe", evidence:[该条]}`，mastery 派生
   - concept trim 后为空 → 跳过 + logWarn（批语义，部分成功）
5. 写盘前：全树 `recomputeProfile` 不需要（只动命中节点），但 `stats.weak_count` 需 `countWeakLeaves` 重算；`updated_at = now`
6. 原子写（复用 atomicWrite，含 UserProfileSchema.parse 校验）
7. **不更新 reconcile_at**（这不是 reconcile）

### 2.3 正交维度

| 维度 | 轴 |
|---|---|
| A schema | source enum 扩展（两处）× 旧数据兼容 |
| B 叶子定位 | 命中已有叶 / 命中茎（相遇规则）/ 未命中新建虚拟叶 / 空白名归一化命中 |
| C 学科定位 | 命中已有 / 未命中新建 |
| D 派生集成 | probe 证据→deriveMastery 三态 / override 有效期内完胜 |
| E 证据管理 | 去重（同 source+label+at）/ cap 8 / 同时刻不同信号共存 |
| F 跨 reconcile 存活 | ① 学科在 map 概念不在 → source 保持 probe；② 概念后来变成 map 节点 → 并入茎 source=map；③ 整学科移除 → markHistory 保持 probe（P0-3 修复点） |
| G 边界/错误 | 空 entries no-op / 空 concept 跳过 / 无 profile.json 冷启动 / 原子写无 tmp 残留 |
| H stats | probe weak → weak_count+1；learning 不计入 |

### 2.4 用例清单（TDD，先红后绿）

1. shared schema：EvidenceRef `source:"probe"` 解析通过、`"typo"` 仍拒绝
2. shared schema：KnowledgePointNode `source:"probe"` 解析通过（interface 类型联动）
3. 命中已有叶：mastery 叶追加 probe weak → mastery 变 weak、last_assessed_at=at、evidence[0].source="probe"（最新在前）
4. 命中茎：concept=「分数」（茎名）→ 证据挂茎节点本身
5. 未命中：新建虚拟叶 source="probe"、单证据派生 mastery、挂在学科根
6. 学科未命中：新建学科 + probe 叶
7. 空白归一：" 通分 " 命中通分叶
8. 幂等去重：同 entry 调两次 → 证据仍 1 条
9. cap：叶已有 8 条 → probe 点进、最旧出、最新在前
10. override 完胜：有效期内 probe weak 不改 mastery（evidence 仍记录）
11. reconcile 存活①：record 后（概念不在 map）→ reconcile → 叶保留、**source 仍 "probe"**、证据不丢（修复前此测试红：现值会变 history）
12. reconcile 存活②：record 后 map 建同名节点 → reconcile → 并入该茎、source="map"、probe 证据保留
13. reconcile 存活③：record 后整个学科从 map 移除 → reconcile → 叶保留、source 仍 "probe"（修复前红：markHistory 无条件刷 history）
14. 空 entries no-op：不写盘（updated_at 不变）
15. 空 concept 跳过：其余 entry 生效
16. 冷启动：无 profile.json → recordProbeEvidence 直接成功落盘
17. 原子写：无 .tmp 残留
18. weak_count：probe weak 新叶 → 学科 weak_count=1；signal=learning → 0

### 2.5 增量 1 完成记录

- [x] 用例全绿：backend profile-service 81/81（含评审 11 条 REVIEW 用例）、shared 198/198（含 3 条）
- [x] 实现：shared 枚举 + recordProbeEvidence（**先 reconcile 再写**，对齐 setOverride 模式）+ mergeSubject/markHistory 条件改写 + findNodeByName
- [x] 子 agent review（agent_ce65e9d2，2026-08-23）：18 个怀疑点，**2 真实 bug 已修**：
  1. 批内同 at 证据顺序反转（前插导致批内第一题为 latest）→ 改后插 `[...old, new]`
  2. **record 写盘 vs 并发 reconcile 丢更新窗口**（单飞锁不覆盖 record 的改+写段）→ 新增 `runExclusive` per-user 写盘串行队列，reconcile 与 record「读改写」整体互斥
  - 其余 16 点非 bug 翻转为回归用例；docstring 矛盾已修
- [ ] smoke（运行中）
- [ ] commit hash：___
- 遗留观察（未修，后续跟进）：setOverride/clearOverride 存在同型丢更新窗口（预存）；mergeProfile 学科名精确匹配对脏空白名分裂（预存）

## 3. 增量 2：decompose goal_scope 扩展（进行中）

改动：`packages/backend/src/agents/learning-planner.ts` + `learning-planner.test.ts` + `test-real/learning-plan-real.test.ts`

### 3.1 设计要点

- `RawDecomposeSchema`：+`goal_scope: z.enum(["suitable","too_broad"]).default("suitable")`（default 保旧 fixture 回放兼容）+`narrowing_suggestions: z.array(z.string()).default([])`（**不用 zod max**，归一化时 trim/filter/slice(0,6)——避免"too_broad+7条建议被整包拒绝→fallback→误判 suitable"的 P0-1 同型问题）
- **P0-1 红线**：`normalizeAndValidate` 按 goal_scope 分支——
  - `too_broad`：跳过全部骨架校验（数量/引用/DAG），**忽略 LLM 可能顺带输出的骨架**；建议 trim+过滤空白后 ≥1 才通过，否则 null→fallback；返回骨架全空 + isFallback=false
  - `suitable`：现有校验原样（数量 3-8/2-5、引用完整性、防环、applications≥1）
- **防御归一化**：goal_scope 缺省（默认 suitable）但 concepts 空 且 suggestions 非空 → 推断 too_broad（LLM 忘写 goal_scope 但语义明确时）
- `DecomposeResult` +`goal_scope`/`narrowing_suggestions`；`fallbackResult` → `goal_scope:"suitable"`、`suggestions:[]`（LLM 失败=视为 suitable，§4.3）
- `DecomposeOptions` +`studentLevel?: string`；`buildPrompt` 加判定指令 + 学生年级行（无则"未知"）
- 真实用例：数学(too_broad)、分数×四年级(suitable) 确定性断言；高中×分数（观察用例，结果自洽断言：任一 scope 下结构合法）

### 3.2 正交维度与用例（mock 14 + real 3）

| 维度 | 用例（红色先行） |
|---|---|
| A goal_scope 解析分支 | 1 suitable 完整→照旧；2 **too_broad+空骨架→不 fallback**（P0-1 核心）；3 too_broad+带骨架→忽略骨架仍 too_broad；4 缺 goal_scope+完整骨架→默认 suitable（旧 fixture 兼容）；5 缺 goal_scope+空骨架+有建议→推断 too_broad；6 too_broad+建议全空白→fallback |
| B prompt 注入 | 7 studentLevel 注入；8 无 studentLevel 不 throw；9 prompt 含 goal_scope 判定指令 |
| C fallback 语义 | 10 fallbackResult→suitable+空建议；11 LLM 抛错→fallback suitable（回归） |
| D 边界 | 12 建议 trim/过滤空串；13 建议>6 裁剪不 fallback；14 数量约束仅 suitable 分支生效（too_broad 骨架为空不触 3-8 校验） |

### 3.3 真实 LLM 配置（key 不进 git）

写入 `packages/backend/src/test-cases/test-config.json`（gitignored）real_llm 对象：protocol openai / base_url https://opencode.ai/zen/go/v1 / model ox-alpha-free / api_key（用户 08-23 消息）/ proxy_url http://127.0.0.1:18889。**模型不稳定，录制时失败重跑**；Chat Completion（勿用 openai-responses）。

### 3.4 增量 2 完成记录

- [x] mock 用例全绿：**49/49**（14 新功能用例 + 评审 R1-R14 回归 14 条）
- [x] 真实 LLM：**6/6**（含 3 个 goal_scope 新用例；录制 fixture 已入 `src/test-real/fixtures/learning-plan/`）
  - 关键验证：学数学+四年级 → too_broad + 6 条方向建议；学分数+四年级 → suitable（7 概念）；学分数+高中 → too_broad（分式方向）——**同一目标不同年级判定差异真实成立**
  - 模型不稳定实录：光合作用首录空响应 → fallback 兜底触发（不崩溃）→ 重试 1 次成功；连通性探针（Chat Completion + 18889 代理）先验证通过
- [x] 评审（agent_6f6271ad）：14 怀疑点，**1 真实 bug 已修（R8）**：too_broad 但 LLM 省略骨架四段键 → zod Required 打死进 fallback（P0-1 同型）→ 骨架四段加 `.default()`；13 点翻转回归。tsc 0 错
- [x] 文档回填：09 §4.1 `.max(6)` → 裁剪到 6（v1.2，与实现一致）
- [ ] smoke（运行中 exec_a6905092）
- [ ] commit hash：___

## 4. 增量 3：LearningPlanService（设计已定，smoke 后开工）

新文件 `packages/backend/src/services/learning-plan-service.ts` + `learning-plan-service.test.ts`

### 4.1 API 设计

```ts
export interface LearningPlanSummary {
  id: string; goal: string; goal_concept: string;
  status: LearningPlanStatus; created_at: string; updated_at: string;
  progress: { done_concepts: number; total_concepts: number };  // done 含 skipped
  next: { phase: "overview" | "prerequisite" | "concept" | "application"; ref?: string; task_type?: string } | null;
}
export type AdvanceAction =
  | { type: "start" }                                  // probing/planning → active
  | { type: "pause" } | { type: "resume" } | { type: "abandon" }
  | { type: "set_prerequisite_status"; prerequisite_id: string; status: "active" | "done" | "skipped" }
  | { type: "task_done"; concept_id: string }          // 概念下第一个非 done 任务置 done；全 done → 概念 done
  | { type: "skip_concept"; concept_id: string }
  | { type: "set_application_status"; application_id: string; status: "done" | "skipped" | "active" };

class LearningPlanService {
  constructor(mapService: MapService, opts?: { nowFn?: () => string; idGen?: () => string })
  // 存储 {dataDir}/{userId}/learning-plan.json（LearningPlansFileSchema，原子写 + EPERM 重试，同 profile 模式）
  // per-user runExclusive 写盘串行（同 profile 模式）
  async createPlan(userId, opts: {
    goal; goal_concept; overview; prerequisites; concepts; applications;
    status?: LearningPlanStatus;          // 默认 "probing"（09 §6.4）
    reuse?: boolean;                      // 默认 true：同 goal 进行中（probing/planning/active/paused）复用同 id 更新
  }): Promise<LearningPlan>
  async getPlan(userId, planId): Promise<LearningPlan | null>
  async listPlans(userId, opts?: { status?: LearningPlanStatus[] }): Promise<LearningPlanSummary[]>  // 缺省进行中
  async updatePlan(userId, planId, patch: Partial<Pick<LearningPlan, "overview"|"prerequisites"|"concepts"|"applications"|"status">>): Promise<LearningPlan>
  async advancePlan(userId, planId, action: AdvanceAction): Promise<{ plan: LearningPlan; next: LearningPlanSummary["next"] }>
}
```

### 4.2 关键规则

- **状态机**：probing→active|abandoned；planning→active|abandoned；active→paused|completed|abandoned；paused→active|abandoned；completed/abandoned 终态。非法转移 throw。task_done/set_* 不改 plan 状态，但全部概念 done/skipped 且 applications 全 done/skipped 且（overview 无 purpose 或 done）→ 自动 completed
- **防环**（02 §7.2/09：成环引用降级不报错）：createPlan/updatePlan 时对 concepts.depends_on 建图（同 plan 概念 id 为节点；跨 plan 同名概念也算边），DFS 检测——成环的边剔除 + logWarn；悬空引用剔除
- **next 计算**（固定阶段序）：overview（有 purpose 且非 done）→ 第一个 pending/active prerequisite → 拓扑序第一个「依赖全 done/skipped」的非 done concept（取其第一个 pending task）→ 第一个 pending application → null
- **同 goal 复用**：进行中集合 = probing/planning/active/paused；completed/abandoned 后同 goal 再 create → 新建（保留历史 plan）
- **损坏文件**：logWarn + rename 为 `learning-plan.json.corrupt-{ts}` 备份 + 空档起步（用户进度可人工恢复）
- path-guard 无需改（服务直写，工具层黑名单不含 learning-plan.json）

### 4.3 正交维度

| 维度 | 用例方向 |
|---|---|
| A 创建/复用 | 默认 probing；goal trim；同 goal 进行中复用同 id；completed 后新建；reuse=false 强制新建；空 goal throw；骨架 zod 兜底（concepts 引用悬空剔除、成环边剔除不 throw） |
| B 读取/摘要 | get 未命中 null；list 全量/status 过滤/进行中缺省；summary 进度计数（skipped 计入 done_concepts）；next 四阶段顺序 |
| C 状态机 | 合法链全走通；非法转移（completed→active、probing→paused、probing→completed）throw；终态锁定 |
| D 推进 | start；prerequisite 置位三分支；task_done 逐个→概念完成；依赖未完成的概念不可为 next；skip_concept 解锁下游；全部完成→自动 completed |
| E 持久化 | 跨实例读回一致；原子写无 tmp；损坏→备份+空档不 throw |
| F git | autoCommit 跟踪 learning-plan.json |
| G 并发 | 并发 create/advance 串行不丢（runExclusive） |

### 4.4 增量 3 完成记录

- [x] 用例全绿：**47/47**（功能 27 + 评审 REVIEW 20）；tsc 0 错
- [x] 评审（agent_7f1ec44c）：21 怀疑点，**7 实锤 bug 修复**（复用清零进度 / updatePlan 绕状态机 / 终态推进放行 / 零任务死锁 / 空骨架自动完成不对称 / 备份失败静默覆盖 / 终态初始 status）+ 1 测试 bug（A7 三元优先级）；反向回退验证 9 失败复现
- [x] smoke：全绿（仅预存 llm-logging-fetch），证据 milestone-smoke-3.log
- [ ] commit hash：见 git log（本次提交）
- 记录未改：跨 plan 自动 pass（编排层职责）；重复概念 id（schema 未禁）

## 6. 增量 4：learning-tools 七工具装配（进行中，2026-08-23 开始）

### 6.1 文件与装配

- 新 `packages/backend/src/agents/learning-probe.ts`：出题/判定两个 LLM helper（streamText + extractJSONObject + zod + fallback 永不 throw；**出题失败→fallback 标记（Agent 聊天问降级）；判定失败→isFallback 由工具报 error（不乱写档案）**）
- 新 `packages/backend/src/agents/tools/learning-tools.ts`：`makeLearningTools(ctx)` 七工具
- `tools/context.ts`：ToolContext + `learningPlanService?: LearningPlanService`、`learningModelOverride?: unknown`
- `tools/index.ts`：共享 `new LearningPlanService(mapService)` 注入 ctx；createAgentTools 第 11 参 `learningModelOverride`；merge learning tools

### 6.2 七工具要点

| 工具 | 输入 | 行为 | 元数据 |
|---|---|---|---|
| decompose_learning_goal | goal | 画像取 studentLevel（user>inferred）+ knownConcepts（depth2 树 mastery=mastered 名单）→ decomposeLearningGoal → data 透传 goal_scope/骨架 | readOnly |
| probe_concept_mastery | concepts[]、plan_id? | depth2 分流：mastered→known_pass；weak/learning→known_gap（近测防重由派生 mastery 天然成立）；unknown/无叶→出题（≤6 题）；plan_id 匹配 prereq 置 active；LLM 失败→fallback:true | 非 readOnly（写 plan 状态） |
| assess_probe_answers | submissions[]、subject、plan_id? | LLM 逐条判定（对=mastered/错=weak/模糊=learning/自述未学=learning+note）→ recordProbeEvidence；plan_id：mastered→prereq done、其余留 active；LLM 失败→success:false 不写档案 | mapDirty |
| create_learning_plan | goal、goal_concept?、overview?/prerequisites?/concepts?/applications?、reuse? | 无骨架→单概念默认 [intro,exercise,quiz] 三任务；service.createPlan；返回 plan_id/status/next/progress | 非 readOnly |
| advance_learning_plan | plan_id、action{type,...} | service.advancePlan 透传；错误 success:false | 非 readOnly |
| get_learning_plan | plan_id | service.getPlan | readOnly+silent |
| list_learning_plans | status?[] | service.listPlans | readOnly+silent |

### 6.3 正交用例（22，文件 `src/agents/learning-tools.test.ts`）

A 装配(1)：七工具齐全 B decompose(4)：suitable 透传/knownConcepts 注入/studentLevel 注入/too_broad/无配置报错(5) C probe(6)：出题/mastered 跳过/weak 记 gap/plan_id 置 active/LLM 失败 fallback/空 concepts(6) D assess(4)：落盘+per_concept/mastered→done/LLM 失败不写/缺 subject E create(3)：完整骨架/复用/默认三任务 F advance(1)：start+非法转移 G get/list(2) H 元数据(1)

### 6.4 增量 4 完成记录

- [x] 用例全绿：**44/44**（功能 22 + 评审 REVIEW 22）；回归 tools 68/68、learning-plan-service 47/47、planner 49/49；tsc 0 错
- [x] 评审（agent_6128c339）：13 实锤缺陷修复（**含生产主路径崩溃：同 goal 复用+decompose 无 tasks 骨架二次 create 必 TypeError**；空/重复概念归一、漏判暴露 missing、done 前置不回退、action 白名单、status 幻觉报错、服务缺失优雅报错）
- [x] smoke：全绿（预存 llm-logging-fetch + cc4 并发 flaky 隔离 3/3 绿豁免），证据 milestone-smoke-4.log
- [ ] commit hash：本次提交

## 7. 增量 5：入口 prompt 接线 + plans 注入 + 真实 agent flow（✅ 完成 2026-08-23）

- [x] BASE_SYSTEM_PROMPT「学习请求处理准则」区块（红线：不出现字面"学生画像"——撞既有断言，已两次修正）
- [x] AgentContext+plans_summary、buildAgentContext/refreshAgentContext 注入、buildSystemPrompt「当前学习计划」区块（>5 plan 溢出提示）
- [x] 真实 agent flow：`learning-entry-guidance` 用例（已录制回放 1/1）——**真实 LLM 对"我想学数学"正确走 decompose→too_broad→引导细化不建计划**（模型回复含 6 个候选方向，行为远超预期）；SSE 工具名在事件顶层 `tool_name`（非 data 内）
- [x] 评审（agent_9140f2e2）：修 1 缺陷（>5 plan 无溢出提示）+5 回归；context 44/44、tsc 0、回归 112/112
- [x] smoke：全绿（仅预存 llm-logging-fetch），证据 milestone-smoke-5.log
- [x] commit hash：本次提交（增量 5）

**记录的后续跟进项（评审报告不改，超增量范围）**：
1. `agent-flow.ts` 两处 `refreshAgentContext` 调用传 `toolName=undefined` 且仅在 mapDirty 步刷新 → `LEARNING_WRITE_TOOLS` 分支产线不可达（同 turn create 后 prompt 不刷新；影响小：工具返回值自带状态 + 跨 turn buildAgentContext 兜底）。后续在 agent-flow 传 toolName 即可激活。
2. 预存测试缺陷：`llm-logging-fetch`（mock 替换无效真发请求）、`cross-func-c1`/`cc4` 全量并发偶发。
3. 09 文档 §12 修订清单尚未回填到 00-08 各文档（设计批准后的同步工作）。

## 5. 续作指引（新 session 从这里读）

1. 读 `docs/profile/09-学习意图入口与前置诊断设计.md`（设计）+ 本文档
2. 查 §0 状态表定位进行中的增量；查该增量小节的「完成记录」勾选情况
3. 未完成的步骤从对应 Step 继续：测试文件在 `packages/backend/src/services/profile-service.test.ts`（增量1）/ `packages/backend/src/agents/learning-planner.test.ts`（增量2）
4. 测试全绿后：跑 `node scripts/test.mjs smoke` → commit（含 `[测试:smoke:passed]`）→ 更新本文档 §0 表
5. 全部完成后：本表可作为存档保留或删除（plan/tmp 惯例）
