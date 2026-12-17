# 验证 Loop 日志（执行记录，按轮追加）

> 设计报告：`plan/tmp/2026-09-09-long-task-validation-cases.md`（第三版，已批准）。
> 本文件只记执行证据与发现，不改设计。

## Mock 侧（全绿）

- V5a 7/7、V3a、V4a、V5b×2 全绿；manifest 已登记 5 个新文件。
- 回归：orchestrator 系 86 + 隔离系 67 + planner/tools/map 63/46 全绿。

## F0 迟到写回覆盖终态（真 bug，V4a 挖出，已修）

- 现象：cancel 落 failed 后，在途子 agent 写回把 task 翻回 completed（I5 违反）。
- 根因：`orchestrator.ts` 临界区2 无条件覆盖。
- 修：终态任务跳过迟到写回（保持现场 + logWarn），rerun（pending）不受影响。
- 文件：`orchestrator.ts` 临界区2；回归全绿。

## V1（7 轮 → 全绿）

- R1：`activate_skill → create_node×13 → start_batch` 对冲直建。根因：run1 无"激活后收尾"协议。
  修：`SKILL_ACTIVATE_PROTOCOL`（run1 系统尾 + prepareStep 刷新补回；manifest 不动）。
- R2/R3：空交付假成功。`page-photosynthesis` 9.5s/0 steps/空 artifacts 报 completed，
  页面根本没落袋。根因链：planner prompt 教唆"基于常识假设 science 存在"（parent 竞态）
  + 子 agent 躺平 + review 看不见交付。
  修：① planner 注入 live 地图顶层节点（`readExistingRootIds` + `existingRootIds` 透传）；
  ② reportsSummary/read_subtask_result 附"交付节点 N 个"（artifacts.files 恒为空，不列）；
  ③ review 铁律：零交付 completed 禁 accept；④ page-gen 父缺失自建；⑤ plan maxSteps 10→20。
- R4：science-index 父任务 + dependsOn，结构完美，但步数耗尽致 planning 失败（修⑤后解决）。
- R5：8/8 全绿；附带发现野节点 id=`root` 进地图树。修：`MapService.addNode` 拒绝保留 id
  （TDD：`map-reserved-id.test.ts` 先红后绿）；V1 加保留字 detector。
- R6：done.trace_id ≠ batch.traceId（Skill 路径 trace 断裂）。修：run2 复用 run1 traceId
  （`skillParentTraceId`）+ start_batch 透传（deps→startBatchJob→createBatchRecord→run），
  单 turn 单 trace。
- R7：全绿（干净序列，14/14，trace 串联，关键词全中，无孤儿）。
- 证据现场保留：`data-test-v1-real-33444`（空交付）、`data-test-v1-real-4652`（root 野节点）。

## V2（3 轮 → 全绿）

- R1：拓扑完美（1 主挂 science + 4 子 dependsOn + 时序 + styleSpec 5/5），仅 `constraints.node_type`
  全空。根因：planner prompt 从未要求写 node_type（靠子 agent 默认蒙对体裁）。
  修：planner prompt 加 node_type 行（介绍/练习/测验）。
- R1 附带：修 prompt 时误把模板 `\${nodeId}` 反转义，tsc 即时 caught，已恢复（教训：含 `$`
  的 edit 必须跑 build 验证）。
- R2：行星 `node.json` 无 `parent` 字段致断言红。查明当前 schema 已是 children 单边链接
  （harness 过期，非产品问题），断言改为父 children 为准。
- R3：全绿（时序、并行窗口重叠、透传、挂接）。

## V5c（2 轮 → 全绿）

- R1：6 子 agent 全被拒。初判 relay 全挂 → 翻案为 harness 缺 `openai_store`（见 V3b 节），
  补后 R2 全绿（7/7 completed，slots 对照、node 合法、trace 建档、prebuild completed）。
  冻结→spec→真跑→回填链路守住。

## V4-abort 接线（用户批准实施，已落地）

- 实现：`BatchControl` 加 `signal` + `abort()`（幂等，覆盖即重置）；
  `runOrchestrator` 建 control 后链接 `input.abortSignal`，派发/planner×3/review×2
  全走 `control.signal`；`cancelBatchJob` 先落盘 failed 再 `abort()`（顺序定死：
  标记先行保取消文案确定性，迟到写回由 F0 守卫拦）。
- 单测：control 语义 + cancel→abort 接线（门控永不放行，断言 signal 打断 + 文案仍取消）。
- 真机：V4b R3 全绿且进程自行退出（R1 hang 到超时被杀）。文件：`batch-control.ts`、
  `orchestrator.ts`（fallback/while 条件/toolCtx/planner 调用点）、`background-batch.ts`。

## V4b（R1 通过，挖出 3 个 finding）

- R1：8 页无 hint 自然激活 ✓；cancel 收敛 ✓（9 tasks failed，取消文案）；幂等零写入 ✓；
  scan 跳过 ✓。测试断言全过。
- F1 对冲残留：`activate_skill → create_node×2 → start_batch`（协议把 13 压到 2，未根除，
  V1 三连干净 + 本轮 2 个，随机性实锤）。加码：prepareStep 在激活后每步追加收尾提醒
  （只改返回值不改变量）；V4b-1 补对冲零容忍断言。待 R2 验证。
- F2 取消选路缺口：`停下刚才的批量任务`零工具调用，模型却回复"已经停下来啦"（撒谎式
  取证通过）。cancel 意图不进 batch Skill，属 manifest/选路设计缺口，留待 C 系列/下个
  周期，不在本 Loop 修。
- F3 cancel 不 abort 在途工作：cancelBatchJob 只改文件，8 个在途真机子 agent 继续跑
  （烧 token；测试进程因此 hang 到超时才退出）。BatchControl 无 abort 通道，
  接线需设计（control.abort + signal 透传），本 Loop 不扩 scope，记提案待用户拍板。
- R2：全绿，干净序列（提醒生效或方差，待更多轮次确认）；cancelledTasks=10（含父任务）；
  V4b-2 同 F2（稳定复现）。

## V3b（全绿收官）

- 产品断言全绿：干净触发、completed、路由 rerun、warning、running 悬空、pending/attempt+1。
- resume 真机重派曾 3/3 轮报 relay 400，翻案为 harness 缺 `openai_store:false`（84742af
  旧案重演），补后 R6 全绿：触发→completed→rerun（warning）→resume completed。
  V3a（mock 确定性）+ V3b（真机）双覆盖 R1/I5 出口。
- 已发货（保留，均有用）：① 该精确串透明重试（`llm-retry.ts` 第三类，单测 4 个，
  真 blip 时救命）；② 单请求封顶 5 次（防 200 次黑洞）；③ 400 请求体 dump +
  `LLM_FETCH_DUMP_ALL`（本案即靠它定案）。
- 另：直连（去 proxy）触发上游 geo-block "This model is not available in your country"，
  proxy 必需；`subAgentModelOverride` 缺省回退到 planner mock（仅测试人体工学，已确认）。

## R2（第二轮，进行中）

- R2-mock：45/45（V3a/V5a/V5b/V4a/保留字/retry）。
- R2-V1-R1：翻倍变体——子 agent 一次运行调两次 create_node（自创 id + spec id），
  12 页/6 主题；且 `defaultResultParser` 的 artifacts 照抄 spec（现编），review 交付链
  地基是假的。修（源头）：① create_node 强制 node_id ∈ {spec 目标, 父占位}，自创当轮
  拒绝；② page-gen 自定义 resultParser 上报 `createdNodeIds` 真实记录（token 口径复用
  usageToMetrics）；③ 单测 3 个。回归 47 + 42 全绿。
- R2-V1-R2：全绿，无翻倍（强制生效），8/8。
- R2-V3b/V2/V4b/V5c：一遍全绿（V4b-2 同 F2 取证；abort 后进程干净退出保持）。
- R2 结论：prompt 改动后行为稳定；对冲 5 连干净（含 R1 的 hint/无 hint 对照组）。

## R3-V1-R4 #2 终态悬空探查结论（待决策，未修）

- 现象：batch 卡 `reviewing`，`orchestrator_end` 状态即 reviewing（run 结束，无人再管）。
- 因果链：① 6 子页派发时标 failed（编造父节点，校验正常开火）；② review turn1（9 步）
  读报告+补 6 父任务+派发；③ review turn2（10 步=顶格）读 14 份报告+写 6 spec，
  finalize 一次没调；④ safety 循环无 pending 即出；⑤ Phase 4 原样返回盘上 reviewing。
- finalize 本可成功（守卫只要求 running/reviewing，root 由它同步），纯粹是"没人调"。
- 重启扫描覆盖 reviewing（非终态即收录），重启后会再给一次 review 机会——但属于
  "再掷一次骰子"，不收敛；进程活着时永久悬空。
- 候选修法：F-a review maxSteps 10→20（同 plan 先例，治本轮）；F-b Phase 4 收敛规则
  （allDone 无 finalize → completed-with-failures 或 failed，需拍板，动终态语义）；
  F-c 后台 watchdog（重，不建议现在做）。

## R3-V1 后续轮（FA/FB/retry_task 落地后）

- R5：planner 又编造父节点 → 派发校验可见失败 → review 修 spec +
  调 `retry_task`×6 → 重派全过 → finalize → 7/7 全绿。**失败→修→重试→收尾自愈链
  真机闭环**（#3 的 A 路线一次即中；B 路线暂不需）。
- R3-V1 历程小结：R1 run2 对冲（写保护扩 run2）→ R2 ensure 空任务（prompt 禁）
  → R3 编造父（写时校验→ planner 烧空教训 → 派发时校验）→ R4 补父不重试+悬空
  （#1#3 另文档，#2 修 FA/FB）→ R5 自愈闭环。

## R3 收官（全绿）

- O1 精确化：turn trace 里 success 的 create_node end 才算对冲得逞（尝试被拒记 INFO）。
- V4b：seed science + 失败文案按 cancel 时间戳分区（cancel 前失败带旧报告合法）。
- R3-V4b 首轮撞 relay 慢插曲（一步等 6 分钟致 planning 失败，诚实失败，重跑即过）。
- 终局：mock45 + V1/V3b/V2/V4b/V5c 全绿（一遍过除 V1 五轮收敛）。

## Loop1-F1 V1真机：batch 文件中途消失 + 事后目录只剩 traces（待查，测试绿）

- 现象：V1 断言全绿，但 `batch-96746_huonbv` `orchestrator_end failed`，`origErr` 同为
  `TaskBatch 不存在`（585s run，review finalize 写回时撞缺失）。
- 事后 `data-test-v1-real-14288/u1/` 仅剩 `traces/`（且该 trace 仅 2 行：review planner_turn_end +
  orchestrator_end）；tasks/nodes/sessions/map.json 全无。
- 排除：prod 无代码删 tasks/*.json；cleanUncommittedWorkingTree 无调用方；
  removeDirWithRetry 要么全删要么抛错（测试绿=没抛）。
- 倾向 harness  artifact（非产品丢数据），未证实。fix 阶段：读 V1 全量日志定删文件者；
  考虑 finalize 读缺失转明确错误 + trace 追加模式审计。
- 证据：`packages/backend/data-test-v1-real-14288/`（勿删）。

## Loop1-F1' V2 同签名复现（系统性证据+1）

- V2 同样：断言绿 + `batch-12465_oxy4oy` `orchestrator_end failed: TaskBatch 不存在`（472s）。
- 新老残留目录（今晨 37916 + 本轮 44568）一律 traces-only，说明该终态非本轮新代码引入，
  是长期存在的 harness/引擎行为。
- 关键矛盾：V1 断言了 `batches.length===1` + 全 completed 且通过——96746 不可能是被断言 batch。
  候选解释：同 turn 起过 ≥2 个 batch（double-fire？retry？），或 cleanup 与后台尾巴竞态
  （断言后删目录，后台 finalize 撞缺失；traces/ 系死后重建——残留 trace 仅 2 行佐证）。
- 教训：Loop 日志必须落盘（本次 V1/V2 stdout 未存，batch id 时间线丢失）。V3b 起全部 tee 到 plan/tmp/loop1-*.log。
- fix 阶段：① V3b+ 日志齐后复核 batch 计数时间线；② 若 double-fire 实锤，查 run2/run3 重复 start；
  ③ 若 cleanup 竞态实锤，harness 等全部 batch 终态再清 + 后台 job 优雅关闭。

## Loop1 总结（C5 代码基线 46850b0）

- smoke 全绿；V1/V2/V3b/V4b/V5c/L4 断言全绿；取消选路 U2/U5/U6 双轮绿；skill 探针 9/9。
- F1（V1/V2 batch 文件中途消失 + traces-only 残留）：两轮系统性复现，但 V3b/V4b/V5c/L4
  全是单 batch 干净（日志已落 plan/tmp/loop1/）。旧残留目录同样 traces-only → 非本轮新代码引入。
  候选：cleanup 与后台尾巴竞态 / 同 turn double-fire。Loop2 带全日志重跑 V1/V2 定级。
- F2（U4 重建零 start，两 strikes 确认）：根因非 flake——防口头承诺铁律只覆盖停/取/完，
  未覆盖 start 启动；重建缺直接执行规则；run1 收尾可提前承诺。修：
  BATCH instructions 加“启动必须当轮调工具 + 已启动只能调完再说 + 重建不得先确认”
  （只动 run2 指令；manifest/协议/工具定义不动，hash 与 C-S2 零影响； wiring/hash 27 绿）。
  U1-turn2 同形状红一次（run1 老实但 run2 零工具），按 flake 记一 strike，Loop2 复核。

## Loop2-F1 进展（V1 干净 / V2 复现 + 取证升级）

- Loop2-V1：单 batch completed 7/7，无 NOT_FOUND，F1 未复现。
- Loop2-V2：F1 复现（2/2）：单 batch id，467s run，终点 `TaskBatch 不存在`，事后 traces-only。
- 排除 userId 错乱：`userId=batchId` 系 B-fix 单例锁 key（`withWriteLockTimed(batchId)`），正常流量。
- 新增永久取证：`readBatch` NOT_FOUND 错误带 tasks/ 目录快照（兄弟文件存亡一眼可见），
  零行为变更（既有 `/TaskBatch 不存在/` 正则断言全兼容；19 绿）。
- 仍缺：删文件者的直接证据。下轮复现时快照即定“从未建过 vs 建后被删”。

## Loop2-F2'' handoff 剪枝（确定性修，与 prompt 双轨）

- 根因收敛：run2 鹦鹉学舌 run1 收尾“转交X”话术 → 零工具。对称破缺（执行轮点名）只部分有效；
  同 prompt 不同 draw（一动一静）证明措辞已到头。
- 修（deterministic）：runN 发模型的 history 剔除 run1 收尾 id（工具记录/用户消息/落盘全保留）。
  run1 文本按协议恒纯，删之无损；run2+ 文本不断章。chatStream 加尾参 excludeMessageIds。
- 验证：mock prompt 直断（run2 无 MARKER、有用户消息、落盘完整）+ chat-service/双run回归 104 绿。
- 待 Loop2-cancel 重跑验证 U4/U6-turn1；U6t2 跨 turn 前提复用不在本修范围（prompt 铁律覆盖）。

## Loop2 收官（基线：F2''剪枝+重建节后最终代码前夜）

- smoke 全绿。V1干净（单batch completed，F1未复现）；V2复现F1（2/2，证据+readBatch目录快照已部署，
  Loop3带快照定“建后被删”）；V3b绿×2（含补丁后activate→start）；V4b绿；V5c绿（prebuild 7/7）；
  L4绿（completed+回填）；skill探针9/9×2（协议两改后路由无漂移）；cancel终轮5/5。
- F2' 定稿：run2不作为三叠修——①铁律扩到start（F2）；②协议诚实+执行轮点名（F2'）；
  ③handoff剪枝确定性修（F2''，mock prompt直断）；④重建独立高优节（failed是重建理由）；
  ⑤harness零副作用重跑（零工具→activate-only）。
- 方法学副产品：harness“1页显式批量”灰区先收敛为2页（mockPlanner(2)，成本零）；
  relay 503雪崩一轮作废（cancel-5，277×503）；loop原始日志改本地留存（.gitignore）。
- Loop3：在最终代码上全量重扫（smoke + V1/V2/V3b/V4b/V5c/L4 + cancel + 探针），F1重点观察。

## Loop3-F1 根因定案 + 双修

- 根因：finalize 写 completed → 测试 poll 看到 → 断言 → cleanup 删目录 → orchestrator
  尾巴（Phase4 重读/safety/迟到写回）撞空文件 → W5 翻 failed。旧残留 traces-only 与
  2 行 trace（死后重建）全部吻合；V3b 早修过同窗口（等 control 注销），V1/V2/V4b/V5c/L4 漏了。
- 产品侧不定（tail 读合法，无产品场景；restart 由 resume 覆盖）。
- harness 修：V1/V2/V4b/V5c/L4 加 control-drain 等待（V3b 同款）；L4 另加槽位级轮询
  （回填 fire-and-forget 不在 control 内）；readBatch NOT_FOUND 带目录快照（永久取证）。
- 另：run2 聊天列计划抢 planner 活 → instructions 加禁令（只动 run2 指令，manifest 不动）。

## Loop3 收官（最终代码，全绿）

- smoke 全绿。V1绿（anti-prose补丁后activate→start，7/7）；V2首轮jupiter漏dependsOn
  （3/4对，parentId对，flake记一strike），重跑6/6绿；V3b绿；V4b绿；V5c绿7/7；
  L4绿；cancel 5/5一次过（无重跑触发）；探针9/9。
- F1关闭：drain等待后V1/V2连续干净终态（orchestrator_end completed，无NOT_FOUND）。
  根因=测试cleanup与orchestrator尾巴竞态（非产品丢数据）；readBatch目录快照永久保留；
  V1/V2/V4b/V5c/L4全部补drain，L4另加槽位轮询。
- 本轮新修：run2禁聊天列计划（manifest“先分解”歧义，指令层点死）；V1/V2等drain。

## 终轮 Step -1（skillBatch 生产对齐翻转，2026-09-11）

- 做：`run-case.ts` 两处 `options?.skillBatch ?? false` → `?? true`（注释同步）；
  `b4-isolation-review.test.ts` 断言同步到 `?? true`。
- 验：backend build + `node scripts/test.mjs smoke` 全绿（165s）；seed 未脏（无 checkout 需要）。
- 结论：翻转安全（canned mock 不调 activate_skill，多一可用工具不影响回放）。

## 终轮 Step 0（新 harness，2026-09-11）

- 新建：`l1-learning-trigger-real.test.ts`（无 hint 六样本，断 activate learning +
  无直建，阈值 ≥5/6）、`l2-continue-learning-real.test.ts`（进行中 plan + 继续学，
  断 list/get 对接 + 不另起，2/2）、`l4-agent-bridge-real.test.ts`（系统学+建页
  一次说完，两 turn：freeze 待确认 → confirm 后台 → 回填/占位/失败清单）。
- 附带真 bug 一则（代码已修，TDD）：Bridge `confirm_plan_build` 经 agent-flow 起批量
  后 batch 烂在 running 无人跑——`bridge-tools.ts` confirm 未传 runner（advance(prebuild)
  有默认 `runPrebuildBatchInBackground`，confirm 无）。修：confirm 同构回落
  `ctx.prebuildRunner ?? 默认后台跑`（plan_id/scope 先读待确认单）。回归：
  `bridge-tools.test.ts` 新增 `BUG: confirm 起批量必须触发 runner` 先红后绿 4/4。
  L4-agent 真机跑通即本修 e2e 验证。

## 终轮 smoke 挂死（confirm 默认 runner 烧穿 mock，2026-09-11）

- 现象：checkpoint 后 smoke 两次卡死（7min 超时）：某 mock 用例以 provider mock +
  base_url localhost:1234 真发请求，`maxAttempts:200` 退避重试。
- 根因：bridge confirm 默认 runner 修在 mock 下反噬——`c5-bridge-flow.test.ts` turn2 经
  agent-flow 调 confirm（无 prebuildRunner 覆写）→ 默认 `runPrebuildBatchInBackground`
  真跑后台 → orchestrator 用 mock llmConfig（无 override）撞网络。旧 `bridge-tools.test.ts`
  同理（已先加 noop）。
- 修：`SkillBatchFlowOverrides` + `SkillBatchWiring` 加 `prebuildRunner?` 透传进
  ToolContext（与 planner/subAgent mock 同入口；生产恒缺省→默认后台跑）；
  c5 turn2 传 `prebuildRunner: () => {}`（只验建单/挂载 running，不断言终态，
  原断言一字未动）。mock 纪律：经 agent-flow 走 confirm/advance(prebuild) 的测试必注
  prebuildRunner（planner/sub mock 同理，见 cancel-routing）。
- 另：`data-test-c5-*` 残留由 afterEach 清；挂死的后台 manifest 进程已 kill（22:00 三个
  node 进程；9/9 旧进程与当前 shell 进程未动）。

## 终轮 smoke 并行负载 flake（环境性，与本 commit 零耦合，2026-09-11）

- 现象：checkpoint 后标准 smoke 连挂 3 次 backend:manifest（r2/r3：`task-batch-concurrency`
  EPERM rename；r4 另加 `cancel-finalize` D5 abort 时序 `planning≠failed`）。
- 定案环境性（非本 commit 回归）：① 零代码耦合（task-batch 直调 service；D5 直调
  orchestrator；均不经 agent-flow/skillBatch）；② 双文件同进程连跑 3/3 绿；
  ③ `--test-concurrency 2` 全量 2014/0 绿；④ 标准 smoke 趁空重 roll 即全绿（164s）。
- 教训：Windows 并行负载下 EPERM/时序 flake 是机器状态函数；单轮红先重跑（FLAKE），
  连续挂再降并发定位；不要为 flake 修 S5/P1 守卫测试（掩盖真回归风险）。
- checkpoint 已 push：`c036298`（Step -1 翻转 + 3 harness + bridge runner 透传 +
  F-L2-1 v2 + 本节 log）[测试:smoke:passed]。seed 两次被 smoke 脏成 stamp，已 revert 未提交。

## 终轮 L2 校准（F-L2-1 finding + 1 flake，2026-09-11）

- L2 首轮 0/2：continue-1（继续学勾股定理）激活 learning 但 run2 零工具空转
  （trace 仅 search_nodes→activate_skill，文本“已接好单，转交下一步”话术）；
  continue-2（接着学…上次学到哪了）零激活，直建单页教学
  （search→ask→create×2→record→mastery，无视进行中 plan）。
- FLAKE 重跑（R2）：continue-1 同现象复现（trace 仅 activate_skill，run2 零工具，
  “转交执行轮来接管”话术）→ **F-L2-1 定为 finding（2/2 系统性）**；
  continue-2 翻绿（search→profile→activate→list→get 全链）→ flake 记一 strike。
- 取证排除机械故障：R2 日志 `chatStream params` 显示 run2 system 12241ch（run1 10814ch，
  learning instructions 增量正常）+ hasTools:true → 工具已加载，是模型见继续学短句
  选择闲聊（误认有后续执行轮），非装配 bug。
- 修法待定（R1 全轮证据后再拍板）：候选① run2-learning instructions 加续学首步铁律
  （改 run2 指令，manifest 不动；run2-learning hash 重基线 + 最终重录覆盖）；
  ② 机械 nudge（prepareStep 续学提醒）。禁区注意：不动 manifest 措辞（C-S2R 贵）。
- 证据：`plan/tmp/loop-final/L2-calib.log`（R1）+ `L2-calib-r2.log`（R2）。

## 终轮 R1（10/82 红，2026-09-11）→ F-R1-1 真根因 + 录制事故

### R1 记分牌（重点）
- 绿：L1 6/6、probe 9/9、V1（7/7）、V2、V4b、V5c、L4-bridge、cancel 5/5。
- 红：L2（continue-1 run2 空转）、L4-agent（turn1 run2 空转）、V3b（batch run2 空转×1）、
  05（activate 后 run2 空转致 0 页）、learning-entry（activate 后 run2 空转）、
  24/25/29（run1 直建单页，陈旧 harness）、39（三重复合，见下）、75（review 后未 edit×1）。
- 证据：`plan/tmp/loop-final/R1.log`。

### F-R1-1 真根因：prepareStep 收尾提醒漏进 runN（代码 bug，一行修）
- 5 例 run2 空转 + V3b batch 空转同一病根。Retained trace 精确定位后回看代码发现：
  V4b-F1 加码的 prepareStep 收尾提醒条件是 `skillShared && skillActivations.length > 0`，
  而 skillActivations 跨 run 共享 → **run2/run3 每步都被追加“本轮只收尾，不要再调任何
  工具”**，执行轮被明令空转（转交话术是服从，不是偷懒）。batch run2 靠 instructions
  强反令多数时候能赢，learning 无对等反令 → 系统性空转。
- 之前 F-L2-1 的 instructions v1/v2 两版守卫（R3/R5 绿）纯属幸运 draw（R4/R1 复现），
  特此纠正：措辞从未生效过，真修是本行。v2 无条件首步予以保留（纵深防御，与 batch 对称）。
- 修：`buildActivatedRunReminder(isRun1, activations)` 抽出（`isRun1` 限域）+ prepareStep
  改调；mock 回归 `skill-run-reminder.test.ts`（4 断言，先红后绿，已登记 manifest）。
  hash/manifest/instructions 零触动。L2-R6 验证：continue-1 全链（activate→list→get→
  advance）。证据 `L2-r6-reminderfix.log`。
- F-L2-2 扩展（选路长尾，延期）：run2 能动后，激活侧措辞称重问题浮现——“接着学…上次
  哪了”（1/3）、“继续学…上次哪了”（0/1）、“我想继续学”（0/1，撞 C-S2R 口语抑制条款
  “我想学X”）→ 直建单页无视进行中 plan。修要动 manifest（C-S2R 24 条成本）且系称重
  非覆盖 → 延期选路专轮。L2 收敛回计划原文单场景（bare“继续学”，7/7 激活），断言未动。

### 录制事故：mixed 自愈静默覆盖 55 个录制（已恢复，R2 切 force-real）
- Phase6 hash 重锚（a8cae540）早已让全部旧录制（09-07，hash 50b2e7）失效；R1 是 Phase6
  后首次 mixed 运行 → 55 个 case 走 `{type:'record'}` 真跑 + `trySaveRecording`（runCase
  无抛错即存，不断言）→ 55 个 `recorded-responses.json` 被 R1 draw 覆盖。
- 已 `git checkout` 全数恢复（0 残留；85 无录制，纪律完好）。结论：**终轮 Loop 中禁止
  mixed（直到 Step 2 最终重录），R2-R5 一律 force-real**（85 本就只跑 force）。
  执行计划 Step 1 的“回归网回放”假设作废（重录前无可回放对象）。

### 回归网定性（Phase6 陈旧 harness，非产品 bug； modernize 欠账）
- 24/25/29：断言 run1 直调 decompose/create/probe（已删行为）；现行为直建单页
  （“想了解”口语按 C-S2R 走单页解决，正确）→ harness 按 Skill 时代重写或退役。
- 39：三重复合——① harness 无 drain/poll（后台 batch 未落袋即断言，必读 0）；
  ② batch1 自建父 `quadratic-equations` 无视 selected_node（V1 类放置问题，待查）；
  ③ step1“继续”重开整批 9 页（batch 续接问题，待查）。数据：两 batch 均 9/9 completed。
- 05：除 run2 空转（F-R1-1 已修）外，另有 `child.parent` 旧字段断言（现 children 单边，
  V2-R2 同例）→ modernize 时并改。
- 75：review 后未调 edit 单发（FLAKE 待 R2 确认）。
- V3b batch 空转单发（FLAKE 待 R2 确认）。

## 终轮 modernize 批（R3 并行，零 token 设计+改码，验证进 R4）- 05：`parent: "math"` 旧字段断言删除（children 单边，V2-R2 同例），其余未动（R2 已绿）。
- 24/25/29：按 Skill 时代重写——口语直建页 + 不激活 learning/start_batch 双断言 +
  落点父 children 有 HTML + 收尾非空（R2 实证行为：create×2，落点 selected 父下）。
  旧 decompose/plan/摸底断言删除（Interest：三案保留作“口语不过度激活”回归网）。
- 39：转 V 系直调形状（不再走 runCase）：seed 父 + turn0 九页 batch（poll completed +
  drain + 全落袋 + 无孤儿 + 主题词）+ turn1 终态“继续”不重开（U6-lite）。
  case.json 保留未用（含死录制，Step 2 后统一清理，勿动）。
- learning-entry（F-R1-8，设计冲突，延期裁决）：“我想学数学”同时命中 too_broad 入口
  设计（decompose→ask）与 C-S2R 口语条款（想学X→单页）→ R2 实证走后者（ask→create×2，
   products上 indefensible：给数学建两随机页）。文件未动（其 decompose 断言与 Skill
  时代兼容——run2 工具进 SSE，将来选路修好即过）。裁决选项：A 入口胜（学科级例外，
  manifest 动 + C-S2R）/ B 口语胜（退役本案）。留待选路专轮，R3/R4 预期红。

## 终轮 R2（force-real，71/82，2026-09-12）→ F-R1-1 修大胜 + 执行形态教训

- F-R1-1 验证：L2 1/1、L1 6/6、probe 9/9、05、V3b、75 全翻绿；L4-agent turn1 打通
  全链（activate→list→decompose→create→probe→advance）；V1（7/7）保持。
  证据：`plan/tmp/loop-final/R2.log`。
- 新红与定性：
- L4-agent（F-R1-7）：turn1 开教未 freeze（首句预确认缺口，C5 设计行为）。修：
  确认接续节加“首句一次说完直冻”句（run2-only，hash 再基线 `19cc1613…`）。
  待 R3 验证（含 turn2→Batch→回填全链，bridge runner e2e 首验）。
- 85（F-R1-9：batch 抢 learning 确认单）：solo 证实 step2“计划没问题，全部页面都
  提前建好吧”激活 BATCH 走普通 start_batch（plan.prebuild 永不挂载），而非 Bridge。
  根因：learning manifest 缺 plan-followup 触发语（batch“全量建页”赢）+ instructions
  缺同 turn 连调（确认接续节只写下 turn）。修：manifest 加确认触发句（run1 首改，
  hash 再基线 `9b0105b0…`，探针 8/9 防抢无 theft）+ instructions 加已授权连调句
  （run2，hash `17f9fb2b…`）。待 85-solo 验证（`85-solo-r2.log`）。
  R2 套件内 85 死（cancelledByParent）系并发挤兑表象，solo 跑 230s 行为失败才是本体。
  - V2（strike 1）：review 额外 `page-gen-jupiter-child`（parentId `-`）失败，
    failed=1。首现（Loop1-3/R1 无），R3 确认。附带：昨日残留 `data-test-v2-real-48132`
    同为 jupiter 异常（dependsOn 缺失）——jupiter 三度异常，另案观察（勿动）。
  - V4b（strike 1）：8 页无 hint 零工具纯聊（V1 六页同轮绿）。单发选路 miss，R3 确认。
  - 85：套件内 `cancelledByParent` 死（433s，chat 中途）→ solo 重跑 **PASS**
    （5/5，`85-solo-r2.log`），死因为套件并发挤兑（R1/R2 首次全套件 real 并行）。
    solo 行为链：step1（制计划）plan/probe/ask（120s 超时续跑）→ advance(prebuild)
    先跑起 batch；step2（计划没问题，全部建好）经 F-R1-9 修走 learning + freeze，
    confirm 被“已在进行中”守卫正确拦下（防重复 spend），断言在 step1 batch 上收敛。
    结论：F-R1-9 生效（step2 未被 batch 抢单）；confirm-runner 的 e2e 首验仍待
    L4-agent（confirm 从未成功过）；step2 遗留 dangling decision（WAITING_FOR_USER，
    化妆品级）；ask 超时续跑自动 advance 系 by-design（见 learning-entry 注释）。
  - learning-entry：`ask_user → create×2`（无激活无 decompose）。“我想学数学”同时命中
    too_broad 入口设计与 C-S2R 口语条款 → F-R1-8（设计冲突，modernize 时裁决）。
  - 24/25/29/39：仍红（意料中，陈旧 harness，modernize 欠账不变）。
- 执行形态教训（重要）：R1/R2 是首次全套件 real 并发（72 文件默认并行），Loop1-3 均
  单跑。并发挤兑（relay 429/CPU）可致 85 死、V2/V4b 方差。**R3 起重点用例串行**
  （`--test-concurrency=1` 显式文件表），回归网同；禁默认并行全套件。
  另：R2 起 force-real 无录制写入（`git status` 已确认 0 修改），冻结完好。

> 附注：此前 F-L2-1 的 instructions v1/v2 两版守卫分析（“缺对称防转交守卫”）已被本节
> 推翻（真根因为收尾提醒漏 runN），正文 supersede 之；v2 无条件首步保留为纵深防御。
> 旧 F-L2-2（“接着学”）并入本节 F-L2-2 扩展。

## 终轮 R3 中报（2026-09-12）
- 05 翻绿（parent 字段删除生效）；cancel 5/5；75 二挂（R1/R3 同形：review→[search→read]后无 edit）。
- F-R1-11（review-已修复短路用户问题核验，R3 后修）：75 R3 取证——review display
  “已修复1处”实为审核项 hygiene（KaTeX 钩子 + 换行规范化），折射角度代码一字未动；
  agent 读一段 range 后轻信收尾，用户问题（角度调小）未解决。修向：review display
  去“已修复”暗示（改称审核项修复 + 用户问题须核验续 edit）和/或 map-tools 指引。
  R2 绿系幸运 draw。证据：`data-test-75-...`（R3 现场，待 R3 结束是否清理）+ R3.log。

## 终轮 R6（19 文件串行 force-real，21/23，2026-09-12）- 绿（21）：除下述外全绿，含 L4-agent 黄金链两连绿、85 两连绿、V 系全绿、probe、cancel。
- 红（2）：
  - 39：F-R1-13 护栏在其 slot 后落地（R7 验；solo 已过）。
  - L2（strike 1）：bare“继续学”8 轮首现零激活（search→create 直建，称“之前还没创建”——只查地图不查计划）。run1 选路方差，R7 确认；非 reminder 回退（run2 未发生）。
- R6 确认：grounding 护栏未破坏任何既有路径（U4 重建 turn 正常收敛，V 系首建直通）。
- R5 结余：仅 39 红 → F-R1-12 强化守卫 solo 过，R6 复现（4 连重开）。
- F-R1-13（真根因：turn 上下文无终态信号，指令救不了瞎子）：R6-39 turn1 raw-log
  取证——run2 收到的 5 条消息里无一字提及 batch 已完成（turn0 留的全是“生成中”
  旧话术），模型判“旧活催办”而重建是理性误判；终态节前件不可判定故永不触发。
- 修（工具层确定性护栏，F2'' 类）：start_batch execute 加 grounding 检查——
  traceId 同 turn 无 list/query 且用户有存量 batch → error 指路（先查后报，查完重试
  即放行，无限循环不可能）；首建/已 grounding/无 traceId（单测直调）放行；
  可观测失败 fail-open。mock 回归 3 断言（batch-job-tools.test.ts）。
  inputSchema/description 未动（hash-free）；U4 重建 turn 多 2 步收敛（先查后建，容忍）。
- R6 中段落地（cohort 混合惯例）：后 12 文件在护栏下跑。

## 终轮 R5（19 文件串行 force-real，22/23，2026-09-12）→ 准全绿
- 绿（22）：05、24、25、29、75、85（F-R1-9b 生效）、cancel、L1、L2、**L4-agent
  （黄金链全通：freeze→confirm→Batch→回填+占位+失败清单）**、L4-bridge、entry、
  probe、V1、V2、V3b、V4b、V5c。
- 红（1）：39（F-R1-12 强化守卫在其 slot 后落地；R5-39 turn1 仍重开）。
  39-solo 验证强化守卫中（`39-solo.log`），后接 R6/R7（连续两轮全绿即冻结收官）。
- R5 确认：F-R1-7/9/9b、bridge-runner、F-R1-11、modernize 批全部生效；
  选路无劫持（V 系 + cancel + probe 全绿两轮）。

## 终轮 R4（19 文件串行 force-real，18/23，2026-09-12）
- 绿：05、29、75（F-R1-11 生效）、cancel、L1、L2、L4-bridge、entry、probe 9/9、
  V1、V2、V3b、V4b、V5c。V2/V3b/V4b strikes 消（均为单发方差）。
- 红（5，全系已修待 R5 验）：
  - 24/25：旧严格 hub 断言（软化版 R5 验）。
  - 39：新 harness 跑旧 prompt（F-R1-12 修在其 slot 后落地）→ turn1 继续重开复现。
  - 85：旧 prompt（F-R1-9b 在其 slot 后落地）→ step2 走 batch。
  - L4a：旧 harness（pending 断言），但 turn1 已跑出 freeze→confirm 全链 + batch
    （F-R1-7/9、bridge-runner 在新 prompt 下一次打通，证据 R4.log）；另修 harness
    sessions 路径 bug（直接流 chat-sessions）。
- 关键结论：F-R1-9b batch-manifest 变更后，V1/V2/V4b/cancel/probe 全绿——**无选路劫持**。
- F-R1-12（batch 终态静默重开，2/2：R1-39 turn1 + R4-39 turn1）：completed 9 页后 bare
  “继续” → 不查直重开整批。修 run2-batch instructions（终态后继续节：先查后报，禁默重开）。
- F-R1-9b（batch 抢单未根治）：R4-85 step2 再走 batch（batch“全量建页”字面更具体所致）。
  补 batch 侧对称 defer（有学习计划上下文走 learning）。
- 24/25 hub 形态：直接页常为 hub（无 html）+ 子页（有 html）→ 断言改子树口径。
- **提示词冻结**：R5 起提示词/instructions/descriptions 一字不动（当前双 hash：
  run1 `07d4941d…`、run2-learning `17f9fb2b…`）。R5 为确认轮。
  ⚠️ R5 中破冻一次：39 turn1 三连重开（R1/R4/R5，系统性）→ 终态节加“禁止凭空
  start_batch”U6 式 grounding 禁令（run2-batch，无 hash 影响）+ 39 文本断言微调
  （/完成|建好|还要/）。R6 确认。解冻理由：3/3 系统性，非方差。

## 终轮 R10（19 文件串行 force-real，进行中）
- R10-39 turn1 取证：护栏链完美生效（start 被拦 error → list → 二次查找 → query →
  search → 报完成 10/10），但 harness 用 SSE 查 grounding——list/query 系 silent
  工具不发 SSE → 误判。已改 trace 口径（cancel-routing 同款）。R10-39 红系 harness，
  行为满分。R11 验。
- 余待 R10 收尾。

## 终轮 R10（19 文件串行 force-real，21/23，2026-09-12）
- 绿（21）：除下述外全绿，85 消 strike，V 系 + cancel + probe 全绿，75 三连绿。
- 红（2）：
  - 39：旧 harness（SSE 查 silent 工具致盲）→ 已改 trace 口径，R10-39 turn1 行文本
    取证行为满分（被拦→查→报完成）。R11 验。
  - L2（flicker 3/10）：R10 零激活直建；solo 重跑翻绿（全链）。留抖动名单 + C3 架构债
    （F-L2-2：run1 看不见 plan，search-first 锚定直教）。Loop 内不再追。
- R10 确认：F-R1-13/14 链、L4a 双形状、modernize 批全部稳定；选路无劫持三连轮。

## 终轮 R9（19 文件串行 force-real，21/23，2026-09-12）
- 绿（21）：除下述外全绿，L2 归队，V 系 + cancel + probe 全绿，75 两连绿。
- 红（2）：
  - 39：行为已完美（被拦→list→二次查找→query→报完成 10/10→列页→问下一步，
    R9-39 turn1 原文取证），仅 harness 把被拦尝试计违规。已改断言只认得逞
    （success）+ grounding 存在性。R10 验。
  - 85（strike 1）：step2 走 batch 劫持（R5-8 四连绿后首挂，称重 flicker）。R10 验。
- R9 确认：F-R1-12/13/14 全链条 labore（护栏拦→指路→二次查找→收敛），
  grounding 设计闭环。

## 终轮 R8（19 文件串行 force-real，21/23，2026-09-12）
- 绿（21）：39 除外全绿——75 消 strike（display 修 4/5 轮）、L2 消 strike（solo 后归队）、
  V 系 + cancel + probe 全绿、85/L4-bridge/entry 三连绿。
- 红（2，皆已修待 R9 验）：
  - 39：F-R1-13/14 落在其 slot 后（R8-39 turn1 仍重开；但取证锁定终极根因见 F-R1-14）。
  - L4a：旧单形状 harness（R8-turn1 走保守 freeze 问确认，行为合法）；已改双形状分支。
- F-R1-14 与 R8-39 时序：display 修在 39 slot 后落地，R8-39 未吃到；R9 验。
- F-R1-14（list 默认藏终态 → 查空重建，R8-39 取证）：turn1-run2 原始请求证实——
  5 条消息无一字提终态（turn0 留“生成中”旧话术）；模型调了 list（满足护栏），
  但默认 only_active=true 藏起 completed 孪生 → display“没有符合”→ 判无旧活重建。
- 修（display deterministic）：默认空列表但有终态存量时，明示个数 + 指路
  `only_active=false` 二次查找（U6 同构）。mock 回归（终态 hint 断言）。
  U2（零批次，文案不变）、U6/V4b-2（正需二次查找，被指路）皆受益或无损。
- R8 中段落地，后 11 文件在新 display 下跑。

## 终轮 R7（19 文件串行 force-real，21/23，2026-09-12）
- 绿（21）：39（F-R1-13 护栏轮内生效）、L4-agent 三连绿、85 三连绿、V 系全绿、probe、cancel。
- 红（2）：75（strike 1：R4-6 三连绿后首红，review-only 老形状；display 核验句已送达仍被无视）、
  L2（strike 2：R6+R7 两连挂，bare 零激活直建；但 solo 重跑翻绿，全链正常）。
- 处置：75 不叠修（单发）；L2 进抖动名单（V1/V4b 同款：单轮红即 solo 重跑），不等选路专轮。
  R8 为确认轮（看 75/L2 消 strike + 全绿），后接 Step 2。

## 终轮收官记账（2026-09-12，用户叫停重录；R11 进行中 13/19）
### R11 已出
- 绿：05/24/25、39（护栏链轮内生效两连）、75、85、cancel、L1、L2、L4a、L4。
- 红：29（悬空 hub：hub 建完未建页，11 轮首现形状；strike 1）、learning-entry（F-R1-8 flicker）。
- 待：probe/V1/V2/V3b/V4b/V5c。
### 遗留问题清单（按严重度）
1. **P0-b 降级派发零 e2e**：最大 batch 约 30 步，从未触及 100 上限 + 降级分支；mock 有、e2e 无。大任务盲区。
2. **39b selected 父被无视**：R1 batch 自建父 hub，新 harness 只查孤儿未查挂载，此问题被放走了，未闭环。
3. **L2 覆盖窄化**：样本 2 砍掉后仅 bare 继续学；进度追问/接着学在 F-L2-2 无覆盖。
4. **turn0“生成中”旧话术 staleness**：护栏兜住 spend，但过期状态文本仍误导后续 turn，多烧核对 token。
5. **录制已死**：58 录制全系 Phase6 前骨灰；mixed/only-cached 不可用（用户叫停重录）。CI 真机零回归网，现跑是唯一手段。
6. **出口从未达成**：连续两轮全绿 11 轮未现；单 draw 断言 harness + LLM 方差决定了全绿靠抽奖。
7. **待裁决 F-R1-8**：“我想学数学”入口 vs 口语冲突（A 学科级例外 + manifest 动 / B 退役本案）。
8. **观察哨**：29 悬空 hub（strike 1）、75 残差 1/5、V2 jupiter 散发、85 dangling decision + 超时自 advance。
### 成本
- 计划 5 轮×半小时；实际 R1→R11 + 9 次 solo。R7 后基本为方差买单。

## E 定性（2026-09-13，R1.log + 代码双证据；R1 残留目录已被 smoke 覆盖，无第三证据）
- 现象：R1-39 turn0 `selectedNodeId=math-quadratic-equation`（setup 预建、已存在）→
  run2 start_batch user_request 自由文本夹带"父节点 math-quadratic-equation"（run1 LLM 自发，
  R1.log:7016，非结构化）→ planner 自拟 taskId `page-gen-quadratic-equations`、自建父 hub
  `quadratic-equations` + 9 页挂其下。现 harness（39 测试落袋段）新 parent 加白，零报警。
- 定性：**链路丢契约（plumbing 缺失）**，既非 planner 无视、亦非纯自主合法：
  1. `tools/index.ts` 注释：selectedNodeId"仅透传进 ToolContext 供 probe 学科推断"——batch 链路从未设计接收。
  2. start_batch schema（user_request/parent_session_id/concurrency）+ BatchJobToolDeps +
     buildPlanUserPrompt(userRequest, history) 全无 selected 参数——selected 在 start_batch 边界结构化丢失。
  3. planner 唯一挂载真相 = readExistingRootIds（只读 map.json 顶层 children，二级 selected 不在其中）
     + 同批 nodeId；system prompt 定死"唯一真相来源"+"禁止假设"。自由文本父节点不可验证，
     planner 自建 hub 是 instruction-compliant。
- 修法（结构化 plumbing，未动手，用户选 E 记缺口、与 F 合并冻结成本）：start_batch 加可选
  `parent_node_id`（run1 从 selected 填）→ planner prompt 注入"用户选中的父节点（已存在，可信）"
  优先于现有①② → harness 加挂载断言（任务页 parent == selected，setup 已预建可断言）。
  光加 prompt 一句话修不好（planner 看不见地图，会挂 unverifiable 节点，重蹈 V1"假设 science 存在"覆辙）。
- 暂记：39 harness 已加 E 缺口注释（加白行待删）；plumbing + 挂载断言 + hash 重基线留后（与 F 同批）。

## C 第三 Skill 落地（2026-09-13，recap + C-大查表；计划 §2-C 原案“不碰主循环”实测不可行已改）
- 选题：recap（总结已学，只读）。review 与 review_animation/request_review 重名且撞 F 选路，弃。
  base 已有 search_nodes/get_node 只读工具，新 Skill 零新工具（为证明而造工具面大无价值）；
  run2 纯指令，写拦截兜底（shouldBlockWrites 全 true + readOnly 放行，零代码改动即得正确语义）。
- C-大（查表驱动）：新 `skills/delegation.ts`（优先级 learning > batch > recap + KNOWN集合同源 +
  nextPendingSkill）；agent-flow 5 处机械接线（类型拓宽 string、注册 3 行、skillDefsOf 改
  registry 查表 fail-loud、委托改查表、reminder 加 recap 分支）。batch/learning 路径字节等价
  （mock 63/63 锁住；run2-learning hash 原基线不动即证）。
- 冻结记账：run1 manifest 末尾 +1 行（前缀字节一致已验证），run1 hash 重基线
  `07d4941d…` → `cf867346…`；run2-learning `17f9fb2b…` 不动。
- 验收：mock 全链（激活→委托→只读调通→写被拒→单 done；batch+recap 双激活 batch 优先）；
  探针重跑 9/9（选路无退化）；recap 真机一次过（“总结一下勾股定理学了什么”→ activate →
  run2 读节点只读总结）。录制 0 触碰。

## D P0-b 降级 e2e（2026-09-13，mock 烧步数 0 花费；真机大任务留夜间）
- 缺口：p0b-p1-degrade 只验"主动收尾不断派"，未验真顶格（maxSteps=100 掐断）。
- 新 `p0b-step-ceiling.test.ts`：2 真 spec + 110 轮 read_task_batch/read_subtask_result 交替烧步
  （LoopBreaker identical>2/consecutive>30——被拦照样耗步数）；顶格铁证 trace
  planner_turn_end（phase=plan）steps === 100 且 dispatchTriggered=false。
- 结果一次绿：撞上限不判死（completed，非 planning-failed），2 pending 照派完成，
  plan_dispatch_fallback 在 trace。零生产改动（纯覆盖）。
- 未做：真机 15+ 页大任务（烧钱夜间档，与 R11 余 4 同批）。

## F(1+2) 落地（2026-09-13：F-R1-8A 学科级例外 + E-plumbing；F-3/L2 夜烧留后）
- F-R1-8A：learning manifest 描述 +"学科级例外"句（学科整体恒激活走 decompose→ask，
  口语条款让位）。run1 hash 重基线 `cf867346…` → `3bf5ff2c…`；run2 不动。
- E-plumbing（结构化，非 prompt 一句话）：start_batch 加可选 parent_node_id
  （显式 > turn selected 缺省 > 无）；BatchJobToolDeps.selectedNodeId（agent-flow
  buildSkillBatchDeps 透传）→ background-batch → OrchestratorInput.parentNodeId →
  plan prompt 可信父节（优先级高于现有①②，禁自建 hub；无选中旧路字节不变，
  review 不污染）。mock 锁：planner prompt 单测 + start_batch 三向透传单测
  （显式/缺省/优先/旧路，prompt 全文抓）。
- 39 harness 挂载断言落地：任务页一律挂 selected children 下（parent 以 children
  数组为准——node.json 无 parent 字段，初版断言写法踩坑已修正，残留数据离线复刻 6/6）。
- 真机：探针重跑 **9/9**（manifest 两连变无退化）；39 重跑绿（10/10 completed，
  9 页全挂 math-quadratic-equation，零自建 hub；turn1 护栏链正常：start 被拦→
  list→query→报完成）。首跑 28min 只到 4/10 系 relay 慢（0 failed），poll 上限提到
  240×10s + 用例 timeout 50min。
- 留后：F-3（C-S2R 24 条 ≥20/24）+ L2 覆盖补回 + R11 余 4 + D 真机，同批夜烧。

## H 重启续跑 e2e（2026-09-13，真杀进程一次绿；打包态延后）
- 新 `resume-kill-e2e.test.ts` + 夹具 `scripts/resume-kill-runner.mts`：
  子进程 startBatchJob（4 探索，sub sleep 2.5s）→ 父进程 poll 到 completed>=1 且有未终态
  （杀点，终态即抛防碰巧）→ SIGKILL → 父进程 scanForResume（找到 batch 且 tasksToResume>0）
  → resumeFrom 续跑 → completed 全收敛（同 batchId）。
- 证的是 P1 mock 盖不住的：进程内单例锁表随进程消失、仅凭落盘（原子 rename 发布，
  读者永不见撕裂）新进程可接回。mock LLM 0 花费。
- 踩坑：Windows spawn entry 传原生反斜杠路径（file:// 只适用于 import()，反之亦错）；
  runner stderr 排空防 pipe 撑爆。
- 打包态 Skill 用例未做：要重打 exe + 真 LLM + 只跑 Windows，贵；发版前 release 套件
  （含 packaged-e2e 重打）时再议。packaged-e2e 现状：basic（启动/设置/历史）+
  nodes（删/导出/导入），无 Skill 链。

## 夜烧收官（2026-09-14，force-real 串行；计划 `plan/tmp/2026-09-13-night-burn-plan.md`，记录 `plan/tmp/night-burn-log.md`）
- 模式：`TEST_REAL_MODE=force-real`，串行、样本/文件间 20s pace；禁 mixed/record，全程
  0 `recorded-responses.json` 改动（`git status` 反复确认）；提示词冻结，双 hash 未动
  （`guided-learning-hash.test.ts` 3/3 绿）。
- **F-3（C-S2R 24+2）→ F 达标，可 closed**：`packages/backend/c-s2r-rerun.mts`（常驻 runner，
  非 `.test.ts`）跑 24 分母 **23/24 ≥20**，门过。recap×2 均正确激活 recap（不抢单，只记录）。
  单红 `cont-where`（“上次学到哪了接着学”，expect learning）：首跑 FAIL → 同条件 solo 重跑
  **依然 FAIL**（非 flicker，一致红）。现场：模型 `search_nodes→get_profile→create_node×10→ask_user`
  直建对冲（空地图无“上次”上下文时不进 learning）。→ 回记 F 的残余：续学模糊指代（“上次…哪了”）
  ×空地图的期望争议，归选路专轮（F-L2-2 同类）；不改 prompt。
- **L2 覆盖补回**：`l2-continue-learning-real.test.ts` 加 2 变体（`接着学勾股定理`、
  `上次勾股定理学到哪了`，只记录不卡门）。bare `continue-1` 绿（两跑皆绿）；
  `continue-2` PASS；`continue-3` FAIL（同 `cont-where` 签名）。变体称重数据回专轮。
- **R11 余 4 补完（4/4 全绿）**：V3b ✅（pass 1/0，130000 预算）、V5c ✅（batch completed
  ok=8 fail=0）、V2 ✅（pass 1/0，jupiter 页正常收敛 steps=8，**无散发异常，观察哨无账**）、
  V4b ✅（V4b-1 8页无hint→外部 cancel→failed 全收敛属设计内；V4b-2 取消选路 `ROUTING-OK`）。
  证据：`/tmp/r11-{v3b2,v5c,v2c,v4b}.log`。
- **D 真机规模回归（P0-b 遗留 1 的 e2e 补齐）**：20 页放大版（质数合数全套）真机跑，
  `terminal=completed total=25 ok=25 fail=0` **GREEN**；`neverPlanning=true`（无 planning 假死）；
  trace 无 `plan_dispatch_fallback`（maxSteps=100 下未撞顶，符合预期）。trace
  `t_1789401519599_g3zej9`，`orchestrator_end completed durationMs=2278392`（~38min）。
  → 遗留清单第 1 条（P0-b 降级零 e2e / 大任务盲区）实质验证：大任务在 100 步下正常收敛，
  降级分支仍未触发（但已由 `p0b-step-ceiling.test.ts` mock 确定性覆盖）。
- **收尾遗留**：I 文字债（advance 牌子/turn0 话术/85 小尾巴）仍待做，须在夜烧后动（避免 hash
  基线一动作废本轮）。`cont-where`/`continue-3` 的续学模糊指代选路回归，待选路专轮。
- **执行中的环境事故（记账）**：V2 首跑 623ms 文件级失败——根 `node_modules/@knowledge-world/*`
  软链指向外部旧快照 `/d/tmp/ale/_refrun/...`（无 profile 模块，缺 `MAX_EVIDENCE_PER_LEAF`），
  非代码问题；`npm install` 重建链接后正常（V2 重跑绿）。另：V4b 起 LLM 切至 dev 配置的
  `deepseek-v4.1-flash`（protocol `openai` 兼容，无代理），连通直连 `finishReason=stop` 2.3s。
- 本轮 harness 改动（非 prompt）：V3b/V5c/V2/V4b/L2 的 `max_tokens` 由硬编码 16384 改
  `realCfg.max_tokens ?? 130000`（与真机钥匙一致）；L2 加 2 变体样本。

## 夜烧二轮（2026-09-15）：I 文字债 + F-L2-2 + G 探针 + H 打包 Skill 链 + 重录 42

> 计划：`plan/tmp/todo/2026-09-15-night2-I-G-F-H-record.md`｜真机：muse-spark-v1.3（经代理）为主，
> 双验用 deepseek-v4.1-flash（无代理）｜收尾 commit `1dcbe6b`（smoke + smoke-slow 双绿）。

- **I 文字债 ✅（hash 动，已重基线）**：
  - I-1：`skills/learning/definition.ts` "### 批量建页协作（Bridge 建成前按此执行）" 改名
    "### 批量建页（免确认单快车道，与冻结确认单分工）"，写清 prebuild 直跑 vs freeze→confirm
    按“是否需二次确认”分工。
  - I-2：prebuild（learning-tools/bridge-tools）+ start_batch（batch-job-tools）收尾 display
    带 `batch_id` + “用 query_batch 查进度，completed 后再汇报”（F-R1-14 根因：turn 上下文无终态信号；
    display 层改动 hash-free）。
  - I-3：`discardPendingDecisionsForPlan`（learning-to-batch.ts）——prebuild 快车道直跑后清同 plan
    悬空 WAITING_FOR_USER 确认单（85-step2 dangling 根因），confirm 成功后连带清残单；TDD 3 用例。
  - hash：run1 `3bf5ff2c…` → `50e67d8a…`（F-L2-2 manifest 同批），run2-learning `17f9fb2b…` →
    `ca7d9ccf…`（I-1 + F-L2-2 instructions）。
- **F-L2-2 续学模糊指代 ✅（夜烧红转绿）**：manifest 描述 + instructions 续学对接节加
  “上次学到哪了/学到哪了/继续上次”等触发（即使无“学”字也先查）。
  复验：C-S2R 子集 8/8（deepseek；`cont-where` 夜烧一致红→`activate=[learning]`，cancel/null 无退化）；
  muse-spark 复验 cont-where/cont-plan/null-hi 3/3；L2 文件 bare 绿 + 两变体全 PASS
 （`continue-3`“上次勾股定理学到哪了”由红转绿）。
- **G C3 只读探针 ✅（结论：不接线）**：`KW_C3_PROBE=1` 门控注入进行中计划一行摘要，
  预建 plan 下 4 续学样本 OFF 4/4 vs ON 4/4——**无增量**。探针代码（agent-flow 接线 +
  `c3-plan-summary-probe.ts` + runner）已全删。附带：F-L2-2 修后有 plan 时续学已全通，
  C3 注入无额外价值；空地图场景仍由 F-L2-2 措辞覆盖。
- **H 打包 Skill 链 ✅（打包 e2e 8/8）**：新增 `scripts/packaged-e2e/skill.spec.mjs`
 （batch：activate→start_batch 卡片；learning：activate 卡片；真 LLM，无钥匙自动 SKIP 保 release；
  `DEBUG_TOKEN` 默认 `packaged-e2e-debug` 注入 launcher）。
  坑：首启 `initSeedData` 覆盖预置 config + 自写 `language:"zh"` 非法致整份 parse 失败→空 LLM→
  1.3s 空 done（turn_timing 仅 turn_timing 事件可定位）；改启动后写 config + `zh-CN` 后双绿。
- **附带真修（打包红）**：`packages/shared/scripts/build-bundle.ts` 硬编码 entryPoints 漏
  latex.js + 5 schemas（ask-user/learning-plan/node-id/profile/task-batch）→ `check-obfuscation`
  12 项失败；改动态发现全部 `.js`。另 `build-bundle.test.ts` 上限 10→20MB
  （自有 1.7MB + 合法内联运行时依赖 ~14MB；dev 依赖仍 external，门限旧值过期）。
  注：`build_exe.bat` step 6 NSIS 签名失败系 Windows symlink 特权 quirk（winCodeSign 缓存），
  与产品无关；`win-unpacked` 已产出且 e2e 全绿。
- **重录 42（用户叫停，未完）**：57 个 runCase 系文件 `force-real-and-record` 串行，
  muse-spark-v1.3 新 hash `50e67d8a…`。入库 42；未入库：05/27（runCase 成功但外层断言失败，
  不 bake 可疑行为）、19（runCase 本体失败）、39/49/81（失败）、50–57（未跑）。
  另：逐文件 `timeout` + 结果落盘纪律（单 SSE 挂死致整批卡住事故后立规）。
- **回归**：`node scripts/test.mjs smoke` + `smoke-slow` 双绿；v6 B1 系负载 flake（solo 3/3）。
- **下步（用户创建 skill）注意**：新 Skill 进 manifest 必改 run1 hash → 重基线；
  本轮 42 录制届时全部作废重录。
