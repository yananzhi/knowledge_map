# 交接任务：2.0.0 发版前剩余失败（与录制无关的那部分）

> 用途：把这份内容整体作为提示词交给另一个 session 执行。
> 背景：`dev` 分支（主工作树 `D:\work_dir\knowledge_map`），Node 必须用 v20.19.1
> （`& "$env:LOCALAPPDATA\nvm\v20.19.1\node.exe"`；PATH 上的 `node` 已是 v20.19.1，但别依赖它）。
> 本轮已完成：`scripts/test.mjs` 两处 harness 缺陷修复（后端 stdio 死锁 / stopBackend 进程树泄漏）、
> mock 用例 57/59 补先读步骤、`interact`/`targets` 两个真浏览器用例加 `stubRemoteRequests`。
> 现在 **mock 层（shared + backend 399 + frontend 142 + electron + audit + scripts）已全绿**。

## 你的任务：收掉下面 4 类（**都跟真 LLM 录制无关**）

### 【P0】E2E「插入改名」家族仍 4 红

复现命令（先确保 3001 空闲；用修好的 harness 会自动起停后端）：

```powershell
& "$env:LOCALAPPDATA\nvm\v20.19.1\node.exe" scripts/test.mjs e2e
```

当前 30 个 test：**22 过 / 8 红**，其中 4 个属本族：

| 失败用例 | 断言症状 |
|---|---|
| `insert-node-rename.spec.ts:103` | `Esc after insert cancels and deletes the temp node` |
| `insert-node-rename.spec.ts:128` | 中文 label 改名后渲染文本未更新 |
| `insert-node-flows.spec.ts:332` | 第二次插入后首个临时节点 `<g>` 消失 |
| `plan-link-reorg.spec.ts:212` | 删叶节点后计划直链未清理 |

**已查明的第一层根因（已修，勿回退）**：`packages/backend/data/{user}/view-state.json`
持久化「上次看过的页面 tab」，App 载入/跨端同步时恢复它，而
[`DesktopLayout.tsx:172`](../../packages/frontend/src/components/Layout/DesktopLayout.tsx)
在 `activeTabId !== "map"` 时把地图容器设为 `display:none` → 改名输入框
（[`inline-edit.ts:50`](../../packages/frontend/src/components/KnowledgeMap/inline-edit.ts) 挂的
`foreignObject > input[data-testid="node-edit-input"]`）**已正确挂载但不可见**。
Playwright 报 `Input hidden`。对照实验：把 `lastPage` 压回 map 后 3 个 rename 用例 3/3 通过。
已加 [`e2e-view-state.ts`](../../packages/frontend/e2e/e2e-view-state.ts)（纯 API 复位该用户所有会话），
接在 `insert-node-rename.spec.ts` / `insert-node-flows.spec.ts` / `plan-link-reorg.spec.ts` 的 `beforeEach`。

**仍红的第二层（你的主战场）**：改名请求打到后端报 **500**：

```
POST /api/map/default/nodes/new-node/rename-id  →  500
Error: node "new-node" not found   (packages/backend/src/services/map-service.ts:827)
```

即前端手上还有这个临时节点，后端地图里已经没了 →「插入 → 改名 → poller」状态机疑似真竞态。
注意这些 spec **共用持久化用户**（`insert-node-rename`/`plan-link-reorg` 用 `default`，
`insert-node-flows` 用 `e2einsert3`），且各自 `beforeEach` 会删 `new-node*` 垃圾节点；
Playwright 默认多 worker 并行跑不同文件 → 存在**跨文件互踩**（一个文件的清理删掉另一个文件正在改名的节点）。

要求：
1. **先隔离再判定**：把这一族的用户/数据隔离做对（每 spec 独占 userId，或同 userId 的 spec 串行，或给 e2e 专用 `DATA_DIR`），
   使判定不受互踩污染。
2. **然后按 TDD 判定那个 500 是不是真 bug**：能稳定复现就在 `src/agents`/`src/services` 层写失败测试锁定
   （`packages/backend/src/**/*.test.ts` 是 mock 层，跑得起），再修；不能稳定复现就把它归档成已知 flaky 并写明证据。
3. 验收：`node scripts/test.mjs e2e` 中**非 skill 类**用例全绿（skill 类依赖真 LLM 录制，另有人做）。

### 【P1】packaged-e2e 2 个 skill 用例超时

```powershell
& "$env:LOCALAPPDATA\nvm\v20.19.1\node.exe" scripts/packaged-e2e/run.mjs --build --linger=0
```

6/8 通过，2 个红（`批量建页请求 → activate_skill(batch)`、`系统学习请求 → activate_skill(learning)`），
症状是 `locator.waitFor: Timeout 360000ms exceeded`（等 skill 激活卡片 6 分钟）。
相关代码：[`scripts/packaged-e2e/skill.spec.mjs`](../../scripts/packaged-e2e/skill.spec.mjs)，
它从 `packages/backend/src/test-cases/test-config.json` 的 `real_llm` **seed 真 LLM 配置**进打包 app。
唯一 500 是 `cache-stats` 的 `.tmp` → 正式名 rename 竞态（见下一条），与本用例无关。
**注意**：`docs` 声称 release 不含真 LLM，但这个 spec 只要 `test-config.json` 有 `real_llm` 就会真跑
——「release 需不需要真 LLM」这个口径本身就值得收口（要么 `SKIP_PACKAGED_SKILL_E2E=1` 进 release，要么明确它依赖 LLM）。

### 【P2】cache-stats 写入竞态（小但值得修）

打包态后端日志（`data/logs/e2e-backend.log` / packaged-e2e 的 `[app:log]`）出现过：

```
{"level":50,...,"err":{"code":"ENOENT","syscall":"rename",
 "path":".../cache-stats/s_xxx.json.tmp.24240","dest":".../cache-stats/s_xxx.json"},
 "msg":"cache-stats: GET cache-stats failed"}
```

`.tmp.<pid>` 写完后 rename 目标不存在 → 疑似与 `tmp-cleanup-service` 的清理撞车。
按 TDD：先写一个并发写入 + 清理的失败测试，再修。

### 【P3】两处基线/口径小口子

1. **`search_html` 假期望**：观测类工具（`search_html`）**不进 SSE 事件流**，但 `cda3cdb9` 给 7 个
   mock 用例的 `expected.tool_calls` 里补了 `search_html` 期望项，而这些测试没调 `assertCaseExpected`
   → 从未被校验（57 会校验，故当时我把它去掉了）。建议统一：要么让观测类工具也进事件流，
   要么把这 7 处误导性期望清掉并写明原因。
2. **`test.mjs all` 名不副实**：它 = `smoke` + `backend:real`，**漏掉 `smoke-slow`**（295 个慢用例）。
   要么改口径（`all` = smoke ∪ smoke-slow ∪ real），要么在 help/文档里写清它不含 slow。

## 硬约束

- **不要动分支**（不 merge/rebase/cherry-pick/push），按需提交由用户自己管。
- 改产品代码必须走 TDD：先写失败测试复现，再修，再跑回归。
- 验收门禁：`node scripts/test.mjs smoke`（~3min）与 `node scripts/test.mjs pre-commit`（~20min，
  实测比文档标的久），涉及打包再跑 `release`。
- **别碰真 LLM 录制**（`test:real:*`）：那是另一个 session 的活，且 14:00 后是高峰期禁录。
- 真浏览器用例（`src/agents/visual-review/**`）**必须加 `stubRemoteRequests: true`**：
  seed 页会拉 `cdn.jsdelivr.net`，本机该域被 RST 阻断，`waitUntil:"load"` 必 20s 超时红
  （先例：[`capture-page.test.ts:63`](../../packages/backend/src/agents/visual-review/capture/capture-page.test.ts)）。

## 交付物

一份简短报告：每条任务的**根因、改动、验证命令与结果**；未能收口的写清「卡在哪、下一步怎么查」。
