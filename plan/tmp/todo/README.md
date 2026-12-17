# plan/tmp/todo · 未实现方案索引（2026-09-19）

> 本目录只收**方案/设计文档且仍有明确未实现内容**的文件。
> 已实现的方案、实现记录/日志/证据/调研底稿一律留在 `plan/tmp/` 作历史，不搬。
> 判定口径：**代码为准**。8 月及以前的方案按"已实现"处理（用户确认），只核对 9 月。
> 总清单见 [`docs/全面skill化/6. 现状以及todo.md`](../../../docs/全面skill化/6.%20现状以及todo.md)。

## 未完成（在本目录，共 5 个）

| 文件 | 剩余工作一句话 | 规模 | 证据 |
|---|---|---|---|
| ~~`2026-09-19-fix-assembly-hash-inputschema.md`~~（✅ 已完成 2026-09-19，已移回 `plan/tmp/`） | ~~`assembly-hash.ts:55` 改读 `inputSchema` + 回锚 golden~~ | 小 | order/canary 金标已重 bake，smoke 全绿 |
| ~~`2026-09-19-fix-smoke-manifest-skill-ui-paths.md`~~（✅ 已完成 2026-09-19，已移回 `plan/tmp/`） | ~~`smoke.manifest.json:210-211` 路径修正~~ | 小 | 21/21 通过 |
| ~~`2026-09-19-m12-chat-stats-ui-impl.md`~~（✅ 已完成 2026-09-20，已移回 `plan/tmp/`） | ~~M12 聊天框命中率 UI 改版（后端 ver1→2 + 三组件 + 17 i18n key）~~ | 大 | `1dd2501` + `b60616d`，smoke 全绿 185s |
| `2026-09-19-m13-leftover-todos.md` | ⏸ 暂停：T11/S2/D-M13-9(a) 已落地并重锚（2026-09-21），T13 早完成；canary 2 份有效录制已入库；全量重录暂缓（等新测试体系） | 小~大 | `runNSystemVariants` 已在仓；基线 run1 `22c13dc7…`/run2 `0ec1fdeb…` |
| `2026-09-19-binding-drift-leftovers.md` | ⏸ 暂停：B-2 形状②已落地（TDD 5/5）；§13.7 内容合并待线上操作；§12.8 封存（已归档）；悬挂 DEV 无动作；全量重录暂缓 | 大 | canary 2 份有效录制已入库；其余待新体系 |
| `2026-09-15-night2-I-G-F-H-record.md` | 全量重录被叫停未完成（42 入库，05/27/19/39/49/81 未入库，50–57 未跑） | 大 | `validation-loop-log.md:641` |
| ~~`2026-09-08-quiz-eval-message-drop-todo.md`~~（✅ 已完成 2026-09-20，已移回 `plan/tmp/`） | ~~§4 三项：事件层全链路用例 + 手动验证 + 分开提交~~ | 小 | 新文件 `Layout.quiz-eval-submit.test.tsx` 2/2 绿，相关 5 文件 98 测过 + tsc 干净；手动真机验证因 LLM 额度耗尽留待补 |
| `2026-09-03-session-guidance-recovery.md` | `SESSION_GUIDANCE_ENABLED` 仍为 `false`，恢复清单未执行 | 小 | `ChatPanel.tsx:86` |

## 已恢复（曾被误搬回 `plan/tmp/`，共 3 个）

2026-09-19 并行分类时，一个子 session 在额度耗尽前搬错了下面 3 个（无判定依据留存），已逐个对代码核实并搬回：

| 文件 | 搬回依据（代码证据） |
|---|---|
| `2026-09-01-guided-learning-toolify-feasibility.md` | 目标（引导式学习工具化）已落地为 learning Skill（8 工具懒加载）；可行性已兑现 |
| `2026-09-01-profile-as-operable-object-feasibility.md` | 目标的 4 个画像工具全在 `profile-tools.ts`（`get_profile`/`update_student_profile`/`set_concept_mastery`/`clear_concept_mastery`） |
| `2026-09-03-plan-map-linking.md` | `detachNodesFromPlans`（`map-tools.ts:533`、`map.ts:218`）、`resolvePlanLinks`（`learning-plan-routes.ts:90`）、schema `node_id` 全在 |

## 已完成（留在 `plan/tmp/`，不再搬）

- `2026-09-08-quiz-eval-message-drop-todo.md` 的 §4 三项（2026-09-20）：① 事件层全链路用例（新文件 `packages/frontend/src/components/Layout/Layout.quiz-eval-submit.test.tsx`：真实 PageViewer→useLayoutState.handleSubmitAnswers→真实 ChatPanel→apiSendMessage；闲时直发 + 忙时排队→onDone 补发，2/2 绿；相关 5 文件 98 测过 + tsc 干净；生产代码零改动，可测性只在测试层解决）。② 手动真机验证因 LLM 额度耗尽（401）跳过，留待额度恢复后补（忙时/闲时各点一次评估）。③ 本次改动单独 commit（本提交只含新测试文件 + todo 归档 + README 更新）。注意：`NODE_ENV=production` 的 shell 下 vitest 会 `React.act is not a function` 全挂，必须 `$env:NODE_ENV='development'` 再跑。

- `2026-09-18-chat-skill-authoring.md` 的 §6 两项（2026-09-20）：① 摘 `requiresSkillAuthoring` 注册门（`assembly-table.ts` 字段+表项标记、`agent-flow.ts:611` + `tools/index.ts:249` 两处 `continue` 全删，skill-author 恒进 registry 与 run1 manifest；`chat-send-routes.ts` 的 `skillAuthoring: true` 与 `run-case.ts` 的同名显式传参随之删除）+ canary 三条 GOLDEN 重 bake（只 systemHash 变、toolsHash 不变，order-lock 九形状逐位不变无需 bake）；② 补选路负样本集（`skill-author-flow.test.ts` 新增⑧批量建页走 batch 时不进 skill-author/不装三件套/不落盘 + ⑨反向锁，用例⑥改写为恒注册断言；`90-route-batch-negative-real.test.ts` 加 ②b 不得激活 skill-author/不得调三件套断言 + case.json 描述同步，零新录制）。门相关 10 文件 84/84 绿 + tsc 干净。注意：LLM 余额耗尽（401），真机回放验证留待额度恢复后补。

- `2026-09-15-infra-open-items.md` 的 O8：后台批次收尾等待已落地（`background-batch.ts` 新增 `waitBatchTerminal`，`batch-job-tools.test.ts` 五个 suite 的 afterEach 先排空批次再删目录），单文件 18/18 绿 + tsc 干净。O1–O6 本就完成。只有该文件 O8 完成故整文件移回（2026-09-20）。

- 9 月可行性/正交：`09-01-profile-*`、`09-01-guided-de-stiff`、`09-02-dup-plan`（`normalizeGoalForDedup` + `learning-plan-dedup.repro.test.ts` 在）、`09-03-page-version-poll/persist-tool-cards/plan-map-linking`。
- `ask-user` 系（`09-05/09-06`）：`timeout_mode` 已在 BASE（`context-prompts.ts:350`）。
- `09-07-latex/mixed-language-guard`、`09-06-insert-node-centering`、`09-06-debug-sessions`：对应 guard/页面均在代码。
- B 系列 + prebuild（`09-08-b*`、`09-08-plan-prebuild-*`）：B0–B4 合入，prebuild 双入口并存（收敛属另立大任务，不归本文件）。
- C 系列 + 终轮（`09-10-guided-skill-design`、`09-11-final-loop-*/phase5/phase6`、`09-13-night-burn-plan`+`night-burn-log.md`）：主体落地；残留（`skillBatch` 默认翻转、旧 harness 深层适配、P0-b）或已明确不做，或记在 `6. 现状以及todo.md`。
- `09-09-long-task-validation-cases.md`：设计报告，验证 Loop 已跑（见 `2026-09-09-validation-loop-log.md`）；残留缺口归终轮遗留 B。
- `09-18-skill-id-name-split.md`：Stage1/2/3 全过。
- `09-19-content-search-open-file-design.md`：主修复已合入（`27b6702`）；残留待确认多为条件性/文案级。
- `09-19-html-archive-design.md`：归档机制已合入（`9328027`）；头注"未实施"已过期，以代码为准。
- `09-19-primary-binding-field-design.md`：P0-a/P0-b 已合入（`56b0cf3`，V14）；P1/P2 为可选后续。
- `09-19-master-implementation-plan.md`：A/B/C/D 设计全落地；S0（44 项拆 5 commit）是待点头的 git 收口，已被后续多次提交 supersede，不再可执行；S1 内容搜索已由 `27b6702` 实现。
- `09-11-final-loop-execution-plan.md`：Loop 已执行；残留或为"不做"（`skillBatch` 默认），或记在别处。
- 所有 `*-baseline.md` / `*-orthogonal.md` / `*-spike.md` / `*-record.md` / `*-log.md` / `milestone-*` / `m9-canary.md`：证据与记录，不进 todo。

## 边界说明（判定时有意不搬的）

- `master-implementation-plan` 的 S0 是"待点头的 git 操作"而非未实现方案，且已被后续提交 supersede，故留原处。
- `content-search` 的 S10（oracle 切换）是条件性后续（归档并行时才触发），不单独成 todo；若要做，从本目录的 `binding-drift-leftovers` 统一排。
- `final-loop-execution-plan` 的残留（旧 harness 深层适配）量级太小且无明确验收，留原处，需要时再提。
- `ask-user-timeout-mode` 头注"未开工"已过期（`timeout_mode` 在 BASE 可查），以代码为准，不搬。
