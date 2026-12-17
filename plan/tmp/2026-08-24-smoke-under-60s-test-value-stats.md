# 计划：Smoke 提速至 1 分钟内 + 测试用例价值统计与分类体系

- 日期：2026-08-24
- 状态：待评审（未执行）
- 目标读者：执行本计划的 AI / 开发者

---

## 1. Context（为什么做）

- TDD / review 流程每次都要求跑 `node scripts/test.mjs smoke`，当前 ~90s 且随用例积累持续变慢。
- **硬目标：smoke 套件 wall time ≤ 60s。**
- 用例数量只增不减，但缺少"这个用例有没有用"的度量：无法回答"哪些用例从没拦住过 bug 还特别慢"。
- 需要：
  1. 一套**测量方案**（怎么跑、怎么计时）；
  2. 一套**用例价值统计**（worked 次数、稳定性、耗时），落盘为文件；
  3. 一套**分类规则 + skill**，让 LLM 能定期据此把用例分为 smoke 圈内 / 圈外 / Flaky；
  4. runner 支持**清单驱动**的 smoke 分组，且不丢任何用例（全量兜底仍在）。

## 2. 现状盘点

### 2.1 套件构成（scripts/test.mjs）

smoke = shared(~0.5s) + backend mock(~70s) + frontend vitest(~16s) + electron(~0.5s) + audit(~0.1s) ≈ **90s**。
backend mock 是大头：157 个 .test.ts（agents 48 / services 56 / routes 27 / test-cases 24 / 顶层 2），
由 `packages/backend/scripts/run-tests.ts` 按**目录硬编码**发现，无按文件分组能力。

### 2.2 试点采样（2026-08-24，单次、并发8逐文件计时——数据仅供参考，方法已验证可行）

> ⚠️ Caveat：并发 8 下重文件互相争抢 CPU，单文件时间可能虚高；正式数据须按 §4 规范（低并发+多轮取中位数）复核。

头部慢文件（sum 全部 157 文件 = ~26min CPU 时间）：

| 文件 | 单次采样 |
|---|---|
| services/cross-func-r5-real-env-edit-mode-abort | ~397s |
| services/cross-func-r1-r3-r4-real-env-no-crash | ~309s |
| services/cross-func-r6-r7-real-env-subtree-ops | ~124s |
| services/cross-func-c9-c10-snapshot-revert | ~70s |
| agents/agent-flow | ~70s |
| services/git-state-service | ~57s |
| agents/cross-func-c1-c2-c3-cancel-revert | ~53s |
| services/data-migrators | ~53s |
| agents/cross-func-c6/c7/c8/d6（各） | ~43-45s |
| services/llm-retry | ~23s |

初步结论：**~12 个 cross-func / agent-flow / git-state 重型文件占了大头**，"real-env" 系列
（真实文件系统环境、内部有轮询等待）是首要移出候选。其余 ~145 个文件多数在秒级。

## 3. 总体设计：三层

```
┌─ 测量层  scripts/measure-test-times.mjs ──→ 产出耗时样本
├─ 统计层  test-stats/（events.jsonl 事实源 + summary 聚合）
└─ 执行层  分类 skill → 更新 smoke.manifest.json → run-tests.ts 清单驱动
```

原则：
- **事实源是 append-only 的 events.jsonl**，summary 可随时重算；
- **全量兜底不删不减**：`backend` target 仍跑全部 mock，manifest 只决定 smoke 圈子；
- 新增用例默认进入 `unclassified`，由分类 skill 定期收编，防止 manifest 漂移。

## 4. Phase 1 — 测量方案（如何跑、如何计时）

### 4.1 新增 `scripts/measure-test-times.mjs`

- 复用 run-tests.ts 的文件发现逻辑（或直接接受文件清单参数）。
- 逐文件 spawn `node --import tsx --test <file>` 计时（junit reporter 已验证无法归因到文件，弃用）。
- 参数：`--pkg backend|frontend`、`--rounds N`（默认 3）、`--concurrency`（默认 4，**低于 node --test 默认并行度以减少争抢噪声**）、`--out test-stats/timing/`。
- 输出每轮 CSV（ms,status,file）+ 汇总（median、min、max per file）。
- frontend（vitest）：同样逐文件 `vitest run <file>`；vitest 自带 reporter 也输出 per-file duration，可交叉校验。
- shared / electron / audit 均 <1s，不纳入细测。

### 4.2 计时规范

- 每文件 ≥3 轮，**取中位数**作为分类依据（Windows 单次采样噪声大）。
- 同一 commit 上测量；工作树脏时结果标记 `dirty:true` 不入正式统计。
- 验收口径用**批量 wall time**（跑一次真实 smoke 计时），单文件中位数仅用于排序与装箱。

## 5. Phase 2 — 统计系统（目录与格式）

新增目录 `test-stats/`（项目根，进 git）：

```
test-stats/
  events.jsonl              # 事实源，append-only
  summary.backend.json      # 聚合视图（可由 events + timing 重算）
  summary.frontend.json
  smoke.manifest.json       # smoke 圈内文件清单（runner 消费，见 §7）
  quarantine.flaky.json     # flaky 隔离名单
  reports/                  # 每次 AI 分类产出的报告 report-{date}.md
```

### 5.1 events.jsonl 行格式（三种事件）

```json
{"ts":"2026-08-24T03:00:00Z","type":"fail","pkg":"backend","file":"src/services/x.test.ts","suite":"smoke","commit":"abc1234"}
{"ts":"...","type":"worked","pkg":"backend","file":"src/services/x.test.ts","evidence":"BUG: red→green, commit abc1234"}
{"ts":"...","type":"timing","pkg":"backend","file":"src/services/x.test.ts","medianMs":350,"rounds":3,"concurrency":4}
```

### 5.2 summary 条目格式

```json
{
  "file": "src/agents/guard.test.ts",
  "dir": "agents",
  "timing": { "medianMs": 350, "samples": [340, 355, 361], "measuredAt": "..." },
  "stability": { "totalRuns": 20, "fails": 0, "status": "stable" },
  "value": { "workedCount": 2, "lastWorkedAt": "...", "evidence": ["..."] },
  "category": "smoke"
}
```

`category ∈ smoke | extended | flaky-quarantine | unclassified`（extended 附 `reason: over-budget | no-value`）

### 5.3 worked 的记账机制（关键）

- **自动挂账**：test.mjs 各套件失败时解析输出中的失败文件清单，追加 `type:"fail"` 事件（改动点在 printSummary 附近，失败即记，先不管是不是真 bug）。
- **人工/AI 确认转 worked**：TDD bug-fix 流程天然产生证据（红→绿）。在 dev-with-tdd-review skill 的 Step 7 后追加半步：
  "本次修复若由测试拦截（红→绿），向 events.jsonl 追加一条 `worked` 事件，附 commit 与 BUG: 测试名"。
- fail 事件 ≠ worked；只有确认"代码引入缺陷被该用例拦下"才计 worked。聚合时 fail 中未被确认的部分视为噪声。

## 6. Phase 3 — 分类规则与 skill

### 6.1 分类规则（写入 skill，LLM 执行）

唯一硬约束：**smoke 总 wall time ≤ 60s**（实操按 ≤55s 装箱，留 5s 余量）。
**不设单文件硬线**（没有 30s 之类的阈值）。

```
固定开销（取现状实测）:
  shared ~0.5s │ frontend ~16s │ electron ~0.5s │ audit ~0.1s ⇒ backend 圈内可用 ≈ 38s

步骤:
1. 近 N=5 轮运行 pass rate < 100% → flaky-quarantine（禁止进 smoke，不参与装箱）
2. 其余稳定用例按 medianMs 倒排（最长的在前），从最长开始逐个划入 extended，
   直到剩余用例累计时间 ≤ backend 可用预算为止
   （耗时相近的相邻文件，workedCount 高者优先留在圈内）
3. 圈内即 smoke；划出者 category=extended，reason 记 over-budget / no-value
   （workedCount==0 且偏长者标 no-value，仅作报告标注，不影响去留）
```

frontend 本期不动（~16s 可接受）；若 backend 装箱后 smoke 仍 >60s，才对 frontend 做同样的倒排瘦身。

### 6.2 新增 skill `.claude/skills/test-hygiene/SKILL.md`

触发：用户要求"给测试分类 / smoke 又超时了 / 定期体检"。
步骤：
1. 跑 `measure-test-times.mjs --rounds 3` 刷新 timing 事件；
2. 读 events.jsonl 重算 stability / workedCount；
3. 按 §6.1 决策树产出迁移清单（移入/移出/quarantine 三张表）写进 `reports/report-{date}.md`；
4. 更新 `smoke.manifest.json` 与两个 summary；
5. 验证：连续 2 次 `node scripts/test.mjs smoke` 均 ≤60s 且 PASS；`node scripts/test.mjs backend`（全量）仍 PASS（无用例丢失）;
6. 若 manifest 变化影响提交前流程，同步修订 CLAUDE.md / dev-with-tdd-review skill 中的命令描述。

### 6.3 与开发流程的集成（已确认的工作方式）

- 大任务拆多个目标：每个目标走 TDD（红→绿→review），过程中只跑 `node scripts/test.mjs smoke`（≤60s）。
- 任务只有一个目标，或任务收尾时：跑**全量兜底**一次（含 smoke 圈外的 extended 用例，保证无用例漏跑；
  real LLM 部分仍按现行 `test:all` / only-cached 约定）。
- 该约定在 S6 阶段写入 CLAUDE.md 与 dev-with-tdd-review skill。

## 7. Phase 4 — runner 改造（清单驱动）

1. `run-tests.ts` 增加 `--scope manifest --manifest <path>`：读 JSON 数组跑指定文件；现有目录 scope 原样保留。
2. `test.mjs`：smoke 中 backend 改调 manifest scope；`backend` target 保持全量 mock 兜底；usage 注释同步。
3. **防漂移**：run-tests.ts 在 mock scope 结束时对比文件系统与 summary，打印 `unclassified` 文件警告（不阻断）。
4. 文档同步：CLAUDE.md「测试规范」表格、dev-with-tdd-review skill 的 PROJECT_OVERRIDE 表（baseline/smoke 命令含义不变，仍是 `node scripts/test.mjs smoke`，但注明其圈子由 manifest 决定；全量兜底指向 `backend` target 或 nightly）。

## 8. Phase 5 — 实施顺序与验证

实施顺序（每步独立可验证）：

| 步骤 | 内容 | 验证 |
|---|---|---|
| S1 | measure-test-times.mjs + 首次规范测量（3轮×并发4） | CSV 产出、头部文件与试点采样趋势一致 |
| S2 | test-stats/ 目录 + 格式 + test.mjs 自动挂账 fail | 人为弄红一个测试→events 有记录 |
| S3 | smoke.manifest.json 首次生成（按 §6.1 倒排装箱） | smoke ≤60s ×3 次；backend 全量仍绿 |
| S4 | runner 改造（manifest scope + unclassified 警告） | `node scripts/test.mjs smoke/backend` 行为符合预期 |
| S5 | test-hygiene skill 编写 + 首次 AI 分类演练 | 报告落盘、迁移清单合理 |
| S6 | CLAUDE.md / skill 文档同步 | grep 引用一致 |

端到端验收：
- smoke 连续 3 次 ≤60s 且全绿；
- 注入破坏实验：临时改坏 `guard.ts` 一个分支 → 对应 smoke 用例变红 → 回滚恢复绿；同时演示 worked 记账（该用例 +1）；
- 全量 mock 无用例丢失（S3 前后文件数一致）；
- 双模式不受影响：纯测试编排层改动，不触碰业务代码（无需 packaged-e2e）。

## 9. 结论记录（2026-08-24 已拍板）

- **Q1 分类规则**：不设单文件硬线。全部稳定用例按执行时间**倒排**，从最长的开始移出，
  直至 smoke ≤60s 为止（见 §6.1）。worked 统计照常记录，仅用于同段位排序与报告。
- **Q2 frontend ~16s**：指 smoke 五段中 frontend 包 vitest 组件测试的现状耗时
  （`scripts/test.mjs` 注释 ~16s），是 60s 预算的固定开销之一；本期不动，
  仅在 backend 瘦身后 smoke 仍超标时才对 frontend 做同样倒排瘦身。
- **Q3 manifest 位置**：manifest = smoke 圈内测试文件清单（JSON 文件数组），runner 据此决定跑哪些文件、
  被移出的用例不进清单。放 `test-stats/smoke.manifest.json`，与统计产物同处，由分类 skill 维护。
- **Q4 全量兜底跑频**：每任务收尾必跑——多目标任务过程中只跑 smoke；
  单目标任务则每次直接跑全量兜底（见 §6.3）。

## 10. 风险

- **manifest 漂移漏测**：新用例默认不进 smoke → 靠 unclassified 警告 + 全量兜底双保险。
- **flaky 误判**：并发争抢可能造成假 flaky → 测量规范固定低并发、多轮；quarantine 需两轮判定周期确认。
- **计时口径分歧**：单文件中位数 vs 批量 wall time 可能背离（缓存/IO 差异）→ 验收永远以批量 wall time 为准。
- **试点数据偏差**：§2.2 数据为高并发单次采样，正式结论以 S1 复核为准，不得直接据此定稿 manifest。
