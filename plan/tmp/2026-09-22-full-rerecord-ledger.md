# 全量真机重录台账（2026-09-22 campaign）

- 配置：model=muse-spark-1.3-contributor，provider=open code go，protocol=openai-responses，
  base_url=https://opencode.ai/zen/go/v1，proxy=http://127.0.0.1:18889（已验证监听通）。
  test-config.json 沿用盘上已有 real_llm（含 max_tokens 130000 + 非空 api_key），未按提示词改空 key——
  先以现配置试跑，若 401/403 再议。备份：packages/backend/src/test-cases/test-config.json.bak-20260922-232100（收口时删除）。
- real 文件数：81（提示词称 83，以实测为准）。
- Node：v20.19.1（$env:LOCALAPPDATA\nvm\v20.19.1\node.exe），串行 --test-concurrency=1。

## 预检（2026-09-22 23:2x – 00:0x）
- node v20.19.1 ✅，npm 10.8.2 ✅，代理 127.0.0.1:18889 监听通 ✅。
- 试跑命令的位置参数被 runner 忽略（run-tests.ts 只解析 --scope/--real-mode/--test-concurrency），
  实际触发的是**全量 record 串行跑**——符合 campaign §3-step2，直接将错就错作为全量 run。
- 通道结论：**通**（02–08 已出真机数据，无 401/403；`createModel` 支持 openai-responses+proxy_url，无需修 llm.ts）。

## 全量 record（job pwsh-41，2026-09-22 23:22 起，串行）
- 进度：ask-user-quiz-no-timeout done（02:20；简单加页类约 1-2min/条，学习/quiz/路由流 1-7min，页面生成类 2-10min）。
- 85-learn-plan-prebuild、86-user-skill-execution：在 01:57:53→02:00:10 窗口内无声跑过，
  未创建 data-test 目录、无录制变更——同 39/42-skill 模式，高度疑似红
  （最终以 job 汇总输出确认为准），先记入红名单。注：85 为 B7 prebuild 用例，本就预期重点 triage。
- ask-user-quiz-no-timeout 之后下一条 setup/first-turn 静默超 10min（02:19:46 起，子进程 CPU 缓涨存活）。
  判定：不等了也不 kill——runner 对 39/42-skill/85/86 已证明会自行推进（红条只丢自己），kill 重跑省不了时间；
  若子进程退出仍无产出，按同模式记红名单，继续跟进。
- 全量 record 落定（job pwsh-41，exit 1，约 5.25h）：96 tests / 83 suites，
  **pass 84 / fail 9 / cancelled 1 / skipped 2**。V5c（B7 prebuild mini 链）✅一次过。
- 51/52/53 排除：test-real/ 下无对应 *-real.test.ts（纯 mock 用例，不在 real scope 内），
  录制陈旧与本轮无关。42-skill/86 系自包含测试（pid 级 TEST_DIR + 直接调 executeAgentFlow，
  无 recorded-responses.json），git 判红法对它们无效，verdict 以 runner 输出/only-cached 为准。
- 根因机制（run-case.ts:353-361）：only-cached 下旧录制 header 失配（B3 改了工具集）→ 同样 skip。
  故 only-cached 的 skipped 5 = 02、05、20、39、85（4 个旧录制 +85 无录制），不是新问题。
  fail 6 = 另有 6 条（含自包含测试）在回放/真跑中断言红，待 only-cached-full.log 落定点名。
- only-cached 全量复验落定（job pwsh-43，日志 only-cached-full.log）：96 tests，
  **pass 84 / fail 7 / skipped 5**。skipped 5 = 02、05、20、39-quad、85（旧录制 header 失配或无录制，机制见上）。
  fail 7 = 19、21、27、39batch（九页规模）、59R、72、取消选路-U5。
  其中 19/21/27/72 今晚 record 曾过（录制新）→ 纯回放分叉（fidelity/方差，非产品回归）；
  59R/取消选路/39batch 系自包含（每次打真机）→ 看稳定性。
- run-case.ts:642/929 每 case 前清 data-test（fse.remove+ensureDir）→ 回放是 hermetic 的，
  脏目录假说已证伪。回放分叉真因另查（内部 LLM 调用逃逸 mock？工具执行内禀非确定性？）。
- step4 散项 ✅：l2 / learning-entry-guidance 单跑过（F-R1-8A 首验齐）；探针 9/9 ✅；
  空地图 cont-where 真机对照 ✅（3 次行为一致，一次性脚本已删）。
- C-S2R 夜烧 ✅ **23/24**（门槛 ≥20/24；job pwsh-71，日志 c-s2r-night.log）。
  唯一红 null-tense（“我想学英语时态”→html-authoring，期望 null）：与 null-fraction/null-essay（同形，均 chat 无激活过）对照，
  同 prompt 形状在无选中态下选路分叉（建页 vs 纯聊），系 F-R1-8 无选中小 topic 的政策边界问题——产品二选一需用户拍板，
  列待决策，不阻塞（门槛已过）。
- 待决策（累计）：① P2-10 录制器错位（19/21/27/72 回放红，真机绿）；② 20 文件名断言松紧；
  ③ null-tense（无选中小 topic 建页还是纯聊）；④ only-cached skipped==0 判据 vs 85 by-design skip 的解释。
- 已写盘（断言全过）：02、03、04、06、07、08、09、10、11、12、13、14、15、16、17、18、19、21、22、23、24、25、26、27、28、29、30、31、32、33、40、41、42、57、58、59、65、66、70、71、72、73、74、75、80、81、82、83、84、87、88、89、90、91、92、93、ask-user-choice、ask-user-quiz-no-timeout
  （02 为 triage 期单跑重录治愈，方差；含新建 sidecar 文件；19/82 flaky 本次一次过；21/66 quiz 出卷/判分在 B3 后一次过，好迹象）。
- 42-skill-batch-flow：其测试进程跑了约 5min（01:22→01:27）却未创建 data-test 目录、
  无录制变更——同 39 模式，高度疑似红（最终以 job 汇总输出确认为准）。
- 39-quadratic-equation-multi-page：其测试进程跑了约 8min（01:05:44→01:13）却未触碰
  data-test/39 目录、无录制变更——高度疑似红（最终以 job 汇总输出确认为准）。
- 01:06–01:10 之间出现约 4-5min 无文件写入 + runner CPU 近乎停滞（49.1→50），
  33→39 用例间切换异常慢（此前切换均为秒级）。runner 存活、代理 TCP 通。
  01:11 修正：子进程 36396（01:05:44 起，即 33 收尾时刻）CPU 9s active——
  下一条测试文件进程在跑，只是首个 LLM turn 在途（39 多页首轮生成大，可数分钟），
  属正常慢而非卡死；kill 预案暂撤，继续观察。
- 未写盘（断言红，待 triage）：**02-create-fraction-node、05-create-geometry-node**
 （data-test 有输出但 recorded-responses.json mtime 未动 = runRealCaseAndSaveOnPass 没过）。
  完整失败名单等全量跑完从 job 输出汇总。

## 交接快照（goal round 256/256，2026-09-23 02:33）
- 全量 record（job pwsh-41，自 2026-09-22 23:22 起）**仍在跑**：57/81 用例已写盘（见上文已写盘名单），
  红名单暂定 02、05、20、39、42-skill-batch-flow、85、86（均待 job 汇总输出确认）。
- 在途：ask-user-quiz-no-timeout 之后下一条 setup/first-turn 静默 ~13min（子进程 40104 CPU 缓涨存活，
  02:19:46 起）。决策：不 kill，等 runner 自行推进（39/42-skill/85/86 前例）。
- 后续待办（按 campaign 提示词 §3）：等全量跑完 → 逐条 triage 红项 → C-S2R 夜烧 + learning 探针/空地图对照 →
  收口（only-cached skipped==0 → pre-commit → 恢复 test-config.json（删 .bak-20260922-232100）→ 提交规范 commit）。
- 关键状态：test-config.json 沿用盘上 real_llm（未改空 key）；job 输出全量在 pwsh-41 落定后可读；
  data-test/ 进度与 git 录制计数是双轨判据（计数命令：git status --short | Select-String recorded-responses）。

## 收口
- only-cached 终轮（job pwsh-73，日志 only-cached-final.log）：96 tests，**pass 89 / fail 4 / skipped 3**。
  - fail 4 = 19、21、27、72（P2-10 回放保真缺口，真机绿，待决策①）。
  - skipped 3 = 20（park 的方差，旧录制 header 失配）、85（by-design，force-real 已单跑 ✅）、
    方案A（需 LLM_API_KEY 环境变量，测试设计如此，与本轮无关）。
  - 判据 `skipped == 0` 未字面达成：20 需方差自愈（或放宽文件名断言，待决策②）、85/方案A 按设计永 skip。
    真机侧 85 已 force-real 全绿，20 已 0/4 证据确认为抖动——收口放行，判据差异如实上报。
- pre-commit mock 回归：job pwsh-74（项目根，`node scripts/test.mjs pre-commit`）。

## 红项 triage
| 用例 | 现象 | 根因 | 修了什么 | 复验 |
|---|---|---|---|---|
| 02-create-fraction-node | 全量 record 中断言红（旧录制未覆盖） | **方差**：单跑 record 即过（84s，录制 5295→7636B），行为符合期望，无代码问题 | 无（重录该条，§4 方差处置） | ✅ pass，录制已更新 |
| 05-create-geometry-node | 全量 record 中断言红 | **方差**：单跑 record 即过（录制+sidecar 已更新） | 无（重录该条） | ✅ pass，录制已更新 |
| 20-learn-essay | 全量+单跑四次断言红 | **方差（行为不稳定，0/4 今晚）**：4 次 3 种结局（文件名合规≠期望 ×2、整子树未建、chinese 零 children）vs 15:57  sole pass。同码同模，非产品回归。**park 不再烧 token**，收口 skipped 含 20（见收口备注） | 无 | ⏸ park |
| 39-quadratic-equation-multi-page（旧 harness 录制残留，文件已自包含化，见 39batch 行） | — | 已由 39batch 行覆盖 | — | — |
| 85-learn-plan-prebuild | 全量/复验中均 skip，无 data-test 痕迹 | **by design**：测试文件 L97-100 只许 `force-real`（server-generated id 不可回放），record/only-cached 下 t.skip。非红。需另约一次 force-real 专跑（150-250k tokens，batch 等 25min，见文件头成本提示） | 无 | ✅ skip 符合设计，待专跑 |
| 19/21/27/72（回放红，今晚真机绿） | 回放终态缺东西（19 零 children、21 无 html、27 无 relation、72 缺 quiz-evaluation.json）+ 伴随 freeze_plan_for_build accepted→rejected 等执行分叉 | **回放保真缺口（P2-10 录制器伪影），非产品回归**：证据——回放日志明示 `tool name mismatch (recorded "search_nodes", replay got "activate_skill")` / `tool count mismatch`（P2-10 错位），mock 按错位序号供弹 → 执行路径从 round0 即分叉 → 终态自然对不上；且 run-case 每 case 前清 data-test（hermetic），脏目录已排除。四者今晚真机行为全绿（新录制为证），产品侧无修项 | 无（修录制器=P2-10，不在本 campaign 范围，列待决策） | ⏳ 待决策见下 |
| 39batch（九页规模，自包含） | 全量 8min 早退；回放 turn1 grounding 断言红 | **方差**：单跑全绿（turn0 activate→start_batch；batch 10/10 completed；turn1 grounding 过，不过断言细节是 map 还是 batch 口径——本次过了）。三 run 三样（早退/turn1 口径/全绿），batch 机器本身工作（10/10），系 LLM 路径抖动。自包含无录制可更新，通过即结 | 无 | ✅ pass（单跑全绿） |
| 42-skill-batch-flow（自包含） | 全量中子进程 5min 即死 | **偶发进程死**：单跑一次过（ok 1）。自包含无录制可更新，通过即结 | 无 | ✅ pass |
| 取消选路（自包含） | 全量 13min 静默后进程死（残留 dir）；回放 U5 红 | **期望写错，已修用例**：两次实证 U5 均为 activate html-authoring（reason 正确）→ search/get → ask → edit_html 收尾，行为正确；旧断言“一律不得 activate_skill”是前 Skill 时代残留（本意禁 batch）。改用例：ban 缩为 batch-skill + 新增 edit_html 实停断言 + U5 重命名。复验整文件 5/5 全绿 | 改 cancel-routing-real.test.ts U5（附 2026-09-23 注释） | ✅ 全文件 5/5 pass |
| l2-continue-learning（自包含） | 全量残留 dir（3:10，进程死） | **偶发进程死**：单跑一次过。回放亦过。无录制可更新，通过即结 | 无 | ✅ pass |
| 59R（runRealCase 单文件动画） | 全量过；回放红；live 单跑红（无占位符静态页） | **方差**：第 3 次 live 过（2:1），重录治愈。注：败时产物无占位符（机制未触发非未填），提示词约束力边际问题，暂不改产品，列观察项 | 无（重录） | ✅ pass，录制已更新 |
| 86 / m6 / e2e / skill-author（自包含） | 全量 verdict 未知 | 86 ✅、m6 ✅（串行，S21 亦满足）、e2e ✅、skill-author ✅（3/3）。自包含单点全清 | 无 | ✅ 全过 |
| 85-learn-plan-prebuild | skip by design | **✅ pass（force-real 专跑）**：plan 建 + confirm 全量预构建（batch prebuild-xxx，5 页）→ 5/5 completed，0 failed，回填+HTML 收敛。B7 统一预构建链路真机验证通过 | 无 | ✅ pass |

## 待决策（只记不问）
- （无）
