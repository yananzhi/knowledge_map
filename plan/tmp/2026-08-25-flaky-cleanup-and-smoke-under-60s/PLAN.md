# 计划：Flaky 清洗 + Smoke 提速至 60s 内（并发 2）

- 日期：2026-08-25
- 状态：已评审待执行
- 取代：`plan/tmp/2026-08-24-smoke-under-60s-test-value-stats.md` 的执行部分（该文件的价值统计体系**拆出本任务**，另行安排）
- 断点续作协议：见 `STATE.md` 与 §2 执行协议。任何新会话从 `PLAN.md + STATE.md + logs/` 恢复，不依赖原 Agent 上下文。

---

## 1. 目标与非目标

### 任务 A（先行）：清洗所有 flaky 用例

- backend mock 以 **并发数 = 当前环境 CPU 核数**（运行时自动探测，可能是虚拟环境）整体跑 ≥10 轮；
- frontend vitest **固定低并发 ≤2 forks**——vitest.config.ts 钉死 `maxForks: 1` 的原因是
  Node v20 下多进程会饿死事件循环、制造 waitFor/loadData 超时假失败；前端靠轮次数（≥10 轮）补偿暴露强度；
- 任何一轮出现失败的用例 → 标记为 flaky 候选（单跑能过、整跑挂 → 大概率时序问题）；
- 逐个分析根因并修复；**修复验证必须回到与检测相同的并发环境复测**，单跑通过不算数；
- **伪 flaky 判定规则**：单文件单跑稳定复现失败、且跨多轮多组合失败的才算用例缺陷要修；
  仅在并发下偶发、单跑必过的，先怀疑环境饥饿型假失败，归档为 environment-noise 不修、不阻塞 A 关闭。

### 任务 B（A 完成后）：smoke 总 wall time ≤60s

- 口径：**shared + frontend + electron + audit + backend 圈内用例的总和** ∈ [50s, 60s] 即合格；
- 运行并发固定为 **2**；
- 方法：串行逐文件计时 ×5 取平均 → 倒排 → 倒排贪心装箱估初始切割 → 以并发 2 整体试跑校准 → 迭代收敛；
- **Pre-Commit 套件 = Smoke ∪ Smoke Slow（全量）**，在提交流程 rebase 之后、push 之前跑一次；
  不删除任何用例。

### 套件命名规范（2026-08-25 定稿，全项目文档统一用语）

| 名称 | runner target | 成员 | 成员来源 |
|---|---|---|---|
| **Smoke** | `node scripts/test.mjs smoke` | 快速圈内用例 | `smoke.manifest.json` 显式清单 |
| **Smoke Slow** | `node scripts/test.mjs smoke-slow` | 圈外慢用例 | **派生**：全量发现 − manifest，不单独维护 |
| **Pre-Commit** | `node scripts/test.mjs pre-commit` | Smoke ∪ Smoke Slow = 全量 | 无需清单 |

- 三者都是一等名称；"圈外集合""extended""PCV"等旧称废弃，不再出现在正式文档；
- Smoke Slow 名字是一等的、成员是派生的——新用例天然落入 Smoke Slow，防漂移零维护；
- manifest 圈定的只是 backend/frontend 两段的文件集合；shared / electron / audit 三段
  恒在 Smoke 内整段执行，不经 manifest 过滤。

### 非目标（本任务不做）

- 价值统计体系（events.jsonl / worked 记账 / test-hygiene skill）——拆出，后续单独任务；
- real LLM 测试、e2e、packaged-e2e 的提速或改造；
- frontend/electron/shared 单套件本身的内部优化。

### 顺序约束（为什么 A 必须先于 B）

flaky 用例内部的轮询/重试会污染计时数据——带着时序问题测出的"平均耗时"是失真的，
装箱决策建立在坏数据上。所以先修 flaky，再计时裁剪。

---

## 2. 执行协议（断点续作 + 子 Agent 规则）

### 2.1 目录即状态

```
plan/tmp/2026-08-25-flaky-cleanup-and-smoke-under-60s/
  PLAN.md          本文件：主计划与步骤清单（步骤带勾选状态）
  STATE.md         断点指针：当前进行到哪一步、下一步干什么、基准环境参数
  logs/            每步一份日志 step-{ID}-{主题}.md（append-only，写完不改）
  artifacts/       原始数据：每轮失败输出、flaky 名单 JSON、计时 CSV、试跑记录
```

### 2.2 每步的强制动作

1. **开始前**：读 `STATE.md` 确认当前步骤 ID 与下一步指令；
2. **结束后**：
   - 写 `logs/step-{ID}-{主题}.md`：时间戳、commit hash、做了什么、关键数据（轮次结果/耗时/失败清单）、结论、遇到的问题；
   - 更新 `PLAN.md` 对应步骤的勾选状态；
   - 更新 `STATE.md`：「已完成」+「下一步」两栏。
3. 中断恢复方法：新会话只需读 `PLAN.md`（总览）→ `STATE.md`（断点）→ 最近 1~2 份 log（上下文），即可继续。

### 2.3 子 Agent 使用规则（子 Agent 不稳定）

- **允许派给子 Agent**：只读操作——搜代码、读文件、汇总信息、只读分析根因；
- **禁止派给子 Agent**：一切读写操作——改代码、建文件、跑会产生副作用的命令；
- 所有写操作由主 Agent 亲自执行。

### 2.4 Git 工作流约定

- **分支**：本任务全程在独立分支 **`refactor/smoke-tests`** 上进行（从 `dev` 创建，S0.2 时创建并切换），
  不碰其他工作分支；
- **commit 节奏**：每个步骤（S/A/B 各步）完成即本地 commit；每个 flaky 修复独立 commit（可回滚）；
- **push 政策**：任务期间**只 commit 不 push**；B6 收尾后一次性走 CLAUDE.md 提交前强制流程
  （rebase → pre-commit 全量验证 → amend → push → 合回 `dev`）；
- **中间产物入库**：PLAN.md / STATE.md / logs/ / artifacts/ 及新脚本
  （flaky-detect.mjs、measure-test-times.mjs、smoke.manifest.json）均随分支进 git；
- commit message 约定：`test(smoke-tests): {step-id} {一句话}`
  （如 `test(smoke-tests): A4 fix git-state-service race`；scope 取分支名后缀，
  conventional commit 的 scope 内不放斜杠）；
  过程 commit 不带 `[测试:...]` 标签——该标签属于最终合并提交。

---

## 3. Phase 0：环境探测与基础设施

| 步骤 | 内容 | 完成标志 |
|---|---|---|
| S0.1 ✅ | 建立本目录骨架（PLAN/STATE/logs/artifacts） | 目录存在 |
| S0.2 ✅ | 从 `dev` 创建并切换到 `refactor/smoke-tests` 分支；探测执行环境并写入 STATE.md：CPU 核数（优先 `os.availableParallelism()`，回退 `os.cpus().length`——前者尊重 cgroup 配额，对虚拟环境更准）、Node 版本、OS、git commit。**Node 必须为 v20.19.1，否则停止并报告用户** | STATE.md 有基准参数表，分支已切 |
| S0.3 | 写 `scripts/flaky-detect.mjs`：按 suite 分别以约定并发重复跑指定测试套件 N 轮，逐轮记录（轮次、失败文件、完整错误输出）到 artifacts/，支持断点续跑（已完成轮次跳过）。默认并发：backend = 探测核数；frontend = 2 | 脚本可独立运行 |

> 注 1：node --test 默认并发本就 ≈ CPU 核数，backend 侧显式钉死并增加轮次维度；
> 注 2：frontend 并发覆盖**不能用 `--maxWorkers`**——vitest.config.ts 显式 `maxForks: 1` 优先级高于
> CLI maxWorkers（已核实 vitest 3.2.4 解析逻辑），必须用
> `--poolOptions.forks.maxForks=2 --poolOptions.forks.minForks=2` 或环境变量 `VITEST_MAX_FORKS=2`。

---

## 4. Phase A：Flaky 清洗

### A1 检测（backend）

```bash
node scripts/flaky-detect.mjs --suite backend --rounds 10 --concurrency <S0.2探测值>
```

- 全量 mock 文件 ×10 轮 @ 高并发（2026-08-25 实测 ~164 个：agents 50 / services 58 / routes 28 /
  test-cases 26 / src 顶层 2；发现逻辑动态计数，此数仅供预估）；
- 产物：`artifacts/flaky-backend-rounds.json`（逐轮原始记录）+ 控制台汇总。

### A2 检测（frontend）

```bash
node scripts/flaky-detect.mjs --suite frontend --rounds 10 --concurrency 2
```

- vitest 组件测试 ×10 轮 @ 固定低并发 2 forks（原因与覆盖方式见 §3 注 2 与 §1 任务 A 说明），
  产物同理 `flaky-frontend-rounds.json`。

### A3 汇总名单

- 生成 `artifacts/flaky-list.json`：`[{ file, pkg, failedRounds: [3,7], firstError, errorType }]`；
- 生成报告 `logs/step-A3-flaky-report.md`：按疑似原因初分类（时序/端口/文件竞争/轮询超时…）；
- **判定规则：≥1 轮失败即入名单，无豁免。**

### A4..An 逐个修复（每个 flaky 一个子步骤，动态编号）

每个 flaky 用例走固定小循环：

1. （可派只读子 Agent）定位文件 → 读错误输出 → 只读分析根因假设；
2. （主 Agent）写修复代码（遵循 TDD：能写复现测试就先红后绿）;
3. （主 Agent）**回归验证 = 回到该用例的检测环境复跑全量 3~5 轮全绿**（不是单跑该文件！；
   backend 用例 = 高并发全量，frontend 用例 = 低并发 2 全量）；
   - 若该用例只在特定组合下失败，须包含触发组合；
4. 写 `logs/step-A{n}-{file}.md` 记录根因、修法、复验数据；
5. 更新 flaky-list.json 该条目状态为 fixed。

### A-Final 清洗验收

- 验收标准：backend 全量 ×10 轮 @ 高并发 0 失败；frontend 全量 ×10 轮 @ 低并发 2 0 失败；
- **出口规则**：若两轮修复迭代后仍有残余失败，按 §1 伪 flaky 判定规则复核——
  属环境饥饿型假失败的记入 `artifacts/environment-noise.md` 归档不修、不计入验收门；
  属真实缺陷但短期修不掉的，单独列表报告用户拍板（移入 Smoke Slow / 暂缓），不得静默放过；
- 结果写入 `logs/step-A-final-acceptance.md`，任务 A 关闭。

---

## 5. Phase B：Smoke 提速至 [50, 60]s @ 并发 2

### B1 串行计时

- 写 `scripts/measure-test-times.mjs`：逐文件串行 spawn 计时（backend mock + frontend vitest），
  每文件 **5 轮取平均**，输出 `artifacts/timing.csv`（pkg,file,round1..round5,avgMs）；
- 支持断点续跑（已测文件跳过）；同一 commit 上测完，工作树脏则标记 dirty；
- 待定细节（执行时定）：明显秒级的文件是否降为 1~2 轮省时（~164 文件 ×5 轮串行预计 2h+，
  前端逐文件 vitest 启动开销另计），默认遵守 5 轮，除非执行者判断纯浪费。

### B2 倒排贪心初始切割

- 输入 timing.csv，倒排；
- 按「实际运行 ≈ 2~4 并发资源」折算，**贪心累计装箱**：从最长文件开始依次装入，
  直到预计累计时间触及 backend 可用预算为止 = 初始 Smoke 圈；其余留在 **Smoke Slow**
  （仍属 Pre-Commit 全量范围，只是不占 Smoke 预算）；
- 固定开销实测值代入：shared / electron / audit 各自实测 + frontend 圈内部分（B3 一并校准）；
- 产物：`artifacts/manifest-candidate.json`。

### B3 试跑校准循环（核心）

```
loop（硬上限 10 次迭代）:
  1. 以并发 2 整体跑当前 smoke 圈子（五段全跑，真实 wall time）；同圈子跑 3 次取中位数再判定
  2. 中位 wall > 60s → 移出倒排最大的一批 → 继续 loop
     中位 wall < 50s → 从 Smoke Slow 池移入消耗最小的一批 → 继续 loop
     50 ≤ 中位 wall ≤ 60 → 收敛，退出
  3. 每次迭代记录 artifacts/trial-{n}.json（圈子、3 次 wall、中位数、决策）；
     已评估过的圈子以文件集合 hash 判重，禁止重入
```

- 装箱目标带按 **[53s, 57s]** 对齐（给 Windows 抖动留余量，使"连续 3 次 ∈[50,60]"可达）；
- 试跑时圈定的是**清单**，runner 尚未改造也能用临时脚本驱动；
- 收敛后冻结清单为 **`scripts/smoke.manifest.json`**（挨着 test.mjs，进 git；格式见 B4）；
- **不可收敛出口**：迭代满 10 次仍未入带，或圈缩到只剩固定三段仍 >60s → 停止循环，
  全部 trial 数据与结论写入 `logs/step-B3-unconverged.md`，报告用户拍板，不得自行放宽口径。

### B4 Runner 改造

1. `run-tests.ts` 新增 `--scope manifest --manifest <path>`：读清单跑指定文件，现有目录 scope 原样保留；
   **防假绿三条硬规则**：①manifest 条目与发现集比较前统一转正斜杠归一化（Windows 反斜杠坑）；
   ②任一 manifest 条目未命中发现集 → 报错退出非零（防路径失配导致空交集仍 exit(0) 假绿）；
   ③命中文件数为 0 或低于合理阈值（如 <20）→ 视为失败退出非零；
2. frontend 消费 manifest 规格：`test.mjs` 对 frontend 段直接 spawn `npx vitest run <files...>`
   传显式文件列表（vitest 位置参数天然支持文件过滤），不改动 frontend package.json scripts；
   smoke-slow / pre-commit 同理分别传 补集列表 / 全量列表；
3. manifest 格式（pkg 分组的相对路径数组，**统一正斜杠**；只描述 Smoke 圈。Smoke Slow 与
   Pre-Commit 都不需要清单——前者由 全量发现 − manifest 派生，后者就是全量文件发现；
   新用例天然落入 Smoke Slow，防漂移零维护）：

```json
{ "version": 1, "backend": ["src/services/x.test.ts"], "frontend": ["src/components/X.test.tsx"] }
```

   落盘路径：**`scripts/smoke.manifest.json`**（进 git）。

4. `test.mjs`：
   - `smoke` target：backend/frontend 改调 manifest scope；
   - 新增 `smoke-slow` target：跑 **Smoke Slow**（backend/frontend 按 全量 − manifest 取补集文件；
     shared/electron/audit 不重复跑——它们恒在 Smoke 圈内且秒级）；
   - 新增 `pre-commit` target：**跑全量**——五段结构与现行 smoke 相同
     （shared + backend + frontend + electron + audit），但 backend/frontend **不做 manifest 过滤**，
     即 Smoke ∪ Smoke Slow 全部 mock 用例；
   - usage 注释同步；
5. 文档同步：按下方「B4.5 双套件文档同步细则」执行（skill 与 CLAUDE.md 的具体修改内容以该节为准）。

### B4.5 双套件文档同步细则（B1–B4 改造全部完成后执行）

> 本节是 skill 与 CLAUDE.md 修改的唯一依据，防止执行时凭记忆走样。

**一、`.claude/skills/dev-with-tdd-review/SKILL.md`（工程内项目层）——核心宣告：
smoke 已拆分为两个套件：Smoke 套件 + Pre-Commit 套件。必须说明三件事：**

1. **何时跑哪个套件**（工作流）：
   - 开发一个特性，特性在中间拆成多个小目标时：**每个小目标完成 → 跑 Smoke 套件**
     （`node scripts/test.mjs smoke`，≤60s 快速反馈）；
   - **提交流程中 rebase 之后、push 之前 → 跑 Pre-Commit 套件**
     （`node scripts/test.mjs pre-commit`，全量兜底）。
   - 必须写明关系：**Pre-Commit = Smoke ∪ Smoke Slow（合集）**，三个套件名与 runner 命令
     一一对应（照抄 PLAN.md §1 套件命名规范表）。
2. **新增用例的归属规则**（后续开发加测试时的分流依据，两条原则）：
   - **时间原则**：耗时短的进 Smoke，耗时长的进 Smoke Slow；
   - **价值原则**：TDD 产生的用例中，**证明了 bug 存在的复现用例**（BUG: 红→绿）尽量进 Smoke；
     **纯守护用例**（guard）进 Smoke Slow。
   - 语义澄清（必须写进 skill）：归属规则决定的是**是否进入 Smoke 快速圈（manifest）**。
     归入 Smoke Slow 的用例平时由 Pre-Commit（= Smoke ∪ Smoke Slow）跑到——
     含义是"不占 Smoke 预算"，而非"没人跑它"。
3. PROJECT_OVERRIDE 表同步：baseline/smoke 行注明"圈子由 manifest 决定"；新增 pre-commit 命令行。

用户级母本 skill（~/.claude/skills/dev-with-tdd-review/）是通用七步定义，不含套件细节，不改动。

**二、`CLAUDE.md`「测试规范」章节书面修订：**

1. 重写套件清单表：列明现有全部套件，采用统一命名 **Smoke / Smoke Slow / Pre-Commit**
   （边界与成员来源照抄 PLAN.md §1 套件命名规范表）；
2. **描述三套件的作用与关系**：Smoke = 开发过程中每个小目标的快速反馈圈（≤60s @ 并发 2）；
   Smoke Slow = 慢速扩展圈（有价值但超出 Smoke 预算的用例）；
   Pre-Commit = Smoke ∪ Smoke Slow 全量验证圈（rebase 后、push 前跑）。
   三者关系必须写成"Pre-Commit = Smoke ∪ Smoke Slow"，严禁写成"互补/补集"；
3. 「提交前强制规则」段落改写：rebase 之后的测试环节由 smoke 替换为 pre-commit
   （commit → stash 隔离 → rebase → **pre-commit** → amend → push；D2 已拍板，见 STATE.md）。

### B5 验收

- `node scripts/test.mjs smoke` 连续 3 次 wall ∈ [50,60]s 且 PASS；
- 合集恒等式验证：`smoke` 圈内文件数 + `smoke-slow` 文件数 = `pre-commit` 覆盖文件数
  = 全量发现数（无用例丢失）；三个 target 各跑一遍 PASS；
- 注入破坏实验：临时改坏一个业务分支 → 对应 smoke 用例变红 → 回滚恢复绿（证明圈子仍有拦截力）；
- 双模式不受影响：纯测试编排层改动，不触碰业务代码。

### B6 收尾

- 文档同步核对：对照 §5 B4.5 细则逐条 grep 核对 skill 与 CLAUDE.md 已落实；
- 总日志 `logs/step-B6-final.md`；PLAN.md 全部勾选；STATE.md 标记任务关闭；
- 合流：按 §2.4 走完整提交流程，把 `refactor/smoke-tests` 分支合回 `dev`。

---

## 6. 风险与对策

| 风险 | 对策 |
|---|---|
| 高并发下 10 轮仍漏掉偶发 flaky | 轮数可加（--rounds 参数）；Pre-Commit 全量每次提交都会重跑，天然二次过滤 |
| 前端高并发制造事件循环饥饿假失败 | frontend 固定 ≤2 forks（vitest.config.ts 既有约束），靠轮次数补偿；伪 flaky 判定规则见 §1 |
| 修复引入新行为变化 | 每个 fix 独立 commit 可回滚；复验必须回到该用例的检测环境 |
| 串行计时长（预计 2h+） | 支持断点续跑；秒级文件可降轮数（B1 待定细节）；后台挂着跑即可 |
| 试跑校准震荡（移出又移进） | 移动步长设为一批；圈子 hash 判重禁止重入；迭代硬上限 10 次；不可收敛出口见 B3 |
| manifest 漂移漏测 | 新用例即使漏登 manifest 也天然落入 Smoke Slow，提交前 Pre-Commit 必跑到 |
| manifest 匹配静默假绿 | B4 防假绿三条硬规则：归一化 + 未命中报错 + 数量阈值 |
| 计时数据被残留 flaky 污染 | 顺序硬约束：A-Final 未验收不得开始 B1 |

---

## 7. 已拍板决策记录

1. 并发策略（2026-08-25 修订）：backend = 运行时探测的 CPU 核数（优先 availableParallelism）；
   **frontend = 固定低并发 ≤2 forks**（vitest.config.ts `maxForks:1` 既有约束，高并发会制造
   事件循环饥饿假失败），靠轮次数 ≥10 补偿；
2. flaky 检测范围 = backend mock + frontend vitest 两边都洗；
3. 50~60s 口径 = 五段总 wall time；B3 装箱目标带 [53s, 57s]；
4. Pre-Commit = 全量（Smoke ∪ Smoke Slow，超集），提交流程中位置 = rebase 之后、push 之前
   （取代原 smoke 复验位）；
5. 价值统计体系拆出本任务，后续另立计划；
6. 断点续作硬要求：所有进度落盘工程内，跨 Agent 会话可恢复；子 Agent 仅限只读；
7. 双套件文档规范：改造完成后必须修订 dev-with-tdd-review skill 与 CLAUDE.md，
   内容按 §5 B4.5 细则执行——①何时跑 Smoke/Pre-Commit；②新用例分流规则
   （短→Smoke、长→Smoke Slow；TDD bug 复现用例→Smoke、守护用例→Smoke Slow）；
   ③CLAUDE.md 套件清单书面重写并描述三套件作用；
8. D2 拍板：方案 a/b 均否决。综合方案——Pre-Commit 是 Smoke 的超集，rebase 后跑 Pre-Commit
   即天然覆盖 smoke 复验；开发过程中每个小目标仍只跑 Smoke；
9. 套件命名定稿：圈内 = **Smoke**，圈外 = **Smoke Slow**，
   **Pre-Commit = Smoke ∪ Smoke Slow（合集）**。Smoke Slow 成员动态派生（全量发现 − manifest），
   不维护第二份清单；runner 提供 `smoke-slow` target。旧称 extended / PCV / "圈外集合" 废弃。
   规范表见 §1；
10. Git 工作流（2026-08-25 评审后拍板）：独立分支 **`refactor/smoke-tests`**（自 dev 创建），
    任务期间只 commit 不 push，每个 flaky 修复独立 commit，收尾一次性走完整流程合回 dev；
    中间产物与新脚本随分支进 git（细则见 §2.4）；
11. manifest 落盘路径 = **`scripts/smoke.manifest.json`**（进 git）。
