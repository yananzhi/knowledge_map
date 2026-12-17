# 终轮 Loop 执行计划（新 session 粘贴即用）

> 日期：2026-09-11 ｜ 基线：`dev` @ `75c89f8` 已 push，工作树干净，seed 干净（V12）。
> 位置：handoff 队列第 4→5 步（终轮 Loop → 最终重录）。前面全部做完：B0-B4、C0-C5、
> C6 前半、Phase5（BASE 瘦身）、Phase6（双开关全删+V13）、P0-b（降级派发）+P1（拒绝可定位）。
> 录制仍冻结，最终重录只做一次（本计划 Step 3）。

## 0. 一句话目标

**Loop 本体就是找 bug**：因为最近 batch/引导词 Skill 化改动量大，怀疑复杂端到端
（尤其 batch+引导词组合链）大概率跑不通。所以不停地执行这些端到端用例，
不成功就分析原因定位根因，有 bug 就修（TDD），修完重跑，直到连续两轮全绿。
然后提示词冻结 → 最终全量重录 → only-cached 验证 → push。
全程烧真钱（每轮约半小时 + 全量 token），每一步先看 Step 2 的红线再动手。

## 1. 环境铁律（违反必翻车）

- Node **v20.19.1**，npm 10.x。`node --version` 必须是 v20.19.1。
- 后端测试 workdir 固定 `packages/backend`：`node --import tsx --test <文件>`。
- mock 全量：`node scripts/test.mjs smoke`（项目根，约 3 分钟，不花钱）。
- 真机全量（`packages/backend`）：`npm run test:real`（mixed-cache-test，约 79 tests）。
- 新 **mock** 测试文件必须登记 `scripts/smoke.manifest.json`；**test-real 不进 smoke**
 （`run-tagged.ts` 自动发现 `*-real.test.ts`，无需登记，跑一遍验证即可）。
- 提交流程：commit → `git fetch origin && git rebase origin/dev`
 （before==after 无变动则跳过 smoke/amend，直接 push）
  → 有代码改动则 smoke 全绿 → `git commit --amend` 加 `[测试:smoke:passed]` → push。
- Edit：模板字面量反引号写成 `\``；中文双引号只在单引号/模板字符串里用；
  含 `$` 的 edit 后跑 build；禁脚本批量改文件（Windows 行尾陷阱）。
- 真机 Key 在 `packages/backend/src/test-cases/test-config.json`（gitignored，别外泄）。
- `plan/tmp/loop*/*.log` 已 gitignore（MB 级原始日志本地留存）；结论才进 `validation-loop-log.md`。

## 2. Step -1（必做前置）：skillBatch 生产对齐翻转

Phase6 故意遗留（见 `phase6-plan.md` §4）：`run-case.ts` 里 `skillBatch` 默认仍 `false`，
而生产路由恒 `true`。**不翻转就 Loop/重录，录制的是非生产行为，全白费。**

- 做：`run-case.ts` 的 `options?.skillBatch ?? false`（两处：`runCaseStreaming` + `runCase`）
  改默认 `true`；注释同步改（生产对齐，mock 安全：canned mock 不调 activate_skill，
  多一个可用工具不影响回放）。
- 验：`node scripts/test.mjs smoke` 全绿（若红，回滚翻转，改走 harness 显式传
  `skillBatch: true` 方案；但 hash 已是生产形状——见下）。
- 注意：`computeCurrentPromptHash` 已是生产 run1 形状（无 flag，Phase6 重锚）。
  基线在 `guided-learning-hash.test.ts`（run1 + run2-learning 双 hash）。
  Loop 中改提示词 → hash 测试先红 → 按文件内日期注释更新基线（Phase5 有先例），
  最终重录覆盖录制。

## 3. Step 0：补 3 个真机 harness（缺口，C2/C5 已立项、未建）

| 用例 | 内容 | 断言口径 |
|---|---|---|
| L1 `test-real/l1-*` | 无 hint 六主题 → 自然触发 | 断 activate learning，**不断言落袋**，断无乱调（直建 plan 工具） |
| L2 `test-real/l2-*` | 进行中 plan +“继续学” | 走 list/get 对接，不另起 plan |
| L4-agent `test-real/l4-agent-*` | “系统学勾股定理，页面都建好”一次说完，经 agent-flow（run1→run2→run3→后台） | 组合全链：plan/probe→确认→Batch→回填 node_id→占位→失败清单 |

照抄对象：`skill-routing-probe-real.test.ts`（探针骨架：样本表 + 20s 间隔 + `≥8/9` 阈值体例；
真机串行、样本间 20s+）；`85-learn-plan-prebuild-real.test.ts`（回填/HTML 落盘是
fire-and-forget → **轮询收敛**写法）；`cancel-routing-real.test.ts`（选路断言体例）；
`_helpers.ts` 的 `runRealCase` + `SkipCaseError` + `resolveRealLLMConfig`（无配置抛错，不静默跳过）。
`85` 的 skip 守卫是纪律（只许 force-real），新用例不断言落袋可走 mixed。

## 4. Step 1：找 bug 的 Loop（R1→R5 跑满五轮，不提前收）

Loop 体（每轮都一样，沿 Loop1-3 打法）：**跑复杂端到端 → 逐个失败分析定位 →
有 bug 就 TDD 修 → 重跑验证**。修 bug 只修代码/harness，不改测试断言迎合。

### 4.1 每轮先跑：重点复杂用例（batch+引导词组合链，嫌疑最大）

| 用例 | 为什么重点看 |
|---|---|
| L4-agent（新建） | 终极组合链：“系统学勾股定理，页面都建好”一次说完，run1→run2→run3→后台，plan/probe→确认→Batch→回填→占位→失败清单，任一环都可能断 |
| V1（无 hint 批量建页） | 对冲直建/空交付/步数耗尽的老病号，P0-b 降级派发第一次接受真机检验 |
| V2（拓扑+透传） | dependsOn/node_type 透传，planner 措辞一动就飘 |
| V4b（取消+abort） | 取消选路 + 在途 abort，F1/F2 教训集中地 |
| V5c（prebuild 真机） | freeze→spec→真跑→回填链路 |
| 85（plan prebuild，只 force-real） | planId 服务端生成，mixed 下跳过是纪律 |
| L1/L2（新建） | Skill 自然触发 + 续学对接 |
| cancel-routing + skill 探针 9 条 | 选路退化第一发现人 |

### 4.2 再跑：全量扫尾

1. `node scripts/test.mjs smoke`（红则停，先修 mock）——每轮开头跑一次即可。
2. 全量 `npm run test:real`（mixed），stdout 全程 `tee` 到 `plan/tmp/loop-final/Rn.log`。
   重点看 4.1 的用例；其余 70+ 条是回归网（录制回放，基本不花钱）。

### 4.3 逐个失败分析定位（Loop 的核心动作）

每个红用例按这套走（Loop1-3 每次都是这么定案的，详见 validation-loop-log）：

1. **先找故障精确位置**：读该轮 `Rn.log` + trace jsonl（`data-test-*/<user>/traces/`，
   别删，证据现场保留）+ `[llm-fetch]` 原始请求/响应。不要跳到“可能的原因”。
2. **对照实验**：单轮红先按 FLAKE 协议重跑一次（V1/V4b/39 有抖动史）；
   不稳定就换参/换输入缩小范围；拿不准是模型抽风还是代码 bug 时，用小复现脚本
   把场景剥到最小再定罪。
3. **区分症状和根因**：修根因，不修症状。修完补 mock 回归（TDD），harness 脆弱就加固 harness。
4. **分类记账**：新 finding / flake（同现象两次才记）/ 已知（Loop1-3 已有结论）。
   结论追加到 `plan/tmp/2026-09-09-validation-loop-log.md`（只记证据与发现，不改设计）。
   - relay 429/503 雪崩 → 整轮作废重跑（`cancel-5.log` 先例），不要修代码。
   - `85` 只许 force-real（skip 守卫）；若出现 `recorded-responses.json` 必须删除。
   - P0-b 新语义：trace 偶见 `plan_dispatch_fallback` 是**预期降级**（不是 bug）；
     若某轮 fallback 高频出现，回看 bug 文档根因 2（拒绝率）是否复发。
   - P1 新语义：`write_subtask_spec` 回退采用时 display 带回退注记、任务树挂 root；
     未来任务名 + 缺 inputs 仍拒绝是对的（保 child-first 嵌套）。

轮间允许改提示词（录制冻结中，重录覆盖一切），但必须记（影响 hash 基线 + 最终重录）。
hash 测试红了按 `guided-learning-hash.test.ts` 内日期注释更新基线（Phase5 有先例）。

## 5. Step 2：提示词冻结 → 最终全量重录 → only-cached → push

1. 跑满 R1→R5 五轮（不提前收）。出口：五轮跑完且最后一轮全绿（含 L1/L2/L4-agent）
   → 宣布提示词冻结（此后一字不改提示词/instructions/descriptions）；
   若 R5 仍有红，继续加轮直到连续两轮全绿再冻结。
2. `npm run test:real:record` 全量重录（`85` 会自动跳过，纪律）。
3. `npm run test:real:only-cached` 验证（只跑有录制，全过 = 录制自洽）。
4. `node scripts/test.mjs smoke` 全绿 → commit → rebase → amend `[测试:smoke:passed,real:passed]` → push。

## 6. 禁区与已知坑（全文背下来再开工）

- **不动 manifest/instructions 措辞**：动一字 = C-S2R 24 条重跑（贵）。选路退化先怀疑采样抖动。
- `list_learning_plans` 的 display 必须带 plan id 全串（模型只读 display，C6-85 教训）。
- 回填/HTML 落盘 fire-and-forget：真机断言一律轮询收敛，禁止直断。
- V1/V4b/39 抖动史：单轮红先重跑（FLAKE 协议），relay 雪崩整轮作废。
- smoke 会把 `packages/backend/data/seed` 脏成 `_version` 13（41 文件纯 stamp，
  Phase6/P0-b 两次复现）：**还原，不提交**（`git checkout -- packages/backend/data/seed`）。
  另：`scripts/long-task-e2e` 旧 harness 只清了 seed 的 batch_mode，深层 Skill 路适配未做；
  Loop 中若用它，以本计划的 harness 为准，它只做参考。
- `plan/tmp/2026-09-10-guided-skill-design.md` §5 确认清单、C-S1~S3 报告是选路基线；
  行为疑问先查 `2026-09-09-validation-loop-log.md`（Loop1-3 取证），不要重挖。

## 7. 必读文件（按顺序，新 session 先读完再开工）

1. 本文件（执行计划）→ 2. `plan/tmp/2026-09-11-final-loop-plan.md`（终轮口径）
   → 3. `plan/tmp/2026-09-09-validation-loop-log.md`（全部取证与坑位）
   → 4. `plan/bug追踪/bug-长程任务planner步数耗尽.md`（P0-b/P1 上下文，§四 TODO 全关）
   → 5. `plan/Agent核心流程重构/总体方案-v1.md`（目标与六阶段）
   → 6. C-S1/C-S2/C-S2R/C-S3 四份实验报告（选路基线）。
