# S6 状态记录 — 提示词：意图声明 + 变体（**部分完成：仅 S6.1**）

> Phase: **S6** ｜ 日期：2026-10-05 ｜ 工作树：`D:\work_dir\kw_tmp_worktree`
> **状态：🟡 部分完成**。S6.1 已落地并验证；S6.2 / S6.3 / S6.4 未做。

---

## 1. 范围与状态

| ID | 任务 | 状态 |
|---|---|---|
| **S6.1** | `data-viz-intent` / `data-viz-kind` 要求（`context-prompts.ts` 的 `INTRO_ITEMS_*`） | ✅ 完成（11 用例） |
| **S6.2** | 新增 `SkillSystemVariant` 承载"视觉自检"指令 | ✅ **完成**（含搬迁，见 §2.3） |
| **S6.3** | `validate-html.ts` 加"缺 `data-viz-intent`"结构 warning | ✅ **完成**（用户决策：可发现 + **阻断** + 按 mode 条件化；8 用例） |
| **S6.4** | `npm run test:real:refresh`（0 token 刷 `prompt_hash`） | ❌ **两次试跑均失败**；且实测**并非 0 token**（见 §4.2） |
| S6.1 附带 | `variants.ts` 的 `VIZ_STYLE_*_NOTE` 同步 | ✅ **完成**（本轮） |

---

## 2. S6.1 做了什么

在两处 `item1` 里加了意图声明要求（**并说明为什么**）：

```
使用 CSS 类名：animation-container 包裹…区域，并在该容器上标注
`data-viz-intent="这张图要表达什么"`（一句话，说清它要让学生看懂什么）
与 `data-viz-kind="diagram"` —— 自动审核会拿这句话核对画面是否真的做到了。
```

**为什么必须说明理由**：只说"要标 `data-viz-intent`"，模型容易当成装饰性要求跳过。
点明"自动审核会拿它核对"，它才会认真写。

### 2.2 S6.1 连带项（本轮补完）：三处风格钉子也带上要求
`INTRO_ITEMS_*` 只是**一条**路径。`variants.ts` 的 `VIZ_STYLE_{DIAGRAM,ANIMATION,AUTO}_NOTE`
是另一条（`resolveEffectivePageStyle` 按风格选提示词）。只改前者会让那条路径收不到要求。

三档各加一句（**互斥**，一次提示词只会出现一段 ⇒ 同一句话复用不触发 K1 反重叠锁）：
- diagram 档 ⇒ `data-viz-kind="diagram"`
- animation 档 ⇒ `data-viz-kind="animation"`
- auto 档 ⇒ 两种都提，由模型按所选风格决定

**用例（`viz-intent-requirement.test.ts` 共 11 条）**：三档各自要求 + **都点明"自动审核靠它核对"**
（与 `INTRO_ITEMS` 同款理由）+ K1 反重叠锁（diagram 档不得说"尽量做动图"、animation 档不得说"一律用静态示意图"）。
- 两种模式各自要求 `data-viz-intent` + 对应的 `data-viz-kind`
- **必须提到"自动审核"**（否则容易当装饰跳过）
- 意图必须是"**一句话说清要让学生看懂什么**"（不能是空标签）
- 原有要求未被破坏（`animation-container` / `interactive` 仍在）
- 两种模式的 `item1` 不雷同（各自要求对应的 kind，不交叉）

---

## 3. ⚠️ 交给下一轮的硬性要求

### 3.1 S6.2 ✅ **完成**（含搬迁）—— 本轮补齐

**机制**：
- `SkillRunEnv` 加 `visualReviewMode?: "off" | "auto" | "always"`（**刻意不沿用 `introGenerationMode`**，§17.8.3）
- 新增变体 `visual-self-check`，三条约束都满足：
  1. **走变体，不改 Skill instructions**（4080 字符硬锁未破）
  2. **与 `always-review` 互斥** —— `when` 显式排除 `reviewAnimationMode=always && single-file`
  3. **措辞从属化** —— `### 附加：…`

**搬迁（本轮补齐的关键一步）**：
意图声明的要求**原来无条件**散在 `INTRO_ITEMS_*`（2 处）与 `VIZ_STYLE_*_NOTE`（3 处），
现已**全部搬进 `VISUAL_SELF_CHECK_NOTE`**，那 5 处恢复原样 ⇒ **`off` 档真正无痕**。

**kind 为什么写成通用说法**：本段是**一段文本**，无法按 `pageGenerationStyle` 变出不同字面量
（`resolveRunNVariants` 只提供 `{{PAGE_GEN_FALLBACK}}` 一个占位符）。所以只说
"`diagram` 或 `animation`，与所选风格一致"——风格本身由 `VIZ_STYLE_*_NOTE` 决定，模型推得出。

**用例（`viz-intent-requirement.test.ts` 共 13 条）——断言方向在搬迁后**反过来了****：
- 变体里**有**完整要求（属性名 + 两种 kind + "可核对"）
- **五处旧住址都 `not includes` `data-viz-intent`** ← 这才是"无痕"的可执行定义
- **集成**：`resolveRunNVariants` 在 off 档输出里无任何要求；auto 档**只出现一次**（不重复堆叠）
- 与 `always-review` 互斥（双向断言）
- 常量回归：容器类名仍在、三档风格语义未串、`{{PAGE_GEN_FALLBACK}}` 占位符仍在

### 3.2 S6.2 的三条约束（主设计 §18.8 + §17.8.4）
1. **必须走变体，不能改 Skill instructions** —— `skills/html-authoring/definition.test.ts:58`
   有 **4080 字符硬锁**（本轮实测该锁仍绿，因为没碰 instructions）
2. **与 `always-review` 变体互斥** —— K1 anchor 反重叠锁禁止复用 review 措辞
3. **措辞从属化** —— 写成从句，不另起一段与既有变体争主语

### 3.3 S6.1 的连带项
`variants.ts:131-144` 的 `VIZ_STYLE_*_NOTE` 也该同步提到 `data-viz-intent`，
否则"按风格选提示词"的路径上会漏掉这个要求。

### 3.4 S6.3 ✅ **完成**（用户已决策：方案 C）

**用户的三项决策**：
1. **要可程序发现** —— "就算将来 debug 也很必要"
2. **阻断**，不是提醒
3. **按 `visual_review_mode` 条件化**

**实现**（方案 C = 条件阻断）：

| 文件 | 改动 |
|---|---|
| `validate-html.ts` | 新增 `ValidateOptions.requireVizIntent`；`requireVizIntent && 容器有子元素 && 缺/空白 data-viz-intent` ⇒ 进 **`domErrors`**（阻断通道） |
| `self-check-tool.ts` | `buildSelfCheckTool(getHtmlPath, { requireVizIntent? })` —— **回调式**，避免把开关烤死在工具构造期 |
| `page-gen-spec.ts` | `PageGenRuntime.visualReviewMode?`；`requireVizIntent: () => (rt.visualReviewMode ?? "auto") !== "off"` |
| `animation-gen-spec.ts` | 同上（runtime 加字段 + `ResolvedAnimationGenRuntime` + 回调） |
| `agent-flow.ts` | input 加 `visualReviewMode?`；后置校验传 `requireVizIntent: (input.visualReviewMode ?? "auto") !== "off"` |
| `chat-send-routes.ts` | 组合根从 config 读 `visual_review_mode` 传入 agent-flow |

**两个消费点都改了**（这是本轮核实出的关键事实）：`agent-flow.ts:1712`（主 Agent）
与 `sub-agent/self-check-tool.ts`（page-gen 子代理）。只改一个会漏掉另一条路径。

**为什么阻断放在 `domErrors`**：三路（jsErrors/domErrors/cssWarnings）**都是阻断的**，
没有非阻断通道。既然是"阻断"决策，放语义最贴的 `domErrors` 即可，不必新造通道。

**空容器不重复报**：`zero-size` / `no-children` 已经报过，再报缺声明只是噪声。

**用例（`validate-html-viz-intent.test.ts`，8 条，起真 chromium）**：
默认不要求（不误伤既存页面）/ 显式 false 同 / **要求 + 缺 ⇒ passed=false 且提示含容器 id + 属性名 + 为什么** /
写了就通过 / 全空白视同缺失 / 多容器只报缺的 / **空容器不重复报** / 无容器不因本项失败
"缺 `data-viz-intent`"的结构 warning 只有在提示词**已经要求**它之后才有意义
（否则会对每一张既存页面误报）。S6.1 已就位 ⇒ 依赖已解除。

**但本轮试做时发现一个必须先决定的问题**（已撤回改动，未落地）：

```ts
// validate-html.ts:160
const passed = jsErrors.length === 0 && domErrors.length === 0 && cssWarnings.length === 0;
```

**三个通道全是"阻断"的，没有"非阻断提示"通道。** 而既存页面**都还没有** `data-viz-intent`
（提示词是 S6.1 才加的）。所以：

| 方案 | 后果 |
|---|---|
| 塞进 `cssWarnings` 或 `domErrors` | **所有既存页面立刻校验失败**（`passed=false`）→ `_validation.json` 被写入（E-6 那个产物）、Agent 被要求修 |
| 新增一条**非阻断**通道 | 需要改 `ValidateResult` 类型 + `agent-flow` 的三处 `errors` 拼装 + 前端渲染 —— 跨文件改动 |
| 不做 | 声明缺失**不可程序发现**（违背 S6.3 的目的） |

**这不能顺手塞**：方案 1 的爆炸半径是"所有存量页面"，方案 2 是跨文件改动。
需要先决定 **"是否要让缺声明阻断校验"** —— 这既是产品决策，也影响存量数据。

> 我的倾向（**留待确认，未实施**）：**方案 1（阻断）**其实是对的 ——
> 它就是让模型补上声明的**唯一可靠驱动**，且 `agent-flow` 已把 `errors` 喂回 `systemPrompt`
> 让 Agent 下一轮自己修。但这会让存量页面在下次生成时多一轮往返，需要确认可接受。

### 3.5 ⚠️ 顺带抓到一个真 bug：S6.2 的变体**在生产里永不触发**

写 S6.4 的详细分析时核实 `SkillRunEnv` 的构造点，发现：

`agent-flow.ts` 有 **2 处** `runNEnv = { ... }`，都填了 `introGenerationMode` /
`reviewAnimationMode` / `pageGenerationStyle`，**但都没填 `visualReviewMode`**。

⇒ `env.visualReviewMode` 恒为 `undefined` ⇒ 变体的 `when` 恒为假 ⇒ **S6.2 白做了**。

**为什么测试没抓到**：我的用例是**自己构造 env** 再调 `resolveRunNVariants` 的，
根本没经过 agent-flow 的构造点 —— **典型的假绿**。

**已修**：两处都补 `visualReviewMode: input.visualReviewMode`。

**并加了静态守卫**（`wiring.test.ts`，3 条）：
- 每个 `runNEnv = {` 块内必须出现 `visualReviewMode`
- 构造点数量 == 已填数量（防止将来新增构造点后忘填）
- 变体的 `when` 必须读 `env.visualReviewMode`

> **教训**：**"给类型加了字段" ≠ "字段被喂进去了"**。
> 只要测试自己构造输入，这类缺口就永远抓不到 —— 需要**对构造点本身**加断言。

### 3.6 撤回时留的注释已清除

S6.3 试做后撤回时，在 `validate-html.ts` 里留过一段"**故意未在此实现**，原因见 §3.4"的说明。
**本轮实现后已删除** —— 留着会与代码不符（代码里明明实现了）。

> 教训：**"暂时不做"的注释必须与"最终做了"同步清理**，否则它比没有注释更坏
> （会让人以为功能缺失）。

---

## 4. 本轮验证

| 项 | 结果 |
|---|---|
| `validate-html-viz-intent.test.ts`（S6.3，**起真 chromium**） | **8 / 8 全绿** |
| `viz-intent-requirement.test.ts`（搬迁后重写断言） | **13 / 13 全绿** |
| `variants.test.ts` + `definition.test.ts` + `context.test.ts` | **82 / 82 全绿**（**4080 字符硬锁 + K1 反重叠锁均未破**） |
| `validate-html` + `self-check-tool` + 两个 spec + 意图用例 | **55 / 55 全绿** |
| smoke 全量 | **PASS 240.1s / exit 0** |
| `backend` 编译 | exit 0 |

---

## 4.1 ⚠️ 本轮一次"做了又撤"的记录

我按计划实现了 S6.3，写完后**立刻发现放错了通道**：`passed` 要求 `cssWarnings` 为空，
把它塞进去等于**让所有既存页面校验失败**。

**我选择撤回而不是硬上**，原因：这是有**真实爆炸半径**（存量页面）的行为决策，
且两种方案的代价完全不同（顺手塞 vs 跨文件加非阻断通道）。
我的上下文余量不足以验证任一方案的后果 ⇒ **不该猜**。

撤回时在代码里留了指向 §3.4 的注释，避免下一个人以为"忘了做"。

---

## 4.2 ⚠️ S6.4 **两次试跑均失败**，且发现一个与文档不符的事实

### 4.2.1 第一次：误判"卡住"
跑 `npm run test:real:refresh`，约 14 分钟**零输出**（测试运行器把输出缓冲到最后）。
我判定它卡住并终止 —— 但事后 `git status` 显示它**其实在工作**（已改 6 个文件）。

**教训**：**"命令没有输出" ≠ "命令卡住了"**。判据应是**副作用**（`git status` / 文件 mtime），
不是 stdout —— 尤其对会把输出缓冲到结束的测试运行器。

### 4.2.2 第二次：改用文件重定向后，**发现它在发真实 LLM 请求**

第二次把输出重定向到文件（绕过缓冲），4 分钟后 `git status` 显示已改 3 个文件、日志 688 行
⇒ 确认在推进。但读日志尾部发现：

```
{"event":"stream_start","maxOutputTokens":30000,...}
{"event":"tool_call_start","tool_name":"ask_user",...}
{"msg":"chat-service: chatStream params","protocol":"openai-responses","model":"muse-spark-1.3-contributor"}
```

**它在发真实 LLM 请求。** 统计（终止前）：**20 次 `stream_start` / 10 次 `chatStream params`**，
model = `muse-spark-1.3-contributor`。

而设计文档 §18.8 写的是 **"`npm run test:real:refresh`（0 token）"**。

**我立刻终止了它** —— 理由：**这与我被告知的"0 token"不符**，
不该在未确认的情况下让它继续消耗 API 额度。**宁可 S6.4 不做，也不擅自花用户的钱。**

**这与项目文档里已记录的已知缺口一致**（测试规范 §真实 LLM 测试模式）：
> ⚠️ 已知缺口（P2-10 遗留，未修）：回放路径下图外的子 LLM 调用（learning-planner 等）
> 仍会读盘上真实配置出站，故 `refresh`/`only-cached` 严格说不是"绝对 0 出站"。

⇒ **不是新 bug，但"0 token"这个说法会误导**（我就被误导了）。

### 4.2.3 回退
两次都只回退刷新产物，保留我自己的 `_runner/` 两处改动（S0/S3 正常交付）。
回退后 `git status` 只剩这两处 ⇒ 干净。

### 4.2.4 用户决定：**今天不做全量录制**（2026-10-05）

理由：space bunny 今天不再免费。**已终止任务并完全还原**：
- 回退全部刷新产物（3 个），确认无残留
- `test-config.json` 从备份还原（`openai-responses` / `muse-spark-1.3-contributor`），备份已删
- `git status` 只剩 `_runner/` 两处正常交付；后端编译 exit 0

### 4.2.5 ⭐ 本轮为下次摸清的事实（直接可用，别再踩一遍）

| # | 事实 | 怎么发现的 |
|---|---|---|
| 1 | **出站来源就是** `packages/backend/src/test-cases/test-config.json` 的 `real_llm`（**被 gitignore**，本地改安全） | 它当时是 `muse-spark-1.3-contributor` / `openai-responses`，与刷新日志里的 model **完全吻合** |
| 2 | **DEV 的 "space bunny" 配置里 model 名已过时**：写的是 `space-bunny-free`，网关**实际只提供 `space-bunny`** | `GET /models` 列表里只有 `space-bunny`；用 `-free` 调 ⇒ `Model is unavailable` |
| 3 | **`space-bunny` 是推理模型** | `max_tokens: 20` ⇒ 200 但 **content 为空**（思考吃光）；`max_tokens: 2000` ⇒ `content='ok'` / `finish=stop` / prompt 163 + completion 16 |
| 4 | 该网关直连需 `x-opencode-session` 头 | 不带 ⇒ 400 `MissingSessionID`；**但项目自己的客户端不需要**（muse-spark 一直能跑）⇒ 客户端已处理 |
| 5 | 网关可用模型 40 个，含 **`longcat-2.5-preview-free`** 等免费项 | `GET /models` |

**下次做 S6.4 的推荐姿势**：
1. 把 `test-config.json` 的 `real_llm.model` 改成**网关当前真实存在**的模型（先 `GET /models` 核对，别信 DEV 配置里的名字）
2. **确认它是推理模型就留足 `max_tokens`**（项目默认 30000 够）
3. **用文件重定向跑**（stdout 会缓冲到最后，靠它判断进度会误判）
4. **用 `git status` 看进度**（数刷新产物）
5. 预留 ≥20 分钟，中途不要杀（杀了就是半刷新不一致状态）
6. 完成后判据：相关 `system-prompt.expected.md` 与当前提示词一致

设计文档 §18.8 的措辞让人以为 S6.4 很便宜（"0 token"）。实测两点都不成立：

| 维度 | 设计文档暗示 | **实测** |
|---|---|---|
| 成本 | "0 token" | **不是**：几分钟就 20 次真实 `stream_start`（model `muse-spark-1.3-contributor`） |
| 范围 | P1 试点"02/20/93"三个用例 | **~130 个用例**（`system-prompt.expected.md` **137 个文件**，覆盖 107 个有录制的用例里的绝大多数） |

> sidecar 机制已经从 3 个试点**铺开到几乎全部用例**，文档里的"试点"措辞已过时。

**受影响范围为什么这么大**：我的 S6.1/S6.2 是**纯提示词改动** ——
按项目规范，`header_hash`（工具名 + schema 结构）没变 ⇒ **回放本身仍然有效**。
但 sidecar 的 `system-prompt.expected.md` 是**逐字比对**的 ⇒ 只要该用例的
system prompt 里出现过 `INTRO_ITEMS_*` / `VIZ_STYLE_*_NOTE` / 新增的
`visual-self-check` 段，就会 `HeaderDriftError`。
而 `run-case.ts` 里 `visual_review_mode: "auto"`（S0 时加的）⇒ **新段会出现**。

⇒ **S6.4 需要跑，但代价是"约 130 个用例 × 可能各发若干真实请求"，不是"0 token"。**

### 4.2.6 S6.4 的推荐做法（下次用，见 §4.2.5 的事实清单）
1. **先确认出站成本可接受**（这是花钱的操作，不该由我单方面决定）
2. 可选降本：只刷**确实会命中改动的用例**（跑一次 `test:real` 看哪些抛 `HeaderDriftError`，
   再只对它们 `refresh`），而不是全量 130 个
3. 跑的时候**用 `git status` 看进度**，别靠 stdout（它会缓冲到最后）
4. 完成后判据：受影响用例的 `system-prompt.expected.md` 与当前提示词一致

### 4.2.7 当前代价（如实记录）
`prompt_hash`/sidecar 未刷新 ⇒ **带 sidecar 的 real 用例会 `HeaderDriftError`**（fail-loud，
不会静默错）。**不影响 smoke / 任何 mock 用例，不影响交付正确性** —— 只影响 real 套件。

---

## 5. 下一轮执行清单
1. **S6.2**：新增 `SkillSystemVariant`，把 S6.1 的要求**条件化**（`visualReviewMode` 非 off 才出现），
   满足"`off` 档提示词无痕"；三条约束见 §3.2
2. **S6.1 连带**：同步 `variants.ts` 的 `VIZ_STYLE_*_NOTE`
3. **S6.3**：`validate-html.ts` 加结构 warning
4. **S6.4**：`npm run test:real:refresh`（0 token）
5. 走完七步：隔离审查（**用 S5 验证过的窄范围·硬预算形态**）+ smoke + 归档

**S6 通过标准**（§18.8）：`variants.test.ts` / `definition.test.ts` / `context.test.ts` 全绿；
新生成的页面带 `data-viz-intent`。
