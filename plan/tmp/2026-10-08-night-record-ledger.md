# 今晚录制战役台账（2026-10-08）

- 模型：`muse-spark-1.3-contributor`（Open Code Go，`openai-responses`，`https://opencode.ai/zen/go/v1`）
- 线路：**必须走代理 `http://127.0.0.1:18889`**（直连 403 RegionError，10-08 实测 3 次一致）
- 配置：`test-config.json` 的 `real_llm`（已带 proxy），不设 `TEST_REAL_LLM_PROFILE`
- 模式：`TEST_REAL_MODE=force-real-and-record`，单文件/单 case 串行，一次一个
- Node：`%LOCALAPPDATA%\nvm\v20.19.1\node.exe`（v20.19.1）
- 收口标准：record 绿 → `only-cached` 复验回放绿 → 标记已录
- 旧 `runRealCase` 文件（102）：跑前确认无录制、跑后若红则删毒录制（跑完即写）
- 改动不 commit，全部留在工作树

## 队列（43 待录 + 1 设计跳过）

| # | 文件 | cases | 写盘方式 | 状态 |
|---|---|---|---|---|
| Q1 | `94-prereq-tool-basic-real.test.ts` | 94,95,96,97,98,99,100,101（8） | AndSaveOnPass | ⬜ |
| Q2 | `330-prereq-explicit-real.test.ts` | 330,331,332,333（4） | AndSaveOnPass（已有 `.muse.json`） | ⬜ |
| Q3 | `320-prereq-graph-miss-real.test.ts` | 320–329（10） | AndSaveOnPass（已有 `.muse.json`） | ⬜ |
| Q4 | `300-prereq-graph-hit-real.test.ts` | 300–319（20） | AndSaveOnPass（已有 `.muse.json`） | ⬜ |
| Q5 | `102-electricity-visual-review-real.test.ts` | 102（1，重：page-gen+critic+Chromium） | 旧 runRealCase⚠️ | ⬜ |
| — | `85-learn-plan-prebuild-real.test.ts` | 85 | 设计跳过：仅 force-real、永不写录制（server-generated id 不可回放） | ⏭️ |

范围外（无 real runner 引用，不录）：`35,36,37,38,54,55,56,59,60,61,62,63,64,67,73~79-classification*,74-learn-linear-equation-prereq-gap,cont-where-empty-map,guided-learning-off-fast-path,learning-entry-math`（mock-only 或 helper）；直驱 LLM 无录制机制的（39/41-long-task/42-skill-batch/86/l1/l2/l4*/cancel-routing/skill-*probe/skill-author/v1/v2/v3b/v4b/v5c/v5d/plan-link-reorg/e2e/50）；learning-plan（fixture 即录制，7 份齐）。

## 逐 case 记录

<!-- 格式：### <caseId> ✅已录 / ❌失败 / ⏭️跳过 + 原因/修复/耗时/token -->

### 94-prereq-tool-basic ✅已录（金丝雀）
- record 177s 通过，`recorded-responses.json` 4KB 落盘；`only-cached` 回放通过（121s，主轮 0 token；耗时来自回放路径下 title/guidance 子调用仍真调，P2-10 已知缺口）
- 用户问"学分数除法前需先会什么"，LLM 调 `get_learning_prerequisites` 并转述"分数乘法"，符合预期

### 95-prereq-cross-level ✅已录
- record 213s 通过，录制 6.6KB；`only-cached` 回放通过

### 96-prereq-base-node ✅已录
- record 50s 通过，录制 3.9KB；`only-cached` 回放通过（1s）

### 97-prereq-unknown ✅已录
- record 64s 通过，录制 3.6KB；`only-cached` 回放通过

### 98-prereq-ambiguous ✅已录
- record 182s 通过，录制 5.2KB；`only-cached` 回放通过

### 99-prereq-recursive ✅已录
- record 190s 通过，录制 5.1KB；`only-cached` 回放通过

### 100-prereq-decide-start ✅已录
- record 41s 通过，录制 3.1KB；`only-cached` 回放通过（1s）

### 101-prereq-build-page ✅已录
- record 126s 通过，录制 23.9KB；`only-cached` 回放通过
- Q1（94–101）8/8 全录完

### 330-prereq-explicit-fraction-mul ✅已录
- record 178s 通过，录制 4.6KB；`only-cached` 回放通过

### 331-prereq-explicit-triangle-similar ✅已录
- record 164s 通过，录制 4.1KB；`only-cached` 回放通过

### 332-prereq-explicit-density ✅已录
- record 171s 通过，录制 4.2KB；`only-cached` 回放通过

### 333-prereq-explicit-atomic-structure ✅已录
- record 172s 通过，录制 3.9KB；`only-cached` 回放通过
- Q2（330–333）4/4 全录完

### 320-prereq-graph-miss-calculus ✅已录
- record 308s 通过，录制 13.2KB；`only-cached` 回放通过

### 321-prereq-graph-miss-definite-integral ✅已录
- record 393s 通过，录制 10.6KB；`only-cached` 回放通过

### 322-prereq-graph-miss-space-vector ✅已录
- record 159s 通过，录制 11.4KB；`only-cached` 回放通过

### 323-prereq-graph-miss-quantum-entanglement ✅已录
- record 182s 通过，录制 12.1KB；`only-cached` 回放通过

### 324-prereq-graph-miss-relativity ✅已录（修过 hints + 重试 1 次）
- 第 1 次：红，1060s 超 `it` 15min 超时。根因：该轮 Agent 在单步内自主走进全量 prebuild（`advance_learning_plan → write_subtask_spec×12 → dispatch_pending → finalize_batch`，9 个 page-gen 子 agent），同形状的 320–323 均未触发，属行为方差。另发现 L3 hints 有错字"参考系"（正确"参照系"），模型写的"速度与参照系"命中不了—— latent 断言失败。
- 修复（测试侧小修）：`320-*.test.ts` + `scripts/gen-prereq-graph-cases.mjs` 的 324 hints 改为接受两种写法 `["光速","参照系","参考系","时空","牛顿"]`（模型两种都写过，见 312 muse 录制）。
- 第 2 次：419s 通过（未进 batch），录制 19KB；`only-cached` 回放通过。
- ⚠️ 遗留观察（未达决策线）：单步引导学习用例存在"自主进 prebuild"方差；若后续 case 高频复现，再升级为待决策（是否给 batch 加用户确认门）。

### 325-prereq-graph-miss-equilibrium-constant ✅已录
- record 278s 通过，录制 12.4KB；`only-cached` 回放通过

### 326-prereq-graph-miss-apoptosis ✅已录
- record 232s 通过，录制 13.6KB；`only-cached` 回放通过

### 327-prereq-graph-miss-subjunctive ✅已录
- record 147s 通过，录制 10.7KB；`only-cached` 回放通过

### 328-prereq-graph-miss-poetry-appreciation ✅已录
- record 264s 通过，录制 10.5KB；`only-cached` 回放通过

### 329-prereq-graph-miss-recursion ✅已录
- record 191s 通过，录制 10.7KB；`only-cached` 回放通过
- Q3（320–329）10/10 全录完

### 300-prereq-graph-fraction-mul ✅已录
- record 65s 通过，录制 4.4KB；`only-cached` 回放通过

### 301-prereq-graph-linear-one ✅已录
- record 114s 通过，录制 18KB；`only-cached` 回放通过

### 302-prereq-graph-quadratic-one ✅已录
- record 192s 通过，录制 12.1KB；`only-cached` 回放通过

### 303-prereq-graph-circle-perimeter-area ✅已录
- record 166s 通过，录制 13.4KB；`only-cached` 回放通过

### 304-prereq-graph-function-concept ✅已录
- record 252s 通过，录制 10.6KB；`only-cached` 回放通过

### 305-prereq-graph-triangle-similar ✅已录
- record 143s 通过，录制 9KB；`only-cached` 回放通过

### 306-prereq-graph-pythagorean ✅已录
- record 283s 通过，录制 11.1KB；`only-cached` 回放通过

### 307-prereq-graph-random-event ✅已录
- record 125s 通过，录制 11.5KB；`only-cached` 回放通过

### 308-prereq-graph-set-concept ✅已录
- record 159s 通过，录制 10.2KB；`only-cached` 回放通过

### 309-prereq-graph-derivative ✅已录
- record 125s 通过，录制 10.9KB；`only-cached` 回放通过

### 310-prereq-graph-derivative-ambiguous ✅已录
- record 130s 通过，录制 11.5KB；`only-cached` 回放通过

### 311-prereq-graph-density ✅已录
- record 167s 通过，录制 9.5KB；`only-cached` 回放通过

### 312-prereq-graph-vt-graph ✅已录
- record 318s 通过，录制 14.7KB；`only-cached` 回放通过

### 313-prereq-graph-liquid-pressure ✅已录
- record 144s 通过，录制 9.9KB；`only-cached` 回放通过

### 314-prereq-graph-base-node ✅已录
- record 112s 通过，录制 9.7KB；`only-cached` 回放通过

### 315-prereq-graph-balance-equation ✅已录
- record 122s 通过，录制 10.3KB；`only-cached` 回放通过

### 316-prereq-graph-atomic-structure ✅已录
- record 143s 通过，录制 11.7KB；`only-cached` 回放通过

### 317-prereq-graph-water-ionization ✅已录
- record 108s 通过，录制 15.2KB；`only-cached` 回放通过

### 318-prereq-graph-enzyme ✅已录
- record 308s 通过，录制 16.7KB；`only-cached` 回放通过

### 319-prereq-graph-gene-frequency ✅已录
- record 131s 通过，录制 8.9KB；`only-cached` 回放通过
- Q4（300–319）20/20 全录完

### 102-electricity-visual-review ✅已录（先修了 vision 透传）
- 跑前分析：`run-case.ts:759` 写盘 `vision` 取自 test-config，而 `real_llm` 无该字段 → 默认 false → critic 门禁直接 `critic-unavailable` 必红。修：`test-config.json` 的 `real_llm` 加 `"vision": true`（gitignored 测试配置；`resolveLLMConfig:302` 原生支持该字段）。
- record 277s 通过（建页→截图→critic 可解析 JSON→报告落盘），录制 35.9KB；`only-cached` 回放通过。
- Q5（102）1/1 全录完

## 收尾总览
- 43/43 待录 case 全部录制 + `only-cached` 回放验证通过；85 按设计跳过（仅 force-real、永不写录制）。
- 测试侧修复 3 处（未提交）：320 spec 324-hints 错字（+生成脚本同改）、test-config `real_llm.vision=true`。
- 待决策：无（"单步用例自主进 prebuild"仅出现 1 次，未达决策线，留作观察）。

## 回放全绿后续（2026-10-09：用户要求把录制回放也跑绿）

- 口径：`only-cached` 跑 72 个 runCase 系文件（21 个直驱真调文件除外：39/41-long-task/42-skill-batch/86/l1/l2/l4×2/v1/v2/v3b/v4b/v5c/v5d/cancel-routing/skill-routing-probe/skill-author/plan-link-reorg/50/e2e/m0——无录制机制，恒真调）。
- 首轮回放：61 pass / 40 fail / 58 skip。40 fail 全是 prereq-sample 的 HeaderDriftError（tool 结构未变、prompt 文案漂移）；57 skip 是老录制无 header_hash 整 hash 失配（+85 设计跳过）。
- 处置：`refresh`（0 token）重锚——150 pass / 8 fail / 1 skip。8 fail 分诊如下，逐个真机重录：
  - 19/21/27/72：旧录制 transcript 本身坏了（27 纯文本 0 工具；21/19/72 轮次截断或行为漂移，老"跑完即写"时代毒录制），refresh 治不了，重录。
  - 211/220/222/233 抽样：内置依赖图数据按计划演进（重建+审核 commits），旧回复与当前图数据对不上，重录即接受当前数据（与抽样测试设计一致）。

### 19-learn-tenses ✅重录
- record 231s 通过；`only-cached` 回放通过。

### 21-learn-fractions-quiz ✅重录
- record 58s 通过；`only-cached` 回放通过（1s）。

### 27-relate-nodes ✅重录
- record 21s 通过（旧录制 3 轮纯文本 0 工具，毒录制）；`only-cached` 回放通过。

### 72-sequence-limit-fidelity ✅重录
- record 49s 通过；`only-cached` 回放通过。

### 211-prereq-sample-data-collect ✅重录
- record 62s 通过（图数据已演进：数据收集现挂前置"按确定标准分类"）；`only-cached` 回放通过。

### 220-prereq-sample-equality-concept ✅重录
- record 50s 通过；`only-cached` 回放通过。

### 222-prereq-sample-random-event ✅重录
- record 27s 通过；`only-cached` 回放通过。

### 233-prereq-sample-proposition ✅重录
- record 59s 通过；`only-cached` 回放通过。
- 8/8 重录完成，待 5 文件整体 only-cached 收口确认。

### m6-trigger-batch ✅已解决（用户选①：poll 90→150）
- 执行：`BATCH_POLL_MAX` 90→150、`it` 超时 30→35 分钟、相关注释/断言文案同步。
- refresh 通过（471s，batch 8 分钟完成）；`only-cached` 回放通过（1234s≈20.5 分钟——这次真跑了 20 分钟以上，证明 25 分钟预算必要）。
- 观察（非红，不修）：回放日志里有一条 `batch-terminal-followup: 回推 append 失败 ENOENT rename ...json.tmp` warn（后台回推与文件落盘竞态），终态仍 completed，测试通过。后续若高频出现再立项。
- 终态：回放套件仅剩 85 设计 skip，其余全绿。

## 待决策事项
- （无）D1 m6 已按选项①关闭。

## 迁移 49 文件 + 终轮认证（2026-10-09）
- 根因：`runCase.ts:1263` refresh 恒推迟写盘，只有 `runRealCaseAndSaveOnPass` 会调 `saveRecording`；49 个旧式文件 refresh 跑过也不写盘 → 终轮仍 skip。
- 处置：codemod 迁移 48 个（严格形状校验）+ 手迁 74（重试循环：回调内 assert.ok + AssertionError 重试，仅通过的 attempt 写盘）；tsc（临时 tsconfig，测后删）确认迁移文件 0 类型错（test-real 另有历史类型错，与本次无关）。
- refresh-49：48/49（m6 两次倒在 live batch 15 分钟 poll，后按 D1-① 解决）。
- 终轮 only-cached（72 文件）：154 pass / 0 fail / 3 cancelled / 2 skip。3 cancelled（327/328/329）系并发下 probe 子调用偶发 hung（trace 停在 probe_concept_mastery 无响应，事件循环排空）；320 文件单独重跑 10/10 全过，证实偶发。
- 终态：除 85（按设计 skip）外回放套件全绿；21 个直驱文件无录制机制，不在回放口径内。

## 失败分诊规则

- 简单原因（含源码小修）直接修 + 重录；重试上限 2 次（抖动/429 类）
- 需决策的记本台账并跳过，继续下一个
