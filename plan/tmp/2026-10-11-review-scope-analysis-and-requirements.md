# review_animation 耗时与价值分析 + 收窄需求

> 状态：实验完成，待评审 → 评审通过后进入实现。
> 阅读提示：本文先用具体例子讲清楚基本概念，再摆线上 44 条真实审核的实验数据，最后给出需求。每个结论都配有具体场景。
> 日期：2026-10-11；数据来源：线上 `180.76.60.240` `/root/project/knowledge_map/data/default/llm-raw-logs/`（197 个会话日志，44 条 `SUBAGENT_REVIEW` 记录，时间跨度 2026-07-26 ~ 2026-10-11）。

## 0. 基本概念定义（先把这些对应清楚）

### 0.1 一次审核 = 工具外壳 + 子代理循环

**一次审核 = 父 Agent 调 1 次 `review_animation` 工具，工具内部同步跑完一个隔离的子 Agent 循环。**

具体场景（10-11 凌晨真实发生）：父 Agent 在 `profession-dns-intro` 节点调了：

```json
{ "tool": "review_animation", "input": {
  "node_id": "profession-dns-intro",
  "problem": "检查第三张图（第三节里的 SVG 网络拓扑图）……",
  "review_type": "full-page"
}}
```

父 Agent 的这 1 个 tool call 阻塞了 **1809 秒（30 分钟）**，内部子代理跑了 11 步、调了 33 次工具，最后无结论、0 修改。父 Agent 时间线里看到的就是“一个工具 hang 住 30 分钟”。

代码位置：工具外壳 `packages/backend/src/agents/tools/html-tools.ts:632-741`（`execute` 内 `await runReviewAnimationAgent`，`:668`）；薄壳 `packages/backend/src/agents/review-animation-agent.ts:89-168`；循环 `packages/backend/src/agents/sub-agent/runner.ts:211-280`。

### 0.2 一步 = 1 次 LLM 推理 + 本轮工具执行

**一步 = 子代理内 1 次 `streamText` 推理轮次：LLM 看完全部历史 → 输出文本 + tool call → 工具执行 → 结果回灌。** `runner.ts:335-361` 每个 `finish-step` 计一步。

具体场景（同上 10-11 审核的 step 9）：LLM 输入 = system prompt（2610 字）+ user prompt + 前面 9 步累计的 30 次 `search_html` 返回（共 40,624 token），输出前光等首字节就花了 **495,875ms（8 分钟）**。这一步只干了一件事：搜 `class="dt-"`（`max_matches: 60`）。

### 0.3 易混关系：步数上限 ≠ 实际步数；终局有三种

`REVIEW_TYPE_MAX_STEPS = { animation: 10, quiz: 10, full-page: 18 }`（`skills/review/methodology.ts:16-20`）是**上限**，经 `stopWhen: stepCountIs(maxSteps)` 生效（`runner.ts:276`）。实际步数由 LLM 决定：哪轮只回文本不调工具，循环就结束。

终局三种（以线上 44 条的 `finish_reason` + 报告文本划分）：

```
一次审核 ──► 子代理循环 ──┬──► finish=stop + 报告含"审核通过"        → 通过（15/44）
                          ├──► finish=stop + 报告含"审核发现问题"      → 发现并修复（6/44）
                          └──► finish=tool-calls/other，报告是半截话/空 → 步数耗尽、无结论（23/44）
```

注意第三种是本次实验最大的意外：**超过一半的审核连报告都没写完**，其中 10 次修了东西但没报告（沉默修复），13 次 0 修改纯空转（见 §2.3）。

### 0.4 核心判据：什么算“审核有价值”

**有价值 = `editsApplied > 0`（真改了代码）或明确报告通过（省了人工检查心）。** 无价值 = 烧完步数 0 修改无结论。

具体场景：07-29 `math-pythagorean-sqrt` 的 `full-page` 审核发现第 223 行 `document.querySelector('#anim-perfect-sqrt #info-ps')` 拼写错误（容器 id 实际是 `anim-perfect-square`），`info` 为 null 会导致整个交互动画抛 TypeError 失效。修 1 行，动画起死回生——这就是有价值。反例见 §0.1：30 分钟 0 修改，就是无价值。

## 1. 实验结果：44 条审核的全景

### 1.1 总览表

| 指标 | 值 |
|---|---|
| 审核总数（`SUBAGENT_REVIEW` 条数） | 44 |
| 通过（`finish=stop` + “审核通过”） | 15（34%） |
| 发现并修复（`finish=stop` + “审核发现问题”） | 6（14%） |
| 步数耗尽无结论（`finish=tool-calls` 22 + `other` 1） | 23（52%） |
| 有实际修改（`edit_html` ≥ 1 次）的 | 16（36%），共 35 次 `edit_html` |
| 耗时 | p50 105s，p90 231s，max 1809s |
| 输入 token（单次审核累计最大值口径） | p50 10,379，p90 29,581，max 40,624 |
| 步数分布 | animation 多为 10~11（顶格），full-page 11~19（顶格 18+收尾步） |
| LLM vs 工具耗时比 | LLM 占 99%+（`tool_ms` 普遍几十毫秒） |

按类型：`animation` 28 次（9 通过 / 2 修复），`full-page` 10 次（2 通过 / 3 修复），`quiz` 6 次（4 通过 / 1 修复）。

按月：**7 月 31 次 → 8 月 12 次 → 9 月 0 次 → 10 月 1 次**。通过率 7 月 29% → 8 月 50%（分母小，仅供参考）。9 月的 16 个会话里明明有“鹈鹕骑自行车动画”“尺规作图动画”这种动画页，但抽查 9-24 会话的工具表：`html-authoring` 槽位已激活（有 `search_html/read_html_range/edit_html/explore_html`），**但没有 `review_animation`**——LLM 不是不想派，是看不见这个工具（疑似 M13 槽位装配期的版本/配置问题，见需求 N4）。

线上当前配置（`/root/project/knowledge_map/data/default/config.json`）：`review_animation_mode=always`，但 `intro_generation_mode=simple`——而 `always` 的强制审核块只在 `single-file` 下注入（`skills/html-authoring/variants.ts:204`），所以**生产实际走的是 LLM 自主派发**。

### 1.2 查出的问题：6 次明确修复，全是真 bug，全是一行级

| 时间 | 类型 | 查出的问题 | 修复 |
|---|---|---|---|
| 07-26 | full-page | `@keyframes starFall` 裸动画名，全局命名冲突 | 重命名加 `anim-cards-` 前缀 |
| 07-27 | animation | 条形图初始高度 80px vs JS 里 75px 不一致，加载时视觉跳动 | 改初始值为 75px |
| 07-28 | full-page | 坡度三角形底边 y 坐标公式错（`-b*S` 应为直线在 x=1 处实际值），三角形与直线脱节 | 改公式 |
| 07-28 | quiz | Q8 有两个正确答案（B 和 D 都在直线上），`data-answer` 只标了 B | 改选项 D 为 `(3,7)` |
| 07-29 | full-page | JS 选择器拼写错误 `#anim-perfect-sqrt`，`info` 为 null 致整个交互动画失效 | 改选择器 |
| 08-03 | animation | 按钮点击后没加 `active` 类，无高亮反馈 | 补一行 `classList.add` |

具体场景（07-28 quiz 那次最典型）：子代理用 `search_html("data-answer", max_matches=50)` 把 8 道题全捞出来，逐题验算，发现 Q8 的 D 选项 `(3,8)` 代入 `y=3x-1` 得 `8=8` 成立——出题 LLM 自己算错了，审核 LLM 用计算抓住了它。`edit_html` 改 1 行，`data-answer="B"` 恢复唯一正确。

归纳：查出的问题集中在四类——**事件绑定/交互反馈、CSS 作用域、JS 运行时错误（拼写/空引用）、LaTeX/KaTeX 渲染**。且**没有一次是“示意图”查出的问题**——所有产出都来自带 JS 交互的动画页和测验页。

### 1.3 沉默修复：10 次修了东西但没写报告

具体场景（07-26 `anim-tiles` 地砖拼图）：`animation` 档 10 步顶格，`edit_html` 6 次——把 square C 从 `<rect>` 改成 `<polygon>`（`points` 属性与 `x/y/width/height` 混用是错的）、修了 A/B 方块上误导标签（a=3 却显示 "a=9"）、重算了旋转后 viewBox。干的全是实活，但第 10 步结束时文本停在半句英文 "`Let me fix:`"，`finish=tool-calls`，父 Agent 拿到的 `report` 就是这半截话。

可见：**步数预算被“修”吃完了，没留一步写报告**。`passed` 判定（`review-animation-agent.ts:157`，报告含“审核通过”）对这种全是 false，`editsApplied` 虽正确但父 Agent 看到的转述是乱的。

### 1.4 纯空转：13 次 0 修改、无结论，平均烧 100 秒证明“没问题但我没说完”

具体场景（07-26 `anim-cards` 翻转卡片）：11 步，14 次 `search_html` + 3 次 `read_html_range`，搜 `goFullscreen`/`renderMath` 是否在文件内定义（实际是页面框架提供的全局函数，不在文件里）、`spawnStars` 闭包是否合法……步步都是“再确认一下”，最后停在“让我再检查一下星星动画的 CSS 和定位逻辑是否正确：”，`finish=tool-calls`，耗时 95 秒，输入 10,286 token，0 修改。

13 次里最贵的是 07-27 `math-pythagorean-trig-path` 的 `full-page`：19 步、28 个工具调用、28,807 token、77 秒，结尾是“`@keyframes pulse-glow` 是全局作用域……不过这只是理论上的问题，实际上因为——”（没写完）。**为一个自己都承认是理论问题的项烧了 19 步。**

### 1.5 输入为什么那么长：工具滥用 + 无降级阀 + 历史累积

44 次审核共 357 次 `search_html`、202 次 `read_html_range`。其中：

- `max_matches > 10` 的搜索 **52 次**（>20 的 9 次，`=50` 的 2 次，10-11 那单还有 `=60` 的 2 次）。schema 对 `max_matches/context_lines` 无上限（`sub-agent/shared-html-tools.ts:22-32`），LLM 敢填多大就返回多大。
- `read` 跨度 >100 行的 **82 次**，>150 行的 **42 次**（默认 150、硬上限 200，`html-search.ts:62-63`）。
- 子代理的 `search_html` 直接拼全量上下文返回（`shared-html-tools.ts:63-71`），**没有主 Agent 那套超 2000 字自动降级 full→compact→index 的阀**（`html-tools.ts:250-252`、`html-search.ts:70,592`）。主 Agent 早就修过的坑，子代理还在踩。

时间轴（10-11 示意图审核，`[PER-STEP TIMING]` 原样摘录，`connect_ms` = 首字节延迟）：

```
step   0 ──── 1 ──── 2 ──── 3 ──── 4 ────── 5 ────── 6 ────── 7 ────── 8 ──── 9 ──── 10 ──►
connect 3.3s   1.4s   36s    37s    138s     213s     111s     458s     84s    496s   190s
input   累积中… ────────────────────────────────────────────────────► 40,624 tok
```

可见：输入随步数线性累积，首字节延迟超线性爆炸（step9 单步等 8 分钟）。且这单输出 25,258 token 里 **24,964 是 reasoning**——推理模型把预算 почти 全花在思考上，最后 `finish=other`（疑似代理截断，见 CLAUDE.md「Bug 诊断原则」同类故障）。

### 1.6 结论：只有两类页面值得代码审核

把 §1.2–§1.4 摆在一起：

- **带 JS 交互的动画页**：6 次明确修复里占 5 次 + 沉默修复里占绝大多数。找出的全是读代码才能发现的 bug（选择器拼错、公式错、事件漏绑）。**有价值。**
- **测验页**：6 次 `quiz` 审核 4 通过 1 修复（双答案这种必须逐题验算的）。**有价值。**
- **静态示意图页**（无 JS、无题目，纯 SVG/CSS）：0 次产出。10-11 那单是其标准像：33 次搜索、0 修改、30 分钟、无结论。示意图真正的问题（布局错位、字重叠、配色）读代码看不出来，只能靠截图——而截图审核线上已经开了（`visual_review_mode=always`）。**代码审核无价值，靠截图即可。**

## 2. 需求

### N1（核心）：按页面内容选档——静态示意图不再派 `full-page` 代码审核

- `diagram` 风格 / 无 `<script>` / 无题目区的页面：不派 `review_animation(full-page)` 做主动代码审核；视觉问题走截图审核（`visual-review` 已覆盖，`visual_review_mode=always`）。
- 保留代码审核的只剩两类：带 JS 交互的动画页（`animation` 档）、测验页（`quiz` 档）。
- 实现方向二选一（评审时定）：(a) 主 Agent 派发前加轻量前置判断（搜 `<script` / `data-answer` 是否存在）；(b) 新增 `diagram` 档（清单只留 CSS 作用域、零尺寸容器、SVG 闭合、语言混用，`maxSteps` 6~8）替代 `full-page`。
- 验收：10-11 `profession-dns-intro` 同类示意图页不再触发 10+ 步代码审核；`math-pythagorean-sqrt` 同类 JS 页仍能抓出选择器拼错。

### N2：子代理 `search_html` 加降级阀（对齐主 Agent）

- `shared-html-tools.ts` 的 `search_html` 复用 `selectDetailLevel + formatSearchDetail`（2000 字上限，full→compact→index）。
- 验收：`max_matches=60` 的搜索返回 ≤2000 字索引 + 区域分布；44 条历史重放里 p90 输入 token 下降。

### N3：步数耗尽必须留报告（修 23/44 无结论）

- runner 在剩最后 1 步时注入收尾指令（“停止调工具，用现有信息按输出格式写报告”），或把“写报告步”与 `maxSteps` 解耦。
- 验收：`anim-tiles` 同类场景（修完没步数）终局为 `finish=stop` + “审核发现 N 个问题，已修复 M 个”，而不是半截英文。

### N4：查清 9 月 `review_animation` 从工具表消失的原因

- 现象：9 月 16 个会话 0 次审核；抽查 9-24 会话 `html-authoring` 槽位已激活但工具表无 `review_animation`。
- 要求：确认是版本问题（M13 装配期）、配置问题（当时 `review_animation_mode` 值），还是 Skill 选路问题；若是装配 bug，按 D-M13-4 同类修（删工具门跟着槽位走，已有先例 `html-tools.ts:740-742`）。
- 验收：给出根因 + 回归测试（`off` 删、`auto/always` 在，参考 `skill-assembly-order.test.ts` S9 判据）。

### 非目标

- 不动 `visual-review` 截图链路（它是示意图页的承接方，保持现状即可）。
- 不调 `REVIEW_TYPE_MAX_STEPS` 数值本身（N1/N3 落地后再看分布决定）。

## 3. 关键文件索引

| 文件 | 行号 | 内容 |
|---|---|---|
| `packages/backend/src/agents/tools/html-tools.ts` | :632-741 | `review_animation` 工具定义（同步阻塞 `:668`，`off` 删门 `:740-742`） |
| `packages/backend/src/agents/review-animation-agent.ts` | :89-168 | 薄壳（`passed` 判定 `:157`） |
| `packages/backend/src/agents/sub-agent/runner.ts` | :211-280, :335-361, :445-456 | 通用循环（`stopWhen` `:276`，步计数 `:335`，raw-log `:445`） |
| `packages/backend/src/agents/sub-agent/review-spec.ts` | :146-169, :171-251 | spec（prompt、工具集、`edit_html` 守卫） |
| `packages/backend/src/agents/sub-agent/shared-html-tools.ts` | :22-86 | 子代理 search/read（无降级阀，N2 改造点） |
| `packages/backend/src/agents/skills/review/methodology.ts` | :16-20, :138-150 | 步数表与 prompt 单源 |
| `packages/backend/src/agents/skills/html-authoring/definition.ts` | :98-120 | K2 派发教学（N1 改造点之一） |
| `packages/backend/src/agents/skills/html-authoring/variants.ts` | :40-45, :202-205 | `always` 强制块（仅 single-file） |
| `packages/backend/src/agents/visual-review/pipeline/run-visual-review.ts` | :298-301 | 截图审核修-复验循环（示意图承接方） |
| 线上原始日志 | `/root/project/knowledge_map/data/default/llm-raw-logs/` | 44 条 `SUBAGENT_REVIEW` |
| 本地解析产物 | `scripts/tmp/review-summary.json` | 44 条明细（时间/类型/结论/步数/耗时/token/工具序列） |
| 解析脚本 | `scripts/tmp/parse-review-logs.py`、`scripts/tmp/analyze-review-summary.mjs` | 可重跑 |
