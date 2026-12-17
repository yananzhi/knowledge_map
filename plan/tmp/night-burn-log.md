# 夜烧记录（事中，与计划分离）

> 计划：`plan/tmp/2026-09-13-night-burn-plan.md`｜模式：`TEST_REAL_MODE=force-real` 串行｜真机：`muse-spark-1.3-contributor` via `opencode-go`，`max_tokens=130000`
> 纪律：禁 `mixed`/`record`；跑完 `git status` 确认 0 录制修改；单红 solo 重跑，连红停。

- [x] 总进度：1/5
- [x] ✅ #1 learning-entry（花时约3.5min，结束2026-09-14 UTC）：`src/test-real/learning-entry-guidance-real.test.ts` force-real → pass 1 / fail 0（`# pass 1 / # fail 0`，duration ~209s）。断言：用户说“我想学数学”→ too_broad 引导细化不建计划。证据：inline 运行输出（tool_09db6645…）+ trace `t_1789352226919_yck1zq`（`decompose_learning_goal → create_learning_plan → probe_concept_mastery` 后 stop 收尾问用户）。分析：绿=真凭据下模型按预期先细化不直建计划；录制零污染（`git status` 仅 plan + burn-log，无 `recorded-responses.json` 改动）。
- [x] 总进度：2/5
- [x] ✅ #2 C-S2R 24+2（结束2026-09-14 UTC，实跑约65min）：`23/24`，门（≥20/24）过。recap 2/2 激活 recap（不计分，仅记录：recap-pythagoras/recap-today 均 activate=[recap]，无抢单）。证据：`/tmp/c-s2r.log`（`PASS/FAIL` 逐条行 + `C-S2R total: 23/24`）+ 主账本 `packages/backend/data-test-c-s2r-rerun/c-s2r-results.json`（gitignored）+ 进程正常退出（exit 0）。分析：单红 `cont-where`（“上次学到哪了接着学”，expect learning，activate=[无]）→ 首跑 FAIL 后同条件 solo 重跑（`--only cont-where --results /tmp/c-s2r-solo.json`，新用户，主账本未动）**依然 FAIL**，非 flicker，系一致红。现场：模型 search_nodes→get_profile→create_node×10→ask_user 直建对冲（空地图无“上次”上下文时未进 learning）。记账回 F（续学模糊指代×空地图的期望争议），不改 prompt、不修代码；门已过，继续夜烧。
- [x] 总进度：3/5
- [x] ✅ #3 L2 ×3（结束2026-09-14 UTC）：bare `continue-1` 绿（门过；先后两跑皆绿：`activate_skill(learning)→list/get`，无另起）。变体（只记录不卡门）：`continue-2`“接着学勾股定理”PASS（先 search/get_profile 后仍进 learning 走 list/get）；`continue-3`“上次勾股定理学到哪了”FAIL（activate=[无]，未走 list/get；直建对冲 `create_node×2→update×2→record_progress→set_concept_mastery`）。证据：`/tmp/l2.log`（`L2 total: 1/1` + `VARIANT` 行，EXIT=0）。分析：与 #2 `cont-where` 同签名——“上次…哪了”类措辞模型倾向先查后直建、不进 learning；称重数据回选路专轮（F-L2-2）。注：首跑 verdict 行被 grep 锚点漏掉，重跑一次补全（多烧 3 样本，bare 两跑皆绿，稳定性+1）。
- [x] 总进度：4/5
- [x] ✅ #4 R11 余 4（结束2026-09-14 UTC）：**V3b ✅ / V5c ✅ / V2 ✅ / V4b ✅，4/4 全绿**。V3b pass 1/0（130000 预算）；V5c pass 1/0（batch completed ok=8 fail=0，orchestrator ~8min）；V2 pass 1/0（jupiter 页正常收敛 steps=8，无散发异常，观察哨无账）；V4b pass 1/0（V4b-1 8页无hint→外部 cancel→failed 全收敛属设计内；V4b-2 取消意图进 batch Skill `ROUTING-OK`）。证据：`/tmp/r11-{v3b2,v5c,v2c,v4b}.log`（各 `# pass 1 / # fail 0`）。注：V3b/V5c 用 muse-spark，V2（重跑）/V4b 在 deepseek 切换前后——V2 首跑因环境软链问题作废重跑（muse），V4b 用 deepseek-v4.1-flash。
- [x] 总进度：5/5
- [x] ✅ #5 D 真机规模回归（结束2026-09-14 UTC，实跑约42min，**deepseek-v4.1-flash 无代理**）：**GREEN**。`terminal=completed`、`neverPlanning=true`、`total=25 ok=25 fail=0`、`fallbackBonus=false`（未撞顶，符合 maxSteps=100 现状）。证据：`/tmp/r11-d.log`（`D final: status=completed total=25 ok=25 fail=0` + `D VERDICT: GREEN`）+ trace `t_1789401519599_g3zej9`（`orchestrator_end status=completed durationMs=2278392`，planner_turn_end plan 阶段未触顶）。分析：20 页放大版未再出现 planning 假死，派发正常，规模回归达标；无 fallback 属预期（当年 20 步顶的 bug 在 100 步下不复现）。
- [x] ✅ 收尾：`d-scale-once.mts` 已删（一次性）；validation-loop-log 补「夜烧收官」节；`guided-learning-hash.test.ts` 3/3 绿（hash 未动）；burn-log commit push。
