# bug：长程任务 8 个子任务批量失败（数字段 nodeId 被拖到派发才拒）

> 现场：线上 debug 服务器 `http://180.76.60.240:5173/debug`，批次 `batch-91470_uqaydg`
> 日期：2026-11-04（UTC 时间，下同）
> 结论：**不是模型能力问题，也不是 LLM 超时**。planner 按用户「1→8 顺序」把章节序号写进
> nodeId 的连字符段（`liq-atm-01-…`），违反 Node ID 约束；而 `write_subtask_spec` 写时不校验
> nodeId 格式，非法 spec 静默入批，直到派发前守卫才逐个标 failed——8 个任务在同一秒内秒败，
> planner 要等整批跑完进 Review 才能重写，白等约 9 分钟。

---

## 0. 生产复现与结果（2026-11-04 深夜，修复上线后）

- 部署：`dab8a02f`（`release_script/deploy.sh`）→ 生产 build commit 已核对。
- 回滚：`POST /api/history/default/revert-to {commitHash:"257feb8"}`（`pre-prompt` 快照），
  生产数据从 503 节点回滚到任务前，`intro10` 恢复为 144KB 原页面。
- 浏览器重放：Playwright 打开 `http://180.76.60.240:5173/`，localStorage 选中 `intro10`，
  输入原始提示词发送 → 新批次 `batch-55543_w7hu3z`（16:31:35）。
- **nodeId 层零失败**：新批次 9 个 page-gen 任务全部使用合法 ID
  （`pressure-two-sources`、`liquid-pressure-depth`…），写时守卫一次都没触发
  （生产日志 `nodeId 格式非法拒绝` 计数 = 0，说明 planner 直接写对了）。
- 交付结果（已核对）：`plan-pressure-buoyancy` 下新增 9 个 `page:intro` 页面
  （49–63KB，含 LaTeX、前置提示、计时器、桌面宠物），旧 `intro10` 已删除，
  `pressure-routes-summary` 下 3 个 `create_link_node` 引用卡。
  地图节点数 501 → 513（9 页 + 3 引用卡），无重复/孤儿。

### 残余问题（第二类 bug，与 nodeId 无关）

批次最终 `failed`，但 9 个页面全部交付。失败来自 page-gen 子 agent 的「节点管理」诉求：

- page-gen 工具集里没有 `create_link_node` / `delete_node`，它用 `dispatch_child` 派
  `generic` 子任务去删除 `intro10`、给三页建链接。
- 第一次派发时 `constraints.skill="html-authoring"` → generic 注册表只有 `review-v2`，
  运行时报 `unknown skill "html-authoring"`（2 个任务失败）。
- 重试时 skill 缺失 → 派发前报 `inputs.constraints.skill 缺失`（2 个任务失败）。
- 即便 skill 合法（`review-v2`），generic 子 agent 也只有 `search_bounded/read_bounded/
  read_visual_report/edit_html`，**没有任何地图管理工具**，只能回「工具缺失，未做修改」。
- planner 的 Review 认为「零交付不得 accept」→ 反复 retry，批次进入重试循环；
  最终人工暂停 + 由主 agent（有 `delete_node`/`create_link_node`）完成收尾，再取消批次。

**根因**：批量链路里没有任何角色能执行「删除/移动/链接节点」——planner 只有编排工具，
page-gen 只有建页工具，generic 子 agent 只有只读工具；只有主 agent（聊天轮）有地图管理工具。

**建议修复（未实施）**：
1. `dispatch_child` 写入时校验 `constraints.skill` 必须在 generic 注册表内（fail-fast，
   给出可用列表）——与本次 nodeId 守卫同策略。
2. 明确职责：planner 不把「删除/移动/链接节点」写进批次；批次只建页面，收尾由主 agent
   在批次结束后做（或在 orchestrator 终态回调里触发一次主 agent 收尾动作）。
3. Review 对「工具缺失」类失败标记为不可重试，避免重试循环烧 token。

---

## 1. 事故现场（数据证据）

接口：`GET /api/debug/batches/default?token=…`，首个批次即本次长程任务。

| 任务 | 状态 | attempt | 报告摘要 |
|---|---|---|---|
| `root` | running | 0 | — |
| `page-liq-atm-hub` | completed | 0 | 导览页生成成功（含「自检报告页面加载超时」） |
| `page-liq-atm-01` | **failed** | **0** | `nodeId(非法格式 "liq-atm-01-why-pressure"…)` |
| `page-liq-atm-02` | failed | 0 | `nodeId(非法格式 "liq-atm-02-two-sources"…)` |
| `page-liq-atm-03` | failed | 0 | `nodeId(非法格式 "liq-atm-03-gravity-pressure"…)` |
| `page-liq-atm-04` | failed | 0 | `nodeId(非法格式 "liq-atm-04-confined-pressure"…)` |
| `page-liq-atm-05` | failed | 0 | `nodeId(非法格式 "liq-atm-05-atmosphere"…)` |
| `page-liq-atm-06` | failed | 0 | `nodeId(非法格式 "liq-atm-06-applications"…)` |
| `page-liq-atm-07` | failed | 0 | `nodeId(非法格式 "liq-atm-07-comparison"…)` |
| `page-liq-atm-08` | failed | 0 | `nodeId(非法格式 "liq-atm-08-summary"…)` |
| `page-liq-atm-old-cleanup` | running→completed | 1 | 25 步内反复 self_check/edit_html |

8 个失败任务的报告**完全同构**，只有 nodeId 不同；失败耗时 6–600ms，`attempt` 恒为 0
（说明不是子 agent 跑失败，而是压根没派发出去）。

### 时间线（trace `t_1793804591470_uqaydg`）

| 时间 | 事件 |
|---|---|
| 15:03:11 | 用户请求（session `s_20261104_202044_075_0002`） |
| 15:05:41 | `orchestrator_start`，批次创建 |
| 15:08:32.342–.357 | planner 在**同一个 step** 连发 10 次 `write_subtask_spec`（hub + 8 节 + 清理页） |
| 15:08:41 | `dispatch_pending` |
| 15:08:53 | hub 开始生成（第一个就绪任务） |
| 15:13:10.341 | hub `subagent_end`（16 步，256.6s） |
| 15:14:25.394–15:14:26.187 | **8 个章节页 dispatch→failed，每个 6–600ms** |
| 15:14:26.192 | cleanup 派发（它 nodeId 合法，正常跑） |
| 15:20:56.189 | cleanup 结束，批次进入 `reviewing` |
| 15:22:25.807–.893 | Review 阶段重写 9 个 spec |
| 15:22:35.345–.372 | `retry_task` ×9（attempt→1） |
| 15:22:41 / 15:22:52 | `dispatch_pending` → 9 个任务重新派发并正常跑起来 |

**净浪费**：15:08:32 写入 → 15:22:52 重派 = **14 分钟**；其中 8 个任务本可在写入时 1 秒内
被打回重写。用户侧看到的是「10 个任务里 8 个失败」。

**最终结果（15:54:38 复查）**：Review 改写 nodeId 后重派，8 个章节页**全部 completed**
（attempt=1），加上 hub / cleanup / 一个 `dispatch_child` 派生页共 11 个 completed，
批次进入 reviewing。→ 反证根因就是 8 个 nodeId 字符串本身，生成能力没有任何问题。

---

## 2. 根因链（四层，逐层有代码证据）

### 2.1 触发：章节序号被写成「数字段」

用户要求「其下按学习顺序建 8 个 page:intro 子节点：1 … 8」。planner 生成的 nodeId 形如
`liq-atm-01-why-pressure`。

Node ID 约束（`docs/node-id约束.md:11,18`，唯一正则源 `packages/shared/src/schemas/node-id.ts:18`）：

```
/^[a-z][a-z0-9]*(-[a-z][a-z0-9]*)*$/
```

> 每段必须以**字母**开头，后面可跟数字。`math-2` / `liq-atm-01-…` 非法，应写 `math2` /
> `liq-atm-n01-…`。

planner 提示词旧文案自相矛盾：

- `packages/backend/src/agents/orchestrator/planner-turn.ts:67`（旧）：
  「nodeId：新节点 ID，必须合法（**小写字母+数字+连字符**，如 mercury / solar-system-planets…）」
  ——读起来数字可随意放。
- 只有第 76 行在「练习页难度分册」段落里提了一句「数字段首非法，勿用 -2 风格后缀」，
  章节页场景看不到这条约束。

### 2.2 放大器：写时不校验 nodeId 格式（本 bug 的核心）

`write_subtask_spec` 的入参 schema `packages/backend/src/agents/orchestrator/orchestration-tools.ts:115-128`：

```ts
inputs: z.object({
  nodeId: z.string().optional(),          // ← 只要求 string，无格式校验
  parentId: z.string().optional().refine(parentIdRefine, …),
  …
})
```

执行体只做了 parentId 的两道校验（缺省回退/拒绝 `orchestration-tools.ts:277-334`），
**没有 nodeId 格式校验**。因此 10 个 spec 全部 `success` 入批——任务树里存在这些 nodeId
本身就是「写时放行」的直接证据。

对照：同一文件第 286-288 行的注释已经写明设计意图——
「静默通过会在 orchestrator 执行 page-gen 时直接 failed，**更贵**」。
Bug 1（parentId）按这个原则修了，Bug 2（nodeId 格式）漏了。

### 2.3 后果：派发前守卫才拦，且文案误导

`packages/backend/src/agents/orchestrator/orchestrator.ts:144-158`：

```ts
if (!pgNodeId) missingFields.push("nodeId");
else if (!isValidNodeId(pgNodeId)) missingFields.push(`nodeId(非法格式 …)`);
if (missingFields.length > 0) {
  return { status: "failed",
    report: `page-gen 子任务 ${id} 缺少必填字段：${missingFields.join("、")}。…` };
}
```

- 字段其实都在，只是格式非法，却被归为「**缺少**必填字段」——planner 和排障的人都会误判。
- 守卫直接 `return failed`，`attempt` 不递增（所以 8 个任务 `attempt=0`），不进 Review 不重试，
  只能等整批其它任务跑完（hub 5.5 分钟 + cleanup 6.5 分钟）才轮到 planner 处理。

### 2.4 恢复：依赖 Review 阶段「读完报告再重写」

`orchestrator.ts:218` 注释、`planner-turn.ts:46`「重跑铁律」：failed 任务必须先
`retry_task` 打回 pending。线上确实如此恢复（15:22:25 重写 + 15:22:35 retry），
但这是**事后补救**，不能替代写时反馈。

---

## 3. 排除法：为什么不是别的原因

| 怀疑 | 证据 | 结论 |
|---|---|---|
| LLM 超时/限流 | 9 个失败任务耗时 6–600ms，报告是校验文案，无 `Upstream request failed` | 否 |
| 父节点不存在 | parentId 是 `liq-atm`，hub 已建；且报告只提 nodeId | 否 |
| 子 agent 生成失败 | 8 个任务 `attempt=0`、无 `subagent_start` 事件 | 否（根本没派发） |
| 并发/锁问题 | 失败严格按 nodeId 集合成组，hub/cleanup 正常跑 | 否 |
| 模型太弱 | 同批 hub 页 16 步完成，Review 阶段一次就改对 9 个 ID | 否 |

---

## 4. 修复（已实施）

### 4.1 P0：`write_subtask_spec` 写时校验 nodeId 格式 + 可照抄建议
`packages/backend/src/agents/orchestrator/orchestration-tools.ts`

- 新增 `suggestLegalNodeId()`（`orchestration-tools.ts:86-96`）：用 `sanitizeId` 给纯数字段加 `n` 前缀
  （`liq-atm-01-why-pressure` → `liq-atm-n01-why-pressure`），**只用于提示，绝不静默改写**
  （nodeId 是用户可见标识，被 parentId / URL / 报告引用）。
- page-gen 且 nodeId 存在但非法时（`orchestration-tools.ts:315-335`），`rejected` 返回：正则 + 错因（`01` 段以数字开头）+
  建议 ID，让 planner 在同一 Plan turn 内重写。
- 缺 nodeId 仍走派发守卫（保留「先写 spec 后补」与 FB 收敛用例的既有行为）。

### 4.2 P0：派发守卫报错分类（缺失 vs 格式非法）
`packages/backend/src/agents/orchestrator/orchestrator.ts:146-169`

`缺少必填字段：…` 与 `字段格式非法：…（须匹配正则）` 分开拼，不再把「格式错」说成「缺字段」。
守卫本身保留为第二道防线（兜历史批次与其它写入路径）。

### 4.3 P1：planner 提示词写死规则 + 反例
`packages/backend/src/agents/orchestrator/planner-turn.ts:67,71`

改成：必须匹配正则、每段以字母开头、**章节序号不能单独成段**，给出
`liq-atm-01-why-pressure` 非法 → `liq-atm-n01-why-pressure` / `liq-atm-why-pressure` 合法的反例；
并说明「格式非法会在写入时被直接拒绝」。

### 4.4 未做（建议，需产品决策）
- **批量失败熔断**：同一批次 N 个任务在同一轮全部因「派发前校验」失败时，提前结束派发并直接
  进 Review（不必等其它长任务跑完）。线上白等了 6.5 分钟。
- **nodeId 自动规范化**：写入时静默把 `-01-` 改成 `-n01-`。能省一轮 LLM，但 nodeId 会被
  用户看到、且被 parentId/URL 引用，静默改名风险 > 收益，暂不采用。

---

## 5. TDD 用例（先红后绿）

### 5.1 用例 1：单元级，精确复现生产入参
`packages/backend/src/agents/orchestrator/orchestration-tools.test.ts`
`describe("write_subtask_spec page-gen nodeId 格式 fail-fast (batch-91470)")`

- 用例 A：`nodeId="liq-atm-01-why-pressure"` → 期望 `result=error`，信息含 `nodeId`、正则、
  建议 `liq-atm-n01-why-pressure`，且 **spec 不入批**。
  - **修复前实测红**：`actual: 'success'`，display=`子任务 page-liq-atm-01 已写入（type=page-gen）`。
  - 修复后绿。
- 用例 B：`liq-atm-n01-why-pressure` 合法 → `success`（防误伤）。

### 5.2 用例 2：集成级，复现整批形态
`packages/backend/src/agents/orchestrator/orchestrator.test.ts`
`it("batch-91470 回归：8 个章节页用 -01- 数字段 nodeId → 写入即拒，0 子任务派发")`

- mock planner 在**同一 step** 发 8 个 `write_subtask_spec`（与 trace 15:08:32 同形态），
  8 个 nodeId 用线上原值。
- 断言：`subAgentCallCount === 0`；`result.tasks` 除 root 外为空。
- 修复前：8 个任务全部入批并被派发（复现秒败）；修复后：0 个。

### 5.3 用例 3：真机守卫（已加断言，未在本轮跑）
`packages/backend/src/test-real/41-long-task-batch-page-gen-real.test.ts`
断言所有进入批次的 page-gen `nodeId` 匹配 `NODE_ID_RE`——真实 LLM 天然爱写数字段，
这条断言是写时守卫的端到端兜底。

### 5.4 既有用例同步
- `orchestrator.test.ts`「nodeId 格式非法（大写）」：期望从「派发时标 failed」改为
  「工具层拒绝、不进批次」（与 Bug 1 的 parentId 用例对齐）。

---

## 6. 验证（本轮实测）

| 范围 | 命令 | 结果 |
|---|---|---|
| 单文件 | `node --import tsx --test src/agents/orchestrator/orchestration-tools.test.ts` | 16/16 通过 |
| 编排目录全量 | 26 个 `*.test.ts` | 225/225 通过 |
| 其它引用 write_subtask_spec 的用例 | 10 个文件（skills / sub-agent / routes / services / planner-turn） | 53/53 通过 |
| 类型检查 | `tsc --noEmit -p packages/backend/tsconfig.json` | exit 0 |
| 项目 smoke | `node scripts/test.mjs smoke` | **PASS**（shared / backend:manifest / frontend:manifest / electron / audit / scripts，261.5s） |

> 未跑完整 `--scope mock`：该 scope 含大量 4 分钟级的浏览器视觉审核集成用例（与本改动无关），
> 中途主动终止。提交前如需全量可跑 `node scripts/test.mjs pre-commit`。


---

## 7. 附带发现：self_check 的 3s 加载超时导致「改 HTML 死循环」（独立问题，非本次失败原因）

> 本节由只读调查员单独核查；结论与下面的证据来自代码 + trace + 本机复现，部分环节标「未证实」。

- **判定路径**：`packages/backend/src/agents/self-check/validate-html.ts:96` 用
  `page.goto(file, { waitUntil: "load", timeout: 3000 })`（阈值来自 `guard.config.ini:108`
  `validation_timeout_ms = 3000`）。超时错误在 `validate-html.ts:180-185` 被 push 进
  **`domErrors`**，`:192` 置 `passed=false`。
- **误导文案**：`self-check-tool.ts:67-74` 把 `domErrors` 渲染成「DOM 错误（N）→ 请用 edit_html
  修复后重新自检」。但超时是加载问题，改 HTML 永远修不好。
- **物理来源**：`html-templates.ts:52-57` 给每页注入 4 个 `cdn.jsdelivr.net` 外链
  （KaTeX CSS/JS、auto-render、MathJax），`waitUntil:"load"` 会被这些外链拖住。
  同仓库视觉审核的 `visual-review/capture/load-page.ts` 已实现「超时降级继续」，
  self_check 用的是没有降级的那套。
- **本机复现**：真实生成页保留 CDN 时 `goto(timeout:3000, waitUntil:"load")` 超时，
  `pageerror=0 / console.error=0`；屏蔽 `cdn.jsdelivr.net` 后 63/92/176ms 完成
  → **不是动画/计时器导致，是 CDN 依赖**。
- **线上表现**：hub 5 次 self_check + 2 次 edit_html；old-cleanup **9 次 self_check + 12 次
  edit_html**，第 25 步（maxSteps 顶格）结束却被记为 `completed`（`page-gen-spec.ts:487`
  只认 `finishReason === "step-count"`，实测拿到的是 `tool-calls`），于是批次层完全看不见这个
  失败，planner 还调了一次 `retry_task` 让它整轮重跑（15:22:35）。
- **建议（未实施，P0）**：`validate-html.ts:180-185` 把 load 超时单独记为 `loadTimedOut`，
  不进 `domErrors`；`self-check-tool.ts` 输出「非结构错误，多半 CDN 不可达，不要改 HTML」；
  自检屏蔽 CDN（`page.route` abort）或 KaTeX/MathJax 本地化；阈值 3s→10s、等待条件改
  `domcontentloaded`；`page-gen-spec.ts` 加 selfCheckCount 熔断；修正「步数用尽=completed」。

诚实边界：未拿到线上具体超时资源名（无服务器侧日志）；未核线上 `guard.config.ini` 实际值；
hub 最后一次 self_check 是否通过被 200 字摘要截断，无法确认。

---

## 8. 诚实边界

- 线上批次在本分析期间已自行恢复（Review 重写后重新派发），**未做线上验证**：
  修复只在本机测试中验证。
- 真机用例 3 只加了断言，**未在本轮实际调用真实 LLM**（成本/时长原因）。
- 未排查 cleanup 页的 `self_check` 循环（另一起独立问题：页面自检反复超时导致烧步数），
  与本 bug 无因果关系。
- 未分析同批次 hub 页「自检报告页面加载超时」是否影响页面质量。
