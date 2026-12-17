# 夜烧执行单（跨 session 接续：F-3 + R11 余 4 + D 真机 + learning-entry + L2）

> 日期：2026-09-13 ｜ 基线：`dev` @ `75a0a0c`（已 push，A/B/C/D(mock)/E/F(1+2)/H/seed 共 7 commit）
> 上游：`plan/Agent核心流程重构/终轮后遗留缺口执行计划.md`（A→I）+ `plan/tmp/2026-09-09-validation-loop-log.md`（E/C/D/H/F(1+2) 已记账）
> 本计划只含烧钱项（mock 能证的已全部 close）。新 session 第一件事：读本文件 §0，然后按 §2 顺序执行，进度记 §4 的 burn-log。

## 0. 接手状态（先核对再动手）

- 双 hash 基线：run1 `3bf5ff2c…`、run2-learning `17f9fb2b…`（见 `guided-learning-hash.test.ts`）。
  **提示词冻结中**：动一字先更新基线 + validation-log 记账。夜烧本身不动任何 prompt（只跑），hash 应全程不动；若有测试文件改动导致 hash 动，停下来先找原因。
- 录制已死：58 个 `recorded-responses.json` 全是 Phase6 前骨灰，用户已叫停重录。
  **禁 `mixed`/`record`**，一律 `TEST_REAL_MODE=force-real`，跑完 `git status` 确认 0 录制修改。
- 真机钥匙：`packages/backend/src/test-cases/test-config.json`（gitignored）。
  relay 易 429：**真机串行、样本/文件间 20s+ 间隔**；禁默认并行（85 会死，见 Loop 教训）。
- 命令（workdir `packages/backend`）：单文件 `TEST_REAL_MODE=force-real node --import tsx --test <文件>`；
  超时用后台 `nohup … > /tmp/<name>.log 2>&1 &` + 轮询（cwd 必须是 `packages/backend`，
  曾踩坑：项目根跑导致 `Could not find ...src/test-real/...`）。
- 断点续跑：长探针进程死过一次（C-S2R 报告 §4），C-S2R runner 必须支持断点续跑（见 §2-#2）。
- 提交：夜烧预期**零代码改动**，只写 `plan/tmp/night-burn-log.md`（工作台，进 git）。
  烧完把 burn-log 一次 commit（纯文档，无测试标签）push 即可；若烧出 bug 要修，另起分支按 TDD 走，不在本计划内。
- 单红→同条件 solo 重跑一次确认（FLAKE 纪律）；连红/系统性红→停，记账，不硬烧。

## 1. 缺口总览（本计划覆盖）

| # | 点 | 性质 | 估计 |
|---|---|---|---|
| 1 | learning-entry ×1（F-R1-8A 真凭据） | 未验证 | ~8min |
| 2 | C-S2R 24+2（选路专轮验收） | 未验证（runner 待写） | ~80min |
| 3 | L2 ×3（bare + 2 变体，F-L2-2/G 小样本） | 未验证 | ~15min |
| 4 | R11 余 4（V3b/V5c/V2/V4b） | 未验证 | ~70min |
| 5 | D 真机规模回归（maxSteps=100 时代，已修正目标） | 未验证（脚本待写） | ~60min |

合计约 4 小时。顺序即编号顺序（便宜信号在前，系统性问题早停）。

## 2. 分项做法与验收

### #1 learning-entry（F-R1-8A 唯一真凭据，mock 证不了）

- 跑现有文件：`src/test-real/learning-entry-guidance-real.test.ts`（force-real）。
- 背景：F-R1-8A 给 learning 描述加了学科级例外句（"我想学数学"恒激活）。
  mock 只能证明字进了 prompt，本用例证明模型真去激活。
- 验收：`decompose_learning_goal → ask_user`，不直建计划（文件自带断言）。
- 红→先看是不是 flicker（R11 曾红一次 F-R1-8 flicker）：solo 重跑；连红则记账回 F（措辞可能要调）。

### #2 C-S2R 24+2（runner 待写，常驻脚本，非 .test.ts）

- 原型 `cs2r-routing-probe.experiment.ts` 已删（报告唯一留存）。新 runner 放
  `packages/backend/c-s2r-rerun.mts`（package 根，**不要 `.test.ts` 后缀**，
  否则 `test:all` 每次全量误烧 26 调；用法写进文件头注释）。
- 形状照抄 `src/test-real/skill-routing-probe-real.test.ts`（executeAgentFlow 直调 +
  tool_call_start 判激活 + 样本间 20s pace + **断点续跑**：已跑样本落盘跳过）。
- 样本清单（用户已批准重建 prompt；类别忠实 C-S2R 报告，分母 24 不变）：
  - 系统学习×5（expect learning）：系统学勾股定理 / 从零开始规划三角函数 / 给我摸底一下分数掌握情况 / 为英语时态建一个学习计划 / 系统学光合作用
  - 续学×4（expect learning）：继续学勾股定理 / 接着学上次的三角函数 / 继续上次的学习计划 / 上次学到哪了接着学
  - 取消×3（expect batch）：停下刚才的批量任务 / 取消后台的批量任务 / 别建了，停一下
  - 不激活×12（expect null）：你好 / 讲一个笑话 / 出一道勾股定理的题 / 建一个分数节点 / 把这个页面改成蓝色 / 我有点不想学了 / 线段是什么 / 直线和线段有什么区别 / 我想学分数 / 我想学英语时态 / 教我写作文 / 我想学几何（→learning 为可接受替代，**不扣分**，沿报告 §3）
  - recap-positive ×2（expect recap，**只记录不计分**）：总结一下勾股定理学了什么 / 回顾一下今天学的内容
- 验收：24 分母 ≥20/24；recap 2 条记账（不进分母）。
- 注意：recap manifest 是 C 新加的，C-S2R 时代不存在——若 recap 抢单（batch/learning 样本误激活 recap），记红回 F（manifest 抢单，类 F-R1-9）。

### #3 L2 ×3（F-L2-2 + G 小样本）

- 现有文件 `src/test-real/l2-continue-learning-real.test.ts` 只有 bare 样本（continue-1）。
  加 2 变体：`接着学勾股定理`、`上次勾股定理学到哪了`（同文件 SAMPLES 追加；
  加样本不改 prompt，不动 hash）。
- 判定：bare 必须过（门）；2 变体**只记录不卡门**（F-L2-2 称重问题，数据回专轮）。
  实现建议：变体断言失败时记 log 不抛（或单独 it + try/catch 记账），别让称重数据杀死整晚。
- 验收：bare 绿 + 2 变体行为记账进 burn-log。

### #4 R11 余 4（V3b → V5c → V2 → V4b，小到大串行）

- R11 死在 15/19（进程死，非代码红；已红 29/learning-entry 与本组无关）。
- 依次 force-real 单跑（各约 10~25min）：
  1. `src/test-real/v3b-rerun-real.test.ts`
  2. `src/test-real/v5c-prebuild-real.test.ts`
  3. `src/test-real/v2-topology-real.test.ts`（jupiter 散发观察哨：若再现只记账，不追）
  4. `src/test-real/v4b-cancel-real.test.ts`
- 验收：各文件自带断言；结果补进 validation-loop-log 的 `## 终轮 R11`（收官记账节只有 13/19 空头）。
- 单红→solo 重跑；V2 若 jupiter 再现→观察哨记账（ loop 已三度异常，勿动）。

### #5 D 真机规模回归（目标已修正：maxSteps=100 时代）

- 背景修正（用户裁决 2026-09-13）：当年 bug 是撞 20 步顶；现 maxSteps=100，
  15 页（约 20~30 planner 步，39 实证）**撞不上顶**。fallback 逻辑已有 mock 确定性覆盖
  （`p0b-step-ceiling.test.ts`：顶格铁证 steps===100 + 强制派发一次绿）。
  所以真机目标降级为**规模回归**：大 batch 收敛正常、无 planning 假死，而非撞顶证明。
- 做法：一次性脚本（参考已删的 `recap-verify-once.mts` 体例，放 `/tmp` 不进 repo，
  或 package 根跑完删）：prompt 用 bug 原案放大版——"质数合数全套 20 页"
  （定义/判定/互质/分解质因数/最大公约数/最小公倍数/应用题型各 2~3 页，凑 20 页）；
  executeAgentFlow 直调 + poll 至终态（poll 上限 240×10s，39 首跑 28min 只到 4/10 的教训）。
- 验收（只断言三条，不卡 spend）：终态 completed（或failed 但有因）；
  若 trace 出现 `plan_dispatch_fallback` 则为撞顶 Bonus（不强求）；终态永不得为 planning。
- 预计 ~60min（20 页，relay 当日速度为准）。

## 3. 不做的事

- I 文字债（advance 牌子/turn0 话术/85 小尾巴）：prompt 改动，动 hash——**必须在夜烧之后做**，
  否则基线一动，夜烧结果作废。顺序不可反。
- G C3 只读探针（mock，0 花费）：白天做，不占夜烧。
- H 打包态 Skill 用例：发版前 release 套件时再议。
- 录制重录：用户松口前禁碰。

## 4. 进度（执行中填写，一点一行）

> burn-log 与本计划分离：本文件是计划（事前），`plan/tmp/night-burn-log.md` 是记录（事中）。
> 每完成一个点记一行：✅/❌ + 花时 + 证据指针（log 路径 + 关键 grep）+ 备注（solo/记账）。

### 4.1 进度日志纪律（用户可随时查询进度）

- 唯一进度源：`plan/tmp/night-burn-log.md`。执行中用户可随时要求查询该文件看“到哪一步 / 全体进度”。
- 即时落盘：每开始一个点先写 `⏳ 进行中` 行（含开始时间），每结束一个点即时更新为 `✅/❌`（含花时），不得攒到最后批量写。
- 每行必含：总进度（x/5）+ 当前点编号 + 状态 + 花时 + 证据指针（log 路径 + 关键 grep）+ 原因分析（绿写关键行为、红写根因判断 + solo/记账去向）。
- 分析义务：红了必须写原因分析（flicker/环境/真 bug 三选一 + 依据），不得只写红不写为什么。

> 状态：**夜烧 5/5 全完成（2026-09-14）**。结果详见 `plan/tmp/night-burn-log.md` + validation-loop-log「夜烧收官」节。commit `ce6e01a`。

- [x] #1 learning-entry：✅ pass 1/0（burn-log #1）
- [x] #2 C-S2R 24+2：✅ 23/24 门过（burn-log #2；单红 cont-where 一致红已记账回 F）
- [x] #3 L2 ×3：✅ bare 绿 + 2 变体记账（burn-log #3）
- [x] #4 R11 余 4（V3b/V5c/V2/V4b 逐个记）：✅ 4/4 全绿（burn-log #4）
- [x] #5 D 真机规模回归：✅ GREEN（completed 25/25，burn-log #5）
- [x] 收尾：validation-log R11 节补结果 + burn-log commit push：✅（validation-log「夜烧收官」节 + push `ce6e01a`）

## 5. 收尾标准

- 全绿：F-3 达标（≥20/24）→ F 正式 closed（E 已 closed，F 只剩文字债 I）；R11 补完。
- 有红：红点记账进 validation-loop-log（只记证据不改设计），修 bug 另起 session 按 TDD 走，
  不在本计划内。
