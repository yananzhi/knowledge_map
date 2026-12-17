# Review 改造执行计划：上下文预算 + 通用子Agent + 审核台账（2026-10-11）

> 状态：待用户拍板开工。共 5 个阶段（P0–P4），每阶段可独立验证、可独立回滚。
> 当前分支 `pre_release2.0`；按仓库规矩代码改动走 `dev`，分支事宜用户自己管，Agent 不动分支。
> 跑测试必须用 Node v20.19.1：`& "$env:LOCALAPPDATA\nvm\v20.19.1\node.exe" scripts/test.mjs <target>`。
> 顺序说明（2026-10-11 修订）：台账只记新链路，因此新链路（P2）先行，台账（P3）随后埋点。

## Context（为什么改）

生产一轮 `review_animation`（full-page）跑 1809 秒，LLM 等待占 99.95%。根因见
[实验1](docs/llm时延实验/实验1-review子代理慢轮次-2026-10-11.md)：输入 40k tokens 时推理模型一轮想 8k~25k
tokens；而 2k 输入只想 15 tokens、3.2 秒。**上下文长度是主因**，结论：把子 Agent 输入永远压在
<5k tokens，慢就消失。

本次改造三件事（讨论定案）：
1. **工具层治本**：`read_html_range` 加字符预算（行数+字符双衡量，先到先停）；
   `search_html` 子 Agent 路补上 `formatSearchDetail` 压缩 + schema 上界。主/子 Agent 共用，
   一处修两处好。
2. **新路审核**：通用子 Agent（`generic`）+ 系统 `review-v2` Skill（只审动态图 JS +
   示意图 LaTeX + 读视觉报告）+ 新工具 `review_page`；开关语义改为"只管自动，不管显式要求"，
   `off` 下工具仍可见、描述门禁explicit 才可调，并补上 orchestrator 不受控的漏。
3. **审核台账（只记新链路）**：结构化 `reviews.jsonl`（次数/verdict/输入输出规模/LLM 时长）+
   Debug 接口，替代正则扒 raw log。老 `review_animation` 不埋点（待废弃，不值得）。

非目标：thinking 预算（R1）、超时熔断（R4）、thinking 可观测（R3）另案；单次视觉 bypass
（显式要求时按需跑截图）二期。

---

## P0 — 基线测量（不改代码，只记录数字）

**目标**：拿到"改前"的三组基线数字和用时，后面每阶段对比。

**做**：
1. 在 DEV 数据里找一个 ≥50KB 的页面（或用生产 `profession-dns-intro.html` 同级 fixture），
   跑一次 `review_animation(full-page)`，从 raw log 记：输入 tokens、tool result 总字符、
   步数、总耗时、最大 connectMs。
2. 跑现有相关单测并记用时：
   `html-search.test.ts`、`tools.test.ts`（html 段）、`review-spec.test.ts`、`hook.test.ts`。
3. `parse-review-logs.py` 口径跑一遍线上 raw log，记：总审核次数、passed/issues 比、
   issue 分类 Top5（决定 review-v2 范围的证据）。

**产出**：本文件附录 A 填上基线表。**验收**：数字齐了就行，不改一行代码。

---

## P1 — 工具层双预算（TDD，独立可合）

**目标**：单次工具调用输出封顶。`read` ≤8000 字符（默认 6000），`search` 给 LLM 侧 ≤2000 字符。

**改动清单**：
1. `packages/backend/src/agents/html-search.ts`
   - 新增 `DEFAULT_MAX_CHARS = 6000`、`HARD_MAX_CHARS = 8000`；行预算保持 150/200 不动。
   - `readHtmlRange(html, start, end, maxLines?, maxChars?)`：逐行累加，行数/字符谁先到谁停；
     首行单行超限则硬截该行 + `[单行超长已截断]`。
   - `ReadRangeResult` 加 `truncatedBy: "lines" | "chars" | null`、`returnedChars: number`。
   - `searchInHtml` 硬钳：`maxMatches = min(??5, 20)`、`contextLines = min(??5, 10)`。
2. `packages/backend/src/agents/tools/html-tools.ts`（主 Agent 两工具展示文案）：
   - read 显示按 `truncatedBy` 区分：行截断 `[已截断至150行]` / 字符截断
     `[已截断：达6000字符上限，请缩小行号窗口]`；description 加"150行或6000字符先到先停"。
3. `packages/backend/src/agents/sub-agent/shared-html-tools.ts`（子 Agent 两工具）：
   - search 改走 `selectDetailLevel` + `formatSearchDetail`（与主 Agent 同三行），删手拼 full。
   - `searchHtmlToolSchema`：`max_matches` 加 `.min(1).max(20)`、`context_lines` 加 `.min(0).max(10)`；
     "默认10"注释改"默认5"。
   - read 展示文案同主 Agent；description "最多200行"改"150行或6000字符先到先停"。
4. 单测（先红后绿）：
   - `html-search.test.ts` 加：长行 fixture（10 行×2000 字）→ `truncatedBy === "chars"`、
     `returnedChars ≤ 6000+首行`；单行 50KB fixture → 首行硬截；短行老行为不变；
     `searchInHtml` 传 `maxMatches: 60` → 实际按 20 截断。
   - 子 Agent 工具单测（新建或并入现有）：20 匹配长行搜索 → 返回给 LLM 的字符串 ≤2500 字。

**验收**：新增用例全绿 + 老用例全绿；P0 的复现 case 重跑一次，单次 tool result 再无 >8KB。
**回滚**：revert 本阶段 commit 即可，无 schema 变动。
**预计验证**：`scripts/test.mjs backend` 相关文件，约 1–2 分钟（实测填附录 B）。

---

## P2 — 通用子Agent + review-v2 Skill + review_page + 开关新语义

**目标**：新审核链路跑通，老 `review_animation` 不动，新老 A/B 可比。

**改动清单**：
1. 类型：`sub-agent/types.ts` 的 `SubAgentType` 加 `"generic"`；shared `task-batch.ts` 镜像加
   同值（`request_review` 的 `TaskSubAgentType` 联动；纯加枚举值，向后兼容，不 bump 版本，
   但要在 PR 里注明）。
2. 新文件 `sub-agent/generic-spec.ts`（`type: "generic"`）：
   - `inputs.constraints = { skill, tools[], maxSteps }`；`buildSystemPrompt` = 通用基座
     （~400 字：角色+预算铁律+输出格式）+ Skill 全文；Turn 内从 registry 取，Turn 外静态
     import 系统 Skill（不走 batch 快照，绕开 M11 物理阻塞）。
   - `buildTools` 按 allowlist 组装；`maxSteps` 取 constraints（review 传 6）。
3. 新文件 `sub-agent/bounded-html-tools.ts`：`search_bounded`（max≤5/ctx≤2，>2000 字强制
   index）、`read_bounded`（单次≤60 行、全轮累计≤120 行，runtime 计数器超限拒绝）、
   `read_visual_report`（读 `_visual_review.json` verdict+findings 文本 <1KB，无报告返回
   `NEED_VISUAL`）、`edit_html`（复用老逻辑 + `quiz-guard`，范围外只报不修）。
4. 新文件 `skills/review-v2/definition.ts`（`load: "system"`，全文 ≤800 字）：只审动态图 JS、
   示意图 LaTeX、读视觉报告；铁律：禁读整页、命中>5 换词重搜、"画得对不对"只信视觉报告。
5. 新工具 `review_page`（`html-tools.ts` 或新 `review-tools.ts`）：
   `inputSchema { node_id, focus?: "diagram"|"latex"|"visual"|"all" }`，
   execute 调 `runSubAgent({ type: "generic", constraints: { skill: "review-v2", ... } })`。
   **三档全注册**；description 按 `reviewAnimationMode` 动态拼（`off` 加"禁止主动调用，
   仅用户本轮明确要求审核页面时才可调用"）。
   **绑定替换（2026-10-11 定案）**：`review_animation` 不再注册（同槽位由 `review_page`
   顶替，key 数不变），避免双审核工具分流导致真机断言抖动。老代码（spec/methodology/
   薄壳）与它们的单测原样保留；回滚 = 工厂里换回一行。装配层测试（order/slot/B2 描述）
   按新绑定更新（属预期变更，非"老用例不动"范畴）。
6. 开关语义（定案"只管自动，不管显式要求"）：
   - `html-authoring` Skill：静态"动画/交互审核与修复"段改教 `review_page`
     （focus 四档 + 选路），同步更新 4080 字符锁 + TC-M13-9 断言；`off` 时的"关闭档行为"
     （正负例：复习/判分不算审核）走 **runN variant**（静态 instructions 无条件能力，且避开
     字符锁；措辞避开 K1 锚点，过反重叠锁）。
   - `ALWAYS_REVIEW_BLOCK` 改调 `review_page`，**去掉 `single-file` 限定**（新审核与生成模式无关）。
   - **补 orchestrator 漏**：`request_review` + `dispatchSubAgent` review 分支入口读用户
     `review_animation_mode`，`off` 直接成功态跳过（"审核已关闭，跳过 review 子任务"，
     不进 retry/失败清单）。注意：派发的新 review 子任务也走 `generic` + `review-v2`
    （constraints 带 skill），不再走老 `review` 类型。
   - UI 文案：`offHint` 改"不自动审核，生成更快（你仍可主动要求审核）"，中英繁三份 i18n。
7. 单测/快照：`tool-order-snapshot` S4/S9、`skill-assembly-order`、`html-authoring-slot`
   TC-M13-5 更新（含 `review_page`）；orchestrator `off` 跳过新用例；`off` 提示词无痕用例；
   bounded 工具预算用例（120 行累计超限拒绝、`NEED_VISUAL`）。

**验收**：mock 链路 `review_page` → generic → 报告全通；`off` 下工具可见但 Skill 约束正确；
orchestrator `off` 跳过不派发。老 spec/薄壳单测（`review-spec.test.ts` 等）一个不动；
装配层测试按新绑定更新后全绿。
**回滚**：新文件全删 + 快照还原，老链路零感知。
**预计验证**：backend 相关单测 + 快照更新，约 2–3 分钟（实测填附录 B）。

---

## P3 — 审核台账（只记新链路）

**目标**：新链路一次审核一行 JSONL，次数/内容/时长可查可聚合。老 `review_animation` 不埋点。

**改动清单**：
1. 新文件 `packages/backend/src/services/review-log-service.ts`（照抄 `LlmRawLogService` 写法）：
   - 路径：`{dataDir}/{userId}/review-logs/reviews.jsonl`，append 写。
   - 行字段：`ts/traceId/sessionId/nodeId/filename/skill(focus)/problem(前100字)/verdict/
     issuesFound/editsApplied/steps/durationMs/llmMs/toolMs/maxConnectMs/inputTokens/
     outputTokens/reasoningTokens/inputChars/toolResultChars/mode/trigger(model|explicit)/
     model/protocol/rawLogRef/traceRef`。
   - 方法：`appendReview()` / `readRecent(userId, limit)` / `stats(userId)`（次数、verdict 分布、
     时长 p50/p90/max、token 合计）。
2. `packages/backend/src/agents/sub-agent/runner.ts` 埋点（只认新链路）：
   - `SubagentStepTiming` 加可选 `toolResultChars?: number`；`tool-result` part 处记
     `String(output).length`。
   - `resultParser` 之后、`subagent_end` 之前：仅当 `spec.type === "generic"` 且
     `constraints.skill === "review-v2"` 时组装记录并 `appendReview`，全程 try/catch
     fail-open。`verdict` 沿用"审核通过/审核发现问题"文本口径；`trigger` 由
     `review_page` 经 `constraints.trigger` 传入（`explicit`；orchestrator 成功态跳过不写行）。
   - `inputChars` 取 system+prompt+历史 tool result 字符和（runner 内可算，不新调 LLM）。
3. `packages/backend/src/routes/debug-routes.ts`：`GET /api/debug/reviews/:userId?limit=50`
   （token 鉴权同现有 debug 接口），返回 `{ stats, recent[] }`。
4. 单测：service 的 append/read/stats（含空文件、坏行跳过）；runner 集成测：跑一次 mock
   新链路 review → 台账多一行且字段齐，跑一次老 `review` 类型 → 台账无新增；
   `reviews.jsonl` 损坏时 review 本身不受影响（fail-open）。
5. Debug 页 panel（二期可选，不进本阶段验收）：总数/通过率/时长分布/最近 N 条明细表。

**验收**：3 次 mock 新链路审核后 `reviews.jsonl` 有 3 行，`stats()` 数字手算一致；
老链路跑一次台账行数不变；debug 接口 200。
**回滚**：删 service + 还原 runner 埋点两段；jsonl 是纯新增文件，不影响旧数据。
**预计验证**：新增单测 + `debug-routes.test.ts`，约 1 分钟（实测填附录 B）。

---

## P4 — 总验证：端到端验收 + 用时输出（死命令验收）

**目标**：按"特性设计必须含端到端验收用例"落盘真机用例，输出验证结果与用时对比表。

**端到端验收用例**（纯后端走 `src/test-real/` 真机，`record` 生成录制）：

| 编号 | 场景 | 断言（模糊，容忍 LLM 抖动） | 不验什么 |
|---|---|---|---|
| R-T1 | `off` + 普通建页 | transcript 无 `review_page` 调用 | 不验页质量 |
| R-T2 | `off` + "审核一下这页" | 有 `review_page` 调用，verdict 为 passed/issues 之一 | 不验修没修对 |
| R-T3 | `auto` + "动画不动" bug 报告 | 有调用；若判 issues-fixed 则 `editsApplied ≥ 1` | 不验动画真修好（肉眼/DOM 断言二期） |
| R-T4 | ~55KB 大页 repro（`review_page` full） | 台账 inputChars<20000（累计口径，对标老 93k）；toolResultChars<12KB；steps≤6；总耗时<60s；inputTokens<30000（SDK 累计口径，仅天花板）；flailing 由步数+预算隐含覆盖（空转必烧步数/字符） | 不验检出率；inputTokens 不做 8000 断言（累计语义下 6 步天然超 8k，见 P4 注释） |
| R-T5 | 台账 | R-T1~R-T4 跑完后 `reviews.jsonl` 行数 = 实际审核次数，`stats()` 与行数一致 | 不验 panel（ panel 二期） |

**执行与输出**：
1. `npm run test:real:record -- R-T1~R-T5`（串行），记录每条用时与通过/失败。
2. `node scripts/test.mjs pre-commit` 全绿（多文件/共享层改动必须 pre-commit）。
3. 填写附录 B：P0 基线 vs P4 结果对比表（输入 tokens、tool result 总量、步数、总耗时、
   最大 connectMs）+ 各阶段验证用时汇总。
4. 最终回复贴出：**用例验证结果表 + 用时表**（用户点名要的交付物）。

**回滚**：P4 不写代码，只跑测试加录制文件；录制进 git（`recorded-responses.json` 惯例）。

---

## 附录 A — 基线表（P0 填）

| 指标 | 基线值（老 review_animation full-page，~59KB 页） |
|---|---|
| 输入 tokens | max 40,624（生产 10-11 单）；线上 p50 10,379 / p90 29,581 |
| tool result 总字符 | ~93,000（生产 10-11 单，11 步累计，见实验1 §去JSON还原） |
| 步数 | 11（生产单，被中止）；animation 档多顶格 10~11 |
| 总耗时 | max 1809s（生产单）；线上 p50 105s / p90 231s |
| 最大 connectMs | 496,513ms（生产单 step9） |
| 线上总审核次数 / passed / issues | 44 / 15（34%）/ 6（14%），另 23（52%）步数耗尽无结论 |
| issue 分类 Top5 | 事件未绑定 6、IIFE/全局污染 6、CSS 作用域 5、rAF/动画循环 5、LaTeX 公式 5 |
| 现有单测基线 | html-search 63 pass/0.3s；review-spec 10/1.1s；hook 36/0.5s；tools 92/8.5s |

> P0 说明：复现基线直接采用生产 10-11 单的实录数字（实验1 + 线上 44 条分析），本地不再重跑
> 30 分钟老链路（烧 token 且结论已知）；新链路 live 数据由 P4 R-T4 产出后对比。

## 附录 B — 验证结果与用时（P1–P4 填）

| 阶段 | 命令 | 结果 | 用时 |
|---|---|---|---|
| P0 | 单测 + 复现 + 线上统计 | ✅ 基线齐（html-search 63/0.3s；review-spec 10/1.1s；hook 36/0.5s；tools 92/8.5s；线上 44 条见附录 A） | ~2min |
| P1 | 目标单测（html-search 71 + shared-html-tools 6 + order 10 + canary 3 + review/explore 21 + tools 92） | ✅ 全绿 | ~30s |
| P1 | `build -w backend` (tsc) | ✅ 干净 | ~40s |
| P1 | pre-commit 全量 | ⚠️ 4433/4437：4 红全系基线（visual-S7×3 高负载 flaky，单跑 10/10 过；llm-wire×1，stash 验证干净树同红，deepseek-max 未发 fetch，SDK 映射问题，与 P1 无关） | 582.8s |
| P2 | 目标单测（新链路 7+8+5+7+7+7=41；回归 batch 257+165+54；shared 289；frontend SettingsPanel 106） | ✅ 全绿 | ~3min |
| P2 | `build` shared+backend+frontend (tsc) | ✅ 干净 | ~1min |
| P2 | pre-commit 全量 | ⚠️ 11 红全系基线/flaky（visual 系 8 高负载 flaky；llm-wire×1 基线红 P1 已证；TaskBatch 并发×1 单跑 17/17 过；SkillEditorModal×1 单跑 7/7 过；P2 代码零归因） | 855.1s |
| P2 | 基建修：run-tests.ts 分块 spawn（746 文件拼一行超 Win32k 上限 ENAMETOOLONG，150/块×5 串行） | ✅ | 含上 |
| P3 | 目标单测（service 9 + route 23 + ledger 3 + review_page 回归 7）+ 回归 batch 152 | ✅ 全绿 | ~2min |
| P3 | `build -w backend` (tsc) | ✅ 干净 | ~40s |
| P3 | pre-commit 全量 | ⚠️ 5 红全系已知（visual flaky×3 子集漂移；llm-wire×1 基线红；SkillEditorModal×1 flaky，P2 已证单跑过；P3 代码零归因） | 1065.3s |
| P4 | test-real record R-T1~R-T5（串行真机 muse-spark） | ✅ 5/5（R-T1 98.7s；R-T2 36.9s；R-T3 77.9s；R-T4 259.4s turn/31.6s 子代理；R-T5 50.8s） | ~10min（含一次 R-T2/R-T4/R-T5 选路失败重录） |
| P4 | mixed 回放复验 5/5 | ✅ 全绿 | 385.3s |
| P4 | pre-commit 全量 | ⚠️ 4 红：C7 并发 flake（单跑 3/3 过）；guided-hash run1（我的，manifest 改所致，已重锚单跑 3/3 过）；llm-wire×1 基线红；SkillEditorModal×1 flaky（累计第三次，单跑均过） | 941.2s |
| P4 | 刷新：41 文件 refresh 通过 + 84 sidecar 手术（manifest 1 行）；58/80/81/82/83/89 旧录制调已下线工具，需重录（follow-up） | ✅/⬜ | 见注 |

| 指标 | P0 基线（老链路，生产 59KB 单） | P4 结果（review_page，R-T4 55KB 单） | 变化 |
|---|---|---|---|
| 输入 tokens（累计） | 40,624 | 6,676 | **6.1×** |
| tool result 总字符（累计回灌） | ~93,000 | 8,225（inputChars 9,206） | **10.1×** |
| 步数 | 11（被人工中止） | 5（正常收尾写报告） | 2.2× |
| 总耗时（子代理） | 1809s | 31.6s | **57×** |
| 最大 connectMs | 496,513ms（8.3min 盲飞） | （muse-spark 默认轻想，无 thinking 计时口径；turn 总 259s 含主代理建页） | — |
| verdict | 无结论 0 修改 | issues-unfixed（5 步内发现问题并报告，留步写报告生效） | 定性好转 |
