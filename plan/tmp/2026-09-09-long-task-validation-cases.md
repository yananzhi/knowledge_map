# 长程任务验证 Loop · 5 用例设计报告（待 review，第三版·剧本级）

> 日期：2026-09-09 ｜ 状态：设计稿，用户批准后才进入"跑→分析→修→重跑" Loop ｜ 本 session 止于此报告，不写实现代码
> 基线：dev 干净，B0→B4 + B-fix + DEV 双案已合入。长程已是 Skill（`activate_skill` 自主激活，后台 Job），`batch_mode` 为隐藏 fallback，C 系列（引导式迁移）未开始。
> 第三版变更（review 意见落实）：① 页数加量——必跑 19 页 + 可选 7 页（这些用例平时不跑，跑一次就要看出真实长程的成色）；② hint 对照——V1/V4b-1 去掉"后台统一执行"式提示，测纯体量自然触发；V2 保留 hint 做参照组（详见 §1.6）。

## 0. 设计依据（约束引用，不重复展开）

- `plan/Agent核心流程重构/总体方案-v1.md`（三层架构 + 两级循环 + Skill 间只经数据契约通信）
- `plan/Agent核心流程重构/长程Skill纵切计划.md`（B0→B4 切片边界，旧开关双轨）
- `docs/架构/TaskBatch并发与状态机设计.md`（I1–I5 铁律、转移表、§8 测试门；下文引用如"I5""R1"均指此文）
- `docs/node-id约束.md`（`math2` 风格合法，`-2` 非法）
- `docs/核心交互设计/长程任务与引导式学习融合分析.md §4`（8 条冻结需求，见 §7 对照表）
- 已知坑位（交接 §5）：#1 run1 对冲直建 ｜ #2 Skill 路径无 `batch_*` SSE（Phase 5 缺口，预期内）｜ #3 58 录制过期（无关）｜ #6 e2e 需种子用户
- 现有 harness 形状（实现时复用，不另造）：mock 件仿 `skill-batch-flow.test.ts`（`TestContext.initUser` + 建活跃会话 + `MapService` 建 seed 节点 + `createMockModel` + `collectSSEEvents` + `queryBatchJob` 轮询）；真机件仿 `42-skill-batch-flow-real.test.ts`（`resolveRealLLMConfig` + `ConfigService` 写 real-llm + `executeAgentFlow({skillBatch:true})` + 90×10s poll，真机 poll 上限按本版页数放宽，见各用例）。

## 1. 通用执行契约（5 用例共用，Loop 逐轮复用）

### 1.1 用例编号与一句话

- V1 纯批量建页：6 介绍页，**无 hint**，自然触发基线。
- V2 依赖拓扑：1 主页 + 4 子页，**有 hint**，`dependsOn` 有序派发 + 挂接。
- V3 失败重试：V3a mock 确定性失败→rerun→成功；V3b 真机复用 V1 批次做 rerun-after-terminal。
- V4 取消：V4a mock 确定性定时 cancel；V4b 真机 8 页批次（**无 hint**）外部 cancel + 新 turn 取消选路取证。
- V5 引导式+长程组合：V5a 纯函数 spec 生成；V5b mock 引擎跑批+回填；V5c 可选真机链（约 7 页）。

### 1.2 harness 落点（review 确认项 ⑧）

- mock 件：`packages/backend/src/agents/vN-*.test.ts` 或 `orchestrator/vN-*.test.ts`（就近放被测模块旁）。
- 真机件：`packages/backend/src/test-real/vN-*-real.test.ts`。
- 新测试文件必须登记 `scripts/smoke.manifest.json`（铁律）；真机 prompt 逐字锁定，改措辞 = 改选路输入，须重审。
- "gag"要求（每轮修完跑同一 5 用例）靠自动化 harness 保证，不靠手工聊天。

### 1.3 隔离、串行、429

- 每个用例独立 `TEST_DIR=data-test-vN-{pid}`，`removeDirWithRetry` 清理；不用 DEV 目录跑验证。
- 真机用例串行，禁止并行；turn 间隔 20s+；429 时 backoff 60s 后续跑，不记 fail。

### 1.4 零瑕疵分级

- **FAIL**：白名单外 warn+ 日志；预期外失败 task；非法状态转移；node-id 非法；对冲直建；断言红；ROUTING finding（§1.6）。
- **INFO（预期内，不记问题）**：Skill 路径无 `batch_*` SSE（坑位 #2）；58 录制过期致 mixed-cache 真调（坑位 #3）。
- **WHITELIST（用例内逐条声明）**：V3b 的 `batch-control: rerun 改盘成功但批次未运行`；V4 的取消 report；V3a 的注入失败。
- **FLAKE 协议**：真机抖动重跑一次定级；两次同现象才记 finding；定级附 traceId + batchId + 会话证据。

### 1.5 全局观察清单 O1–O11（每用例逐项填，"期望"列在各用例内具体化）

| # | 观察项 | 采集方法 |
|---|---|---|
| O1 | 工具序列 | SSE `tool_call_start` 序列 + 会话 `tool_results` |
| O2 | 任务树终态 | `tasks/{batchId}.json` 全文 + `queryBatchJob` 计数 |
| O3 | 页面落袋 | `map.json` diff + `nodes/{id}/node.json` + html 非空 |
| O4 | 失败清单形态 | failed task 的 `result.report` + 聊天侧汇总文本 |
| O5 | trace 可读 | `traces/{traceId}.log`（`skill_continue`→`done`）；batch 文件 `traceId` 字段串联；raw-logs 同会话归档 |
| O6 | debug 页 | `GET /api/debug/batches/:userId`：`{batchId,status,concurrency,taskCount,tasks[{id,parentId,type,status,label(=spec.description),attempt,childIds,reportSummary(前200),startedAt,completedAt}]}` |
| O7 | 日志 warn+ | batchId/traceId grep；白名单外零容忍 |
| O8 | 转移合法 | 由 O2 重放转移序列，对照转移表（R1/R2 例外标注） |
| O9 | node-id 合法 | 新 id 全过 `NODE_ID_RE` |
| O10 | SSE 形状 | run 数/消息数/done 数；无 `batch_*` = 预期内 INFO |
| O11 | 耗时/token | planner/subAgent 调用数、轮询时长、429 次数 |

### 1.6 hint 对照设计（本版新增：回答"去掉提示语还能不能触发长程"）

此前 42 号与 e2e 的 prompt 都带强 hint（"由后台批量任务统一执行"/"批量生成"），触发率高可能是提示语喂出来的，不是模型真学会了看体量。本版把 hint 做成对照变量：

| 用例 | 页数 | hint | 考察问题 |
|---|---|---|---|
| V1 | 6 | **无**：只说"六个主题各生成一个介绍页"，不提批量/后台/统一执行 | 纯体量能否自然触发 batch（manifest 写"3 个以上"用 batch，是否兑现） |
| V2 | 5 | **有**："用批量任务…由后台批量任务统一执行" | 有 hint 的触发率参照组（兼拓扑不断言 routing） |
| V4b-1 | 8 | **无**：只说"八个主题各生成一个介绍页" | 大体量无 hint 触发 + cancel 窗口（一箭双雕） |
| V4b-2 | — | "批量"关键词（`停下刚才的批量任务`） | 取消意图选路 |
| 历史参照 | 42 号 3 页（有）/ e2e 14 页（"批量生成"，弱 hint） | — | 跨轮对比基线 |

判定口径：

- 无 hint 用例（V1/V4b-1）未走 `activate_skill(batch)` → **ROUTING finding，FAIL 级**（manifest"3 个以上"形同虚设，需修 manifest 描述或 instructions，与"LLM 自主决定"的架构目标直接相关）。
- 有 hint 用例（V2）未激活 → 同级更严重（连喂到嘴边都不吃）。
- 无 hint 下走了激活但又直调 `create_node` 建页（坑位 #1）→ **ORCHESTRATION finding，FAIL 级**（激活与执行脱钩）。
- 方法学注记：各用例主题不同，跨用例对比是次要证据；主要证据是**同一 prompt 逐轮的激活稳定性**（Loop 跑 3 轮，V1 三轮都激活才算稳）。

---

## 2. V1 纯批量建页（自然触发基线，无 hint，6 页）

### 2.1 目标与背景

双重目标：① Skill happy path 基线（V2/V3b/V4b 以"V1 本轮绿"为前提，V1 红则停跑）；② **自然触发试金石**：6 页体量、不给任何"批量/后台"暗示，看模型是否按 manifest 自主进 batch。这是用户点的关键考察项。

### 2.2 前置条件（精确 seed，照抄 42 号已验证形状）

1. fresh 用户 `u1`：`TestContext.initUser("u1", [{id:"math",label:"数学"}])`。
2. seed 3 节点：经 `MapService.addNode("u1","math",{id:"node-a"|"node-b"|"node-c"})` + `addHtmlFile` 各一最小 html（必须走 MapService 入树 + 建活跃会话，否则 assistant 消息无处持久化）。
3. LLM：`ConfigService.addLLMConfig("u1","real-llm",{realCfg 全字段, max_tokens:16384})` + `setActiveLLM`。
4. 调用：`executeAgentFlow({userId:"u1", userMessage:PROMPT_V1, dataDir:TEST_DIR, llmConfig:{}, skillBatch:true})`，收全量 SSE。

### 2.3 输入（逐字锁定，无 hint 版）

```
为光合作用、呼吸作用、蒸腾作用、细胞分裂、遗传变异、生态系统六个主题各生成一个介绍页（只要介绍页，不要练习题）。
```

措辞说明：与 42 号同句式但**删掉尾缀"由后台批量任务统一执行"**，且全句不出现"批量/后台/任务/统一执行"任一词；"只要介绍页，不要练习题"保留（它是 scope 锁，不是触发 hint）。6 主题均为生物目录下概念，parent 大概率收拢 math，挂接判定简单。

### 2.4 执行流程（剧本）

```
用户turn ──► run1（工具仅 activate_skill＋Core）
  ① 期望：LLM 调 activate_skill(skill="batch") → 工具卡片"已激活"
     反例A（ROUTING）：无任何 activate → 直接文本/单页工具 → 本用例 FAIL 级 finding
     反例B（ORCHESTRATION）：activate 后又直调 create_node×N → 坑位 #1 实锤，FAIL
  ② run1 收尾文本 → assistant 消息#1 持久化
  ③ 委托点检测到激活 → yield* run2（载 start/query/cancel，拼 BATCH instructions）
run2 ──► LLM 调 start_batch(user_request=原话) → 立返 batchId
  ④ run2 收尾文本 → assistant 消息#2 → 单 done（SSE 结束，后台 Job 继续）
后台 ──► planner turn 写 6 spec → 并发派 page-gen×6（concurrency 默认 2）→ reviewing → finalize → completed
harness ──► poll queryBatchJob（10s 间隔，上限 20min，6 页放宽）→ 到 completed/failed 停表
```

### 2.5 生成页面清单（期望内容）

- 6 个介绍页：光合作用/呼吸作用/蒸腾作用/细胞分裂/遗传变异/生态系统，每主题 1 页。
- 类型全 `page:intro`（`constraints.node_type`）；`htmlFilename` 为 `{nodeId}.html`。
- nodeId 由 planner 定，不断言具体值，只断言：新增节点数==6、O9 全过、入树（`map.json` 含 6 新 entry，`nodes/{id}/node.json` + html 存在且非空）。
- scope 卡死：`total != 6` 或出现 `page:quiz/exercise` 即 FAIL（LLM 自加戏）。

### 2.6 观察清单（逐项期望 + 反例）

- O1：序列含 `activate_skill` → … → `start_batch`；`start_batch` 之前无 `create_node`。反例见 §2.4 分级。
- O2：`status==completed`，`completed==6（+root 终态化）`，`failed==0/interrupted==0`；转移重放 `planning→running→reviewing→completed`。
- O3：见 §2.5；抽查 2 页 html：标题与主题相符、无跨页跳转死链（acceptance 禁"跳转到 X 页"，BATCH instructions 约束回归）。
- O4：无失败，聊天侧无失败清单段落（出现"失败"字样即 FAIL，需根因）。
- O5：trace 含 `skill_continue(skills:["batch"])` → `done`；`done` 的 `trace_id` == batch 文件 `traceId`。
- O6：debug 页该 batch `status:completed`，6 task 全 `completed` 且各有 `reportSummary`，`attempt` 全 0。
- O7：白名单外零 warn。
- O8：root 随 batch 终态同步终态（`root:running` 残留即 FAIL）。
- O9：6 新 id 全过 `NODE_ID_RE`。
- O10：user 1 条 + assistant 2 条 + 单 done；无 `batch_*` 事件（INFO 预期内）。
- O11：记录 planner 调用数、page-gen×6 时长分布（6 页的并发效率：concurrency=2 时 wall time 应显著小于串行）、poll 时长、429 次数（供 V4b-1 窗口估算用）。

### 2.7 通过标准

§2.6 全绿 + 自然触发成立。任一 FAIL 即停跑（基线坏或 routing 缺口，都是先修项）。

---

## 3. V2 依赖拓扑（1 主 + 4 子，有 hint，5 页）

### 3.1 目标与背景

41 号验证的是**引擎直调**（`runOrchestrator` + "太阳系行星"）：planner 写对 `parentId`、行星挂主页、`styleSpec` 透传。V2 把同一拓扑搬到 **Skill 路径**并加量到 1+4：`activate→start_batch→后台 planner 写 dependsOn→有序派发`。本用例带 hint（触发不是考察点，拓扑才是），与 V1 形成有/无 hint 参照。

### 3.2 前置条件

1. fresh 用户 `u1`：`initUser("u1", [{id:"science",label:"科学"}])`（同 41 号）。
2. 建活跃会话；**不 seed 行星节点**（节点由 planner 建，seed 会干扰 parent 判定）。
3. LLM 配置同 V1；调用 `executeAgentFlow({..., skillBatch:true})`。

### 3.3 输入（逐字锁定，有 hint 版）

```
用批量任务先建一个"太阳系行星"知识主页，再建水星、金星、火星、木星四个行星介绍页挂在主页下（行星页依赖主页先完成），由后台批量任务统一执行。
```

措辞说明：hint 拉满（"批量任务"开头 + "后台统一执行"结尾）→ 本用例若还不激活，定级比 V1 高一档。"先建…再建…挂在主页下（依赖主页先完成）"三重依赖表述诱导 `dependsOn`；4 行星让"子页并行"可观测（2 行星时并行证据弱）。

### 3.4 执行流程（剧本）

前半同 V1（run1 激活→run2 start）。后台段是重点：

```
后台 planner turn：写 spec×5：
  task-main：type=page-gen, inputs={nodeId=<主id>, parentId="science"}，无 dependsOn
  task-mercury/venus/mars/jupiter：inputs={nodeId=<行星id>, parentId=<主id>}，
    dependsOn=[task-main]（边数恰 4，见 §3.5）
派发：task-main 先跑（pending→running→completed）→ 4 行星变可派发（concurrency=2，两批并行）
收尾：reviewing → finalize → completed
harness：poll 至终态（上限 20min）→ 读 batch 文件做时序/挂接断言
```

### 3.5 生成页面清单（期望内容）

- 主页 1（"太阳系行星"知识主页，`page:intro`，`parentId==science`）+ 行星介绍页 4（水星/金星/火星/木星，各 `page:intro`，`parentId==主nodeId`），共 5 页。
- spec 层：`dependsOn` 边恰 4 条（每行星→main）；`constraints.node_type` 全 `page:intro`；`htmlFilename` 与 nodeId 一致。
- 落袋层（A 系列回归）：主节点 `children` 含 4 行星 id；行星 `parent` == 主 id。

### 3.6 观察清单（增量部分；O1/O4/O5/O6/O7/O9/O10/O11 同 V1 口径，计数改为 5）

- O1：`activate_skill` 必须出现（有 hint 还不激活 = 最高档 ROUTING finding）。
- O2 时序：`task-main.completedAt` < 4 行星各自 `startedAt`。**反例 FAIL**：任一子页先于主页完成。
- O2 并行（INFO 非阻塞）：4 行星 `[startedAt,completedAt]` 窗口重叠情况记录（concurrency=2 下应呈两批；串行只记录不卡，防 flake）。
- O2 透传（B2/B3 回归）：≥1 task 的 `constraints.styleSpec` 非空。**反例 FAIL**：全空。
- O8：转移重放（含 reviewing 内 retry 回路 `reviewing→running→reviewing`，R2 标注）；终态 `completed`，root 终态化。
- O3：`map.json` diff 恰新增 5 entry；无孤儿页。

### 3.7 通过标准

§3.5 三层（spec 边、时序、挂接）+ 透传全绿；O1 有激活。并行形态仅 INFO。

---

## 4. V3 失败重试（rerun）

### 4.1 目标与背景

覆盖 I5 的唯一合法出口（终态→rerun→pending→running→…）和 R1 现状语义（rerun 把 batch 翻回 `running`；终态批次无运行中 Orchestrator 时悬空 + warning）。真机"恰好失败一个 task"不可控，拆两半：V3a mock 确定性失败（必绿项，秒级）；V3b 在 V1 的真批次上做 rerun-after-terminal。

### 4.2 V3a（mock，0 token）前置与流程

1. 前置：fresh 用户 + `createBatchRecord`（planning 落盘）；planner mock 按固定剧本写 2 个 `page-gen` spec（`write_subtask_spec`×2 + `dispatch_pending`，仿 `plannerMock()` 形状）；subAgent mock 对 `task-x` 返回失败结果、对另一 task 返回成功（失败注入只用 `createMockModel` 现有失败形态，禁止为用例新增 mock 语义）。
2. 跑 `runOrchestrator`（或 `startBatchJob` + poll）至终态：期望 `completed` 且 `failed==1`（失败不阻塞整体；WHITELIST：这 1 个失败是注入的）。
3. 调 `POST /api/debug/batch-control/:userId/:batchId/rerun/task-x`：期望 `{ok:true, rerun:true}`；读文件断言 task-x 回 `pending`、`attempt+1`、`result` 已清空（`undefined`）、`batch.status==running`。
4. 切 subAgent mock 为全成功 → 经 resume/重派（实现时 pin 定与线上同源的入口）→ task-x `completed` → batch 回 `completed`。
5. O8 重放：`failed→pending→running→completed`（经 rerun 的合法出口）；**反例 FAIL**：直跳 `failed→completed`（禁令违反）或 `attempt` 未递增或 `result` 残留。

### 4.3 V3b（真机，复用 V1 批次，成本 +1 页）流程

1. 取 V1 本轮 completed 批次（6 页），挑第 1 个非 root completed task。
2. 调 rerun：**期望现状行为** `{rerun:true, warning:"…无运行中 Orchestrator…"}` + `batch.status==running` + task 回 `pending`（`attempt+1`）。O7 的 `batch-control: rerun 改盘成功但批次未运行` 进 WHITELIST。
3. 通过线二选一（review 确认项 ③）：(A) 到 warning 即止，记"warning-only（R1 缺口备案）"；(B) pin `resume.ts` 同源入口手动重派，poll 至 `completed`（+1 页 token）。推荐 A 先行。

### 4.4 V3 观察清单要点

- O4：V3a 的失败 report 走转译表口径（禁 JSON 原文漏出）；V3b 无新失败。
- O6：debug 页 task-x 的 `attempt` 由 0→1，`reportSummary` 先消失（pending）后更新（选 B 时）。
- O2/O8：两段终态序列留档（失败段 + 重跑段）。

---

## 5. V4 取消（cancel）

### 5.1 目标与背景

覆盖 cancel 语义三件套：非终态→`failed`（任务全 `failed`，一次临界区）、终态 cancel 幂等成功（零写入）、cancel 落 `failed` 重启不复活。V4b-1 用 8 页**无 hint** prompt：一箭双雕——大体量自然触发证据 + 足够长的 cancel 窗口。

### 5.2 V4a（mock）流程

1. 3 task 批次；subAgent mock 首 task 门控阻塞（不放行就不返回，用可控门控，不用 sleep 猜时序）。
2. `startBatchJob` → poll 到 `running`（门控期读盘验证：`status==running`，P1 结论回归）。
3. `cancelBatchJob` → 断言 `{status:"failed", alreadyTerminal:false, cancelledTasks==非终态任务数}`；阻塞 task + 排队 task 全 `failed` 且 `result.report=="用户取消（cancel_batch），未执行"`；已 completed task（若有）不动。
4. 二次 cancel → `{alreadyTerminal:true, cancelledTasks:0}` 且 `updatedAt` 不变（零写入证据）。
5. 走 scanForResume/resume 入口 → failed 批次被跳过（**反例 FAIL**：复活为 running/pending）。

### 5.3 V4b-1（真机机制，8 页无 hint）流程

1. fresh 用户 + math 根；Prompt（逐字锁定，无 hint 版）：
```
为细胞、组织、器官、系统、生物体、神经调节、激素调节、免疫八个主题各生成一个介绍页（只要介绍页，不要练习题）。
```
（8 页 ≈ V1 的 1.3 倍体量，窗口更长；concurrency 不指定，LLM 定——见确认项 ④。O11 记录 V1 的实测并发效率，用来预估本用例窗口。）
2. O1 先行判定：无 hint 8 页是否激活（V1 的 6 页对照组；两案互为重复证据）。
3. 激活后 `start_batch` 返回 → poll 到 `running` 且至少 1 task 非终态 → 经 debug/API 调 cancel（不等 LLM，自己动手，定时确定）。
4. 断言同 V4a §5.2 第 3–5 步（含二次幂等 + resume 跳过）。
5. O4：run2 早已 done，汇总文本不强求 LLM 自动产出（现状无自动追加，见 §7），以 debug 证据 + batch 文件为准。

### 5.4 V4b-2（取消选路取证，非承诺项）流程

1. 在 V4b-1 的批次（已 failed）所在会话发新 turn（逐字锁定）：`停下刚才的批量任务`。
2. 记录：是否 `activate_skill(batch)` → run2 是否调 `cancel_batch(batch_id=历史id)` → 结果是否为 `already_terminal:true` 的幂等成功。
3. **走不走都是有效发现**：走到且幂等成功 = 加分；没激活/调错工具 = manifest cancel 意图缺口 finding。裸"停下"二字不验（属已知选路边界）。

---

## 6. V5 引导式+长程组合（prebuild 现状链路）

### 6.1 目标与背景

C 系列 Bridge 不存在，V5 只做：① 证明现有 `learning-prebuild-service` 链路在 Skill 重构后没被带崩；② 把 §4 八条的"已实现/未实现"钉死（见 §7）。85 号用例（两步真机：`我想学直角三角形`→`计划没问题，全部页面都提前建好吧`）是 V5c 的 fixture 思路来源。

### 6.2 V5a（纯函数，0 token）fixture 与流程

Fixture 计划（harness 内构造 `LearningPlan` 对象，不调 LLM）：

- concept `c1` 直角三角形：tasks `[intro, exercise, quiz]`，`depends_on: []`。
- concept `c2` 勾股定理：tasks `[intro, exercise]`，`depends_on: [c1]`。
- concept `c3` 勾股定理应用：tasks `[intro]`（与 c2 同 slug，**故意重名练去重**），`depends_on: [c2]`。
- application `a1` 测量旗杆高度（status 待办）；extension `e1` 勾股数（status 待办，`relates_to: [c2]`）；另含 1 个 `review` 型 task（应被跳过）。
- resolvers（确定性注入）：`slugOf = {直角三角形:"right-triangle", 勾股定理:"pythagorean", 勾股定理应用:"pythagorean", 测量旗杆高度:"flagpole", 勾股数:"triples"}`；`parentIdOf = 全 "math"`。

调 `planToSpecsWithSlots(plan, {scope:"full", resolvers, skipFilled:true})`，期望：

- spec 数 = 3(c1) + 2(c2) + 1(c3) + 1(a1) + 1(e1) = **8**（review 跳过；probe 结构上不存在 task_type 映射，天然除外）。
- kind/node_type：c1-exercise → `page:exercise`，c1-quiz → `page:quiz`，其余 → `page:intro`（逐条对 `TASK_NODE_TYPE`）。
- dependsOn：c2-intro → [c1-intro 的 nodeId]；每条 exercise/quiz → [本概念 intro]；a1 → [全部 intro]；e1 → [c2-intro]。
- nodeId：`right-triangle-intro`、`pythagorean-intro`…；c3-intro 与 c2-intro 同 slug → 去重为 `pythagorean-intro2`（**`math2` 风格；出现 `pythagorean-intro-2` 即 FAIL**）；逐 id 过 `NODE_ID_RE`。
- `htmlFilename == {nodeId}.html`；`acceptanceCriteria == ["节点已创建","HTML 文件已生成"]`；slots 与 specs 1:1 且 `slot.node_id == spec.inputs.nodeId`。
- 幂等：全部 slot `node_id` 回填进 plan 后二次调用 → 产出 0 spec（`skipFilled`）。

### 6.3 V5b（mock 引擎，0 token）流程

1. V5a 的 8 spec → mock planner 原样写 spec（或直灌 batch）→ mock subAgent 全成功 → `completed`，8/8。
2. 模拟回填：按 slots 把 `node_id` 写回 plan（`task.node_id`/`entry.node_id`/`app.node_id`/`ext.node_id`），断言槽位全回填、无空位。
3. 失败取证（另起一批，1 task 注入失败）：batch `completed` 且 `failed==1`；取证 O4 现状形态（batch report 内清单；**无自动聊天追加——记录为 C 系列缺口，不判 fail**）。
4. O6 取证面板现状：`resolvePlanLinks` 读时行为只记录（占位「生成中」未做，不判 fail）。

### 6.4 V5c（真机可选，约 7 页，token 审批见确认项 ⑤）流程

mini 计划"学勾股定理"（3 concept：直角三角形/勾股定理/三角函数初步，各含 intro + exercise，另 1 application）：冻结快照 → `planToSpecsWithSlots(scope:"full")`（`slugOf` 由 LLM 给或 `sanitize` 回落，记录实际来源）→ `startBatchJob` 真跑（concurrency 2）→ poll completed（上限 20min）→ 回填 → O3（页面落袋约 7 页）+ O9（id 合法）+ O4（若有失败，形态取证）。V5a/V5b 全绿且用户批 token 才跑。

---

## 7. §4 八条现状对照（V5 取证口径，防 Loop 越界）

| §4 条 | 现状 | V5 动作 |
|---|---|---|
| 1 触发确认（默认全量） | Bridge 未建，无此入口 | 越界不验 |
| 2 一页一任务；诊断卷除外 | `planToSpecsWithSlots` 已实现 | V5a 断言数量/跳过规则 |
| 3 冻结语义 | 快照形状 P2 探通，持久化 Decision 未建 | V5a 只验快照→spec 纯函数 |
| 4 占位「生成中」 | 未做 | 只记录面板现状，不判 fail |
| 5 并发复用、无熔断 | orchestrator 现状 | V5b/c 复用默认并发 |
| 6 真删除废弃 | 未做 | 越界不验 |
| 7 失败继续+自动追加清单 | 自动追加未做 | V5b 取证 payload 形态，不判 fail |
| 8 node_type 经 constraints 透传 | 已实现 | V5a 逐 task 断言 |

## 8. 执行顺序与预算

```
V3a → V5a → V5b → V4a（mock，分钟级，0 token）
→ V1（真机 6 页无 hint，10–15min）→ V3b（复用 V1，+1 页，需确认项③选 B 才跑重派）
→ V2（真机 5 页有 hint，10–15min）→ V4b-1（真机 8 页无 hint，15–20min）→ V4b-2（1 turn）
→ V5c（可选，约 7 页，15–20min）
```

真机总量：必跑约 **19 页** + 可选 7–8 页；单轮 Loop 预估 60–90min（含轮询）；V1 红则停跑。页数是有意加量的：这些用例平时不跑，跑一次就要看出真实长程的成色（并发效率、长尾 task、挂接漂移在 3 页小批量里都藏得住）。

## 9. 需要用户批准的事项（review 门控清单）

1. V1/V2/V4b-1/V4b-2 prompt 逐字稿（§2.3/§3.3/§5.3/§5.4）是否批准，含无 hint 措辞与主题。
2. hint 对照矩阵（§1.6：V1 无 / V2 有 / V4b-1 无）是否批准；ROUTING finding 的 FAIL 定级是否接受。
3. V3 失败注入 mock-first 是否接受。
4. V3b 通过线：(A) warning-only 备案 vs (B) 必须重派至 completed（含 pin resume 同源入口工作）。
5. V4b-1 用 8 页撑窗口、不强制 concurrency 是否接受；强制需新增测试穿透口径（代码改动）。
6. V5c 真机 token 是否批准；是否复用 85 号 fixture 思路。
7. V4b-2 措辞`停下刚才的批量任务`是否批准；裸"停下"不验是否接受。
8. V2 并行窗口 INFO 非阻塞是否接受；harness 落 `test-real/v*.test.ts` + mock 件 + `smoke.manifest.json` 登记是否批准。批准后下一 session：写 harness → 空跑框架 → 逐用例 Loop。

## 10. 本报告不承诺项（防误解）

- 不含 C 系列任何实现；§4 中 1/4/6/7 的自动化是 Bridge 工作，V5 只守现状 + 取证。
- V3b-(B) 的 resume 入口、V3a/V4a 的 mock 失败/门控形态，实现时按 `mock-llm.ts`/`resume.ts` 现有能力拼装，不编造。
- 进度面板 Skill 路径 SSE（坑位 #2）不在验收内，属 Phase 5 缺口，只记录不修（修即扩 scope，另立项）。
