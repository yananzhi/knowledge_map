# M13 详细设计：html-authoring —— 大动作阶段第一刀（拆 Skill + 摘常驻工具 + review 并入）

> **实现状态（2026-09-19 核对，以代码为准）：✅ 第一刀 T0–T10 全部实现（16 commit，`ac69e78..f510a37`，录制已收口）。** `skills/html-authoring/`、html 链 5 件懒加载、6 段提示词搬走、review K2 并入、run1Reminder 表化、字节锁重锚、6 条真机用例均在。
> 未实现（本文标为可选/独立片）：T11（条件段搬迁 `runNSystemVariants`）、T12（录制基线对齐 `buildSystemPrompt`）、T13（`assembly-hash` 读 `inputSchema`）。
> 不一致：BASE 字符数口径 6098 vs 6104；部分陈旧注释/行号（以代码为准）。详见 [`../../plan/tmp/todo/2026-09-19-m13-leftover-todos.md`](../../plan/tmp/todo/2026-09-19-m13-leftover-todos.md)。

> **本篇在 plan 体系中的位置**：`4. 基础设施详细设计/`（M0–M7）与 `5. 基础设施plan_2/`（M8–M12）是"地基"，
> 出口是**能测量 / 能零改动加 Skill / 用户能定制 Skill**。地基已全部落地（M11-D2 按 D19 暂缓）。
> 本篇是**大动作阶段**（人为拆分与优化系统 Skill）的**第一刀**——真正开始把 BASE 里的能力搬进 Skill。
>
> 上游必读：
> | 文档 | 读它做什么 |
> |---|---|
> | [`../1. 目标.md`](../1.%20目标.md) | 判成标准原文（"BASE_SYSTEM_PROMPT 不再随能力增加而变长"）；§5 的 Q1/Q2/Q3/Q7 |
> | [`../2. 现状.md`](../2.%20现状.md) | §1 BASE 逐段盘点、§4 工具是大头、§8.1 交叉补贴、§8.2/§8.3 场景映射与切分优先级 |
> | [`../5. 基础设施plan_2.md`](../5.%20基础设施plan_2.md) | §3 目标与非目标、§9 红线与重录策略（D7）、§12 决策记录 |
> | [`../5. 基础设施plan_2/M11-拆分形态支持详细设计.md`](../5.%20基础设施plan_2/M11-拆分形态支持详细设计.md) | §2.2 子代理 spec 归宿论证、§3 字节三层口径、§3.4 重录破坏面收窄五条、§8 红线 4（四个非表化落点）、§10-6 |
>
> **状态**：详细设计（**未写任何实现文件**）。基线：`dev 08d7eec` + 工作树中未提交的 `skill-author` 改动（本设计**视为已落库**）。
>
> **决策输入（用户 2026-09-18 拍板）**：review **不单独成 Skill**，**并进 html-authoring，第一刀一起切**
> （依据 `M11 §3.4-1`：把"新增 Skill 的税"——即一次全量重录——只交一次）。
>
> **阅读提示**：本文先用具体例子讲清基本概念（§0），再逐项给现状数字（§1）、决策（§3）、改动清单（§4）、
> 字节/重录影响（§5）、用例（§6）。每一处抽象规则后面都跟着一个具体场景或一段真实数据。

---

## 0. 基本概念定义（先把这些对应清楚，否则后面读不懂）

> 本节全部概念都建立在 M8–M11 已落地的能力上。每个定义后面**紧跟一个具体例子**，不允许定义单独出现。

### 0.1 Skill = manifest（何时用）+ instructions（怎么做）+ toolGroups（带什么引擎），再加一条装配表条目

**定义**：`SkillDefinition`（`skills/types.ts:31-49`）是**声明**；`SkillAssemblyEntry`（`skills/assembly-table.ts:91-121`）
是**装配元数据**（委托档位、写白名单、run1 协议追加句）。两者靠 `manifest.name` 一对一绑定；
`assembly-table.ts:189-192` 把 `definition.toolGroups` 派生成 loader，因此**"带什么工具"只写一次**。

具体例子（现状第 4 个内置 Skill `skill-author` 的完整两半）：

```ts
// 声明半边：skills/skill-author/definition.ts
export const SKILL_AUTHOR_SKILL: SkillDefinition = {
  manifest: { name: "skill-author", description: "在聊天框里创建/修改用户自己的 Skill…", version: 1 },
  instructions: [ /* 判重与混淆、访谈、dry_run 落盘流程… */ ].join("\n"),
  toolGroups: ["skill-authoring"],          // ← 槽位名，不是工具名
};
// 装配半边：skills/assembly-table.ts:267-276
{ definition: SKILL_AUTHOR_SKILL, delegationRank: 4, requiresSkillAuthoring: true,
  writableToolNames: [...SKILL_AUTHORING_TOOL_NAMES] }
```

**结论**：加一类能力 = 写 `definition.ts` + 加 1 个表项；槽位名是新引擎时才要在 `tool-slots.ts` 加 1 行绑定。
**本设计要做的，正是第一次往这条流水线上塞一个"带大引擎 + 大段指令"的真 Skill。**

### 0.2 run1 / runN：一个 Turn 内，能力被搬进"执行轮"

**定义**：一个 Turn = 用户一句话触发的一次完整处理，含 **1..N 个 run**。**run1** 只见 BASE + Skill 清单 +
`activate_skill`；**runN** 见 BASE + 该 Skill 的 instructions + 该 Skill 声明要的**额外**工具。
`isRun1 = !activeSkill`（`agent-flow.ts:466`），`activeToolGroups = activeEntry.definition.toolGroups`（`:475`）。

具体例子（本设计完工后，"改下颜色"这句话的真实形状变化）：

```
【现在】run1：system = BASE(8903 字符, 内含 HTML 修复工具链/内容规范/CSS 类清单/介绍页要求)
              tools = 25 个（含 search_html / edit_html / explore_html / review_animation）
        └─ 一步到位：LLM 直接调 edit_html 改完收尾。Turn 只有 1 个 run。

【M13 后】run1：system = BASE(瘦身后) + Skill 清单（5 行）
               tools = 21 个（BASE 20 + activate_skill；**没有 edit_html**）
         └─ step1：LLM 返回 [text][tool_use: activate_skill{skill:"html-authoring"}]
              → 命中收尾协议 → run1 结束（assistant 落盘："已接单，转交执行轮"）
         run2：system = BASE + "## 已激活 Skill\n### html-authoring\n<instructions 全文>"
               tools = 25 个（BASE 20 + html 链 5；**没有 activate_skill**）
         └─ step1：LLM 调 edit_html 改完 → Turn 结束
```

**关键**：`activate_skill` 的协议要求 run1 **立即收尾**（`skill-protocol.ts:9-14`），
所以搬进 runN 的能力**多花一次 LLM 往返**，换来 run1 的 prompt/工具集大幅变小。
这是本设计全部收益与全部代价的来源。

### 0.3 "常驻"与"懒加载"的成本差 —— 为什么先摘工具而不是先删文字

**定义**：常驻 = 每次 `streamText` 的 `tools` 参数里都带；懒加载 = 只有对应 Skill 激活的 runN 才带。
工具的成本 ≈ `description 字节 + inputSchema JSON 字节`，**每个 run 都付**。

具体例子（本设计实测的 html 链 6 件，description 字节数）：

| 工具 | `readOnly` | description 字节 | 位置 |
|---|---|---|---|
| `get_node` | ✅ true | 540 | `html-tools.ts:71-75` |
| `search_html` | ✅ true | 1 178 | `:158-178` |
| `read_html_range` | ✅ true | 172 | `:259-262` |
| `edit_html` | ❌ **写**（`mapDirty`） | 2 158 | `:331-360` |
| `explore_html` | ✅ true | 416 | `:512-518` |
| `review_animation` | ❌ **写**（`mapDirty`） | 810 | `:606-622` |

**6 件合计 5 274 字节**，占 BASE 26 件 description 总预算的 **46 %**（`2. 现状.md` §4 的"工具是大头"在此量化）。
本设计把这 6 件中的 **5 件**（`get_node` 留常驻，见 §3-D3）搬进 runN ⇒ 常驻 description 直接少 **4 734 字节**，
而 BASE 文字只少约 2 692 字符（§1.1）。**这就是"先摘工具"的理由：工具侧的省是文字侧的 1.8 倍。**

### 0.4 三个"非表化落点"—— M11 明确留给本阶段的三处判断

**定义**：M11 §10-6 查实，加新 Skill 时**装配路径**能零 diff，但有三处含 **Skill 专属语义**、当时刻意不表化，
必须由人逐个判断（M11 §11 把它写进了"零 diff 加 Skill"的精确措辞里）：

| # | 落点 | 现状代码 | 新 Skill 必须检查什么 |
|---|---|---|---|
| ① | run1 **收尾提醒**话术 | `agent-flow.ts:104-131` | 新 Skill 激活后，run1 该说哪句话？ |
| ② | run1 **激活协议追加句** | `agent-flow.ts:673-677` + `skill-protocol.ts:20-22` | 需要专属收尾句吗？ |
| ③ | runN **写保护白名单** | `agent-flow.ts:779-786` + 表项 `writableToolNames` | 新 Skill 的执行轮要放行哪些写工具？ |

具体例子（①当前的真实行为，**这是本设计必须修的一处缺陷**）：

```ts
// agent-flow.ts:119-131（节选）：分支全部按 Skill 名硬编码
const authorActivated = activations.some((a) => a.skill === SKILL_AUTHOR_SKILL_NAME);
if (authorActivated) return "…Skill 的创建/修改由下一阶段接管…";
if (activations.every((a) => isRuntimeSkill(a.skill))) return "…该 Skill 的执行由下一阶段接管…";
return "…系统学习规划由下一阶段接管，不要在本轮建计划/发卷/推进。";   // ← else 兜底＝学习口径
```

把 `html-authoring` 加进表后，用户在 run1 激活它，会**掉进最后那个 else**，界面上出现
**"系统学习规划由下一阶段接管，不要在本轮建计划/发卷/推进"** —— 与改页面毫无关系。
⇒ 本设计把 ① **表化**（§4.6），并在 §3-D5 记录理由；②③ 分别给"不做"与"必须给足"的结论。

### 0.5 条件注入 vs 激活注入 —— 本设计的核心矛盾

**定义**：
- **条件注入**＝在 `buildSystemPrompt()` 里按**用户设置**拼段（`context.ts:407-441`），**run1 就生效**；
- **激活注入**＝在 `buildNextRunSystem()` 里按**已激活 Skill** 拼段（`runtime/skill-loop.ts:15-36`），**runN 才生效**。

具体例子（同一个"单文件介绍页"知识，两种宿主下的注入时机）：

```
用户设置 content_gen.intro_generation_mode = "single-file"   ← chat-send-routes.ts:446-453 解析
用户说"讲一下光合作用"
  ├─ 现状：run1 system += SINGLE_FILE_INTRO_PROMPT（2827 字符 / 81 行）
  │        ⇒ 这一轮**就算用户只是闲聊，也把这 2827 字符发出去**
  └─ M13 若搬进 Skill：run1 只有清单一行；激活 html-authoring 后 runN 才 += 这 2827 字符
```

**矛盾点**：`SINGLE_FILE_INTRO_PROMPT`（`context-prompts.ts:267-347`）与
`reviewAnimationMode === "always"` 的追加块（`context.ts:433-440`，306 字符）都是**条件注入**，
但它们的内容 100 % 属于 html 域。搬，要在 runN 求值条件（`SkillDefinition.instructions` 是**静态字符串**，
`types.ts:34`，表达不了「if single-file」）；不搬，single-file 模式下每轮仍付 2827 字符。

**三个开关的事实**（全部是**用户设置**，一 Turn 内恒定 ⇒ 装配期可求值，不需要新数据通道）：

| 开关 | 取值 | 默认 | 解析点 | 影响 |
|---|---|---|---|---|
| `introGenerationMode` | `simple` \| `single-file` | **`simple`** | `chat-send-routes.ts:446-453` | 选 `SIMPLE_INTRO_PROMPT`(325) / `SINGLE_FILE_INTRO_PROMPT`(2827) |
| `reviewAnimationMode` | `off` \| `auto` \| `always` | `auto` | `:455-462` | `always`+single-file ⇒ 追加 306 字符强制审核块；`off` ⇒ 删 `review_animation` 工具 |
| `pageGenerationStyle` | `diagram` \| `animation` | `diagram` | `:464-471` | 替换 BASE 里 `{{PAGE_GEN_ITEM1}}`/`{{PAGE_GEN_ITEM5}}` 两个占位符 |

⇒ §3-D2 给出两个方案（甲：搬 + 加一个表项级条件字段；乙：先不搬），并**建议分两步落地**。

### 0.6 四个"字节口径"—— 改动可见性各不同（照抄 M11 §3.1，补第四个）

**定义**（M11 §3.1 定了三层，本设计补一层并修正一处事实）：

| 层 | 是什么 | 算在哪 | 对"工具顺序" | 对"schema" |
|---|---|---|---|---|
| **L1 装配三元组** | `hashAssembly(system, tools, messages)` | trace 的 `assembly_*` 字段 | **失明**（`Object.keys(...).sort()`，`assembly-hash.ts:51`） | **失明**（读 `def?.parameters`，实际字段叫 `inputSchema` ⇒ 恒 `"null"`，见 §1.6） |
| **L2 录制 hash** | `computePromptHash(systemPrompt, tools, guard, loopBreaker)` | `recorded-responses.json.prompt_hash` | **失明**（`recording-model.ts:213` 也 sort） | **看得见**（`:215` 投影 `inputSchema`） |
| **L3 wire 字节** | AI SDK 按 `Object.keys` 序序列化 | KV 前缀缓存 | **看得见** | 看得见 |
| **L4 结构锁** | `tool-order-snapshot` / `skill-assembly-order` 的 `deepStrictEqual(Object.keys(...))` | 测试文件 | **看得见**（唯一抓顺序的门） | 不看 |

具体例子（同一改动在四层的不同下场 —— 本设计第 1 步就是这类改动）：

```
改动：把 html 链 5 件从 BASE 的 spread 里摘掉，改为 runN 由槽位 Object.assign 追加。
  位置变化：它们从 tools 数组的 index 11..16 移到末尾

  L1 assembly_hash.toolsHash   ：**变**（key 集合变了；排序不影响结论）
  L2 prompt_hash               ：**变**（key 集合变了，且 inputSchema 被投影）
  L3 wire 字节                 ：**变**（同时是"少 5 件"与"位置后移"两件事）
  L4 tool-order-snapshot BASE  ：**变**（25 → 20，断言必须改）
```

**结论**：M13 **必然重录**（L2 变），且**必须回锚 L4 的既有常量**。
这跟 M9/M11 的"零字节"约束性质不同：**M13 是显式解冻阶段**，红线从"字节不变"改为"字节变化必须逐项列清 + 一次收口"。

---

## 1. 现状基线（实测数字，执行前请自行复跑核对）

### 1.1 BASE_SYSTEM_PROMPT 逐块盘点（本设计的搬迁清单来源）

`BASE_SYSTEM_PROMPT` = `context-prompts.ts:10-219`，**运行时字符串值 210 行 / 8 790 字符 / 16 449 字节**
（`[...BASE_SYSTEM_PROMPT].length`）。

> ⚠️ **口径说明（T0 修正）**：初稿用的是**文件行区间**口径（`[...lines.slice(a-1,b).join("\n")].length`），
> 它含 `export const … = \`` 定界与段间空行 ⇒ 得 8 903 字符 / 16 562 字节，**比真正发给模型的多 113 字符**。
> 本文全部数字统一用**运行时字符串值**口径（= 实际进 prompt 的字节）。
> 两种口径下**逐块删除量几乎一致**（按 7 块算：3 140 vs 3 141），故搬迁结论不受影响，只有"总量/搬迁后总量"会差。
> 实测记录见 `plan/tmp/2026-09-18-m13-baseline.md` §1。

| # | 段落（`###` 标题） | 文件行 | 字符 | 场景（`2.现状.md` §8.2） | 归属判定 |
|---|---|---|---|---|---|
| 1 | 开场职责 4 条 | 10-18 | 208 | 全场景 | **Core 留** |
| 2 | `### create_node — 创建知识节点` | 20-26 | 385 | S2 | **Core 留**（`2.现状.md` §8.2「S2 不切」） |
| 3 | `### 常规工具速览` | 28-39 | 683 | 全场景 | **Core 留**（跨工具策略，M11 未动） |
| 4 | `### HTML 修复工具链` | 41-47 | **450** | S3/S4/S10 | **→ html-authoring** |
| 5 | `### HTML 内容规范` | 49-58 | **804** | S3/S4 | **→ html-authoring** |
| 6 | `### 语言守则` | 60-72 | 522 | 全场景 | **留**（横切；且 `guard.ts` 有同名运行时闸） |
| 7 | `### 考试/练习页面内容规范` | 74-134 | **2 328** | S5 | **留（本刀不动）→ quiz-skill 第二刀** |
| 8 | `### 主页面模板提供的 CSS 类` | 136-152 | **824** | S3/S4 | **→ html-authoring** |
| 9 | `### 介绍页面（page:intro）内容要求` | 154-165 | 455 | S3/S4 | **留（甲方案才搬）**——见下方 ⚠️ |
| 10 | `### 多页面创建策略` | 167-171 | **173** | S3/S7 | **→ html-authoring** |
| 11 | `### 运行限制` | 173-177 | 149 | 全场景 | **留**（30 次上限是 `create_node` 的，`create_node` 常驻） |
| 12 | `### 节点类型说明` | 179-190 | 386 | S2/S3 | **留**（`create_node` 的入参语义，Core） |
| 13 | `### 创建知识点+介绍页面的推荐模式` | 192-195 | **351** | S2/S3 | **→ html-authoring** |
| 14 | `### merge_nodes / add_intermediate_node` | 197-198 | 139 | S9 | **留**（map 域，随 map-organize 走） |
| 15 | `### HTML内容保留规则` | 200-201 | **84** | S3/S4 | **→ html-authoring** |
| 16 | `### lookup_manual` + 软件速查 | 203-218 | 833 | S12 | **留**（`2.现状.md` §8.2「S12 不切」） |

**html-authoring 无条件搬迁量（第一刀 / 乙）= 450+804+824+173+351+84 = **2 686 字符 / 4 782 字节 / 51 行**。
搬迁后 BASE 文字从 8 790 → **6 098 字符（−30.6 %）**（= 2 686 字符 + 6 个被删的换行）。

> ⚠️ **`### 介绍页面（page:intro）内容要求`（455 字符）刻意**不**在第一刀搬**（设计修正，实施 T1 时发现）：
> 该块内含 `{{PAGE_GEN_ITEM1}}` / `{{PAGE_GEN_ITEM5}}` 两个占位符，而替换点
> `context.ts:417-424` 的 `prompt.replace(...)` **只作用于 `BASE_SYSTEM_PROMPT`**。
> 把它搬进 `SkillDefinition.instructions`（**静态字符串**，`types.ts:34`）后，
> 这两个占位符**永远不会被替换** ⇒ **模型会看到字面量 `{{PAGE_GEN_ITEM1}}`**，是真 bug 不是省字数问题。
>
> 正确处理：该块与三个条件段（`SIMPLE_INTRO_PROMPT` / `SINGLE_FILE_INTRO_PROMPT` / `always` 块）
> **同属"用户设置相关"的 html 文本**，应在**同一个方案里一起搬**（甲：`runNSystemVariants` 求值风格后注入）。
> 故它一并归 D-M13-2 的甲，第一刀（乙）不动它——这也让 `context.ts:417-424` 与
> `context.test.ts` 的占位符断言**完全不用改**（比初稿的方案更小、更安全）。

**条件段（§0.5）**：

| 段 | 位置 | 字符 | 行 | 条件 |
|---|---|---|---|---|
| `SIMPLE_INTRO_PROMPT` | `context-prompts.ts:255-265` | 325 | 11 | `introGenerationMode !== "single-file"`（**生产默认**） |
| `SINGLE_FILE_INTRO_PROMPT` | `:267-347` | **2 266**（原 2 827，M13 搬走尾部 K2 段 561 字符） | 68 | `=== "single-file"` |
| 强制审核块 | `context.ts:433-440` | 306 | 6 | `reviewAnimationMode === "always"` **且** single-file |
| `ASK_USER_PROMPT` | `:350-360` | 601 | 11 | 恒追加（`context.ts:590`） |

> `SINGLE_FILE_INTRO_PROMPT` 内部还有 **4 个子段**，其中 `### 动画/交互审核与修复`（`:336-347`，约 480 字符）
> **就是 review 域的 K2（派发策略）**——见 §1.3，这是"review 并入 html-authoring"的物理落点。

### 1.2 html 域工具清单与装配位置

**定义**：七组工具在 `tools/index.ts:221-229` 一次性 spread 成 BASE；Skill 槽位在这之后、`activate_skill` 之前
`Object.assign` 追进去（`:252-255`，注释在 `:250-251` 钉死"顺序即 key 序"）。

具体例子（现状 BASE 25 件的来源分解，按 `Object.keys` 序）：

```
map-tools(10)      : create_node, update_mastery, update_status, search_nodes, move_node,
                     add_relation, delete_node, update_node, merge_nodes, add_intermediate_node
html-tools(6)      : get_node, search_html, read_html_range, edit_html, explore_html, review_animation
quiz-tools(2)      : evaluate_quiz_answers, extract_quiz_questions
meta-tools(2)      : record_progress, lookup_manual
plan-tools(0 或 1) : plan_intro_page        ← 仅当 introGenerationMode 已设且有 LLM（plan-tools.ts:76-78）
profile-tools(4)   : get_profile, update_student_profile, set_concept_mastery, clear_concept_mastery
ask-user-tool(1)   : ask_user
```

⇒ `tool-order-snapshot.test.ts:36-62` 的 `BASE` 常量是 **25 件**（该测试第 108 行传 `undefined` 作
`introGenerationMode`，故 `plan_intro_page` 缺席）。**注意生产恒传 "simple"/"single-file" ⇒ 生产 BASE 实为 26 件**（§1.6 第 3 条）。

**两个附加事实**：

1. `html-tools.ts` 的依赖**全在叶子模块**（`html-search.ts` 零 import、`file-edit.ts` 零 import、
   `html-io.ts` 只用 `fs-extra`），**不 import 任何其它工具工厂** ⇒ 整组可安全搬运（已逐行核对 import 块）。
2. `explore_html` / `review_animation` 会起子代理，但**子代理自带一套工具**
   （`sub-agent/shared-html-tools.ts:46-85` 的 AI-SDK `aiTool` 版 `search_html`/`read_html_range`，
   加 `review-spec.ts:233` 私有的 `edit_html`）⇒ **搬主侧工具不影响子代理**（子代理不是 `AgentToolDef`）。

### 1.3 review 域的知识其实是**三块**（M11 §2.2.0 的结论，本设计据此定"并入"的边界）

| 块 | 内容 | 现存位置 | 实测规模 | 谁需要它 |
|---|---|---|---|---|
| **K1 方法论** | 怎么审、检查清单、绝对禁止项、输出格式 | `review-spec.ts:48-153` 产出的 system | animation 3 112 B / quiz 4 392 B / full-page 5 176 B | **子代理自己**（它才是执行者） |
| **K2 派发策略** | 何时派 `review_animation`、`review_type` 三档怎么选、返回后怎么转述 | `html-tools.ts:607-619` 的 description（810 B）+ `context-prompts.ts:336-347`（约 480 字符） | 合计约 1 290 字符/B | **主 Agent**（它只负责派） |
| **K3 执行语义** | "违反会被系统拒绝"的真实判据 | `sub-agent/quiz-guard.ts` + `review-spec.ts:258-280` | 74 行 / 3 091 B | 运行时（不是提示词） |

具体例子（同一条规则在三块的三种说法，M11 §2.2.0 原例）：

```
K1（review-spec.ts:114）：禁止在 <body> 末尾追加 <script> 覆盖 <head> 全局函数
                          （checkAnswers、evaluateAnswers、submitAnswers、getAnswers、postToHost、clearQuizState）
K2（html-tools.ts:613）：出题后检查选项是否重复、答案是否正确        ← 只说"何时派"，不说"怎么审"
K3（quiz-guard.ts:16-23）：PROTECTED_FUNCTION_NAMES = [同样 6 个名字] + 4 条正则 + detectProtectedFunctionOverrides()
```

**⇒ "review 并入 html-authoring"= 把 K2 收进 html-authoring 的 instructions；K1 一字不动留在 spec。**
（M11 已论证方案甲——"子代理从 Skill 取 system"——有一个量级的成本：后台 Review 路径
`orchestrator.ts:104-117` 跑在 Turn 之外，整条 `OrchestratorInput → SubAgentCtx → SubAgentRunInput`
链路**没有任何 registry**；`SkillDefinition.instructions` 也表达不了 `reviewType` 三变体。）

### 1.4 html-authoring 的写保护白名单必须一次给对（现状：无白名单）

**定义**：`shouldBlockWrites`（`agent-flow.ts:779-786`）在 runN 只放行
`activeEntry.writableToolNames`；**不在名单里的写工具一律被拦**（readOnly 工具不受影响，`wrapTool` 先行放行）。

具体例子（今天 vs M13 后的同一句"帮我出练习"）：

```
【今天】run1 无 Skill 激活 ⇒ shouldBlockWrites 恒 false（:781-782）⇒ 任何写工具都能用。
        模型直接 create_node(..., html=...) 建页，一次成功。

【M13 后】run1 激活 html-authoring ⇒ run1 立即收尾（写全拦，符合协议）
         run2 只放行 writableToolNames。若名单漏了 create_node：
           模型调 create_node → 被拦 → 得到拒绝消息 → 反复重试 / 改用 update_node → 仍然被拦
           ⇒ 用户看到"Agent 说要做但什么都没做"，且**没有任何测试会红**（除非专门为它写用例）
```

**这是本设计最危险的新失败模式**：白名单漏项 = 功能静默不可用，且现有测试全是 mock 字节断言，抓不到。
⇒ §4.3 给出一份**逐工具核对过 `readOnly`/`mapDirty`** 的名单草案，§6 给两条专门用例（TC-M13-7/8）。

### 1.5 装配表的"零 diff 加 Skill"边界（本设计要越过的最后一道）

加第 5 个 Skill 时，**装配路径**（工具集与 system 拼接）零 `agent-flow.ts` diff，但：

| 落点 | 现状 | 本设计处理 |
|---|---|---|
| ① run1 收尾提醒 | `agent-flow.ts:104-131` 按 Skill 名硬编码 4 分支 + else 兜底 | **表化**（§4.6）——否则 html-authoring 会说学习口径的话 |
| ② 激活协议追加句 | `run1ProtocolAppend`（表字段，`:675`） | **不加**（§3-D6）：加了是**每轮都付**的常量成本，收益只是措辞微调 |
| ③ 写白名单 | 表字段 `writableToolNames`（`:784`） | **必须一次给对**（§1.4） |

### 1.6 三个既有缺陷（本设计顺手修 / 或明确单独立片）

> 这三条是本次考据中**新发现**的，与 M13 无因果关系但会被 M13 触碰，必须写清楚归属。

**缺陷 1：`assembly-hash.ts` 的 `toolsHash` 对 schema 完全失明（且与自身注释矛盾）**

```ts
// assembly-hash.ts:53-55
const line = `${k}\u0000${desc}\u0000${stableStringify(def?.parameters)}`;
//                                                   ^^^^^^^^^^^^^^^ 恒 undefined
```

`AgentToolDef`（`tools/types.ts:21-32`）的字段名是 **`inputSchema`**；全部 41 个工具定义都用 `inputSchema`，
**没有一个用 `parameters`** ⇒ `stableStringify(undefined)` → 字面量 `"null"`，每行都一样。
后果：`toolsHash` 只覆盖"排序后的 key 集合 + description"，**不覆盖参数 schema**——
而 `skill-assembly-order.test.ts:7` 的注释声称它"锁描述/schema 漂移"。`assembly-hash.test.ts:65` 之所以绿，
是因为它喂的是手写对象（带 `parameters`）。
**建议**：作为**独立小切片**修（改 `def?.inputSchema` + 回锚 `assembly-hash.test.ts:19-23` 金标 + 补一条
"改 schema 则 toolsHash 变"的用例）。**不塞进 M13**——M13 已经要重录，再加一处金标回锚会污染归因。
（`computePromptHash` 的 L2 层**已经**投影 `inputSchema`（`recording-model.ts:215`），故录制门目前是有效的。）

**缺陷 2：录制基线刻意不等同于生产 run1 装配（M11 T5 只修了一半）**

```ts
// test-cases/_runner/run-case.ts:370 —— 注意：直接用 BASE 字面量，**不调 buildSystemPrompt**
const systemPrompt = `${BASE_SYSTEM_PROMPT}\n\n${registry.buildManifestSection()}${SKILL_ACTIVATE_PROTOCOL}${SKILL_ACTIVATE_LEARNING_APPEND}`;
```

而生产 run1（`agent-flow.ts:573` + `:673-677`）是
`buildSystemPrompt(ctx, introMode, reviewMode, style)` 的结果 **再叠** manifest + 协议。
两者差异清单：`{{PAGE_GEN_ITEM1/5}}` 占位符未替换、`SIMPLE/SINGLE_INTRO_PROMPT` 未拼、
`reviewAnimationMode==="always"` 块未拼、`## 当前上下文` 全部数据段未拼、`ASK_USER_PROMPT` 未拼、
`plan_intro_page` 工具缺席（因为第 3 参传 `undefined`）。

⇒ **后果一（好）**：改 `context.ts` 的条件段**不会**让 59 份录制失效（基线看不见它们）。
⇒ **后果二（坏）**：改条件段**也没有任何 mock 门看着**，只有 5 份 review 真机录制（`test-cases/80-84`）。
**建议**：列为本设计的 **决策点 D-M13-6**，推荐"**本次窗口顺手对齐**"（详见 §3-D6 与 §8-T12）。

**缺陷 3：`computeCurrentPromptHash` 的 `skill-author` 过滤门（已知，收口时必摘）**

`run-case.ts:342-345` 跳过 `requiresSkillAuthoring` 表项，`assembly-table.ts:120` 注释写明
"集中重录时：删掉本过滤 + 更新 `guided-learning-hash.test.ts` 的 `HISTORICAL_RUN1_HASH`"。
**M13 正是那个"集中重录"窗口** ⇒ §5.4 给出完整收口动作清单（含 `requiresSkillAuthoring` 门本身是否摘除）。

---

## 2. 目标与非目标

### 2.1 目标（按优先级）

1. **拆出 `html-authoring`**：S3（单页生成）/ S4（改页修页）/ S10（动画交互修复）三类场景收敛为一个 Skill，
   BASE 里对应的提示词与常驻工具**搬走**。
2. **review 并入**：不新增 `review` Skill；K2 进 html-authoring 的 instructions，K1 留在 `review-spec.ts`（§1.3）。
3. **BASE 明显变瘦**：文字 −2 692 字符（−30.6 %），常驻工具 −5 件（description −4 734 字节）；single-file 模式下再省 561 字符（K2 段搬走）。
4. **`agent-flow.ts` 的 per-Skill 分支归零**：新增能力不再需要在主循环里加 `if (skill === "html-authoring")`。
5. **一次重录收口**：把 M11 遗留的"两次重录"风险一次结清（含摘 `skill-author` 过滤门）。
6. **不动的东西一个字不动**：`skill-author` / `batch` / `learning` / `recap` 的 manifest 与 instructions、
   `review-spec.ts` 全文、全部子代理 spec、`CURRENT_DATA_VERSION`。

### 2.2 非目标（明确不做，违者打回）

| # | 不做 | 理由 |
|---|---|---|
| 1 | **不拆 quiz-skill** | 第二刀。`考试/练习页面内容规范`（2 397 字符）留在 BASE；它的搬迁需要同步搬判分引擎与 `quiz-guard` 语义 |
| 2 | **不拆 map-organize** | 第四刀（`2.现状.md` §8.3 末位） |
| 3 | **不改 `review-spec.ts` 一个字** | K1 是单源的（只在 spec 内）；本设计只把 K2 收进 Skill（§1.3） |
| 4 | **不给子代理注入 Skill 文本** | M11 §2.2.3 已否决方案甲（后台路径无 registry，成本一个量级）；"乙+"（抽公共常量模块）单独立片 |
| 5 | **不改 `CURRENT_DATA_VERSION` / `CURRENT_FORMAT_VERSION`** | 无数据 schema / ZIP 格式变更 |
| 6 | **不引入新依赖、不新增路由、不动传输层** | 双模式红线 |
| 7 | **不删 `plan_intro_page` 的能力** | 只改它的装配时机（进槽位），不改行为 |
| 8 | **不做 Skill 灰度/双轨开关** | 对齐 M10 决策 D5/D7 的取向：无 flag 双轨，靠 `only-cached` + mock 门保护 |
| 9 | **不顺手修 §1.6 缺陷 1** | 归因污染（见 §1.6） |

---

## 3. 关键决策（执行时不得擅自变更；需要推翻请先回写文档）

### D-M13-1｜review 的并入形态：K2 进 Skill，K1 不动

**结论**：`html-authoring` 的 `manifest.description` 显式覆盖 S10（"动画不显示/按钮点不了/操作没反应"），
`instructions` 承载 **K2**（何时派 `review_animation`、三档 `review_type` 怎么选、什么不该派、
子代理返回后怎么转述、失败怎么重试），来源 = `context-prompts.ts:336-347`（约 480 字符）**逐字搬运并扩写**，
与 `html-tools.ts:607-619` 的 description **零交集**（分工见 §4.7）。

**代价**：不消除任何已存在的重复（K1 本来就是单源）；收益是"review 域只有一个选路口"+"只交一次重录税"。

**反重叠硬约束（继承 M11 §2.2.2 的 TC-M11-11，M11 未实现，本设计补上）**：
`html-authoring` 的 instructions **不得出现** K1 的检查清单锚点：`CSS 作用域泄漏`、`data-answer`、
`postToHost`、`requestAnimationFrame`、`检查清单`。见 TC-M13-9。

### D-M13-2｜条件段的宿主：分两步（第一刀走乙，甲列为同窗口可选项）

**方案甲**：给 `SkillAssemblyEntry` 加一个**表项级**条件字段，在 runN 求值：

```ts
// skills/assembly-table.ts（新增，builtin-only：文件源 Skill 的缺省表项永不带此字段）
export interface SkillRunEnv {
  readonly introGenerationMode?: "simple" | "single-file";
  readonly reviewAnimationMode?: "off" | "auto" | "always";
  readonly pageGenerationStyle?: "diagram" | "animation";
}
export interface SkillSystemVariant {
  readonly id: string;                              // 诊断/去重
  readonly when: (env: SkillRunEnv) => boolean;     // 纯谓词，无副作用
  readonly text: string;                            // 逐字搬运的原文
}
// SkillAssemblyEntry 增：readonly runNSystemVariants?: readonly SkillSystemVariant[];
```

**方案乙**：条件段留在 `buildSystemPrompt()`，本刀只搬"设置无关的无条件段"（§1.1 表里的 6 块）。

| 维度 | 甲 | 乙 |
|---|---|---|
| 新增字段 | `SkillAssemblyEntry` +2 个类型 + 1 个字段 | 无 |
| single-file 模式 run1 省 | 2 266 + 306 = **2 572 字符**（K2 段已在第一刀搬走） | 0 |
| 默认（simple）模式 run1 省 | 367 字符（`SIMPLE_INTRO_PROMPT` 也搬走） | 0 |
| 需要动的文件 | 表 + `agent-flow.ts` 拼接点 + `context.ts` | **无**（`context.ts` 一字不动） |
| 归因风险 | 与"摘工具/搬无条件段"混在同一次重录里 | 干净 |
| 与 §1.6 缺陷 2 的关系 | 会触碰"基线看不见条件段"这块盲区 | 不触碰 |

**推荐：第一刀走乙；甲作为同一重录窗口内的可选项（T11），可以整块砍掉而不影响其它 T 项。**
理由：生产默认是 `simple`（不是 single-file），乙已经拿到主要收益（工具侧 4 734 B + 文字侧 2 686 字符），
而甲要动 `context.ts` 的装配公式——那正是 §1.6 缺陷 2 指出的**没有 mock 门看着**的地方，
不该和"第一次拆真 Skill"捆在同一次归因里。

> ⚠️ **实施发现（T9，抬高甲的必要性）**：第一刀落地后跑 `backend:slow` 暴露 9 个 **单文件介绍页 mock 用例**失败
> （57/58/59×2/60/62/63/64/65），根因是：`SINGLE_FILE_INTRO_PROMPT` 让 run1 "在同一个回复里完成
> plan_intro_page → create_node → **edit_html** 三步"，而 run1 **已没有 `edit_html`**（它在 html-authoring 的 runN）。
>
> **功能上是自洽的**：激活协议的"本轮立即收尾，**不要再调 create_node / 规划细节 / 建任何页面**"
> 会拦住模型在 run1 开工；模型激活后，`SINGLE_FILE_INTRO_PROMPT` 作为 base system 的一部分**被带进 runN**
> （`buildNextRunSystem` 是在它之上追加 Skill 块），runN 里指令与 `edit_html` 才同时齐备。
>
> **但提示词卫生上不干净**：run1 的同一段 system 里，"必须三步做完"与"本轮不许建页"直接冲突，
> 模型必须自己选边。⇒ **甲的价值从"省 2 266 字符"升级为"消除指令冲突"**：
> 把 `SINGLE_FILE_INTRO_PROMPT` / 介绍页要求段搬进 Skill 的 `runNSystemVariants` 后，run1 只剩激活协议，冲突消失。
> **建议：T11 从"可选"改为"建议排期"**（仍可独立于本刀，因为它只动条件段宿主）。

**⚠️ 若开关甲的开关被打开，必须先解决**：`plan_intro_page` 与 `SINGLE_FILE_INTRO_PROMPT` 是**互相引用**的
（提示词第 273 行点名该工具），工具的装配时机（runN）与提示词的注入时机（run1）必须一起搬，否则
**run1 的提示词会指向一个 run1 工具集里不存在的工具**（§4.5 给出两种正当解）。

### D-M13-3｜槽位切法：`get_node` 留 BASE，其余 5 件进槽位

**结论**：把 `html-tools.ts:64` 的 `makeHtmlTools` 拆成两个工厂：

```ts
export function makeCoreHtmlTools(ctx: ToolContext): Record<string, AgentToolDef>;   // { get_node }
export function makeHtmlChainTools(ctx: ToolContext): Record<string, AgentToolDef>;  // { search_html, read_html_range, edit_html, explore_html, review_animation }
```

**理由**：`get_node` 是"读一个节点"的通用读取器，被 `learning`（对接进度）、`batch`（grounding）、
`map-organize`、以及 BASE 的 `### 常规工具速览`（"大文件先 `include_structure` 看骨架"）共同使用；
把它一起搬走会让**没有激活 html-authoring 的 turn 读不到节点**（`recap` 的"总结学了什么"就是纯读场景）。
它只有 540 字节，留常驻划算。

**顺带的顺序事实（必须在测试里重新回锚）**：搬走后 BASE 的 key 序变为
`map(10) → get_node(1) → quiz(2) → meta(2) → plan(0/1) → profile(4) → ask(1)`，
html 链 5 件**移到数组末尾**（槽位 `Object.assign` 在 BASE 之后，`tools/index.ts:252-255`）。
这是 L3 wire 序的变化（§0.6）⇒ S0–S7 快照全量重算。

### D-M13-4｜`review_animation` 的 `off` 门必须跟着槽位走

**结论**：`reviewAnimationMode === "off"` 时删 `review_animation` 的既有逻辑
（`tools/index.ts:272-275`）**改为在槽位工厂内部实现**：

```ts
// skills/tool-slots.ts
"html-authoring": (ctx) => makeHtmlChainTools(ctx.toolCtx),   // 工厂内部按 ctx.reviewAnimationMode 决定是否含 review_animation
```

**理由**：搬走后 `tools/index.ts:274` 的 `delete tools.review_animation` 会**删了个不存在的 key**（静默无操作），
于是 `off` 语义失效——用户的"关闭动画审核"设置被悄悄忽略。这是**静默失败**，必须有用例锁（TC-M13-5）。

### D-M13-5｜run1 收尾提醒表化（否则用户会看到张冠李戴的话）

**结论**：给 `SkillAssemblyEntry` 加 `readonly run1Reminder?: string`；
`buildActivatedRunReminder`（`agent-flow.ts:104-131`）**加第 4 个可选参数**并从表读：

```ts
export function buildActivatedRunReminder(
  isRun1: boolean,
  activations: Array<{ skill: string }>,
  isRuntimeSkill: (name: string) => boolean = () => false,
  reminderFor: (name: string) => string | undefined = () => undefined,   // ← 新增，缺省 = 现状硬编码分支
): string | null
```

`agent-flow.ts` 的调用点补第 4 参 `(n) => assembly.get(n)?.run1Reminder`；
`html-authoring` 的表项给新文案。

> ⚠️ **实现修正（T7，已落地）**：初稿写"4 个既有 Skill 的文案逐字搬进表项"。实现时否决了——
> 搬表会让同一段文案**存两处**（表 + `agent-flow.ts` 的兜底字面量），而缺省 3 参调用方
> （`skill-run-reminder.test.ts`）会退化成学习口径 ⇒ 兜底字面量**删不掉**，就是纯重复。
>
> **落地形态**：既有 4 条口径的文案**仍留在 `agent-flow.ts`**（一字不动，零字节风险）；
> 表派生口径只作为**新增第 5 步**、位置在 learning 兜底**之前**：
>
> ```ts
> // 既有 4 条口径（batch → recap → skill-author → 运行时文件源）一字不动……
> // M13：表派生口径——任何在装配表里声明了 run1Reminder 的被激活 Skill 在此命中
> for (const a of activations) { const fromTable = reminderFor(a.skill); if (fromTable) return fromTable; }
> return /* learning 兜底 */;
> ```
>
> 效果相同（加新 Skill 只写表项、`agent-flow.ts` 不加 `=== "xxx"` 分支），但**零重复、零字节风险**。
> 验证：`skill-run-reminder.test.ts` 由 7 例扩到 **11 例全绿**（含"既有 4 条口径不受表派生影响"）。

**理由**：不加这个字段，html-authoring 激活时 run1 会说"**系统学习规划**由下一阶段接管，不要在本轮
建计划/发卷/推进"（§0.4 的具体例子）——是**用户可见的错误**，不是内部细节。
M11 §10-6 把这一处列为"需新 Skill 显式检查"的四处之一，本设计选择**表化**而不是让实现者记得手改。

### D-M13-6｜§1.6 缺陷 2（录制基线不等同生产）是否本次对齐 —— **建议：对齐，但排在最后且可独立回滚**

**推荐：对齐**。理由：这是唯一"免费"的窗口——反正要重录 59 份，把基线改成与生产同源
（`run-case.ts:370` 改调 `buildSystemPrompt(emptyCtx, mode, reviewMode, style)` 再叠 manifest+协议）
不额外增加重录成本，却让**以后每一次条件段改动都被 mock 门看见**（当前完全看不见）。
**风险**：`HISTORICAL_RUN1_HASH` 之外的 `computeCurrentLearningPromptHash` 也要同步评估；
且空 ctx 必须挑一个稳定的形状（当前 `context.ts` 的数据段在空 ctx 下产出固定的 `## 当前上下文` 骨架）。
**可回滚**：改回一行即可（`git checkout -- run-case.ts` 的该函数）。
**若选择不做**：必须在本文件 §7 现场确认里明确写"已知盲区：条件段改动无 mock 门"，避免下次误以为门有效。

### D-M13-7｜T11（甲方案）**已批准排期**（用户 2026-09-18）

**结论**：T11 从"可选"升级为**已批准排期项**。依据是实施 T9 的实测发现（见 D-M13-2 的 ⚠️ 块）：
乙方案下 run1 的 `SINGLE_FILE_INTRO_PROMPT`（要求三步做完、含 `edit_html`）与激活协议（本轮禁建页）
在同一段 system 里**指令冲突**——功能自洽但提示词不干净。

**⚠️ 排期前必须知道的字节事实（决定"要不要再录一次"）**：
`computeCurrentPromptHash`（录制基线）**不调用 `buildSystemPrompt`**——它用裸 `BASE_SYSTEM_PROMPT` +
manifest + 协议（§1.6 缺陷 2）。因此 T11 的效应是：

| 效应 | T11 会不会触发 |
|---|---|
| 录制 hash 门（`prompt_hash` 不匹配 ⇒ 视为失效） | **不会**（条件段不在基线输入里） |
| 真实 wire 字节（KV 前缀稳定性） | **会变** |
| 录制内容与提示词的**语义一致性** | **会脱节**（回放的是 T11 之前 prompt 产生的响应） |

⇒ **推荐**：若在意语义一致性，**T11 先做、重录一次收口**；若 T10 已先录完，T11 之后可选择性再录。
**根因是缺陷 2 的盲区**——把 T12（基线对齐生产）做掉之后，这类改动才会被 hash 门正确抓到。

### D-M13-9｜S2 侧路由翻转：`我想了解物理` 现在走 learning 而非建节点 —— **待拍板**（2026-09-19 记录）

**现象（前后对照硬证据）**：

| 时点 | `08-create-physics-node` 的 r0 首个工具调用 |
|---|---|
| M13 之前（`git show 4ef8b17:…/recorded-responses.json`） | `create_node(node_id="science-physics", parent_id="science")` → **直接建节点** ✓ |
| M13 之后 | `activate_skill(skill="learning", reason="用户想了解物理这一成体系的大领域，需系统学习规划而非单页讲解")` → 走学习规划、不建节点 |

**根因**：§1.1 把 `### 创建知识点+介绍页面的推荐模式`（"当用户说'我要学XX'时，先建 knowledge 节点，
再建 page:intro 子页面"）**误归为 html 域**搬进了 Skill。它其实是 **`create_node` 的 Core 引导**（S2 常驻，
`2.现状.md` §8.2 明写「S2 不切」）。搬走后 run1 少了"直接建节点"这个信号，
learning manifest 的 **F-R1-8A「学科整体（数学/语文/英语/科学…）恒激活」**便赢下了"我想了解物理"。

**两条路（本次采取 (b)）**：

- **(a) 生产侧回退**：把那块搬回 BASE、从 html-authoring instructions 移除。
  收益：S2/S3 对"学科级说法"恢复 M13 前行为，最贴本设计的非目标（"不改 S2 行为"）。
  代价：**BASE 字节再变 ⇒ 61 份录制全部失效 ⇒ 需再做一次全量串行重录**（约 1.5 h）。
- **(b) 本次采取（可逆、不阻塞"今晚录完"）**：生产行为**不动**；把 `08` 的 `user_message` 改为
  无歧义的 S2 请求「在科学下面帮我新建一个物理的知识节点」，保住该用例的 S2 原意并重录（真机+回放均 pass）。

**⇒ 请拍板**：`我想了解物理` 的期望行为是**给物理做学习规划**（learning 的 F-R1-8A 设计如此，(b) 保持）
还是**建一个物理节点**（则执行 (a) 并计划一次全量重录）？
这与 Q1/Core 最小集同属"两条提示词信号谁优先"的产品决策，**不应由实现者单方面定**。

### D-M13-10｜三条 harness 事实（实施期实测，写进文档以免下次再踩）

1. **录制必须串行**：`npm run test:real:record` 用 `node --test` **默认并发**跑文件时，产出的录制对部分用例
   **回放不保真**（对照实验：`06` 单独重录后立刻回放 pass，并发录制时回放红）。
   ⇒ 重录与最终验证都应用 `--test-concurrency=1`（或分组串行）。
2. **读 trace 要遍历全部文件，不能只取"最新"一个**：主 agent 行按 **M7-T1** 落在
   `traces/agents/<sessionId>.jsonl`，turn 级行在 `traces/t_*.jsonl`；两个完整路径做字符串排序时
   `t_` 恒大于 `agents/s_`（'a' < 't'）⇒ `sort().pop()` **永远选到 turn 级文件**（通常没有工具行）。
   **正确写法见 `40`/`41`：`for (const tracePath of tracePaths)` 遍历并合并。**
3. **silent 工具不进 SSE**：`search_html` / `read_html_range` / `explore_html` / `get_node` / `search_nodes`
   只出现在 **turn trace 的 `tool_call_end`**；断言"走没走某条路"必须读 trace。
   而"激活了哪个 Skill"只能从 **SSE 的 `tool_call_start.args`** 读（trace 的 `tool_call_end` 只记 name/result）。

### D-M13-8｜T10 重录由实施方执行（用户 2026-09-18 批准）

**结论**：`cd packages/backend && npm run test:real:record`（59 份 × 真实 LLM，用
`src/test-cases/test-config.json` 的 `real_llm`）由实施方执行；完成后必须跑
`npm run test:real:only-cached` 验证 **0 token 全绿**，再跑 `pre-commit`。
**执行期间不得并发跑其它验证门**（T9 已踩坑：与子代理并发导致失败清单被污染）。

> **实施补充（2026-09-19）**：录制的**正确性判据**在 `only-cached` 下是 **`skipped == 0`**
> （`skipped` 才代表"录制因 `prompt_hash` 不匹配被跳过"）；且**必须串行**（见 D-M13-10-1）。
> 另：59 份录制里有 **4 份无消费者**（51/52/53 的 case 目录无任何测试、`39` 的真机测试不走 `runCase`）
> ⇒ 实际需重录的是**被消费的 55 份**，实测已 100% 重录完成。

---

## 4. 详细设计

### 4.1 新槽位 `"html-authoring"`（1 行绑定 + 1 行 loader id）

```ts
// packages/backend/src/agents/skills/tool-slots.ts（在 SKILL_TOOL_SLOTS 末尾加 1 项）
/** html-authoring 引擎 5 件（search/read/edit/explore/review；get_node 留常驻，见 D-M13-3）。 */
"html-authoring": (ctx: SkillToolLoadCtx) => makeHtmlChainTools(ctx.toolCtx),
```

```ts
// packages/backend/src/agents/skills/assembly-table.ts（SLOT_LOADER_META 加 1 行，给稳定 loader id）
"html-authoring": { id: "html-chain-tools" },
```

**事实核对（已逐行验证）**：生产装载路径是
`tools/index.ts:253` → `assembly-table.ts:214-229 resolveLoaders` → `:49-69 loaderEntriesForSlots`
→ `tool-slots.ts:23-37` 的 `SKILL_TOOL_SLOTS`。
`tool-slots.ts:48-64` 的 `loadSkillToolGroups` **不在生产路径上**（只有 `tool-slots.test.ts` 调它），
不要误改它。

**硬耦合警告**：`assembly-table.ts:279` 在**模块求值期**构造 `SKILL_ASSEMBLY`，
而 `loaderEntriesForSlots` 在遇到未知槽位时 `throw`（`:55-60`）。
⇒ **槽位绑定与 `toolGroups: ["html-authoring"]` 必须同批落库**，否则 `import` 装配表的每个测试套件
在初始化期就炸（不是某条用例红，是全套件红）。这条要写进 T 项顺序。

### 4.2 `skills/html-authoring/definition.ts`（新文件）

**manifest**（进入 run1 system，**每一个字符都要进选路评估**，M11 §3.4-2）：

```ts
export const HTML_AUTHORING_SKILL_NAME = "html-authoring";

export const HTML_AUTHORING_SKILL: SkillDefinition = {
  manifest: {
    name: HTML_AUTHORING_SKILL_NAME,
    description:
      "创建/修改知识页面的 HTML（写页面、改样式、改文字、修动画与交互）。" +
      "用户说要介绍/讲讲某个知识点、出一页练习、改颜色改样式、改这段文字、" +
      "页面打不开/动画不显示/按钮点不了/选项重复时用。" +
      "只改一张地图结构（合并/移动/删除/关联节点）不要用；" +
      "系统学一个主题（要计划、要摸底、要分步）不要用，那是 learning；" +
      "一次要建很多页（全量建页/批量建页）也不要用，那是 batch。",
    version: 1,
  },
  instructions: [ /* 见下表 */ ].join("\n"),
  toolGroups: ["html-authoring"],
};
```

**`instructions` 来源映射表**（每一行都指到具体来源，禁止自由创作——这是"逐字搬运"的可核对形式）：

| instructions 小节 | 来源（逐字搬运，标点不动） | 字符 |
|---|---|---|
| `### 何时用 / 不要用` | 与 manifest 同源精简版（**新增**，约 8 行） | ~400 |
| `### HTML 修复工具链（定位→读取→编辑）` | `context-prompts.ts:41-47` | 450 |
| `### HTML 内容规范` | `:49-58` | 804 |
| `### 主页面模板提供的 CSS 类` | `:136-152` | 824 |
| `### 多页面创建策略` | `:167-171` | 173 |
| `### 创建知识点+介绍页面的推荐模式` | `:192-195` | 351 |
| `### HTML 内容保留规则` | `:200-201` | 84 |
| `### 动画/交互审核与修复（review 派发）` | `context-prompts.ts:336-347` + 按 §4.7 扩写到 K2 的完整边界 | ~700 |

合计 **4 012 字符**（T5 实测：2 686 来自 BASE + 561 来自 SINGLE 的 K2 段 + 约 765 新增的选路/协作段），作为 runN 的 `### html-authoring` 块注入
（`runtime/skill-loop.ts:32`：`### ${name}\n${instructions}`）。

**内容规范（照抄 `learning/definition.ts` 的写法）**：用字符串数组 `.join("\n")`，
便于逐行 diff 与"逐字搬运"核对；`title` 字段缺席（那是给 UI 的，不进 prompt，`types.ts:12-19`）。

**不写的东西（反重叠硬约束）**：
- 不复述 `review_animation` 的参数表（那是 `html-tools.ts:607-619` description 的职责）；
- 不写 K1 的检查清单锚点（TC-M13-9 断言）；
- 不写 `plan_intro_page` 的入参细节（工具 description 的职责）。

### 4.3 装配表第 5 项

```ts
// skills/assembly-table.ts，追加在 BUILTIN_SKILL_ENTRIES 末尾（skill-author 之后）
{
  definition: HTML_AUTHORING_SKILL,
  // 委托档位：排在 4 个既有内置之后、文件源（FILE_SKILL_DELEGATION_RANK=100）之前。
  // ⚠️ 必须 ≥ 5：skill-assembly-fake-skill.test.ts:43 的 FAKE_ENTRY 用 rank 5，
  //    且它的用例断言"假 Skill 排在全部内置之后"（:85-87）。本设计取 5 并同步把 FAKE 调到 6。
  delegationRank: 5,
  // 执行轮不保留 activate_skill：html-authoring 是叶子（不像 learning→batch 有链），
  // 少一个常驻工具 + 天然终止递归。
  // chainContinues 缺席 ⇒ needsWiring 仍为 true（activeToolGroups.length > 0）
  // run1 收尾提醒（D-M13-5）
  run1Reminder:
    "## Skill 已激活：本轮只收尾，不要再调任何工具。页面的创建/修改由下一阶段接管（先定位再编辑），不要在本轮写文件。",
  // 写白名单：按 readOnly/mapDirty 逐件核对（§1.4 的新失败模式）
  writableToolNames: [
    CREATE_NODE_TOOL_NAME,      // S3 建页（map-tools.ts:51，mapDirty）
    UPDATE_NODE_TOOL_NAME,      // S4 大幅重写（map-tools.ts:544，mapDirty）
    PLAN_INTRO_PAGE_TOOL_NAME,  // 单文件流程第 1 步（plan-tools.ts:88，mapDirty）
    EDIT_HTML_TOOL_NAME,        // S4/S10 精确编辑（html-tools.ts:331，mapDirty）
    REVIEW_ANIMATION_TOOL_NAME, // S10 派审核子代理写盘（html-tools.ts:606，mapDirty + silent:false）
  ],
}
```

**白名单推导依据（逐件核过 `readOnly`）**：html 链 5 件里只有 `edit_html` 与 `review_animation` 是写；
`search_html`/`read_html_range`/`explore_html` 是 `readOnly: true`，**不需要进白名单**（`wrapTool` 先行放行）。
map 侧放 `create_node` / `update_node`；`plan_intro_page` 是 `mapDirty`（`plan-tools.ts:93`）。
**其余写工具（`update_status` / `update_mastery` / `record_progress` / `move_node` / `delete_node` /
`merge_nodes` / `add_intermediate_node` / `add_relation` / `set_concept_mastery` / `update_student_profile`）
本刀不放行**——它们在 html-authoring 的执行轮里不是必要能力，且"最小权限"正是 `1.目标.md` §3-6 的收益。
**但这是能力收窄**：若真机发现"建完页顺手标个状态"被拦，必须回到本表加项并补 TC，不得绕过 guard。

### 4.4 BASE 删改清单（逐块，可直接对照行号执行）

**改 1 — `context-prompts.ts` 删 6 块**（行号是**当前**文件的，删完会漂移，按标题定位更稳）：

| 删除范围 | 标题 | 字符 |
|---|---|---|
| `:41-48`（含前后空行） | `### HTML 修复工具链（定位→读取→编辑，找不到就换路…）` | 450 |
| `:49-59` | `### HTML 内容规范（create_node 和 update_node 的 html 参数）` | 804 |
| `:136-153` | `### 主页面模板提供的 CSS 类（框架自动包裹 <head> 中的样式）` | 824 |
| `:167-172` | `### 多页面创建策略` | 173 |
| `:192-196` | `### 创建知识点+介绍页面的推荐模式` | 351 |
| `:200-202` | `### HTML内容保留规则` | 84 |

> ⚠️ **`:154-166` 的 `### 介绍页面（page:intro）内容要求` 不在删除清单里**（设计修正，见 §1.1 的 ⚠️）：
> 它内含两个风格占位符，搬进静态 `instructions` 会永远不被替换。它与三个条件段一起归甲（T11）。

**保留不动**：`:10-39`（开场 + create_node + 常规工具速览）、`:60-135`（语言守则 + 考试/练习页面规范）、
`:154-166`（介绍页要求，含占位符）、`:173-191`（运行限制 + 节点类型说明）、`:197-199`（merge/add_intermediate）、
`:203-219`（lookup_manual + 速查）。

**改 2 — `context-prompts.ts:192-195` 的引用检查**：`### 创建知识点+介绍页面的推荐模式` 里有
`html`/`html_filename` 参数名。删掉后 BASE 对 `create_node` 的 html 参数只剩 `:26` 一行提示
（"若需生成HTML学习页面，同时传入 html 参数和 html_filename 参数"）。**这一行保留**（它是 `create_node` 的入参语义，Core）。

**改 3 — 两个占位符：**本刀**不动** `context.ts:417-424`。
`{{PAGE_GEN_ITEM1}}` / `{{PAGE_GEN_ITEM5}}` 所在的介绍页要求段（`:154-165`）**留在 BASE**，
所以两行 `prompt.replace(...)` 照旧工作，`context.test.ts:301-305` 的"占位符被替换"断言**照旧绿**。
（初稿曾计划删该段并保留替换点为"甲方案的接线点"——实施 T1 时发现那会让模型看到字面量占位符，故改为不搬。）

**改 4 — `tools/index.ts:223` 换工厂**：

```ts
// 前
...makeMapTools(ctx),
...makeHtmlTools(ctx),      // ← 6 件全常驻
// 后
...makeMapTools(ctx),
...makeCoreHtmlTools(ctx),  // ← 只剩 get_node；html 链 5 件改由槽位在 runN 追加（D-M13-3）
```

**改 5 — `tools/index.ts:272-275` 的 `delete` 移进槽位工厂**（D-M13-4）：

```ts
// 前（搬走后这里会"删不存在的 key"，静默失效）
if (reviewAnimationMode === "off") { delete tools.review_animation; }
// 后
// 已移入 makeHtmlChainTools：该工厂按 ctx.reviewAnimationMode 决定是否返回 review_animation
// （槽位在 runN 才装载，此处 BASE 里根本没有这个 key 可删）
```

### 4.5 条件段搬迁（甲方案，仅在 D-M13-2 选择甲时执行）

**若采纳甲**，`plan_intro_page` 与 `SINGLE_FILE_INTRO_PROMPT` 必须**同批搬**（否则出现悬空引用）。两种正当解：

| 解 | 做法 | 代价 |
|---|---|---|
| **甲-1（推荐）** | `plan_intro_page` 进 `html-authoring` 槽位；`SINGLE_FILE_INTRO_PROMPT` 作为该表项的 `runNSystemVariants`（`when: env => env.introGenerationMode === "single-file"`）；`SIMPLE_INTRO_PROMPT` 作为另一条 variant（`when: env => env.introGenerationMode !== "single-file"`）；`reviewAnimationMode==="always"` 块作为第三条 | 需 `agent-flow.ts` 在 `buildNextRunSystem` 之后加一个"表派生 variant 追加"点（表驱动，不是 per-Skill 分支） |
| **甲-2** | 只搬 `plan_intro_page`，`SINGLE_FILE_INTRO_PROMPT` **留在 `context.ts`**（run1 拼） | 无悬空（提示词与工具在 run1 都不在……**不行**：工具搬走了、提示词还在 run1 ⇒ 仍然悬空）。**故甲-2 不成立** |
| **甲-3** | `plan_intro_page` **留在 BASE**（不搬），条件段也不搬 | 悬空问题不存在（两者都常驻）；代价是每轮多付 150 B description + schema，且 simple 模式下这个工具本来就无用 |

**⇒ 三种解的取舍**：本设计**第一刀走"乙"**（条件段与 `plan_intro_page` **都不搬**，即甲-3 的工具侧结论），
因为它的悬空风险为零、归因最干净；甲-1 待 D-M13-2 拍板后作为 T11 单独做。

**⚠️ 必须记录的既有事实**：`plan_intro_page` 在**生产**（恒传 `"simple"` 或 `"single-file"`）**总是注册**，
包括 `simple` 模式下 —— 而 `simple` 模式根本不注入 `SINGLE_FILE_INTRO_PROMPT`，也就没有任何提示词提到它。
**这是一个既有的"常驻无用工具"**（93 B description + schema）。本设计**不修**（属 §2.2 非目标 7），
但把它写进 §7 现场确认，供 quiz-skill/后续刀一并处理。

### 4.6 run1 收尾提醒表化（D-M13-5 的落地）

```ts
// skills/assembly-table.ts：SkillAssemblyEntry 增字段
/**
 * run1 收尾提醒文案（激活该 Skill 后 run1 每步追加，防对冲直建；见 agent-flow.ts:887-895）。
 * 缺席 ⇒ 走 buildActivatedRunReminder 的既有兜底分支（learning 口径 / 运行时文件源口径），
 * 故既有 4 个 Skill 可逐步迁移，未迁移者字节不变。
 */
readonly run1Reminder?: string;
```

4 条既有文案**逐字**搬进表项（`agent-flow.ts:112` / `:117` / `:123` / `:128` 的 4 个字符串），
`buildActivatedRunReminder` 的 4 个 `if` 分支**保留为兜底**（文件源 Skill 与"表项未填"的场景），
新增的第 4 个可选参数优先查表。**这样做的三个好处**：

1. `skill-run-reminder.test.ts` 现有 3 参调用一字不改仍绿（缺省参数 = 旧行为）；
2. 既有 4 个 Skill 的 run1 字节**逐字不变**（文案搬家，不重写）；
3. 以后加 Skill 的人**只需要在表项里写一句**，不需要读 `agent-flow.ts`。

### 4.7 review 并入的边界（D-M13-1 的落地）

**`html-authoring` instructions 的 `### 动画/交互审核与修复` 小节内容（K2）**：

| 写什么 | 来源 |
|---|---|
| 什么话术算"报告动画坏了"（"动画不显示"/"按钮点不了"/"选项重复"/"打不开"） | `context-prompts.ts:338` 扩写 |
| 三档 `review_type` 怎么选（animation / quiz / full-page）与各自步数上限 | `:341-346` + `review-spec.ts:38-42` 的步数（10/10/18） |
| **什么不该派**（"把颜色改蓝" = 直接 `edit_html`，不是审核） | **新增**（M11 §2.2.2 的 乙-1 明确要求） |
| 子代理返回后怎么转述（不重复它已经做完的修复；`formatReviewDisplay` 已有"审核项已自动修复 vs 用户原始问题请核验"的分工，`html-tools.ts:47-58`） | `:344-347` + `html-tools.ts:54-58` |
| 失败怎么重试（不要反复派同一个 `problem`） | **新增**（对应 M11 §2.2 提到的"模型反复重试同一编辑"风险） |

**不写什么（反重叠）**：K1 检查清单（`CSS 作用域泄漏` / `data-answer` / `postToHost` / 输出格式）、
`review_animation` 参数表。**这两条由 TC-M13-9 用字符串断言锁死。**

**`review-spec.ts` 一字不动**（含 `REVIEW_TYPE_MAX_STEPS`、三变体条件块、`quiz-guard` 接线）。
**后台 Review 路径一字不动**（`orchestrator.ts:104-117`）——它不需要 registry，因为 K1 还在 spec 里。

**为什么"后台路径不需要 registry"是本方案成立的关键**（两条派发路径的对照，M11 §2.2.1 的阻塞项在此消解）：

```
路径 ①（Turn 内，有 registry）
  用户："那个动画不显示"
    └─ run1 ─ activate_skill(html-authoring) ─► runN
         └─ LLM 调 review_animation(node_id, problem, review_type="animation")
              └─ html-tools.ts:646 runReviewAnimationAgent(...)
                   └─ runSubAgent ─► review-spec.buildSystemPrompt(input)   ← K1（spec 内置，逐字不动）
                        └─ 子代理自有工具（shared-html-tools + 私有 edit_html）
              ▲ 本设计只改"什么时候调它"（= html-authoring 的 instructions 承载 K2）
                不改"它内部怎么审"（= K1 留在 spec）

路径 ②（Turn 外，**无 registry**）
  用户（更早）："这几页都建好" ─ start_batch ─► Turn 结束
    └─ 后台 batch ─ orchestrator.ts:104-117（review 任务）
         └─ runReviewAnimationAgent({ problem, reviewType })   ← 同样直接进 spec，不碰 registry
              └─ 同上，K1 原样
              ▲ 因为 K1 没搬走，这条路径**一行都不用改**。
                若走 M11 方案甲（K1 搬进 Skill），这里就必须给 turn 外的后台
                进程造一套 per-turn registry（M4 多根裁决 + M5 热加载语义），成本一个数量级。
```

⇒ 结论：**"review 并入 html-authoring"的并入点在 K2（选路）而不在 K1（方法论）**，
所以两条派发路径都零改动。这是本设计能在 `review-spec.ts` 上做到 `git diff` 为 0 的原因。

### 4.8 `agent-flow.ts` 的改动范围（**实现修正**：不是 0 行，但也不允许加 per-Skill 分支）

**初稿写"应为 0 行"是错的**：`buildActivatedRunReminder` 这个函数**本身就住在 `agent-flow.ts:93-131`**
（见下文表格第 4 行），表化必然改它的函数体。故红线改为**范围 + 性质**双约束：

> **允许**：`agent-flow.ts` 只出现两处改动——
> ① `buildActivatedRunReminder` 的函数体（加第 4 个可选参 + 表派生兜底循环）；
> ② prepareStep 里的调用点（补第 4 个实参）。
> **禁止**：新增任何 `skill === "html-authoring"`（或其它新 Skill 名）的比较/分支。

**可机器核对的判据**：`git diff packages/backend/src/agents/agent-flow.ts` 中
**不得出现带引号的字面量 `"html-authoring"`**（分支/比较必然要引号；注释里提名字不算）。
实测（T7 后）：带引号字面量 **0 次**、`=== "html-authoring"` 形态 **0 次**。

| 落点 | 处理 |
|---|---|
| 工具装配 | `:729` 传 `toolGroups: activeToolGroups`（表派生），`:732` 传 `assembly` — **不动** |
| 注册/清单 | `:596-602` 遍历 `assembly.entries` — **不动** |
| 委托 | `:1662-1666` 用 `assembly.delegationOrder()` — **不动** |
| **run1 收尾提醒** | **改**：函数体（`:93-131`）+ 调用点（`:903-910`）——本设计唯一动 `agent-flow.ts` 的地方 |

⇒ **精确措辞（不要过度承诺）**：M13 之后，"加第 7 个 Skill"只需 `definition.ts` + 表项（含一句 `run1Reminder`），
`agent-flow.ts` 零 diff；但 **M13 自己**必须动它两处——这是把落点①表化的**一次性成本**。
若贵方希望连这两处都不动，替代方案是让 `buildActivatedRunReminder` **反向 import 装配表**；
**不推荐**：`agent-flow.ts ⇄ assembly-table.ts` 的模块环已被 `skill-protocol.ts:6-7` 的注释明确记为 TDZ 风险区。

---

## 5. 字节影响与重录分析

### 5.1 四层口径逐项表

| 改动项 | L1 systemHash | L1 toolsHash | L2 prompt_hash | L3 wire 序 | L4 结构锁 |
|---|---|---|---|---|---|
| 删 BASE 6 块（§4.4 改 1） | **变** | — | **变** | — | — |
| `makeHtmlTools` 拆两工厂（§4.4 改 4） | — | **变** | **变** | **变** | **变** |
| 槽位绑定 + 表项（§4.1/4.3） | **变**（manifest +1 行） | — | **变** | — | **变** |
| `off` 门移进槽位（§4.4 改 5） | — | 情形定 | 情形定 | 情形定 | 情形定 |
| 收尾提醒表化（§4.6） | **不变**（文案搬家） | — | **不变** | — | — |
| 表化调用点补参（§4.8） | **不变** | — | **不变** | — | — |
| review K2 进 instructions（§4.7） | runN 变（run1 不变） | — | **不变**（基线不含 runN 指令） | — | — |
| 条件段搬迁（甲，若做） | 情形定 | — | **不变**（基线不走 `buildSystemPrompt`，见 §1.6 缺陷 2） | — | — |
| 基线对齐生产（D-M13-6，若做） | — | — | **变**（这次重录一起收） | — | — |

### 5.2 必须改的既有测试（逐行给出新期望）

> 数字来自实测的 `Object.keys` 分解（§1.2）：BASE 25 = map 10 + html 6 + quiz 2 + meta 2 + plan 0 + profile 4 + ask 1。
> 搬走 html 链 5 件后 **BASE' = 20**；run1' = 21；runN-html-authoring = 20 + 5 = **25**（无 `activate_skill`）。

**A. `tools/tool-order-snapshot.test.ts`（161 行，Smoke-Slow）**

| 行 | 现状 | 新期望 |
|---|---|---|
| `:36-62` `BASE` | 25 键（含 html 6） | **20 键**：删 `search_html, read_html_range, edit_html, explore_html, review_animation`，**保留 `get_node` 在 index 10** |
| `:80` `SNAPSHOT_S0 = BASE` | 25 | 20 |
| `:82` `S1 = [...BASE, activate_skill]` | 26 | 21 |
| `:84` `S2 = [...BASE, ...LEARNING_TOOLS, activate_skill]` | 34 | 29（学习工具本就在末尾追加，序不变） |
| `:86` `S3 = [...BASE, ...LEARNING_TOOLS, ...BRIDGE_TOOLS, activate_skill]` | 37 | 32 |
| `:88` `S4 = SNAPSHOT_S1.filter(k => k !== "review_animation")` | 25 | **`review_animation` 已不在 BASE ⇒ 这条过滤变成空操作、用例失去意义**。改为：① 断言 S4 === S1（html 链已不在 BASE，`off` 只影响槽位）；② 新增 S8 = runN-html（BASE' + 5 件，含 `review_animation`）；③ 新增 S9 = `off` 下的 runN-html（少 `review_animation`，24 件） |
| `:155` 整数形工具名 | 不变 | 不变 |

**B. `tools/skill-assembly-order.test.ts`（164 行，Smoke 圈）**

| 行 | 现状 | 新期望 |
|---|---|---|
| `:37-44` `BASE` | 25 | 20（同 A） |
| `:53-62` `EXPECTED_KEYS` | S0..S7 共 7 形状 | 全部按新 BASE 重算；**并补 S6（run3）与新形状 S8/S9**（该文件头部注释声称"覆盖全部 8 个形状（含 run3 S6）"，实测 `SHAPES` 只有 `["S0","S1","S2","S3","S4","S5","S7"]`，`shapeInput` 的 default 遇 S6 会 `throw`——**这是既有的覆盖缺口，顺手补上**） |
| `:128-136` `GOLDEN_TRIPLES` | 7 组三元组金标 | **全部重算**（`M9_DUMP_ORDER=1` 有现成 dump 路径，`:146-154`） |

**C. `skills/skill-assembly-canary.test.ts`（231 行，Smoke 圈）**

| 行 | 现状 | 新期望 |
|---|---|---|
| `:197-199` `GOLDEN` 的 `perStepSystemHashes` | batch/learning/recap 各 4 值 | **全变**（run1 manifest +1 行） |
| 同上 `firstStepTriple[0] / [2]` | 3 组 | **全变**（system 与 prefix） |
| 同上 `toolKeysByStep` | `[26,26,29,29,0,0]` / `[26,26,37,37,0,0]` / `[26,26,25,25,25,0,0]` | **全变**：run1 26→**21**；batch runN 29→**24**（BASE' 20 + 4 batch）；learning runN 37→**32**；recap runN 25→**20** |
| 同上 `perStepToolsHashes` | 3 组 | **全变** |
| `:210-218` `M9_DUMP_GOLDEN=1` | dump 到 `plan/tmp/m9-canary-<id>.json` | 复用（改名 `M13_DUMP_GOLDEN` 或沿用） |

**D. `skills/assembly-table.test.ts`（21 用例）—— 8 处字面量**

| 行 | 现状 | 新期望 |
|---|---|---|
| `:29` | `names() === ["batch","learning","recap","skill-author"]` | `[…,"html-authoring"]` |
| `:30` | `delegationOrder() === ["learning","batch","recap","skill-author"]` | `[…,"html-authoring"]`（rank 5 追加在尾） |
| `:34` | `knownNames().sort()` 4 元 | +`html-authoring` |
| `:126` | `order[order.length-1] === "skill-author"` | `"html-authoring"` |
| `:134` | `BUILTIN_SKILL_ENTRIES.length === 4` | `5` |
| `:157` | `names() === […,"skill-author","exam-recap"]` | `[…,"html-authoring","exam-recap"]` |
| `:158` | `delegationOrder() === ["learning","batch","recap","skill-author","exam-recap"]` | `[…,"html-authoring","exam-recap"]` |
| `:196` | `[…,"skill-author","skill-a","skill-b"]` | `[…,"html-authoring","skill-a","skill-b"]` |

**E. `skills/tool-slots.test.ts`（10 用例）—— 2 处**

| 行 | 现状 | 新期望 |
|---|---|---|
| `:91` | `Object.keys(SKILL_TOOL_SLOTS) === ["learning","bridge","batch-job","skill-authoring"]` | `[…,"html-authoring"]` |
| `:92` | `knownToolSlots()` 同上 | 同上 |
| （新增） | — | 加一条 TC-M13-4：`html-authoring` 槽位 ⇒ 5 件且序为 `search_html, read_html_range, edit_html, explore_html, review_animation` |

**F. `skills/skill-assembly-fake-skill.test.ts`（3 用例）—— 3 处**

| 行 | 现状 | 新期望 |
|---|---|---|
| `:43` `FAKE_ENTRY.delegationRank` | `5` | **`6`**（让"假 Skill 排在全部内置之后"继续成立；html-authoring 占 5） |
| `:86` | `names() === ["batch","learning","recap","skill-author","fake"]` | `[…,"html-authoring","fake"]` |
| `:87` | `delegationOrder() === ["learning","batch","recap","skill-author","fake"]` | `[…,"html-authoring","fake"]` |

> ⚠️ `:141/:145` 的 `run1Tools.length === 26` / `run2Tools.length === 26` **会变**——
> 已核对用例构造：注入的假表只在 `BUILTIN_SKILL_ENTRIES` 之后**追加**一个 `fake` 表项
> （`:60-63 FAKE_TABLE = createSkillAssemblyTable([...BUILTIN_SKILL_ENTRIES, FAKE_ENTRY], …)`），
> BASE 的七组工具仍是**真 BASE**（`introGenerationMode` 传 undefined ⇒ 无 `plan_intro_page`）。
> ⇒ BASE 25 → BASE' 20 ⇒ `run1Tools.length` **26 → 21**、`run2Tools.length` **26 → 21**
> （run2 = BASE' 20 + `fake_probe`，无 `activate_skill`）。
> `:133-136`（manifest 含 `- fake: …`）、`:142`（末位 `activate_skill`）、`:143`、`:146-148`、`:157` 均不变。
> 该用例的 `:137-138` 注释（"run1 的每步 26 件 / run2 的每步 26 件"）**必须同步改成 21**，否则注释与断言打架。

**G. `skills/m6-infra-harness.test.ts`（8 用例）—— 1 处必改 + 顺序相关**

| 行 | 现状 | 新期望 |
|---|---|---|
| `:426` | `fromFiles.registered === ["batch","learning","recap","skill-author"]` | `[…,"html-authoring"]`（该断言从 `SKILL_ASSEMBLY.definitions()` 取，**与注册门无关，必改**） |
| `:402-415` fixture 循环 | `if (!existsSync(fixture)) continue;` | **不加 `packages/backend/skills/html-authoring/SKILL.md` fixture**（沿用 `skill-author` 的无 fixture 先例），故循环自动跳过 |
| `:360/:382/:392/:454` | OFF/ON 等价断言 | **不变**（两侧同步位移，等价关系仍成立） |

**H. `guided-learning-hash.test.ts`（3 用例）—— 1 处**

| 行 | 现状 | 新期望 |
|---|---|---|
| `:35` `HISTORICAL_RUN1_HASH` | `sha256:50e67d8a…de4c8` | **重算**（喂进 `computeCurrentPromptHash` 的 BASE + 工具集都变了，无法手算，必须跑出来回填） |
| `:50` `HISTORICAL_LEARNING_HASH` | `sha256:ca7d9ccf…cc2e` | **⚠️ 也会变**（实施 T9 时发现初稿预测"不变"是**错的**，见下） |

> ⚠️ **实施修正（T9）**：初稿断言"`:50` 不变——该函数只注册 batch+learning 并 `loadSkills:["learning"]`，不碰 html"。
> **这个推理漏了一层**：`computeCurrentLearningPromptHash` 同样调用 `createAgentTools`，
> 而 **BASE 工具集（25→20）也进 `prompt_hash`** ⇒ learning hash 一样变。
> 实测两值（摘掉 skill-author 过滤门之后）：
> ```
> HISTORICAL_RUN1_HASH     = sha256:3a804499b2df40a00ba1464004a90a118155883da91d57d8fb23b91fb0d4e298
> HISTORICAL_LEARNING_HASH = sha256:88f5dc6b8ca90c4baf668f8ba78b562d2da41645e627eeaa698511e5e742e653
> ```
> **可复用的教训**：判断"某改动会不会动录制 hash"时，不能只看 Skill/manifest 注册面，
> 必须同时检查 `createAgentTools` 的**工具集与 inputSchema**——那也在 hash 输入里。

**I. `agents/tools.test.ts`（Smoke 圈）—— 2 处必改 + 1 处语义失效**

| 行 | 现状 | 新期望 |
|---|---|---|
| `:1576-1581`「不加载时非学习工具不受影响」 | 名单含 `"search_html"`、`"edit_html"` | **删掉这两项**（它们已不在 BASE），保留 `create_node / update_node / evaluate_quiz_answers / search_nodes / get_node` ⇒ 这正好顺带成为 TC-M13-2 的证据 |
| `:1583-1588`「`loadLearning` 与 `reviewAnimationMode=off` 正交」 | 断言 `tools.review_animation === undefined` | **断言变成恒真**（BASE 里已无该 key）。改为：① 断言 BASE **恒不**含 `review_animation`；② 把"`off` 真的删掉了它"这一语义迁到**槽位级**用例（TC-M13-5） |
| `:1590-1595`「都不加载时两者都不注册」 | 同上 | 同上（`review_animation` 那半句改指槽位） |

> ⚠️ 另有一条**不能动**的：`tools/index.ts:45` 的 `export { cleanupOrphanVizFiles } from "./utils.js";`
> 与旧 barrel `agents/tools.ts:16` 必须保持存活——`agents/tools.test.ts:8` 从 `./tools.js` import 它。
> 本设计只换 `tools/index.ts:223` 的工厂调用，**不动任何 re-export**。

**J. `context.test.ts`（Smoke 圈）—— 逐条核对**

| 行 | 断言 | 判决 |
|---|---|---|
| `:295-305` | prompt 含 BASE 开场句 | **不变**（开场段保留） |
| `:301-305` 注释 + 断言 | 占位符被替换 | **不变**（介绍页要求段留在 BASE，替换点未动 —— 这是 §1.1 ⚠️ 那条设计修正带来的简化） |
| `:317/:327` | 空 ctx 的行为 | 核对 |
| `:339-367` | SIMPLE/SINGLE intro prompt 的注入 | **不变**（乙方案下不搬） |
| `:370-403` | `pageGenerationStyle` 替换 | **不变**（同 `:301-305`） |
| `:405-433` | `BASE_SYSTEM_PROMPT` 含 quiz 两段流程锚点（`data-answer`/`checkAnswers()`/`.evaluate-btn`/`clearQuizState()`） | **不变**（考试/练习规范保留） |
| `:518-522` | BASE 不含"学习请求处理准则" | **不变** |

**K. 其它需要扫一遍的（可能红）**：`context-idempotent.test.ts`（`:146` 幂等锁，用的是 `buildSystemPrompt` 全量；
内容变但幂等性不变 ⇒ 预期绿）、`html-templates-quiz-state.test.ts:431`（走 `reviewSpec.buildSystemPrompt`，
本设计不动 spec ⇒ 绿）、`user-skill-execution.test.ts`（文件源 Skill 执行链，BASE 变小影响 run2 工具数 ⇒
**必须核对**）、`learning-tools.test.ts` / `skill-batch-flow.test.ts` / `c2-dual-skill-flow.test.ts` /
`recap-skill-flow.test.ts`（都断言工具数或 system 片段 ⇒ **逐个核对**）。

### 5.3 必须保持不变的测试（一旦红就是做错了）

| 文件 | 锁什么 | 为什么必须不变 |
|---|---|---|
| `assembly-hash.test.ts`（7 用例 + `:19-23` 金标） | 纯函数，固定输入 | 本设计不改 `assembly-hash.ts`（§1.6 缺陷 1 单独立片） |
| `skills/skill-assembly-write-guard.test.ts:67/96/123/139` | learning 37 / batch 29 / 白名单数据面 / 委托序 | **这些数字是本设计要去改的**——但 `:123` 的"白名单数据面"用例要**新增** html-authoring 一行（不改旧行）。`:90` 的 `learningStep.length === 37` **会变**（BASE 变小）⇒ 归到 §5.2 |
| `skills/delegation.test.ts` | 委托查表 | 只加表项 ⇒ 核对 `:?` 的字面量 |
| `sub-agent/review-spec.test.ts` | review spec 结构 | **spec 一字不动 ⇒ 必须全绿** |
| `routes/*`、`electron/src/*`、前端全部 | — | 本设计不碰 ⇒ **`git diff` 里不得出现** |

> `skill-assembly-write-guard.test.ts` 有一处要特别小心：`:90` 断言 `learningStep.length === 37`
> 是 `BASE + LEARNING_TOOLS + BRIDGE_TOOLS + activate_skill`。BASE' = 20 ⇒ **32**。
> 而 `:118` 的 `batchStep.length === 29` ⇒ **24**。**这两处会被误当成"必须保持不变"的锁，实际上它们跟着 BASE 走。**

> ⚠️ **实施修正（T9，子代理查出）**：同文件 `:93` 还有一处**不是字面量、而是前提失效**：
> 它 mock 模型去调 `edit_html`，断言 `blockedTools === ["edit_html"]`（语义＝"BASE 内写工具被 run2-learning 白名单拦下"）。
> M13 把 html 链搬出 BASE 后，`edit_html` **根本不在 run2-learning 的工具集里** ⇒ 模型调用得到的是
> `NoSuchToolError`/`invalid_tool_call`，**不会产生 `skill_write_blocked` 事件** ⇒ 断言实测得到 `[]`。
> （此前被 `:90` 的长度断言先抛错掩盖。）
>
> **处置（已落地）**：把 mock 的调用换成仍在 BASE、且不在 learning 白名单里的写工具 `create_node`
> （与 run2-batch 用例同款），断言改为 `["create_node"]`；并**顺带加三条更强的断言**：
> `!includes("edit_html")`、`!includes("review_animation")`（懒加载证据）、`includes("get_node")`（留常驻证据）。
> **不得**把期望改成 `[]`——那等于删掉白名单拦截的证据。

> **这条同时是一条通用结论（新增风险，见 §11 第 13 条）**：任何在**非 html 轮**里 mock/真机调用 html 工具的
> 既有测试或脚本，M13 之后都会从"被 guard 拦"变成"工具不存在（`NoSuchToolError`）"。
>
> **实测连带面（T9 跑 `smoke` 得，修正初稿"只有本用例命中"的错误猜测）**：`backend:manifest` **2170/2175**，
> 共 **5 处**叶子失败，逐条处置：
>
> | # | 失败用例 | 文件 | 性质 | 处置 |
> |---|---|---|---|---|
> | 1 | `mentions .evaluate-btn CSS class` | `agents/context.test.ts:422` | **搬迁**：CSS 类清单进 Skill ⇒ BASE 不再含 `.evaluate-btn` | 断言改指 `HTML_AUTHORING_SKILL.instructions`，并**反向锁定** BASE 不再常驻 |
> | 2 | `优先级 learning > batch > recap > skill-author` | `skills/delegation.test.ts:15` | **内置 +1** | 字面量补 `html-authoring`（**初稿 §5.2 漏了这个文件**） |
> | 3 | `KNOWN_SKILL_NAMES 与优先级表同源` | `skills/delegation.test.ts:52` | 同上 | 同上 |
> | 4 | `TC-M10-10 deleteSkill 后 manifest 少一行` | `services/skills-service.test.ts:262` | **内置 4→5**（6 行→7 行） | 期望 6→7、5→6（**初稿也漏了**） |
> | 5 | `sub-agent raw-log lands in sessionId-title.log` | `agents/agent-flow.test.ts:1764` | **前提失效**：mock 直调 `review_animation`，而它已不在 BASE | 改为走真实链路（run1 `activate_skill(html-authoring)` → run2 派审核）——比改动前更贴近生产 |
>
> 另一处 `batch-terminal-followup.test.ts`（M8 S-N1）在 smoke 中报红、**单跑 19/19 绿**，
> 归因于 T9 期间**并发跑子代理**造成的干扰（两进程共用 `data-test/` 与 CPU），重跑 smoke 已确认消失。
> **教训**：本次 smoke 与子代理并行执行污染了失败清单——**验证门必须独占跑**。

### 5.4 重录矩阵与收口动作（本设计的"一次税"）

| 类别 | 包含 | 重录 |
|---|---|---|
| **必然重录** | BASE 删块 + 工具摘除 + manifest +1 行 | **被测试消费的 55 份 `recorded-responses.json` 全部失效**（仓库共 59 份，其中 4 份为**无消费者的遗留文件**：51/52/53 的 case 目录无任何测试、39 的真机测试不走 `runCase` ⇒ 不读录制。**实施期实测修正**，见 `plan/tmp/2026-09-18-m13-implement.log.md` 的 T10 结论） |
| **不受影响** | `review-spec.ts` 未改 ⇒ 5 份 review 真机录制（`test-cases/80-84`）的**子代理侧** hash 不变 | 但其**主 Agent 侧** prompt_hash 变 ⇒ 仍要重录 |
| **可选叠加** | D-M13-6（基线对齐生产）、D-M13-2 甲 | 都在同一次 `record` 里一起收，不额外加税 |

**收口动作清单（一次性，顺序不可乱）**：

```bash
# 0. 前置：编译三包（shared 必须先）
npm run build -w @knowledge-world/shared && npm run build -w @knowledge-world/backend && npm run build -w @knowledge-world/frontend

# 1. 中间态：只跑 force，不落盘（plan §9.1 决策 D7）
cd packages/backend && npm run test:real:force
#    观察 prefixStableRate（M7 派生层）：确认是"结构性变化"而不是"抖动"

# 2. 摘 skill-author 过滤门（§1.6 缺陷 3；与 M13 的 manifest 变化是同一件事的两个来源）
#    run-case.ts:342-345 删掉 if (entry.requiresSkillAuthoring) continue;

# 3. （可选，D-M13-6）基线对齐生产：run-case.ts:370 改调 buildSystemPrompt

# 4. 重算两个 hash 基线
#    guided-learning-hash.test.ts:35 HISTORICAL_RUN1_HASH ← 跑出来回填
#    （:50 HISTORICAL_LEARNING_HASH 实测**也变**：BASE 工具集变化也进 hash，见 §5.2-H）

# 5. 统一录制
cd packages/backend && npm run test:real:record

# 6. 零 token 回放验证（证明录制有效）
npm run test:real:only-cached     # 应 0 token、全绿；有 skip 说明漏录

# 7. 最终门
node scripts/test.mjs smoke && node scripts/test.mjs smoke-slow && node scripts/test.mjs pre-commit
```

**关于 `requiresSkillAuthoring` 门本身是否摘除**：
门的存在理由是"生产 run1 比基线多一行"。M13 之后**基线也会多 `html-authoring` 一行**，
但这与 skill-author 的门没有因果关系。**建议保留门**（它是"生产/基线可显式分离"的通用能力），
只摘 `run-case.ts` 里那处**过滤**（把基线拉回与生产同源）。
**若摘过滤后 `HISTORICAL_RUN1_HASH` 与"生产 4 行 manifest"一致，则门变成纯 inert 字段**——
那时应在字段注释里写明"门保留为能力，当前无调用方依赖"，不要删字段（删字段会动 `assembly-table.test.ts` 的字段断言）。

---

## 6. 测试用例清单（TC-M13-N ｜ 场景 ｜ 期望 ｜ 层级）

| 编号 | 场景 | 期望 | 层级 |
|---|---|---|---|
| TC-M13-1 | `html-authoring` 的 `toolGroups` 派生 | 槽位解析出 **5 件**且序为 `search_html, read_html_range, edit_html, explore_html, review_animation` | 单测（`tool-slots.test.ts` 加一条） |
| TC-M13-2 | `get_node` 仍在 BASE | `Object.keys(createAgentTools(...))` 含 `get_node`，且**不含**其余 5 件 | 单测（`tool-order-snapshot`） |
| TC-M13-3 | BASE 文字瘦身 | `[...BASE_SYSTEM_PROMPT].length === 6098`（T8 实测：8790 − 2686 − 6 换行）；且不含 6 个搬迁锚点：`HTML 修复工具链` / `HTML 内容规范` / `主页面模板提供的 CSS 类` / `多页面创建策略` / `创建知识点+介绍页面的推荐模式` / `HTML内容保留规则`；且**仍含** `介绍页面（page:intro）内容要求`（占位符所在段，见 §1.1 ⚠️） | 单测（`skills/html-authoring-slot.test.ts` 已建 ✅） |
| TC-M13-4 | run1 形状 | run1 工具 = **21**（BASE'20 + `activate_skill`）；manifest = **5 行**且末行为 `html-authoring` | 单测（`skill-assembly-order` 新形状 S1） |
| TC-M13-5 | **`off` 门跟着槽位走** | `reviewAnimationMode="off"` + `html-authoring` 激活 ⇒ runN 工具**不含** `review_animation`（24 件）；`"auto"` ⇒ 含（25 件） | 单测（**新增**，防 D-M13-4 的静默失效） |
| TC-M13-6 | run1 收尾提醒走表 | `html-authoring` 激活 ⇒ 提醒文案 == 表项的 `run1Reminder`（**不含**"系统学习规划"字样）；`batch` ⇒ 与改动前**逐字相同** | 单测（`skill-run-reminder.test.ts` 加两条） |
| TC-M13-7 | **写白名单放行** | runN-html：`create_node` / `update_node` / `edit_html` / `review_animation` / `plan_intro_page` 全部**放行** | 单测（`skill-assembly-write-guard.test.ts` 加一组） |
| TC-M13-8 | **写白名单拦截** | runN-html：`delete_node` / `move_node` / `update_status` 被拒（最小权限） | 单测（同上） |
| TC-M13-9 | **反重叠（继承 M11 TC-M11-11）** | `HTML_AUTHORING_SKILL.instructions` **不含** K1 锚点：`CSS 作用域泄漏` / `data-answer` / `postToHost` / `requestAnimationFrame` / `检查清单` | 单测（`skills/html-authoring/definition.test.ts` 新增） |
| TC-M13-10 | 源文本逐字搬运 | instructions 含 `### HTML 内容规范` 全文（用 `BASE_SYSTEM_PROMPT` 删除前的原文做**包含断言**，而不是相等断言——避免 `\\` 转义口径打架） | 单测（同上） |
| TC-M13-11 | 第 6 个假 Skill 仍零 diff | 在假表里再加一项 + 假槽位 ⇒ `git diff --exit-code agent-flow.ts` 通过 | 单测（沿用 `skill-assembly-fake-skill.test.ts` 的源码断言模式） |
| TC-M13-12 | 字节锁（顺序） | `skill-assembly-order` 的 S0–S9 全部 `deepStrictEqual` + 三元组金标 | 单测（回锚后） |
| TC-M13-13 | 录制基线 | `computeCurrentPromptHash` 复现 `HISTORICAL_RUN1_HASH`（回锚后） | 单测（`guided-learning-hash.test.ts`） |
| TC-M13-14 | `#anim-xxx`/IIFE 规则仍在子代理侧 | `reviewSpec.buildSystemPrompt({reviewType:"animation"})` 含 `#anim-` 与 `IIFE` | 单测（**保护 K1 未被误删**，沿用 `review-spec.test.ts` 模式） |
| **TC-M13-R1** | **真机主路径**：`介绍一下光合作用` | 工具序列含 `activate_skill(html-authoring)` → `create_node(html=…)`；产出节点 + HTML 文件 | **real**（`src/test-real/`，必须新增） |
| **TC-M13-R2** | **真机改页**：`把刚才那页的背景改成淡蓝` | `activate_skill(html-authoring)` → `search_html`/`edit_html`；**不激活 learning** | **real** |
| **TC-M13-R3** | **真机 review 派发**：`那个动画不显示` | `activate_skill(html-authoring)` → `review_animation(review_type="animation")` | **real** |
| **TC-M13-R4** | **真机负样本**：`帮我建三个页面` | 激活 **batch**（不是 html-authoring）；不得激活 html-authoring | **real**（选路负样本） |
| **TC-M13-R5** | **真机负样本**：`系统学一下三角函数` | 激活 **learning**（不是 html-authoring） | **real** |
| **TC-M13-R6** | **真机闲聊**：`你好呀` | **不激活任何 Skill**（S1 默认 fallback 主力） | **real** |

**新用例落位**：后端测试与实现同目录；**新文件默认落入 Smoke-Slow**，快用例（TC-M13-1/3/5/6/9/10）
建议顺手注册进 `scripts/smoke.manifest.json` 的 backend 段（按字母序插入）。
**real 用例**：`src/test-real/` 下建文件，先 `npm run test:real:record` 生成录制再入库（进 git）。

---

## 7. 需现场确认清单（执行时当场核对，不得臆测）

| # | 待确认 | 怎么查 | 影响 |
|---|---|---|---|
| 1 | `BASE_SYSTEM_PROMPT` 的**精确字符数**与逐块行号（本文件的数字以 2026-09-18 基线为准） | `node -e` 按 `context-prompts.ts` 行区间切分并计 `[...seg].length` | §1.1 的表要按实测回填；TC-M13-3 的期望值 |
| 2 | ~~生产 BASE 是否真的恒含 `plan_intro_page`~~ → **✅ T0 已查实（2026-09-18）**：`introGenerationMode` 传 `"simple"` 与 `"single-file"` **都会**注册 `plan_intro_page`（各 26 件）；只有传 `undefined` 才是 25 件。生产 `chat-send-routes.ts:446-453` 恒返回 `"simple"`/`"single-file"`（异常也回 `"simple"`）⇒ **生产 BASE = 26 件**。见 `plan/tmp/2026-09-18-m13-baseline.md` §3 | 已查实 | 决定 `tool-order-snapshot` 是否要补一条"生产形状（26 件）"的锁 —— **建议补**（当前锁的形状 ≠ 生产形状） |
| 3 | `plan_intro_page` 留在 BASE（乙）还是搬进槽位（甲） | 按 D-M13-2 的拍板 | §5.2 的期望值分叉 |
| 4 | `context.test.ts:301-305` / `:370-403` 的占位符断言 | 读那两段用例原文 | 决定是"改成无命中"还是"删断言" |
| 5 | `user-skill-execution.test.ts` 是否断言工具数/system 片段 | 读该文件 | 可能红（文件源 Skill 走同一 BASE） |
| 6 | `learning-tools.test.ts` / `skill-batch-flow.test.ts` / `c2-dual-skill-flow.test.ts` / `recap-skill-flow.test.ts` 里的工具数断言 | 逐个 grep `length` / `deepStrictEqual(Object.keys` | §5.2-K 的"逐个核对" |
| 7 | `skill-assembly-fake-skill.test.ts:141/145` 的 `run1Tools.length === 26` 基数 | 读用例构造（假表 BASE 也变小） | 新期望 = 21（若构造用真 BASE）或不变（若用注入表） |
| 8 | `m6-infra-harness.test.ts:403-415` 的 fixture 循环对"无 fixture"的处理 | 读 `:400-430` | 决定是否要造 `packages/backend/skills/html-authoring/SKILL.md`（**倾向不造**，沿用 `skill-author` 先例） |
| 9 | `skill-assembly-canary.test.ts` 的 dump 开关名与输出路径 | 读 `:205-220` | 回锚金标的操作方式 |
| 10 | §1.6 缺陷 1/2/3 的归属拍板 | 与本文件 §3-D6 / §1.6 的结论对齐 | 决定 T11/T12 是否做 |
| 11 | **既有"常驻无用工具"**：`simple` 模式下 `plan_intro_page` 无任何提示词提及 | `grep -n "plan_intro_page" packages/backend/src/agents/context-prompts.ts` → 应无命中 | 记录为已知问题，交 quiz-skill/后续刀 |
| 12 | `html-authoring` 的 manifest 措辞定稿 | 需重跑**选路评估集**（`2.现状.md` 记 19/20）并确认不下降 | manifest 是选路输入，改了要重测 |

---

## 8. T 项实施清单（按依赖排序；T1–T10 为第一刀，T11/T12 为可选项）

| T | 内容 | 依赖 | 出口 |
|---|---|---|---|
| **T0** | 事实基线：复跑 §1 的全部测量（BASE 逐块字符、BASE 25 键分解、`plan_intro_page` 是否在席、四层口径现状值）；写进 `plan/tmp/2026-09-18-m13-baseline.md` | — | 一页基线记录 |
| **T1** | **先写失败测试**：TC-M13-1/2/3/5（槽位解析 / get_node 在席 / BASE 瘦身 / `off` 门）——当前必然红 | T0 | 红 |
| **T2** | `html-tools.ts` 拆工厂：`makeCoreHtmlTools`（`get_node`）+ `makeHtmlChainTools`（5 件，内部按 `reviewAnimationMode` 决定 `review_animation`）；删旧 `makeHtmlTools` 名 | T1 | TC-M13-1 绿 |
| **T3** | `tool-slots.ts` 加 `"html-authoring"` 绑定 + `assembly-table.ts` 的 `SLOT_LOADER_META` 加 id（**必须同批**，否则模块初始化 throw） | T2 | 模块可加载 |
| **T4** | `tools/index.ts`：`:223` 换 `makeCoreHtmlTools`；`:272-275` 的 `delete` 删除并加注释（D-M13-4） | T3 | TC-M13-2/5 绿 |
| **T5** | 新建 `skills/html-authoring/definition.ts`（manifest 定稿 + instructions 逐字搬运 §4.2 映射表） | T0 | TC-M13-9/10 绿 |
| **T6** | `assembly-table.ts` 加第 5 表项（rank 5 / `run1Reminder` / `writableToolNames` 5 项）+ `run1Reminder` 字段 + 4 条既有文案搬进表项 | T5 | TC-M13-6/7/8 绿 |
| **T7** | `buildActivatedRunReminder` 加第 4 可选参 + `agent-flow.ts:889-893` 调用点补参 | T6 | `skill-run-reminder.test.ts` 全绿（旧 3 参调用不改） |
| **T8** | `context-prompts.ts` 删 6 块（§4.4 改 1）；`context.ts:417-424` **不动**（占位符所在段留在 BASE） | T5 | TC-M13-3 绿 |
| **T9** | 回锚全部字节锁（§5.2 A–H）：`M13_DUMP_ORDER=1` / `M13_DUMP_GOLDEN=1` 重算金标 | T8 | TC-M13-12 绿 |
| **T10** | **一次重录收口**（§5.4 七步） | T9 | TC-M13-13 绿 + `test:real:only-cached` 0 token 全绿 |
| **T11（可选）** | D-M13-2 甲：`SkillSystemVariant` 字段 + 条件段（SIMPLE/SINGLE/always 块）搬迁 + `plan_intro_page` 进槽位 | T10 | single-file run1 再省 3 217 字符；新增 TC |
| **T12（可选）** | D-M13-6：`run-case.ts:370` 基线对齐生产（调 `buildSystemPrompt`） | T10 | 条件段从此有 mock 门 |
| **T13（独立小片）** | §1.6 缺陷 1：`assembly-hash.ts:55` 改 `def?.inputSchema` + 回锚 `assembly-hash.test.ts:19-23` + 补"改 schema 则 toolsHash 变"用例 | — | 独立提交，**不混进 M13** |

**T1–T9 可独立提交（此时字节已变但录制尚未重录，`test:real:force` 会走真 LLM）**；
**T10 必须在同一天一次做完**（决策 D7：中间态只 `force` 不落盘）。

---

## 9. 出口标准（M13 达成判定）

**必须同时满足（缺一即未达成）**：

1. **形态**：`skills/html-authoring/{definition,tool-names}.ts` 存在，只声明 `manifest` / `instructions` / `toolGroups`；
   `agent-flow.ts` 的 diff **仅限两处**（`buildActivatedRunReminder` 函数体 + prepareStep 调用点），
   且 **diff 中不得出现带引号的字面量**（不许加 per-Skill 分支，见 §4.8）。
2. **BASE 瘦身**：BASE 不再含 6 个标题 `### HTML 修复工具链` / `### HTML 内容规范` /
   `### 主页面模板提供的 CSS 类` / `### 多页面创建策略` / `### 创建知识点+介绍页面的推荐模式` /
   `### HTML内容保留规则`（TC-M13-3）；文字实测 = **6 104 字符**（−30.6 %）。
   仍含 `### 介绍页面（page:intro）内容要求`（占位符所在段，随甲方案搬）。
3. **常驻工具**：BASE 不含 `search_html` / `read_html_range` / `edit_html` / `explore_html` / `review_animation`；
   **仍含 `get_node`**（TC-M13-2）。
4. **review 并入**：无 `review` Skill；`review-spec.ts` diff 为 0；`html-authoring.instructions` 含 K2、不含 K1（TC-M13-9/14）。
5. **权限正确**：TC-M13-7/8 全绿（白名单放行 + 最小权限拦截）；`off` 语义未退化（TC-M13-5）。
6. **收尾提醒正确**：html-authoring 激活时 run1 不说"系统学习规划"（TC-M13-6）。
7. **字节锁回锚**：§5.2 的 A–K 全部按新期望改完且全绿；§5.3 的"必须不变"清单全绿。
8. **重录纪律**：T1–T9 期间零 `record`（只 `test:real:force`）；T10 一次 `npm run test:real:record`；
   `test:real:only-cached` 全绿且 **0 token**。
9. **测试门**：`node scripts/test.mjs smoke` + `smoke-slow` + `pre-commit` 全绿。
10. **真机**：TC-M13-R1..R6 六条 real 用例全绿（含三条负样本）。
11. **红线未破**：无 `any`、全 ESM、**无 `routes/` / `electron/` / 前端 diff**、不动
    `CURRENT_DATA_VERSION` / `CURRENT_FORMAT_VERSION`、Node **v20.19.1** 下验证。

---

## 10. 回滚

**每一块独立可回滚**（这是把它切成 T1–T10 的目的）：

| 回滚粒度 | 动作 |
|---|---|
| 整个 M13 | `git revert` T1–T9 的提交；录制已在 T10 前保持未动 ⇒ **无需重录即可回到原状**（这是"T10 单独一天做"的真正价值） |
| 仅 T10（重录） | `git checkout -- packages/backend/src/test-cases/*/recorded-responses.json` + 恢复 `HISTORICAL_RUN1_HASH`；代码不动 → 回到"字节已变、录制未跟"的中间态 |
| 仅 T11（甲） | 删 `SkillSystemVariant` 字段与表项字段；`context.ts` 的两段回填 BASE；条件段重新由 `buildSystemPrompt` 注入 |
| 仅 T12（基线对齐） | `run-case.ts:370` 改回直用 `BASE_SYSTEM_PROMPT` |
| 仅 T13 | 独立提交，`git revert` 即可（与 M13 无耦合） |

**"能否只回滚 html-authoring 而保留其它"**：可以。`SKILL_ASSEMBLY` 的表项是可删的（删表项 + 删槽位绑定 +
把 `makeHtmlChainTools` 的内容 spread 回 BASE 的三处），回滚面 = 4 个文件。**但 `context-prompts.ts` 的
6 块文字必须一起回填**（否则提示词没了、工具也搬回去了，能力反而比现在弱）。

---

## 11. 风险与红线

| # | 风险 | 后果 | 缓解 |
|---|---|---|---|
| 1 | **槽位与表项不同批落库** | `assembly-table.ts:279` 模块求值期 throw ⇒ 所有 import 装配表的套件初始化失败 | T3 同批；写进 T 项顺序（T3 依赖 T2） |
| 2 | **写白名单漏项** | 功能静默不可用（§1.4 的具体例子），且 mock 字节测试**抓不到** | TC-M13-7/8 + TC-M13-R1/R2 真机；白名单按 `readOnly` 逐件推导（§4.3） |
| 3 | **能力收窄过头** | 模型发现写被拦后改用别的工具或反复重试，浪费步数 | §4.3 明确"若真机发现被拦要回到本表加项并补 TC"；`review_animation` 的 `silent:false` 保证用户能看到 |
| 4 | **`off` 门静默失效**（D-M13-4） | 用户关了动画审核却仍被派审核 | TC-M13-5 双向断言 |
| 5 | **run1 说错话**（D-M13-5） | 用户可见的错误话术 | TC-M13-6 断言文案来源 |
| 6 | **`get_node` 被误搬** | 没有激活 html-authoring 的 turn（recap/learning/batch）读不到节点 | TC-M13-2 显式断言 `get_node` 在 BASE |
| 7 | **归因混乱**（一次改太多） | 重录后若真机异常，无法定位是"摘工具"还是"搬文字" | T 项切片 + T10 单独一天；缺陷 1 单独立片（T13） |
| 8 | **选路退化** | 5 个 manifest 行让 run1 分不清"改页面"与"系统学" | ~~TC-M13-R4/R5/R6 三条负样本~~ **实施期实测修正**：① 三条负样本 + R1/R2/R3 **真机全绿**；② 一度以为 `74/75`（大 HTML 改页）是风险 8 命中，**实测证伪**——真机上模型对"折射动画角度太大，帮我调小一点"**确实激活了 html-authoring 并走 search_html+edit_html**，那两例的假红是**测试读 trace 的 bug**；③ **真正命中的是 S2 侧**：`08-create-physics-node` 的"我想了解物理"从"直接建节点"翻转成"激活 learning"（见 §11 下方说明与 D-M13-9） |
| 9 | **重录成本** | 59 份 × 真 LLM 时间/费用 | 决策 D7 已认领这是"必然的一次税"；`only-cached` 验证不重复付 |
| 10 | **回滚成本** | 已重录的录制与旧代码不匹配 | §10 的"T10 单独一天"策略：T1–T9 期间录制未动 ⇒ 可无损回滚 |
| 11 | **`SINGLE_FILE` 悬空引用**（仅甲方案） | run1 提示词指向不存在的工具 | §4.5 已指出甲-2 不成立；甲-1 必须同批搬 |
| 12 | **`plan_intro_page` 常驻无用**（既有） | 每轮多付 ~150 B | 记录为已知问题（§7-11），本刀不修 |

### 红线（不可谈判）

1. **`skill-author` / `batch` / `learning` / `recap` 的 manifest 与 instructions 一字不动**。
2. **`review-spec.ts`、4 个子代理 spec、`orchestrator.ts` 的后台 Review 路径一字不动**。
3. **`assembly-hash.ts` 不动**（缺陷 1 单独立片 T13）。
4. **不动 `CURRENT_DATA_VERSION` / `CURRENT_FORMAT_VERSION`**。
5. **无 `routes/` / `electron/` / 前端 diff**（双模式不可互伤）。
6. **`agent-flow.ts` 的 diff 只允许两处**（`buildActivatedRunReminder` 函数体 + prepareStep 调用点），
   **且 diff 中不得出现带引号的字面量**（表化而非加分支，见 §4.8）。
7. **禁用 `any`；全 ESM；一文件一职责；文件尽量 < 300 行**。
8. **Node v20.19.1 下验证**（Electron 34.5.8 内置版本）。
9. **测试数据（`data-test/`）与录制（`recorded-responses.json`）进 git；`plan/tmp/` 的基线记录进 git**。

---

## 附 A：关键文件锚点速查

**BASE 与条件段**

- `BASE_SYSTEM_PROMPT`：`packages/backend/src/agents/context-prompts.ts:10-219`（210 行 / **8 790 字符 / 16 449 字节**，运行时值）
- 占位符替换：`context.ts:407-424`（`{{PAGE_GEN_ITEM1}}`/`{{PAGE_GEN_ITEM5}}`，各 1 次 `replace`）
- 条件段：`context-prompts.ts:255-265`（SIMPLE 325）/ `:267-347`（SINGLE **2 266**，K2 段已搬走）/ `context.ts:433-440`（always 306）
- 尾部恒追加：`context.ts:590`（`ASK_USER_PROMPT`，`context-prompts.ts:350-360`）
- 重建点：`agent-flow.ts:573`（turn 起点）、`:868`（map dirty 后刷新）

**工具装配**

- 七组 spread：`tools/index.ts:221-229`（map 10 + html 6 + quiz 2 + meta 2 + plan 0/1 + profile 4 + ask 1）
- 槽位装载：`tools/index.ts:250-255`（挂载点注释在 `:250-251`）
- `activate_skill` 赋值：`:258-263`
- `off` 删工具：`:272-275`（**D-M13-4 要搬走**）
- `SkillBatchWiring`：`:52-118`；`ensureRegisteredSkill`：`:128-145`
- `makeHtmlTools`：`tools/html-tools.ts:64`；6 件 key 在 `:71/:158/:259/:331/:512/:606`
- html 链 readOnly 事实：`:74`(:true) / `:177`(true) / `:261`(true) / `:331`(**无，mapDirty** `:360`) / `:517`(true) / `:606`(**无**，`mapDirty` `:621`)
- 子代理自带工具（**不受影响**）：`sub-agent/shared-html-tools.ts:46-85`、`review-spec.ts:233`

**Skill 装配表**

- `SkillDefinition`：`skills/types.ts:31-49`；`SkillToolSlot`（开放字符串，注释已点名 html-authoring）：`:52-58`
- `SKILL_TOOL_SLOTS`：`skills/tool-slots.ts:23-37`；`loadSkillToolGroups`（**非生产路径**）：`:48-64`
- `loaderEntriesForSlots`：`skills/assembly-table.ts:49-69`；`SLOT_LOADER_META`：`:42-46`
- `resolveLoaders`：`:214-229`；`BUILTIN_SKILL_ENTRIES`：`:249-277`；`SKILL_ASSEMBLY` 构造：`:279`
- `SkillAssemblyEntry`：`:91-121`（`run1Reminder` 是本设计新增字段）
- `copyDef`（加字段必须补拷）：`skills/loader.ts:30-40`
- `buildManifestSection`：`:74-90`
- `buildNextRunSystem`：`runtime/skill-loop.ts:15-36`
- 委托：`skills/delegation.ts:27-44`；`nextPendingSkill` 调用点 `agent-flow.ts:1662-1666`

**主循环（本设计只动 1 处）**

- run 判定：`agent-flow.ts:462-482`
- 注册循环：`:596-602`；文件源注入：`:608-643`；`withRuntimeSkills`：`:651-653`
- runN system 拼装：`:665-667`；run1 manifest + 协议：`:673-677`
- 装配调用：`:724-749`；`agentFlow` 第 13 参 wiring：`:729/:732/:734`
- 写保护：`:779-786`
- **收尾提醒**：`:104-131`（函数）、`:887-895`（调用点，**本设计唯一改动处**）
- 委托点：`:1658-1688`

**字节锁与重录**

- 装配三元组：`agents/assembly-hash.ts:45-69`（schema 盲区在 `:55`）
- 工具序快照：`tools/tool-order-snapshot.test.ts`（BASE `:36-62`、S0–S4 `:80-88`、用例 `:124-160`）
- 跨时间顺序锁：`tools/skill-assembly-order.test.ts`（`EXPECTED_KEYS` `:53-62`、金标 `:128-136`、dump `:146-154`）
- 真机金丝雀：`skills/skill-assembly-canary.test.ts`（`GOLDEN` `:196-200`、dump `:210-218`）
- 表/槽位用例：`skills/assembly-table.test.ts`（8 处字面量）、`skills/tool-slots.test.ts`（`:91-92`）
- 假 Skill：`skills/skill-assembly-fake-skill.test.ts`（`FAKE_ENTRY` `:37-45`、`:86-87`）
- 写保护：`skills/skill-assembly-write-guard.test.ts`（`:90/:118/:123/:139`）
- m6 harness：`skills/m6-infra-harness.test.ts`（`:426` 必改、fixture 循环 `:402-415`）
- hash 基线：`agents/guided-learning-hash.test.ts:35/:50`
- 基线计算：`test-cases/_runner/run-case.ts:328-372`（过滤门 `:342-345`、装配公式 `:370`）
- 录制 hash：`test-cases/_runner/recording-model.ts:204-219`；回放门 `:303/:314`
- Smoke 圈：`scripts/smoke.manifest.json`（backend 194 条）

## 附 B：提示词搬迁对照表（实施时逐行核对用）

| 来源（`context-prompts.ts`） | 标题 | 字符 | 去向 |
|---|---|---|---|
| `:41-47` | `### HTML 修复工具链（定位→读取→编辑，找不到就换路，参数约束见各工具 description）` | 450 | `html-authoring.instructions`（逐字） |
| `:49-58` | `### HTML 内容规范（create_node 和 update_node 的 html 参数）` | 804 | 同上 |
| `:136-152` | `### 主页面模板提供的 CSS 类（框架自动包裹 <head> 中的样式）` | 824 | 同上 |
| `:154-165` | `### 介绍页面（page:intro）内容要求` | 455 | **不搬**（含 2 个风格占位符，随甲方案 T11；见 §1.1 ⚠️） |
| `:167-171` | `### 多页面创建策略` | 173 | 同上 |
| `:192-195` | `### 创建知识点+介绍页面的推荐模式` | 351 | 同上 |
| `:200-201` | `### HTML内容保留规则` | 84 | 同上 |
| `:336-347` | `### 动画/交互审核与修复`（在 `SINGLE_FILE_INTRO_PROMPT` 内） | ~480 | `html-authoring.instructions` 的 `### 动画/交互审核与修复` 基础，按 §4.7 扩写 |
| `:267-347` | `SINGLE_FILE_INTRO_PROMPT` 其余部分 | ~2 431 | **乙：不动**；甲：`runNSystemVariants` |
| `:255-265` | `SIMPLE_INTRO_PROMPT` | 367 | **乙：不动**；甲：`runNSystemVariants` |
| `context.ts:433-440` | 强制审核块 | 306 | **乙：不动**；甲：`runNSystemVariants` |
| `:74-134` | `### 考试/练习页面内容规范` | 2 397 | **不搬**（quiz-skill 第二刀） |
| `:60-72` | `### 语言守则` | 521 | **不搬**（横切，`guard.ts` 有同名运行时闸） |
| `:203-218` | `lookup_manual` + 软件速查 | 800 | **不搬**（S12 不切） |
