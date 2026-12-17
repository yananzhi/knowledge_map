# BUG：长程任务 planner 步数耗尽 → 未 dispatch_pending → 整批 planning 失败

> 状态：**P0-a 已修复（2026-09-10，plan turn maxSteps 20→100，`orchestrator.ts:631`）；P0-b/P1 仍 TODO**
> 优先级：**P0**（长程任务对"页数多"的用户请求必失败，零交付）
> 发现时间：2026-09-10 21:42（CST）
> 线上环境：`root@43.128.68.89`，项目 `/root/project/knowledge_map`，debug 页 `http://43.128.68.89:5173/debug?token=…`
> 线上代码：commit `75e6b79`（2026-09-10 00:29），backend 进程 10:08 启动（**早于本地修复 commit `171e182`，修复没上机**）
> 失败批次：`batch-27116_124xww`；trace `t_1789047727116_124xww`；session `s_20260910_174005_692_0001`
> 模型：`muse-spark-1.2-contributor`（openai-responses 协议，opencode zen go）

---

## 一、现象

用户在聊天里发起"把质数与合数（含奇数偶数）所有页面 + 测试题一起做出来"的长程任务。
planner 在后台规划了 **105 秒**、烧了约 **19 次 LLM 调用**，最终**零页面交付**：

- 批次 `status=failed`，root 任务 `failed`；
- 已写好的 10 个子任务全部停在 `pending`，**一个都没派发**；
- 目标节点 `prime-composite-hub` / `prime-natural-numbers` / … **一个都没生成**（`data/default/nodes/` 下不存在）。

用户请求实际需要 **~15 个页面**（1 个总览主页 + 7 个概念讲解页 + 7 个配套练习页）。

---

## 二、证据（可直接复核）

### 1. 批次终态与错误（`data/default/traces/t_1789047727116_124xww.jsonl`）

```json
{"event":"planner_turn_start","phase":"plan","ts":"2026-09-10T13:42:27.965Z"}
... 20 次 planner_tool_call ...
{"event":"planner_turn_end","phase":"plan","steps":20,"durationMs":104955,
 "dispatchTriggered":false,"finalizeTriggered":false,"ts":"2026-09-10T13:44:12.919Z"}
{"event":"orchestrator_end","status":"failed","durationMs":104964,
 "error":"planner turn 未触发 dispatch_pending（planning 失败：LLM 未派发任何子任务）。planner text: 明天就要学质数合数📚 我来为你搭建整套讲解与测验页面，请稍候规划任务结构。核心知识地图已搭建完毕，接着铺设每课地的互动练习与测验。"}
```

### 2. 20 次 planner 工具调用 = 1 次 read + 19 次 write_subtask_spec

```
grep -c planner_tool_call  → 20
分布：read_task_batch ×1  +  write_subtask_spec ×19
```

工具调用间隔 4~9 秒，每次对应一次独立 LLM 请求（**一步只发一个工具调用**，没有并行）。

### 3. 19 次写入，只有 10 次真正落库

`write_subtask_spec` 的校验发生在拿 `map-service` 写锁**之前**。Window 内写锁日志：

```
grep 'write lock acquired'（userId=batch-27116_124xww）→ 11 次
其中 1 次是收尾写 batch=failed，即真正落库的子任务写 = 10 次
```

落库的 10 个任务：
`hub, intro-natural, intro-mult, intro-factors, intro-two, intro-odd, intro-count, intro-prime, prac-natural, prac-mult`

结论：**9 次 `write_subtask_spec` 在拿锁前就被工具层校验拒绝**（未落库、但各消耗 1 步）。

### 4. 模型当时还在写练习页

planner 最后一段文本是"核心知识地图已搭建完毕，接着铺设每课地的互动练习与测验"，说明讲解页写完后刚开始写练习页就被步数上限打断。

---

## 三、根因分析（分层，务必看清）

### 根因 1（直接触发）：`maxSteps: 20` 太小，步数被吃光

`packages/backend/src/agents/orchestrator/orchestrator.ts:595`：

```ts
maxSteps: 20,   // plan turn
```

`planner-turn.ts:189` 用 `stopWhen: stepCountIs(maxSteps)`，到 20 步硬停。而本请求所需步数：

| 环节 | 步数 |
|---|---|
| `read_task_batch` | 1 |
| 写 15 个页面规格（一页一步） | 15 |
| `dispatch_pending` | 1 |
| 9 次被拒绝的写入重试 | 9 |
| **合计** | **≈ 26** |

**26 > 20，必然撞顶**。且撞顶发生在 `dispatch_pending` 之前 → planner 从未派发。

### 根因 2（放大因素）：`write_subtask_spec` 前置校验拒绝率极高（9/19 ≈ 47%）

部署版 `orchestration-tools.ts:153-161` 在拿锁前有 fail-fast：page-gen 的 `inputs.parentId` 缺失或为伪 null（`"null"/"undefined"/""`）时直接返回 error。模型时常把
「顶层 parentId（任务树父子关系）」和「inputs.parentId（页面挂载父节点）」搞混，漏填 `inputs.parentId`，于是：

- 一次写入被拒 = 浪费 1 步 + 约 2 万 input token；
- 9 次拒绝 = 白烧近一半预算，直接把 planner 推过 20 步上限。

> 注：`write_subtask_spec` 的 `inputSchema` 还可能因 `acceptanceCriteria`/`inputs` 类型不符而 `safeParse` 失败，同样计入拒绝。无论哪种，本质都是"一次拒绝 = 一步"。
> （工具层未持久化被拒调用的入参，故无法逐一坐实是哪种拒绝；但不影响根因定性。）

### 根因 3（设计缺陷）：无 dispatch 即判死，无降级路径

`orchestrator.ts:604-608`：

```ts
if (!planResult.dispatchTriggered && !isResume) {
  throw new Error(`planner turn 未触发 dispatch_pending（planning 失败：LLM 未派发任何子任务）。...`);
}
```

只要 planner 没 dispatch，就整批 `throw` → `failed`，**已经写好的 10 个 pending 子任务被彻底丢弃**。
没有"步数耗尽就派发已有 pending"的降级，也没有"自动续一个 plan turn"的重试。

### 根因 4（工程流程）：修复未上线

本地 `dev` 已领先线上 4 个 commit，其中 `171e182`（R3 验证 Loop）正是针对"planner 步数耗尽 / 编造父节点"这一类问题：

```
171e182 feat: R3验证Loop（写保护扩run2 + 派发时parent校验 + retry_task + FA/FB收敛）
```

线上仍是 `75e6b79`，进程 10:08 启动早于该 commit，**修复没生效**。

---

## 四、修复 TODO

### P0-a：把 planner plan turn 的 Max Step 调到 100

- [x] `packages/backend/src/agents/orchestrator/orchestrator.ts`：plan turn 的 `maxSteps: 20` → `maxSteps: 100`（2026-09-10 已改；mock 45 绿；review 两处保持 20 不动）。
- [ ] P0-b（降级派发）与 P1（拒绝率）仍待排期，本次只做调上限。
- 理由：拆解是"一页一步"，页数随用户请求线性增长；20 对 15 页 + 重试不够，100 给足余量。
- 注意：`stopWhen: stepCountIs(maxSteps)` 是**提前收敛**的——planner 正常调完 `dispatch_pending` 就结束，用不完 100 步不会白烧 token。所以调大上限本身无副作用。
- 同步评估 review turn：`orchestrator.ts` 里两处 review `runPlannerTurn` 在 `75e6b79` 用默认 `maxSteps=10`（`planner-turn.ts:153`），HEAD 已提到 20。review 要读 N 份报告，同样建议一并放大（`171e182` 的注释：14 任务光读报告就超 10 步）。

### P0-b：步数耗尽时不要判死，改成降级

- [ ] 若 `!dispatchTriggered` 但任务树里已有 pending 子任务 → **强制派发**（等价于自动补调 `dispatch_pending`），批次继续跑，而不是 `throw`。
- [ ] 或者：`!dispatchTriggered` 时**自动续一个 plan turn**（可加 nudge："请立即调用 dispatch_pending"），给模型第二次机会。
- 目标：即使规划中途撞步数上限，也不至于"已规划的全部丢弃、零交付"。

### P1：降低 write_subtask_spec 拒绝率

- [ ] 排查 9/19 被拒的具体原因（建议在工具层对拒绝的 `rawArgs` 加 `logWarn`，把入参写进日志，方便下次定位）。
- [ ] 若是模型混用两种 `parentId`：考虑允许 `inputs.parentId` 缺省时回退到顶层 `parentId`，或在错误信息里给出可直接照抄的修正示例。
- [ ] 目标：把拒绝率压到接近 0，避免步数被重试吃掉。

---

## 五、验证方式

1. **复现**：部署 `75e6b79`（或当前线上），用同样"7 概念 × (讲解+练习) + 主页"的请求触发 `start_batch`，观察 trace：
   - 命中 `planner_turn_end dispatchTriggered:true` → 修复前应看到 `false` + `steps:20`。
2. **回归**：改完 `maxSteps` 后跑 mock 用例（`orchestrator.test.ts`、`orchestrator-concurrency.test.ts`），确认没有依赖 `maxSteps=20` 的断言。
3. **端到端**：真机发一次多页长程请求，确认 `batch.status=completed`（或部分成功），`dispatch_pending` 被调用，页面真实落库。

---

## 六、备注

- 这不是环境问题（不是代理截断、不是 LLM 报错），是**编排机制容量不足 + 无降级**的产品缺陷。
- "一页一步"的拆解方式本身也值得评估：可考虑让 planner 一轮并行提交多个 `write_subtask_spec`，或按页数动态放大 `maxSteps`。但**本次修复先以"Max Step → 100 + 降级派发"为准**。
