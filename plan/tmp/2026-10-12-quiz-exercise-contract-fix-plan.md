# 修复方案：题页（page:quiz / page:exercise）与框架持久化契约脱钩

- 日期：2026-10-12
- 状态：方案待评审，**未动代码**
- 线上事故：`math-decimal-special-fraction-exercise`（练习页）填答案后刷新丢失；同会话的 `math-decimal-special-fraction-quiz`（考试页）正常

## 1. 根因（一句话，创建流程层面）

两个页面走同一个写入函数（`create_node` → `buildHtmlDocument` 无条件注入持久化头），
但开进来的两条 Skill 链路能看到的规范不同：

- 练习页是 **html-authoring 执行轮在 09:26 顺手建的**（日志 15 calls 中第 13 个 `create_node`，
  `node_type: page:exercise`）。该轮 prompt 里**没有题页规范**（`QUIZ_CONTENT_SPEC`），
  模型用讲解页笔法写了自创格式 `<div class="q" data-a>` + `<input class="ans">` + 体底自定义 `checkAnswers`。
- 考试页是 **quiz 执行轮在 09:47 建的**（5 calls 中第 2/3 个 `create_node`），prompt 含完整题页规范，
  直接以 `<div class="question" data-q-id="Q1" …>` 起手。

三层防线全部缺席，错配静默落盘：

| 防线 | 现状（已核实代码） |
|---|---|
| 建页入口校验 | 无。`create_node`（`tools/map-tools.ts:224-229`）、`update_node`（同文件 `:707-778`）对任何 `html` 直接包裹，**不检查题页正文是否含 `data-q-id`**。page-gen 自有 `create_node` wrapper 只纠正 `node_type`（有金标测试），同样不检查正文（其测试用 `html: "<p>题面</p>"` 照样通过） |
| quiz-guard | 只防"body script 覆盖核心函数"，且**只在子 agent 的 `edit_html`**（`sub-agent/edit-html-tool.ts:64-86`）和 review 路径生效；**主链路 `edit_html`**（`tools/html-tools.ts，经 grep 确认零引用）完全没有守卫；且 guard 从不检查"零 `data-q-id`" |
| review | 方法学里（`skills/review/` 经 grep 确认）**零处提到 `data-q-id` / exercise**，视觉 review 对结构问题是盲的（练习页 09:28 跑过 review 照样放行） |

连带伤害（同一根因）：练习页的"评估并录入错题本"按钮调的是框架 `getAnswers()`（只查 `[data-q-id]`），
实际提交的是空答案 `{}`——看着能判分（走的是体底自带函数），评估通道是断的。

## 2. 修复目标与范围

- P0（本次必做）：**写入入口强制题页结构契约**——`node_type ∈ {page:quiz, page:exercise}` 且传入 `html` 时，
  正文必须含 ≥1 个 `data-q-id` 元素，且 body script 不得覆盖框架核心函数；否则拒绝并给出可执行指引。
  一处校验同时堵住"讲解轮顺手建练习页"和"任何未来新链路"（fail-loud，错误信息教模型自救）。
- P1（本次做）：主链路 `edit_html` 补 parity（与子 agent 版同规则），防止合规页被一次编辑改坏、或把坏页改得更坏。
- P2（明确本次不做，记 follow-up）：review checklist 加"题页零 `data-q-id` 打回"；
  html-authoring 条件注入题页规范（入口拒绝+指引已够，模型会自救，不值得再维护第二份注入逻辑）。
- 不做：存量脏数据自动迁移（线上已存在的坏练习页不受入口校验追溯，见 §7 处置）；
  不收紧"开放题可无 `data-answer`"（那是合法设计，校验只认 `data-q-id` 存在性）。

## 3. TDD 用例设计（先红后绿）

### 3.1 复现 fixture（稳定复现的核心）

从线上练习页正文提炼最小复现体（存测试文件内常量，勿整页复制）：

```html
<h1>特殊小数与分数互化·练习</h1>
<div id="quiz">
  <div class="q" data-a="0.125"><p>1. 1/8 化成小数是 ______。</p><input type="text" class="ans"></div>
  <div class="q" data-a="B"><p>2. 哪个能化成有限小数？</p><input type="text" class="ans"></div>
</div>
<button class="submit-btn" onclick="checkAnswers()">提交答案</button>
<script>
function checkAnswers(){ /* 自实现：查 #quiz .q，与框架函数同名 */
  var qs = document.querySelectorAll('#quiz .q');
}
</script>
```

它同时命中两个病灶：**零 `data-q-id`** ＋ **body 覆盖 `checkAnswers`**，与线上完全同构。

### 3.2 BUG 测试清单（实现前必须全红：当前行为是 `success: true` 照单落盘）

新文件 `packages/backend/src/agents/tools/map-tools-quiz-contract.test.ts`（harness 照 `tools.test.ts:55`：
`createAgentTools("user1", TEST_DIR)`＋`initUser`，`data-test-*` 测试目录隔离，`beforeEach/afterEach` 清理）：

1. `BUG: create_node 建 page:exercise 但正文零 data-q-id → 必须拒绝且不落盘`
   执行 `create_node({ node_id, node_label, parent_id: "math", node_type: "page:exercise", html: EXERCISE_BAD_BODY })`，
   红灯断言：`result.success === true`（bug：照单全收）；
   绿灯断言：`success === false`、`display` 含 `data-q-id` 与恢复指引（"按题页规范重出；若需出题先 activate_skill(quiz)"）、
   `node.json` 未落盘（`fse.pathExists(...) === false`）。
2. `BUG: update_node 给已存在的 page:exercise 写入零 data-q-id 正文 → 必须拒绝且原文件不变`
   先建合规题页（`data-q-id` 版），再 `update_node({ node_id, html: EXERCISE_BAD_BODY })`；
   绿灯：拒绝＋磁盘文件与更新前字节一致。另测 `node_type` 变更场景：
   `update_node({ node_id: <intro页>, node_type: "page:exercise", html: EXERCISE_BAD_BODY })` 同样拒绝
  （effective type 取 `args.node_type ?? 现存 node_type`）。
3. `BUG: 主链路 edit_html 在 page:quiz 节点覆盖 checkAnswers → 必须拒绝`
   对照子 agent 已有测试（`edit-html-tool.test.ts:73` 同名用例绿着，主链路同场景现在是红的），
   这就是 parity 缺口的最简复现。
4. `BUG: page-gen wrapper 建 page:exercise 用无 data-q-id 正文 → 必须拒绝`
   harness 照 `page-gen-node-type.test.ts:49-52`（`pageGenSpec.buildTools(input)` 取 `create_node`），
   inputs 含 `constraints: { node_type: "page:exercise" }`。

纯函数单测（放 `sub-agent/quiz-guard.test.ts` 同文件追加，零 IO，最先写）：

5. `countQuizQuestions` 对复现 fixture 返回 `0`；对合规题页返回正确个数；
   **关键陷阱用例**：对 `buildHtmlDocument` 包裹后的完整文档计数仍返回正文数——
   head 模板 JS 里有 9 处 `'[data-q-id]'` 字符串字面量，naive grep 会误报 9，计数器必须只扫正文元素
   （实现约束：校验跑在 `args.html` body fragment 上，永远不在包裹后文档上跑）。
6. `validateQuizBodyHtml` 返回 `{ ok: false, questionCount: 0, overridden: ["checkAnswers"] }`（override 检测复用现有函数）。

`BUG:` 前缀按项目 TDD routine 在修复后去掉，断言改为期望行为方向。

### 3.3 正向对照（防误杀，修复后必须全绿）

7. 合规题页（含 `data-q-id`，开放题无 `data-answer`，如线上 Q11/Q19/Q20 形态）`create_node` 成功。
8. `page:intro` / `knowledge` 传任意 html（含 `<div class="q">` 这种巧合）不受影响。
9. 无 `html` 参数的纯元数据 `create_node`/`update_node` 不受影响。
10. 主链路 `edit_html` 在题页改 CSS（不碰题目）成功；在非题页覆盖 `checkAnswers` 成功（守卫不激活）。

### 3.4 回归面

`npm test`（backend mock 全量）必须全绿，重点盯：
`tools.test.ts`（~2000 行，大量 `create_node.execute!` 现有行为）、`page-gen-*.test.ts`、
`quiz-guard.test.ts`、`html-*.test.ts`、`skill-assembly-write-guard.test.ts`。
Nd：现有测试里若有用零 `data-q-id` 正文建 exercise/quiz 页的（如 `page-gen-node-type.test.ts` 的 `"<p>题面</p>"`），
实施时会红——这是预期内的契约收紧，把这些 fixture 改成合规最小题页（1 题即可），不改断言意图。

## 4. 实现步骤（文件级，顺序即依赖序）

1. **`sub-agent/quiz-guard.ts`（纯函数，无新依赖，防循环 import）**：
   新增 `countQuizQuestions(bodyHtml: string): number`（元素级正则，只认标签内的 `data-q-id="Qn"` 属性），
   新增 `validateQuizBodyHtml(bodyHtml)` → `{ ok, questionCount, overridden }`（override 复用 `detectProtectedFunctionOverrides`）。
   先写 §3.2-5/6 单测（红），再实现（绿）。
2. **`tools/map-tools.ts`**：`create_node`（包裹点 `:226` 前）以 `effectiveNodeType = args.node_type ?? "knowledge"` 判定；
   `update_node`（包裹点 `:739/748/764` 前，以 `args.node_type ?? 现存 node.node_type` 判定）；
   命中题页类型则调 `validateQuizBodyHtml(args.html)`，不过则返回
   `{ success: false, result: "error", display: "题页正文缺少 data-q-id（0 题）…按「考试/练习页面内容规范」重出；若本轮无出题规范，先 activate_skill(quiz) 再建页" }`
   ＋覆盖函数时的对应文案。注意 node_type 校验必须在"写盘前"，且拒绝时不得已建 node（create_node 注意先校验后 `addNode`）。
3. **page-gen wrapper**：同规则接入其 `create_node`（位置实施时在 `page-gen-spec.ts buildTools` 内定位，
   与既有 node_type 纠正逻辑放一处）。
4. **`tools/html-tools.ts` 主链路 `edit_html`**：对 quiz/exercise 节点（node.json 的 node_type）在落盘前做同样两项检查；
   node.json 读失败沿用 fail-open（与子 agent 版一致）。
5. 跑 §3 全部测试转绿 → `npm test` 全绿 → 按提交前规则走（与本次方案无关，实施时再执行）。

## 5. 端到端验收（DEV 手工，诚实边界）

| # | 步骤 | 预期 |
|---|---|---|
| 1 | 用"讲一下 XX 进阶"话术让模型在讲解轮顺手建练习页 | `create_node` 被拒绝，模型按指引自救（重出合规页或转 quiz 链），最终落盘页含 `data-q-id` |
| 2 | 正常走 quiz 链建考试页，填空→刷新/重启→重开 | 答案保持（localStorage 回读），与线上 quiz 页行为一致 |
| 3 | 点"评估并录入错题本" | 后端收到非空 `answers`（抽查 `llm-raw-logs` / evaluate 入参），错题本正常写入 |
| 4 | 回归：建 intro 页、改样式文字、批量建页 | 行为不变，无新拒绝 |

验到：建→拒绝→自救→落盘合规→刷新保持→评估链通（含 4 的回归）。
不验：真实 LLM 长程批量、存量页自动修复（见 §7）、视觉 review（本次未改）。

## 6. 风险与边界决策

- 阈值取"≥1 个 `data-q-id`"而非"题量≥N"：P0 只锁**结构契约**（框架能收集/能持久化），题量/题型配比是内容质量问题，
  交给 quiz 规范 prompt 与 review，不进硬校验，避免误杀单题快测等合法形态。
- 只认元素属性、不认文本：正文提到"data-q-id"三个字不算数；计数跑在 `args.html` 上，禁止跑包裹后文档（head 有 9 处字面量误报）。
- `update_node` 只改元数据（无 html）永不触发；`edit_html` 每次是全量 body 原子替换，计数语义成立。
- 性能：两次小正则，常数开销，可忽略。

## 7. 存量处置（本次不修代码，列清单）

入口校验只防新增。线上已存在的坏页（至少 `math-decimal-special-fraction-exercise`）仍需手工重出：
用 quiz 链按原 10 题重建 `page:exercise`（题干/答案以原页为准，顺手补 `data-concepts`/`data-explanation`），
确认新页刷新保持后归档旧文件。实施前先扫全库：`grep -L 'data-q-id'` 过所有 `page:quiz`/`page:exercise` 的 html，
输出存量坏页清单（预计不止这一页——凡经非 quiz 链建的题页都可疑）。

## 8. 实施偏离记录（2026-10-12 dev-with-tdd-review 实施后补）

- S1（Step5 子代理发现，真 bug）：`update_node` 纯改体裁（intro→exercise，不带 html）零校验。
  已修：读盘上主页面正文校验，拒绝则体裁一起回滚；无页面/读失败 fail-open＋logWarn。
- S2（Step5 子代理发现，真 bug）：page-gen `edit_html` 零守卫，create 合规后删光 `data-q-id` 可绕过。
  已修：本页体裁 quiz/exercise 时对新正文同样 validate，拒绝不写盘。
- B1–B6（Step5 子代理发现，真 bug）：计数正则硬化——body 作用域统一（override 检测同样只看 body，
  防 head 真定义误判）、大小写不敏感、无引号值、空值不算题、剔除注释/script 块、防 `my-data-q-id` 与 `>` 截断。
- T3：矛盾输入文案兜底；T1：腐坏 node_type fail-closed 锁定为回归用例。
- 连带：4 处旧 fixture 恰是事故形状（零题 exercise 正文），已最小化补成合规单题（意图不变）：
  `page-gen-node-type.test.ts`、`page-gen-agent-constraints.test.ts`、`dispatch-child-e2e.test.ts`、
  `test-cases/35-node-type-page/case.json`、`test-cases/39-quadratic-equation-multi-page/case.json`。
- 残留 R1（defer，同 P2）：`sub-agent/edit-html-tool.ts`（review/generic 共用）仍无零题检查。
- 验证：smoke 基线 215.6s PASS → 实施后 218.5s PASS（`plan/tmp/milestone-smoke-quiz-contract.log`），
  pre-commit 全量 1223.4s PASS（pass 4877/fail 0，`plan/tmp/precommit-quiz-contract.log`；
  首轮曾见 1 例 Windows 文件锁 flake，隔离重跑 54/54、全量重跑 0 fail），
  新测试 21＋18 全绿，`tsc --noEmit` 干净。未 commit。
