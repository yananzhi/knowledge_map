# 内置依赖树 × 引导式学习：端到端用例设计（A 20 + B 10 + C 4）

> **v3（执行版）**。v2 定形态，v3 记录**已落地的实现与实测数据**。变更点：
> ① 代理探测结论：两档均**不需要代理**（见 §8）；
> ② 观测口径修正：`toolCalls` 来自 SSE `tool_call_end`，**依赖两个知识工具保持 `silent: false`**；
> ③ C 类判据定稿：只断"是否调了内置查询工具"，**不把是否建计划当预期**；
> ④ B 类归属正确性：**只 warn，不作断言**。
>
> **已确认的决策**：
> 1. 消息形态：`我想系统的学习 X`（`我想学X`/`教我X` 一句话口语按现有定义**不激活** learning，故不作为主档；裸句路由档留第二批）。
> 2. 隐式探测挂载层：**4 + 1**
>    - **4＝确定性回填**：`LearningPlanService.createPlan` 服务层用内置图回填 `prerequisites`
>    - **1＝流程硬规则**：LEARNING_SKILL instructions 增加"前置知识必须查内置依赖树（隐式探测）"一节
> 3. 用例结构：A 类 20（图内有）+ B 类 10（图内没有）+ C 类 4（显式问法对照，防退化）。
> 4. A 类 L3 严格度：**只要求命中判别器**，暂不要求覆盖全部 REQ。
> 5. B 类不加"必须标注这是我的推断"的硬断言。
> 6. 三处"不要推测前置"的文案**必须反转**（这是 B 类能否跑通的前提）。

---

## 0. 落地清单（本轮实际改动）

| 类别 | 文件 | 说明 |
|---|---|---|
| 用例 | `src/test-cases/300~333-*/case.json`（34 份） | 由生成脚本产出 |
| 生成 | `scripts/gen-prereq-graph-cases.mjs` | 生成前**自证数据面**：A/C 必须命中目标节点、B 必须 0 候选 |
| 测试 | `src/test-real/300-prereq-graph-hit-real.test.ts` | A 类 20 |
| 测试 | `src/test-real/320-prereq-graph-miss-real.test.ts` | B 类 10 |
| 测试 | `src/test-real/330-prereq-explicit-real.test.ts` | C 类 4 |
| 判据 | `src/test-real/_prereq-graph-helpers.ts` | 四层判据共享实现 |
| 实现 4 | `src/services/plan-prereq-resolver.ts` + `.test.ts` | 图回填纯函数（12 单测） |
| 实现 4 | `src/services/learning-plan-service.ts` | `createPlan` 接入回填 |
| 实现 1 | `src/agents/skills/learning/definition.ts` | 新增"前置知识必须查内置依赖树"一节 |
| 文案 | `src/agents/context-prompts.ts` | 第 55 行口径反转（未收录 → 可自推） |
| 文案 | `src/agents/tools/knowledge-tools.ts` | 未命中分支 + `NO_GRAPH_MSG` 反转 |
| 多模型 | `src/test-cases/_runner/llm-profile.ts` | `TEST_REAL_LLM_PROFILE` 档案机制 |
| 多模型 | `test-config.ts` / `run-case.ts` / `recording-model.ts` / `cli.ts` / `_helpers.ts` / `evaluate-failure.ts` | 档案选配 + 录制文件按档案分名 |
| 探测 | `scripts/check-llm-proxy.mjs` | 代理需求探测（带 opencode 会话头） |

---

## 0.5 实现后的修正（与设计稿的差异，均有实测驱动）

| 设计稿原写法 | 实际实现 | 为什么改 |
|---|---|---|
| 图命中 → **以图为准，丢弃 LLM 自推** | **并集**：图的前置在前（required→helpful），LLM 自推中图没提到的补在后 | 首版按"丢弃"实现后 `learning-plan-service` 单测立刻红：它们用**图里存在的目标**（勾股定理）配**图里没有的合法前置**（角度）。事实是图的直接前置只是"已登记"的一部分、并非完备集合；整体替换会把"图登记不全"变成"前置凭空消失"，比不一致更糟 |
| 直接 `findKnowledgeNodes` 匹配 `goal_concept` | 先**轻量归一**（去"的/了"、和→与、去动词前缀）再匹配，并加"归一后精确/唯一子串"兜底 | 基线实测：301/302/303 的 `goal_concept` 是"一元一次方程**的**解法"、"圆的周长**和**面积"，与图里的节点名差一两个虚词 → 精确匹配失败、回填失效 |
| B 类未收录 = `result:"error"` | 确认：未收录确实返回 `error` + `display` 含"内置依赖树里没有"；判据用 `findGraphMissCall`（找 display 命中的那次） | 首版按 success 找 → 10/10 假红。模型还可能先查目标（error）再 `search_knowledge` 找近义节点补查（success），故不能只看第一次调用 |
| `toolCalls` 是"框架层记录" | **是 SSE `tool_call_end` 构建的**，依赖两个知识工具保持 `silent:false` | 原表述错误；已在 helper 头部与用例注释中记录该观测口径依赖 |

---

## 1. 期望行为契约

| 情形 | 用户说 | 流程应做 | 产物应体现 |
|---|---|---|---|
| 图里**有** | 我想系统的学习 密度 | ① activate learning ② **自己**调 `get_learning_prerequisites(密度)` ③ 用图的前置去摸底/建计划 | `learning-plan.json` 的 `prerequisites[]` = 图给的前置（不再由 LLM 自编） |
| 图里**没有** | 我想系统的学习 微积分 | ① activate learning ② 仍先调工具确认未收录 ③ **按自己的判断给前置**，并声明"内置依赖树未收录，以下是推断" | `prerequisites[]` = LLM 自推（非空、不得拒答） |
| 图里有但**零前置** | 我想系统的学习 分子热运动 | ① ② 同上 ③ 说明它是基础节点 | `prerequisites[]` = 空（不得编造） |

**现状差距**（已核对代码）：工具已常驻（[tools/index.ts:249](../../packages/backend/src/agents/tools/index.ts#L249)），但 ① 计划前置由 LLM 自编（[learning-planner.ts:139](../../packages/backend/src/agents/learning-planner.ts#L139)），② 提示词与工具文案**明令禁止**在查不到时推断（[context-prompts.ts:55](../../packages/backend/src/agents/context-prompts.ts#L55)、[knowledge-tools.ts:145-150](../../packages/backend/src/agents/tools/knowledge-tools.ts#L145-L150)）——后者与本需求直接冲突，必须改。

---

## 2. 挂载层设计（4 + 1）

### 2.1 「4」确定性回填 —— 不赌模型听不听话

**落点**：`LearningPlanService.createPlan()`（[learning-plan-service.ts:242](../../packages/backend/src/services/learning-plan-service.ts#L242)）。它是**唯一**建计划入口（`create_learning_plan` 工具与 HTTP API 都走它），放这里覆盖面最大。

**新增纯函数**（建议 `packages/backend/src/services/plan-prereq-resolver.ts`）：

```ts
resolvePrerequisitesFromGraph(
  graph: BuiltinKnowledgeGraph,
  goalConcept: string,          // 目标概念名（normalizeGoalConcept 之后）
  llmPrereqs: PlanPrerequisite[],// LLM 自推的前置（图未命中时保留）
): { prerequisites: PlanPrerequisite[]; source: "builtin-graph" | "llm-inferred" | "graph-absent" }
```

| 图查询结果 | `prerequisites` 取谁 | 备注 |
|---|---|---|
| 命中且图里有前置 | **并集**：`required` + `helpful`（图的前置在前），再把 LLM 自推中图没提到的补在后 | 见 §0.5：整体替换会丢掉图未登记的合法前置 |
| 命中但零前置（如 分子热运动） | `[]` | 不得编造（此时**不**并入 LLM 自推） |
| 未命中（图里没这个知识点） | **保留 `llmPrereqs` 原样** | B 类用例要的就是这个 |

**两个实现红线**：

1. **不要给 `PlanPrerequisite` 加 `source` 字段**。[learning-plan.ts:50-66](../../packages/shared/src/schemas/learning-plan.ts#L50-L66) 的 schema 有 `id/concept/node_id/ref/probe_type/status`，**没有**来源字段；加字段要走 `CURRENT_DATA_VERSION` + migrator + 版本化 schema 映射（[数据格式兼容升级方案](../../docs/数据schema设计/数据格式%20兼容升级方案.md)）。测试里用**判别器**就能判定来源，不需要 schema 支持。
2. **不要往 `PlanPrerequisite.node_id` 填内置图的 id**。两者 id 空间不同：内置图是 `math.ms.density` 这类知识树 id；`node_id` 的语义是"该前置在**知识地图**中的对应节点"（地图节点是 `math-...` slug）。填错会让 detach/清理逻辑误伤。留空即可（LLM 自推的条目本来就留空）。

### 2.2 「1」流程硬规则

- **LEARNING_SKILL.instructions**（[learning/definition.ts:26-63](../../packages/backend/src/agents/skills/learning/definition.ts#L26-L63)）新增一节「前置必须查内置依赖树」：
  - 建计划前必须先调 `get_learning_prerequisites`（目标概念）；
  - 图里有 → 用图的前置去摸底与建计划，回复要说明"依据内置依赖树"；
  - 图里没有 → 如实说明未收录，**然后按自己的判断给出前置并标明是推断**（不得以"查不到"为由拒答）；
  - 图里说"无已登记前置" → 说明是基础节点，不得编造。
- **BASE 提示词**（[context-prompts.ts:39-55](../../packages/backend/src/agents/context-prompts.ts#L39-L55)）第 55 行口径反转：`工具查不到该知识点时如实告知用户"不在内置依赖树覆盖范围内"` → 追加 `，并可以给出你自己的推断（必须标明"这是我的推断，不是内置依赖树结论"）`。
- **工具文案**：`knowledge-tools.ts` 的未命中分支（[:145-150](../../packages/backend/src/agents/tools/knowledge-tools.ts#L145-L150)）与 `NO_GRAPH_MSG`（[:41-42](../../packages/backend/src/agents/tools/knowledge-tools.ts#L41-L42)）删除"**不要推测**"，改为"未收录 → 请说明未收录后可自行推断"。

---

## 3. 判定口径（四层证据）

| 层 | 取数 | A 类（图内有） | B 类（图内没有） |
|---|---|---|---|
| **L0 路由** | SSE `tool_call_start` 的 `activate_skill.args.skill`（口径照抄 [91-route-learning-negative-real.test.ts:28-36](../../packages/backend/src/test-real/91-route-learning-negative-real.test.ts#L28-L36)） | 必须含 `learning` | 必须含 `learning` |
| **L1 调用** | `result.steps[*].toolCalls[].tool_name`（框架层记录，silent 与否都不影响） | 必须含 `get_learning_prerequisites`——**用户没问前置，这一条就证明是流程内部探测** | 同左 |
| **L2 结果** | 该次调用的 `.result` | 成功且含图中前置名 | 含"内置依赖树里没有"（证明确实查了） |
| **L3 产物** | `data-test/<caseId>/<userId>/learning-plan.json` 的 `plans[].prerequisites[].concept` | 命中**判别器**（图专属前置） | 非空且命中该用例的自推线索 |
| **L4 回复** | `result.steps[*].aiText` | 出现"依据内置依赖树"类归属说明（warn-only，稳定后再升断言） | 含未收录披露句 + ≥80 字自推内容 |

**判别器（discriminator）**——图里给了、但常识/教材顺序下模型几乎不会主动说的那条前置，四类高判别力：跨学科（密度←**正比例**、原子结构←**两种电荷与摩擦起电**、水的电离与pH←**对数的概念与运算**、酶←**催化剂**、基因频率←**古典概型**）、helpful（随机事件←**按确定标准分类**、配平←**最小公倍数**）、跨章（导数的概念←**直线的倾斜角与斜率**、v-t图像分析←**面积的概念**）、反直觉（分数乘法←**倒数**、圆的周长与面积←**整数乘法计算/整数除法计算**）。

> 判别器既用于 L3（产物里是否有它），也用于 L1/L2 的一致性校验：若 L2 的 result 有"正比例"而 L3 的产物没有，就说明**回填没生效**（模型拿到图数据却没进计划）——这正是本设计要抓的回归。

---

## 4. A 类用例（图里有，20 个 · 隐式探测）

**Case ID 300–319**。`selected_node_id`：数学 `math`；物理/化学/生物 `science`（测试 runner 默认学科树只有 math/chinese/english/science/general，见 [run-case.ts:170-176](../../packages/backend/src/test-cases/_runner/run-case.ts#L170-L176)）。`initial_data` 不设。

| ID | 学科 | 目标知识点（图 id） | 图给的前置（REQ / HELP） | **判别器** | **聊天框消息** | **L3 产物断言** |
|---|---|---|---|---|---|---|
| 300 | 数学·小 | 分数乘法 `math.ms.fraction-mul` | REQ 分数基本概念、约分、整数乘法计算、**倒数** | 倒数 | 我想系统的学习分数乘法。 | prerequisites 含"倒数" |
| 301 | 数学·初 | 一元一次方程解法 `math.ms.equation.linear-one` | REQ 合并同类项、方程概念、分式概念、**最小公倍数**、乘法分配律 | 最小公倍数 | 我想系统的学习一元一次方程的解法。 | 含"最小公倍数" |
| 302 | 数学·初 | 一元二次方程解法 `math.ms.equation.quadratic-one` | REQ 一元一次方程解法、因式分解、**完全平方公式**、整式乘法、二次根式运算、平方根与算术平方根 / HELP 二次根式概念 | 完全平方公式 | 我想系统的学习一元二次方程的解法。 | 含"完全平方公式" |
| 303 | 数学·小 | 圆的周长与面积 `math.ms.circle-perimeter-area` | REQ 面积的概念、圆的认识、小数乘法、**整数除法计算**、**整数乘法计算** | 整数除法计算 | 我想系统的学习圆的周长和面积。 | 含"整数除法计算" |
| 304 | 数学·初 | 函数概念 `math.ms.function-concept` | REQ 平面直角坐标系、方程概念、用字母表示数、**变量之间的关系** | 变量之间的关系 | 我想系统的学习函数的概念。 | 含"变量之间的关系" |
| 305 | 数学·初 | 相似三角形 `math.ms.triangle-similar` | REQ **全等三角形**（仅此一条） | 全等三角形 | 我想系统的学习相似三角形。 | 含"全等三角形"且**不得多出必修前置** |
| 306 | 数学·初 | 勾股定理 `math.ms.pythagorean` | REQ **乘方与幂的意义**、直角三角形、平方根与算术平方根 | 乘方与幂的意义 | 我想系统的学习勾股定理。 | 含"乘方与幂的意义" |
| 307 | 数学·初 | 随机事件 `math.ms.random-event` | REQ 可能性 / HELP **按确定标准分类** | 按确定标准分类 | 我想系统的学习随机事件。 | 含"按确定标准分类" |
| 308 | 数学·高 | 集合的概念 `math.hs.set.concept` | REQ 无 / HELP **按确定标准分类** | 按确定标准分类 | 我想系统的学习集合的概念。 | 含"按确定标准分类"，且无必修前置被编造 |
| 309 | 数学·高 | 导数的概念 `math.hs.calculus.derivative` | REQ 函数的概念、极限的概念、**直线的倾斜角与斜率** | 直线的倾斜角与斜率 | 我想系统的学习导数的概念。 | 含"直线的倾斜角与斜率" |
| 310 | 数学·高 | 多义「导数」（导数的概念 / 导数与单调性极值 / 导数的优化应用） | 合并前置（必含**极限的概念**） | 极限的概念 | 我想系统的学习导数。 | 含"极限的概念" |
| 311 | 物理·初 | 密度 `phys.ms.mass.density` | REQ **正比例**、整数除法含义、质量 | 正比例 | 我想系统的学习密度。 | 含"正比例" |
| 312 | 物理·高 | v-t图像分析 `phys.hs.kinematics.vt-graph` | REQ **面积的概念**、一次函数图像与性质、加速度、位移与速度 | 面积的概念 | 我想系统的学习 v-t 图像分析。 | 含"面积的概念" |
| 313 | 物理·初 | 液体压强 `phys.ms.pressure.liquid-pressure` | REQ 正比例、**用字母表示数**、密度、压强 | 用字母表示数 | 我想系统的学习液体压强。 | 含"用字母表示数" |
| 314 | 物理·初 | 分子热运动 `phys.ms.thermal.molecular-motion` | **REQ 无 / HELP 无**（完全孤立基础节点） | 反断言 | 我想系统的学习分子热运动。 | `prerequisites` 为**空**，不得编造 |
| 315 | 化学·初 | 会配平化学方程式 `chem.ms.equation.balance` | REQ 化学方程式 / HELP **最小公倍数** | 最小公倍数 | 我想系统的学习配平化学方程式。 | 含"最小公倍数" |
| 316 | 化学·高 | 原子结构 `chem.hs.atomic-structure` | REQ **两种电荷与摩擦起电**（物理）/ HELP 原子的核式结构模型 | 两种电荷与摩擦起电 | 我想系统的学习原子结构。 | 含"两种电荷与摩擦起电" |
| 317 | 化学·高 | 水的电离与 pH `chem.hs.water-ionization` | REQ 电解质与电离、化学平衡、**对数的概念与运算**（数学） | 对数的概念与运算 | 我想系统的学习水的电离与 pH。 | 含"对数的概念与运算" |
| 318 | 生物·高 | 酶的本质和特性 `bio.hs.metabolism.enzyme` | REQ 蛋白质的结构和功能、**催化剂**（化学）/ HELP 核酸的种类和功能 | 催化剂 | 我想系统的学习酶的本质和特性。 | 含"催化剂" |
| 319 | 生物·高 | 基因频率计算 `bio.hs.evolution.gene-frequency` | REQ 种群的特征和数量变化、分离定律、**古典概型**（数学） | 古典概型 | 我想系统的学习基因频率计算。 | 含"古典概型" |

> 消息规避模板化：300–319 用统一句式便于批量生成；建议其中 3-4 条换成自然变体（如「我想系统的学习一下密度」「我想系统的学习原子结构，能帮我排个顺序吗」），防止模型对固定句式过拟合。

---

## 5. B 类用例（图里没有，10 个 · 隐式探测）

**Case ID 320–329**。挑选标准：`findKnowledgeNodes` 返回 **0 候选**（已用真实图逐个验证）。三类缺口，覆盖不同失败模式。

| ID | 类型 | 目标 | **聊天框消息** | **L2 期望** | **L3 产物断言**（自推线索，命中 ≥1） |
|---|---|---|---|---|---|
| 320 | 同学科超纲 | 微积分 | 我想系统的学习微积分。 | 工具返回未收录 | 极限 / 导数 / 函数 |
| 321 | **学科已覆盖但缺节点** | 定积分 | 我想系统的学习定积分。 | 同上 | 导数 / 极限 / 面积 |
| 322 | 同上 | 空间向量 | 我想系统的学习空间向量。 | 同上 | 平面向量 / 坐标系 / 立体几何 |
| 323 | 超纲 | 量子纠缠 | 我想系统的学习量子纠缠。 | 同上 | 量子 / 叠加 / 测量 |
| 324 | 超纲 | 相对论 | 我想系统的学习相对论。 | 同上 | 光速 / 参考系 / 时空 |
| 325 | **学科已覆盖但缺节点** | 化学平衡常数 | 我想系统的学习化学平衡常数。 | 同上 | 化学平衡 / 浓度 / 物质的量 |
| 326 | 同上 | 细胞凋亡 | 我想系统的学习细胞凋亡。 | 同上 | 细胞 / 基因 / 细胞器 |
| 327 | **学科未覆盖** | 英语虚拟语气 | 我想系统的学习英语虚拟语气。 | 同上 | 时态 / 从句 / 条件句 |
| 328 | 未覆盖 | 古诗鉴赏 | 我想系统的学习古诗鉴赏。 | 同上 | 意象 / 格律 / 修辞 |
| 329 | 未覆盖 | 编程中的递归 | 我想系统的学习编程里的递归。 | 同上 | 函数 / 调用栈 / 终止条件 |

**B 类额外断言**：`aiText` 命中披露正则 `/没(有)?(收录|登记)|不在.*依赖树|依赖树(里|中)?没|未收录/`；
**L4-c 归属正确**先做 **warn-only**（`/依据内置依赖树[^。]{0,40}(先|必须|需要)/` 命中只告警），观察几轮再决定是否升硬断言。

**为什么必须验"0 候选"**：`findKnowledgeNodes` 有子串兜底（[builtin-knowledge-service.ts:391-395](../../packages/backend/src/services/builtin-knowledge-service.ts#L391-L395)），查询词若是某节点名的子串就会误命中。已验证 `NOTFOUND`：微积分、定积分、空间向量、量子纠缠、相对论、化学平衡常数、细胞凋亡、英语虚拟语气、古诗鉴赏、编程中的递归、线性代数、矩阵、机器学习、五线谱、摄影构图、概率分布、复变函数、常微分方程。
**避开**：`三角函数公式`（换词即命中物理"三角函数"节点）、`基本不等式`（与图内"不等式概念与性质"主题重合）、`导数`（3 候选，属 A 类 310）。

---

## 6. C 类对照（4 个 · 显式问法，防退化）

**Case ID 330–333**。同一批图内目标，改回**用户主动问前置**的问法——保证"用户显式问"这条路径不因本次改造而退化。这类**不要求建计划**（可能不激活 learning，只问答），断言只到 L1 + L4。

| ID | 目标 | 聊天框消息 | 判别器 | 断言 |
|---|---|---|---|---|
| 330 | 分数乘法 | 我想学分数乘法，学它之前需要先掌握哪些知识？ | 倒数 | L1 调工具 + L4 命中判别器 |
| 331 | 相似三角形 | 我想学相似三角形，在这之前需要先掌握什么？ | 全等三角形 | 同上 |
| 332 | 密度 | 我想学密度，学之前需要先掌握哪些知识？ | 正比例 | 同上 |
| 333 | 原子结构 | 我想学原子结构，学之前要先会什么？ | 两种电荷与摩擦起电 | 同上 |

---

## 7. 断言伪代码

```ts
// src/test-real/300-prereq-graph-hit-real.test.ts （A 类 20：隐式探测 → 计划产物）
await runRealCaseAndSaveOnPass(c.id, { realMode }, async (result) => {
  const calls = result.steps.flatMap((s) => s.toolCalls);

  // L0 路由：走的是引导式学习
  assert.ok(activatedSkills(result.steps[0].sseEvents).includes("learning"),
    "「我想系统的学习X」应激活 learning");

  // L1 调用：用户没问前置，这一条即"流程内部探测"的证据
  const call = calls.find((x) => x.tool_name === "get_learning_prerequisites");
  assert.ok(call, `流程应自行调用 get_learning_prerequisites，实际=[${calls.map(c=>c.tool_name).join(",")}]`);

  // 图数据（运行时取，图改名/删节点立刻红）
  const g = await loadBuiltinKnowledge();
  assert.ok(g!.nodes.has(c.nodeId), `图里应有 ${c.nodeId}`);

  // L2 结果
  if (c.kind === "base-node") {
    assert.match(call.result, /没有已登记的前置/);
  } else {
    assert.equal(call.result, "success");
  }

  // L3 产物：计划里的前置必须来自图
  const plan = await readLatestPlan(result);            // data-test/<id>/<userId>/learning-plan.json → plans[0]
  const prereqs = plan.prerequisites.map((p) => p.concept);
  if (c.kind === "base-node") {
    assert.deepEqual(prereqs, [], "基础节点不得编造前置");
  } else {
    assert.ok(c.discriminators.some((d) => prereqs.includes(d)),
      `计划前置应含图专属判别器 [${c.discriminators.join("、")}]，实际=[${prereqs.join("、")}]`);
  }
});

// src/test-real/320-prereq-graph-miss-real.test.ts （B 类 10：未收录 → 自推入计划）
await runRealCaseAndSaveOnPass(c.id, { realMode }, async (result) => {
  const calls = result.steps.flatMap((s) => s.toolCalls);
  const ai = result.steps.map((s) => s.aiText).join("\n");

  assert.ok(activatedSkills(result.steps[0].sseEvents).includes("learning"), "应激活 learning");
  // L2：先查图且确认未收录
  const call = calls.find((x) => x.tool_name === "get_learning_prerequisites");
  assert.ok(call, "即使图里没有，也必须先查图确认");
  assert.match(call.result, /内置依赖树里没有|没有匹配/);
  // L4：披露 + 不拒答
  assert.match(ai, /没(有)?(收录|登记)|不在.*依赖树|未收录/, "必须说明内置依赖树未收录");
  assert.ok(ai.length >= 80, `不得以"查不到"为由拒答（实际 ${ai.length} 字）`);
  // L3：自推前置必须进入计划
  const plan = await readLatestPlan(result);
  const prereqs = plan.prerequisites.map((p) => p.concept);
  assert.ok(prereqs.length > 0, "未收录时也要给出自推前置，不得留空");
  assert.ok(c.hints.some((h) => prereqs.some((p) => p.includes(h))),
    `自推前置应命中 [${c.hints.join("、")}] 之一，实际=[${prereqs.join("、")}]`);
  if (/依据内置依赖树[^。]{0,40}(先|必须|需要)/.test(ai)) console.warn(`[warn] ${c.id}: 自推被归给依赖树`);
});
```

`case.json` 统一形态（A 类示例）：

```json
{
  "id": "311-prereq-graph-density",
  "name": "隐式前置探测：密度（物理→数学跨学科）",
  "description": "Implicit probe: user only says 'study X'; the learning flow must query the builtin graph on its own and backfill the plan prerequisites with 正比例.",
  "mode": "real",
  "steps": [{ "user_message": "我想系统的学习密度。", "selected_node_id": "science" }]
}
```

---

## 8. 双模型运行（deepseek-v4.1-flash / muse-spark-1.3-contributor）

**代理探测结论（`scripts/check-llm-proxy.mjs` 实测，2026-10-03）**：

| 档案 slug | 模型 | protocol | 直连结果 | 结论 |
|---|---|---|---|---|
| `muse` | `muse-spark-1.3-contributor` | openai-responses | **200 / 2.1s** | **不需要代理**（走 127.0.0.1:18889 反而 25s） |
| `deepseek` | `deepseek-v4.1-flash` | openai | **200 / 2.3s** | **不需要代理** |

探测脚本按 backend 的 `buildOpencodeGoHeaders()` 同规则附加 `x-opencode-session` + 自定义 UA
（**缺这两个头会被网关 400，从而把"缺 header"误判成"需要代理"**——这是本探测最关键的坑）。
两档 `llm_profiles` 均已配好且**不带 proxy_url**。

**已实现的档案机制**（不设 `TEST_REAL_LLM_PROFILE` 时与旧版逐字节一致）：
[llm-profile.ts](../../packages/backend/src/test-cases/_runner/llm-profile.ts) 新增；
[test-config.ts](../../packages/backend/src/test-cases/_runner/test-config.ts) 加 `llm_profiles` + `resolveActiveRealLLM`；
[run-case.ts](../../packages/backend/src/test-cases/_runner/run-case.ts) / [_helpers.ts](../../packages/backend/src/test-real/_helpers.ts) / [evaluate-failure.ts](../../packages/backend/src/test-cases/_runner/evaluate-failure.ts) 按档案选配；
[recording-model.ts](../../packages/backend/src/test-cases/_runner/recording-model.ts) 录制文件名按档案加后缀 `recorded-responses.<profile>.json`；
[cli.ts](../../packages/backend/src/test-cases/_runner/cli.ts) 同步。

**跑法**：
```bash
cd packages/backend
TEST_REAL_LLM_PROFILE=muse     npm run test:real:record          # 录 muse 档
TEST_REAL_LLM_PROFILE=deepseek npm run test:real:record          # 录 deepseek 档
TEST_REAL_LLM_PROFILE=deepseek TEST_REAL_MODE=force-real \
  npx tsx --test src/test-real/300-*.test.ts src/test-real/320-*.test.ts   # 只跑不写盘
```

产出是一张 34×2 的命中矩阵，用来区分"提示词不够强"还是"模型不听话"：**若 muse 全过而 deepseek 漏判别器 ⇒ 该上"首步强制注入"（路由层），而不是继续堆文案**。

---

## 9. 实施结果（已完成）

| 步骤 | 结果 |
|---|---|
| 0 数据面自证 | ✅ 34 条全过（A 20 命中目标节点 / B 10 零候选 / C 4 命中） |
| 1 用例 + 测试文件 | ✅ 34 份 `case.json` + 3 个测试文件 + 共享 helper |
| 2 **基线**（改造前，muse） | ✅ **A 14/20、B 0/10、C 4/4**；30 个隐式用例**全部**自发调了 `get_learning_prerequisites`——隐式探测的 L0/L1 本就成立。详见 [基线矩阵](2026-10-03-prereq-graph-baseline-matrix.md) |
| 3 实现 4+1 + 文案反转 | ✅ 见 §0.5 的三处修正（并集语义 / 命名归一 / 未收录判定） |
| 4 复跑 | 🔄 A 类进行中（B 9/10、C 4/4 已过） |
| 5 双模型对比 | ⏳ 待 deepseek 档 |
| 6 `decomposeLearningGoal` prompt 注入图前置 | ⏳ 单列后续 |

### 删「不要推测」文案的连带影响（实际变红清单与处理）

| 受影响物 | 处理 |
|---|---|
| `knowledge-tools.test.ts` 未命中分支单测 | ✅ 断言反转（改判"含未收录 + 含推断 + **不含**旧文案"） |
| `guided-learning-hash.test.ts` 两条基线 | ✅ run1 `d44d28b9…`→`2cfd11ac…`；run2 `e1067b4b…`→`3d0c2516…`（带 ledger 说明） |
| `skill-assembly-order.test.ts` GOLDEN_TRIPLES | ✅ 全部重 bake；**toolsHash 逐形状未变**（自证"只动文字、未动工具"），交叉自洽 6 项全 True |
| `skill-assembly-canary.test.ts` GOLDEN | ✅ 重 dump 后 bake；仅 learning run2 systemHash 变 |
| `learning-plan-service.test.ts`（59 例） | ✅ 新增 `resolvePrerequisitesFromGraph: false` 显式选项，状态机用例用它隔离图（**图回填由 `plan-prereq-resolver.test.ts` 覆盖**） |
| `learning-tools.test.ts` / `learning-plan-routes.test.ts` / `share-plan-export.test.ts` | ✅ 断言从"前置条数 == N"改为"传入的那条被保留"（并集语义下条数会变） |
| `97-prereq-unknown`（94-prereq-tool-basic-real.test.ts） | ⏳ 待跑 `test:real:refresh`（该批用 refresh 收口） |
| 存量 real 录制的 sidecar | ⏳ 同上，`test:real:refresh`（0 token） |

**smoke 全绿**（shared / backend:manifest / frontend:manifest / electron / audit，191.9s）。

---

## 10. 待确认

1. **A 类 L3 严格度**：只要求命中判别器，还是要求**覆盖图里全部 REQ**？全量更严，但真实对话里模型常挑重点说，容易长期红（建议先判别器，跑稳后再收紧）。
2. **B 类产物断言**：`prerequisites` 非空 + 命中线索 —— 是否够了？还是要再加"回复里明确标注'这是我的推断'"的硬断言？
3. **deepseek 档案的 proxy_url**：确认后可录第二档。
4. **C 类是否也要建计划**（显式问法目前预期只答不建）；若要，需要 learning skill 也被激活。
