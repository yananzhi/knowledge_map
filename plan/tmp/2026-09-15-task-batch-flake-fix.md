# task-batch-concurrency Windows EPERM rename flake 修复

- 日期：2026-09-15
- 分支：`dev`
- 目标测试：`packages/backend/src/services/task-batch-concurrency.test.ts`
  → `多实例交错写：文件永远可 parse + attempt 计数不丢`
- 结论：**红的是面 A（writer 侧 `rename` EPERM/EBUSY）**；根因是原子发布的**重试窗口对负载不鲁棒**
  （旧实现 5 次 × 固定 10ms ≈ 40–50ms，实测 EPERM 持续 p95 恰好压在 50ms、最坏 80ms）。
  修法：把重试收敛为共享 util `atomicRename`，改为**限时预算（默认 1500ms）+ 线性退避 + 抖动**。
  **测试三个断言一字未改**（`writerError === null`、`tornReads === 0`、attempt 总数不丢）。

---

## ① 红的是面 A 还是面 B

**面 A（writer 侧 rename EPERM）——有直接复现证据。**

复现配方（见文末脚本）：10 份该测试文件并发跑 3 轮（各自 PID → 各自 data-test 目录，压力落在 FS/CPU）：

```
[round 1] copies=10 pass=10 fail=0
[round 2] copies=10 pass=10 fail=0
[round 3] copies=10 pass=8  fail=2   ← 复现
  FAIL r3c2  error: "EPERM: operation not permitted, rename '<dataDir>\u1\tasks\batch-conc.json.tmp'
                    -> '<dataDir>\u1\tasks\batch-conc.json'"
  FAIL r3c8  同上（EPERM rename，同 tmp → 同目标）
```

错误文本与 M2 现场、与 2026-09-11 `backend:manifest` 三连挂的记录**完全同型**：`fs.promises.rename`
→ `renameAtomic` → `writeBatch` → 测试写者临界区，即断言 `:111` 的 `writerError`。
修前 30 次放大运行红 2 次（6.7%）。

**面 B（prober 裸读自身抛 EPERM/ENOENT 计入 `tornReads`）——零暴露，不是本次红面。**

三重证据：

1. 原测试在 `tornReads <= 2` 时会打印 `TORN SAMPLE ... err=...`；30 次修前运行（含 2 次红）
   **零** `TORN SAMPLE`。
2. 2 次红都停在 `:111`（`writerError`），根本没走到 `:113` 的 `tornReads === 0`——即面 B 的红被
   面 A 的红挡住了，不能从"红在 :111"反推 `tornReads` 也非零，必须单独量。
3. **诊断探针**（`plan/tmp/flake-probe/prober-face.probe.ts`，负载/断言方向与原测试一致，但按
   `err.name:err.code` 分类统计 prober 异常，且**始终**打印 `PROBE_SUMMARY`）：修复后代码下
   10 份并发 × 3 轮 = 30 个进程，约 4000 次探测读，结果**全部**为：

   ```json
   {"writerFailed":false,"writerErrCodes":{},"tornReads":0,"proberErrCodes":{},"probeOk":126~153}
   ```

   （探针在"写者全成功"的条件下跑，prober 暴露窗口比"写者抛错后 finally 立即 stopProbe"更长，
   是**比原测试更严**的面 B 探测条件，仍零异常。）

结论：**本次只修面 A**。prober 的 5ms 轮询、`tornReads === 0` 断言一律不动（面 B 若将来出现真凭实据，
需另行论证，不能靠放宽断言"治好"）。

> 顺带解释放大运行里偶见的 `ENOENT ... rename '.tmp' -> '.json'`：它是**面 A 的次生现象**。
> 写者 A 抛错 → `Promise.all` 立即 reject → 测试进入 `finally`/`afterEach` 删目录，而另外 3 个写者
> 仍在飞行中，其 `writeJson(tmp)` 后的 rename 撞上被删掉的目录/文件。修好面 A 后该噪声随之消失。

## ② 实测重试分布（放大负载，修前代码 + 仅度量打点）

打点方式：临时把重试上限放大到 500 次（固定 10ms 轮询）以**完整测出每次 EPERM 事件的持续时间**
（首次失败 → rename 成功），只记录发生重试的事件；跑完即回退，不入库。

采集自 `10 份并发 × 5 轮 = 50 个进程`（约 1 万次 rename）：

| 指标 | 值 |
|---|---|
| 重试事件数 | 204（约 2% 的 rename 至少撞一次瞬时 EPERM） |
| 需要的重试次数 | 1 次:147，2 次:34，3 次:15，**4 次:7**，**5 次:1** |
| EPERM 持续时长 | min 10ms / p50 18ms / p90 43ms / **p95 50ms** / p99 67ms / **max 80ms** |

**旧策略（5 次尝试 ≈ 至少 4 次重试 ≈ 40–50ms）的耗尽率：**

| 口径 | 计数 |
|---|---|
| `retries >= 4`（第 5 次尝试仍在失败） | 8 / 204 |
| `retries >= 5`（旧策略必然已抛——需要第 6 次尝试） | 1 / 204 |
| `span > 40ms`（≈ 旧窗口已耗尽） | 22 / 204（**10.8%**） |
| `span > 50ms` | 10 / 204（4.9%） |
| `span > 1500ms`（新预算仍会失败） | **0 / 204** |

即：旧窗口的 p95 恰好等于预算 → "约 11% 的重试事件会被截断成红"，与"每个进程 201 次 rename，
任一次耗尽即整条测试红"的量级一致（观测 6.7%/进程）。

**全量套件下的对照**：`node scripts/test.mjs backend`（修前代码 + 同样打点）整轮只有 **5 次**重试事件、
max 23ms —— 说明**全量并发跑本身并不是最狠的压力源**（几十个测试文件各自写不同目录，互相不撞同一路径）；
本 flake 的"机器状态函数"属性来自外部负载（杀软/索引/其他进程）拉长读者句柄存活时间。
因此复现与验收都用**同路径 10 份并发放大**：它比全量套件更狠、更可重复。

## ③ 最终预算与理由

新增共享 util：`packages/backend/src/services/concurrency/atomic-rename.ts`

```ts
atomicRename(tmpPath, finalPath, { maxWaitMs = 1500, baseDelayMs = 10, maxDelayMs = 150, ... })
// 退避: delay = min(baseDelayMs × attempt, maxDelayMs) + jitter(0~50%)，deadline 裁剪；
// 循环到 deadline；非瞬时错误（ENOENT/EXDEV...）立即抛，不重试；
// 预算耗尽 → logWarn(attempts/waitedMs/code) 后抛「原始错误」（保留 code/syscall）。
```

- **总预算 1500ms**：实测最坏 80ms → **19× 余量**，p95(50ms) 的 30×。取 1–2s 区间偏中，兼顾
  "机器状态函数"尾部（杀软全盘扫描等）与"不要拖住同 batch 其他写者"。
- **为什么不是固定 N 次 × N ms**：要覆盖的是"读者句柄存活时间"，它是时间量而不是次数；deadline 循环
  天然对"每次失败间隔变长"（例：杀软把 fs 卡住 300ms）鲁棒，固定次数不行。
- **线性退避 + 封顶 150ms + 抖动**：前几次 10/20/30ms 快速探（大多数事件 1 次重试即成功，实测 147/204），
  长尾改为 ~150ms 慢等，避免几十次无用 rename 自己把 FS 打得更拥塞；抖动防多进程锁步重试。
  1500ms 内约 15–17 次尝试（vs 旧 5 次）。
- **与写锁上限的关系**：`BATCH_WRITE_LOCK_TIMEOUT_MS = 10_000` 是**等锁**上限（另一层）。单次发布最坏
  卡 1.5s，4 个写者排队最坏 6s < 10s；不会因加宽 rename 预算而把同 batch 写者推过锁超时。
- **仍失败要大声抛**：不无限等；抛原始错误（上层/测试可断言 `code`），并 `logWarn` 记 attempts/waitedMs，
  日志可搜索。
- **不引入 `fse.move`**：约束 §8 保持——util 只用裸 `rename` 单系统调用（实测 `fse.move` overwrite 时
  `doRename` 里**无条件先 `remove(dest)` 再 rename**，见 `node_modules/fs-extra/lib/move/move.js:28-46`：
  既有文件消失窗口，且 `remove` 的失败完全不进它的重试）。

## ④ 验收命令与结果

环境：Node **v20.19.1**（`C:\Users\HONOR\AppData\Local\nvm\v20.19.1\node.exe`）。单文件命令在
`packages/backend/` 下执行；复现脚本与套件命令在仓库根执行。

| # | 命令 | 结果 |
|---|---|---|
| 1 | `node --import tsx --test src/services/task-batch-concurrency.test.ts` ×10（连跑） | **10/10 全绿**（每轮 ~0.7s） |
| 2 | 10 份并发放大 × 4 轮（`repro.mjs --copies 10 --rounds 4`） | **40/40 全绿**（修前同配方：30 次红 2 次） |
| 3 | `node scripts/test.mjs backend`（全量 mock）连跑 **5** 次 | **run2、run3、run4 连续三次全绿（2699/2699）**；run1 红 1 个、run5 红 2 个，**全部**是 `v6-failure-paths` 的**既有** flake（见 §⑥，与本修复无关）。**目标测试 5/5 全绿**（5 次全量跑中每次都过） |
| 4 | `node scripts/test.mjs smoke` | **PASS**（shared/backend:manifest/frontend:manifest/electron/audit 全绿，156s） |
| 5 | 全量编译 `build -w shared && backend && frontend` | **全部 exit 0** |
| 6 | 目标 service 定向回归（12 个文件：task-batch×3、profile×2、learning-plan×4、write-lock 相关×3） | **208/208 通过（28 suites）** |
| 7 | 新增 util 契约测试 `concurrency/atomic-rename.test.ts` | **5/5 通过** |

补充观测：5 次全量跑中共出现 **1 次** `atomic-rename: 重试预算内 rename 仍失败`（新 util 的 loud-fail 日志）
→ 极端机器拥挤下确有单次 rename 事件超过 1500ms 的长尾（旧实现 50ms / 200ms 窗口只会更早失败，
且旧实现无此日志、失败不可搜索）。该次**未**导致目标测试失败；若将来目标测试出现同一日志，
只需调一个常量 `DEFAULT_ATOMIC_RENAME_MAX_WAIT_MS`（1500 → 2000ms 时 4 写者排队最坏 8s 仍 < 10s 锁上限）。

## ⑤ 是否抽了公共 util、影响哪些调用点

**抽了**（任务允许的"建议非必须"，本次采纳）：

新文件 `packages/backend/src/services/concurrency/atomic-rename.ts`，配套契约测试
`atomic-rename.test.ts`（5 例：>5 次重试仍成功 / EBUSY+EACCES 可重试 / 预算耗尽抛原始错误且不超预算 /
ENOENT 立即抛不重试 / 真实 FS 发布后无 tmp 残留）。

三个同模式拷贝收成一个实现：

| 调用点 | 修前 | 修后 |
|---|---|---|
| `task-batch-service.ts` `writeBatch`（原局部 `renameAtomic`） | 裸 rename，5 次 × 固定 10ms | `atomicRename()`，1500ms 预算 + 退避 |
| `profile-service.ts` `atomicWrite` | `fse.move(overwrite)` + 5 次 × `20ms×attempt`（≈200ms，但 `remove` 不重试） | `atomicRename()`（裸 rename：去掉消失窗口，重试真正生效） |
| `learning-plan-service.ts` `atomicWrite` | 同上 | 同上 |

- 两个 service 的 `private atomicWrite` **保留为薄封装**：`profile-service.test.ts` 的
  `installWriteGate()`（`profile-service.test.ts:1166-1194`）按方法名给 `atomicWrite` 装写盘闸门，
  删方法会打断该测试。
- 有意为之的行为差异：这两个 service 由 `fse.move` 改为裸 `rename` —— 单系统调用原子替换，去掉
  "先删目标再改名"的消失窗口（并发读不再可能读到 ENOENT），且重试覆盖到原来漏掉的 `remove` 失败。
  tmp 与目标始终同目录（同卷），不存在 EXDEV 回退需求。
- **未一并转换**（本次范围外，登记为后续）：`chat-service.ts:215`、`config-service.ts:54`、
  `llm-raw-log-service.ts:152` 也是 `fse.move(overwrite)` 原子写站点（无重试）。它们不是本次 flake 现场，
  改动会扩大回归面。
- 影响面验证：见 §④ 的 3/4/5/6/7（全量编译 + 全量后端 3 轮 + smoke + 定向回归）。

## ⑥ 本次顺带确认的、与本修复无关的既有 flake（只记录，未修）

第 1 次与第 5 次全量后端跑红的是 `src/agents/orchestrator/v6-failure-paths.test.ts`
（`B1 prebuild 单失败` / `B2 prebuild 全败 → … 失败清单进会话`，断言 `会话应有(全)败清单，实际消息数=0`，
5 次全量跑里 2 次红、共 3 个子测试）。**已用 A/B 判定为既有问题：**

- 同负载（该文件 20 份并发 × 3 轮）下：**我的树 13/60 红，HEAD（本次改动 stash 掉后）10/60 红** —— 统计上无差别。
- 失败机理与本次目标**不同类**：日志里是 `prebuild-followup: 收尾上报失败（不阻塞）` +
  `ENOENT ... rename '…chat-sessions\s_xxx.json.tmp' -> '…s_xxx.json'`，该批日志中 **EPERM 出现 0 次**。
  `chat-service.writeSessionFileAtomic`（`chat-service.ts:209-216`）用**固定 tmp 名 + `fse.move`，
  既无 per-session 锁也无重试**，而 B1/B2 的收尾上报是 `runPrebuildBatchInBackground` 的
  fire-and-forget（测试 `pollToTerminal` 只等 batch 终态就断言会话）→ 两个并发写者互踩同一 `.tmp`
  （先 rename 者把 tmp 移走，后者 ENOENT），高 CPU 争抢放大窗口。
  （这正是 task-batch 设计文档 §6 强调的"固定 tmp 名要求锁串行"前置条件在 chat-service 侧缺失。）
- 建议后续单独立项修 chat-service 的会话写（唯一 tmp 名 或 per-session 串行 + 限时重试），
  本次不动，以免把两个 flake 混在一个提交里。

## 附：复现 / 放大 / 度量脚本（已交付）

`plan/tmp/flake-probe/repro.mjs`（Node 20，仓库根执行）：

```bash
# 单文件连跑 10 次
node plan/tmp/flake-probe/repro.mjs --copies 1 --rounds 10
# 10 份并发放大：3 轮（修前会红，修后应全绿）
node plan/tmp/flake-probe/repro.mjs --copies 10 --rounds 3
# 换目标文件 / 放大到 20 份（如调查 §⑥）
node plan/tmp/flake-probe/repro.mjs --file src/agents/orchestrator/v6-failure-paths.test.ts --copies 20 --rounds 3
```

按份 spawn `node --import tsx --test <file>`（cwd=`packages/backend`），收集每份退出码、耗时与
`EPERM/EBUSY/TORN SAMPLE/not ok` 证据行，逐份日志落在 `plan/tmp/flake-probe/out/`。

度量脚本：`plan/tmp/flake-probe/agg.mjs`（分位/直方图）、`agg2.mjs`（旧策略耗尽率估算）。
面 A/B 分类探针：`prober-face.probe.ts`（拷进 `packages/backend/src/services/` 后运行，用法见文件头注释）。
