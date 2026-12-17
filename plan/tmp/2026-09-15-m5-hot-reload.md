# M5 归档：Skill 热加载——改文件下 turn 生效（2026-09-15，加法）

> 权威输入：`docs/全面skill化/4. 基础设施详细设计/M5-热加载详细设计.md`（下称"设计"）+ plan §0（金丝雀）§7（M5 原文）。
> 前置：M4 多根接线已合入（`683a6a2`）；开工前工作树干净。

---

## 1. 结论

M5 按设计落地：新增 `skills/watcher.ts`（单根单 watcher 懒单例、`(mtimeMs,size)` 快照对比、`fs.watchFile` 只作 dirty 提示、
三层 fail-open 降级），接线只在 M4 调用点前后加观测（M4 那一行的参数/顺序/错误处理一字未动），
变化只进 trace（`skills-reloaded`）不进 prompt。**"改文件生效"仍由 M4 的每 turn 重读提供**——watcher 只负责"变化日志"。

## 2. 交付清单

| 文件 | 改动 |
|---|---|
| `packages/backend/src/agents/skills/watcher.ts`（新增） | `ensureSkillWatcher`（进程级懒单例）/ `tryPollSkillWatchers`（turn 起点聚合观测）/ `closeAllSkillWatchers` / `__resetSkillWatchersForTest`；`SkillRootProbe` 仅测试注入；三层降级 |
| `packages/backend/src/agents/skills/watcher.test.ts`（新增，7 用例） | TC-M5-1 下 turn 生效 / TC-M5-2 坏文件语义 B / TC-M5-3 观测失败降级 / TC-M5-4 turn 内冻结 + 源码断言 |
| `packages/backend/src/agents/agent-flow.ts` | M4 接线块内：poll 在前、M4 调用原样、变化进 `agentLog(traceId, "skills-reloaded", ...)`（+1 import） |

## 3. 金丝雀三重

### 3.1 结构

```
$ git status --porcelain
 M packages/backend/src/agents/agent-flow.ts
?? packages/backend/src/agents/skills/watcher.ts
?? packages/backend/src/agents/skills/watcher.test.ts
$ grep -c "instructions\|description" packages/backend/src/agents/skills/watcher.ts   # = 0
$ grep -c "SkillRegistry\|\.register(\|buildManifestSection" .../watcher.ts           # = 0
```

- `loader.ts` / `types.ts` / `file-source.ts` / `tools/index.ts` / `context.ts` / `chat-service.ts` / 三 `definition.ts` **零改动**。
- watcher **不读内容、不碰 registry**（只存 `{mtimeMs,size}` 数字）⇒ M4 的跨 turn/跨用户隔离证明原样成立。
- 新增字段仅 `skills-reloaded`（trace/log 通道，非 prompt）。

### 3.2 单测

| 命令 | 结果 |
|---|---|
| 聚焦跑（watcher + skills + agent-flow + skill-batch-flow + guided-learning-hash，113 用例） | pass 113 / fail 0 |
| 全量编译 shared + backend + frontend | （见 §6） |
| `node scripts/test.mjs pre-commit` | （见 §6） |
| `node scripts/test.mjs smoke` | （见 §6） |

### 3.3 `prompt-bytes-identical`（M5 §6-2）

- watcher 的产物只有 trace 事件与日志；`registerFromDirectories` 的入参、顺序、错误处理与 M4 完全一致（diff 可见）。
- 因此**同一录制输入的 `hashAssembly` 三元组**不受 M5 影响；TC-M5-3 另锁"观测失败时 registry 的 manifest 与无 watcher 裸注册逐字节相等"。

## 4. 设计要点的落地与解释决定

1. **无 revision、无事件总线**（§2.2/§2.3）：`changeSeq` 只是进程单调计数器（仅日志/测试，不门控行为）；
   turn 无条件重读（M4 行为），watcher 不提供 `invalidate()`，`loader.ts` 零改动。
2. **`fs.watchFile` + `unref()`**（§3）：只标 dirty，真正判定靠 `pollOnce` 的快照对比；句柄 `unref()` 避免测试/关停
   因观测句柄无法退出（设计未写，属必要的跨平台实现细节）。
3. **期望 `< 200 行`的偏差**：实现 249 行（含注释）。多出的部分是设计 §3 明列的 API（probe 注入、三层降级、
   单例表 + wrap、测试钩子）；按项目规范保留了设计意图注释（不靠删注释凑行数）。功能面与设计逐条对齐，无非目标扩展。
4. **arm/disarm 的监听面**：根目录 + 当前已知的每个 `SKILL.md`（设计 §3"每 watcher 至多 1+N 个句柄"），
   快照变化后按需增删监听；根不可读时不 arm（降级实例）。
5. **warn 一次性**：根缺席（层 1）与探测抛错（层 2）共用 `warnedDisabled`，同 root 只 warn 一次、文案含
   `hot-reload disabled`（设计 §3 失败三层 + TC-M5-3）。
6. **注册期"root missing"warn 的去重不在 M5 范围**：M4 归档 §4-9 记的"每 turn 一条 user root 缺席 warn"来自
   **M4 的注册侧**（`registerFromDirectories` 的 skipped+warn），而 watcher 侧已按设计去重（只一次）。
   M5 设计 §6-1 只要求"watcher 关闭/降级时与 M4 逐字节一致"，未要求改注册侧；故 M5 不动它，
   留作后续（若要静音，改 `agent-flow` 的 `onWarn` 过滤即可，属独立小改）。
7. **测试确定性**：主路径全经 `pollOnce()` 同步驱动，`debounceMs: 0` 注入 + `utimesSync(+2s)` 拨 mtime 防同秒漏检；
   不睡不等真实轮询（设计 §5 防 flake 总原则）。

## 5. 明确未做（非目标）

- 不做 settings UI 开关（default 开，仅代码级）；不做跨进程同步；不引入 chokidar/fsevents（零新依赖）；
- 不改提示词一字、不增删工具、不动传输层、不动 turn 外调用；
- 未把新测试加进 `scripts/smoke.manifest.json`（默认落 Smoke Slow，`pre-commit` 覆盖）。

## 6. 命令与结果（逐条实测）

| 命令 | 结果 |
|---|---|
| 聚焦跑（watcher + skills + agent-flow + skill-batch-flow + guided-learning-hash，113 用例） | pass 113 / fail 0 |
| 全量编译（shared + backend + frontend） | 三包 exit 0 |
| `node scripts/test.mjs pre-commit` | 首跑 backend:mock **2733/2734**（唯一红为既有 race flake，见 §5.2）；随后 `node scripts/test.mjs backend` **2734/2734 PASS**（445.7s） |
| `node scripts/test.mjs smoke` | **PASS**（TOTAL 159.6s，5 项全 PASS） |

## 5.2 既有 race flake（与 M5 无代码路径耦合）

全量 backend 跑测首两次（pre-commit 与紧接的重跑）各有 1 红，恒为同一处：

```
v6-failure-paths.test.ts:169  B1 prebuild 单失败 → completed+1failed → plan completed + 失败清单进会话
error: 会话应有失败清单，实际消息数=0
```

**根因（读码确认，非猜测）**：`prebuild-runner.ts:84-90` 的顺序是
`plans.setPrebuild(..., status: "completed")` → **然后** `followup.onDone()`（它才 `appendMessage` 写"预构建收尾"清单）。
测试 `v6-failure-paths.test.ts:164` 只等到 **plan 状态 = completed**（即 :84 那次写），随即 `:167` 读会话 —— 与 `:90` 的
追加写形成天然竞态：`readBatch → readSidecar → appendMessage` 三个 fs 操作只要慢过测试的那次读，断言必红。

**与 M5 无关的证明**：
1. M5 的唯一改点在 `executeAgentFlow` 的 `input.skillBatch && isRun1 && !input.skillTurnReady` 分支；
   而 v6 文件**从不调用** `executeAgentFlow`（它只用 `TestContext` 的 `initUser`；`TestContext.runAgentFlow` 是唯一入口，
   该文件未调用），orchestrator 的 `planner-turn.ts` 注释亦明示"直接调 streamText（不复用 chatStream/executeAgentFlow）"。
2. M5 落地态：该文件单独跑 **3/3 绿**；10 份并发跑 **10/10 绿**；全量第 3 次 **2734/2734 绿**。
3. M5 回退态（`git stash` 掉 agent-flow 的 M5 改动、watcher 文件保留）：全量 **2734/2734 绿**。
4. 结论：既有 race 是"机器负载函数"（与 `task-batch-concurrency` 的 EPERM flake 同类），M5 只是改变了整机时序采样点。

## 5.3 修复指引（可直接交给独立 session）

- **不许动断言语义**（"必须出现失败清单"是正确的）；要动的是**等待方式**：把 `:167` 的一次性读取改成
  "轮询会话直到出现 `预构建收尾` 且含 `N 页失败`，带超时（如 5s）"，或让 `prebuild-runner` 把
  `followup.onDone()` 的结果纳入某个可等待的信号（例如 runner 暴露 `onDone` 回调、测试传 Promise 并 await）。
- 首选"测试侧轮询"（零生产改动，且正是 `v5-prebuild-run.test.ts` 等同族用例该有的形态）；
  若改生产顺序（把 followup 移到 setPrebuild 之前），要论证"plan 状态先于会话消息"不是契约 —— 目前实现是相反顺序，属有意设计。
- 验收：`node scripts/test.mjs backend` 连跑 ≥3 次全绿 + 该文件单跑 10 次全绿。

## 7. 回滚（< 15 分钟）

1. revert `agent-flow.ts` 的 poll/`skills-reloaded` 包裹（**M4 调用行不动**）+ 1 个 import。
2. 删 `watcher.ts` + `watcher.test.ts`。
3. `node scripts/test.mjs smoke` 全绿。
   **注意**：回滚后"每 turn 重读"仍在（那是 M4 行为），只是没了变化日志——**回滚 M5 ≠ 改文件不生效**。

## 8. 交 M6 的入口点

- M6 harness 不需要 watcher；若要验证"文件源开/关一致性"，直接用 `registerFromDirectories`（开）与三 TS 常量直注册（关）。
- watcher 的 `__resetSkillWatchersForTest()` 可在 M6 的测试收尾复用，避免跨测试句柄残留。
