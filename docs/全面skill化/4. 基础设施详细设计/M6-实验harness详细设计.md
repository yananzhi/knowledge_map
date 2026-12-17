# M6 详细设计：实验 harness——用现成三 Skill 跑通"加载-测量-对比"闭环（2 天，零生产接线）

> **实现状态（2026-09-19 核对，以代码为准）：✅ 已实现。** `m6-infra-harness.test.ts`、`scripts/m6-baseline.mjs`、真机哨 `m6-trigger-batch-real.test.ts`、基线归档全在。
> 与代码不一致：三级降级实际用 L1+L3，未用 L2（`computePromptHash`）；测试文件 489 行未按"<250 行"拆。
> 未关闭：`m6-trigger-batch` 并发负载下超时（单跑/串行通过）。

> 状态：详细设计。约束：纯 ESM；不改提示词一字；不增删工具；不动传输层；不动 turn 外调用；
> **生产接线零改动是红线**——M6 的"开"不得改 `tools/index.ts`、`agent-flow.ts`、`context.ts` 任一生产文件。

---

## 0. 输入与基线

- plan §0 金丝雀 + §8 M6 原文三件套：固定 3 条触发输入跑文件源开/关两遍；断言发送字节一致 + 激活序列一致 + report 两组数字；输出 M6 报告（基线≈0 + 理论值 + 等价性结论），数字落 `plan/tmp`。
- §9 MS4 出口：三 Skill 双遍一致性 + 基线报告归档。
- 前置依赖（不等待、不自造）：M1 缺席则字节比较降级（M1 三元组 → 录制 `prompt_hash` → 测试内直算），report 对比标记 `deferred`；
  M3 缺席则 M6 在 `os.tmpdir()` 运行时现生成等价 fixture（从 TS 常量序列化），不读生产目录；M4/M5 不调用。
- 基线（已验证）：`run-case.ts` 的 `runCase`/`runCaseStreaming` + `RunCaseOptions`（mock 读 `case.json`，real 按四态分流）；
  mock wiring 三文件形态（`batchWiring()` 传对象 / `skillBatch: true` 纯布尔）；42 真机形态（直调 `executeAgentFlow`，不断固定序列，后台 poll 上限 15 分钟）；
  `test-config.example.json` 仅 `{real_llm, data_dir}`。对标只借"录制一次、回放对比、录制进 git、漂移即红"形态。

---

## 1. 目标与非目标

**目标**：同一输入下"纯 TS 定义"与"文件源等价接入"两遍发送字节与激活序列一致（M3 等价结论在 turn 级复验）；
M1 report 在 M6 trace 上可重复跑，两遍各出一组数字落盘；双遍 + 数字锁进自动化测试 + 归档报告。

**非目标**：不引入新 Skill；不改提示词一字；不增删工具；不接线生产；不接用户目录/热加载/UI；
不优化命中率（基线≈0 是正常基线不是失败）；harness 只活在脚本+测试+报告，不进生产 bundle。

---

## 2. 三条触发输入（mock 与 real 同文，只一套）

三 Skill manifest 触发句互斥设计， tri 条各命中其一即覆盖全部委托链。

- **T-batch**（借 42 真机原话）：`用批量任务为勾股定理、直角三角形、平方根三个主题各生成一个介绍页（只要介绍页，不要练习题），由后台批量任务统一执行。`
  双条件命中（3 主题 + 明确批量）；无计划上下文，learning 不抢。
- **T-learning**（借 c2 原话 + 半句显式触发）：`系统学习勾股定理，为它建一个学习计划。`
  "系统学习"+"建计划"双显式，走快道；无批量字样，batch 不抢。
- **T-recap**（借 recap 原话）：`总结一下数学学了什么。`逐字命中 recap 触发句；无建页规划字样。

执行形态分两层：**L-mock（门）** canned 双遍确定性断言，每次 `npm test` 必跑；**L-real（哨）** 真机单遍模糊断言链路形状，
`test-real` 默认 `only-cached`。real 录制"录一次回放为主"：首次 `force-real-and-record` 收一条 T-batch 进 git，
`prompt_hash` 失配自动重录（防假阳性阀门）；只收一条（链路最长的 batch），三条全录烧钱且三倍维护。

---

## 3. 双遍对比（术语 + 三方案）

- **关遍 OFF**：三 TS 常量直注册（生产今天形状）。**开遍 ON**：三 Skill 序列化为 `SKILL.md` → 解析 → 注册进**测试内新建** registry。
- **方案 A（推荐）：测试内 registry 替换 + 运行时现生成 fixture**。三步：TS 常量序列化写 `os.tmpdir()` →
  文件源解析注册（M3 已合入直接调，未合入内联 30 行最小解析器并注明确切还债条件）→ 所得 registry 传给与生产同形的装配入口
 （`createAgentTools({registry})` + `executeAgentFlow(skillBatch wiring)`）。OFF 跳过前两步，其余零差异。
  生产文件零改动可自证（grep 为空）；mock 剧本 OFF/ON 同一引用（唯一变量是内容来源）。
- **方案 B（否决）：启动开关/环境变量门控生产接线**。违反红线（bundle 收录、白名单卷入）、金丝雀自证变弱、回滚不干净。
- **方案 C（备选）**：case 级双目录 + `runCase` 复用；但 `RunCaseOptions` 无 registry 槽位，需扩展测试框架（允许，不碰生产）。
  推荐 A（与现有三测试文件同构）；C 仅执行人偏好时选用。
- 运行矩阵：OFF/ON × 三输入 = 6 turns，串行跑、目录隔离（`data-test-m6-off/` vs `data-test-m6-on/`）。

---

## 4. 断言（三类）

### 4.1 发送字节：三级降级链（执行时声明用了哪一级）

| 级 | 比较什么 | 前提 |
|---|---|---|
| L1 首选 | M1 `step_finish` 三元组 OFF vs ON 逐项 equal | M1 已合入 |
| L2 次选 | `computePromptHash`（录制 `prompt_hash` 算法）测试内重算比较 | 永远可用；只覆盖 system+tools+guard，不覆盖 messages（报告写明局限） |
| L3 保底 | mock `onCallOptions` 钩子直 capture 比较 | 需确认 mock 暴露捕获钩子，否则标记不可用 |

不断言旧录制 hash（那是"提示词变录制作废"阀门，不管 OFF/ON 一致）。任一不等即红，归因顺序：M6 序列化/解析器 → M3 等价单测；
**禁止改 TS 常量迁就文件**。

### 4.2 激活序列：SSE 主口径 + trace 辅口径

主口径：SSE `tool_call_start` 中 `activate_skill` 的 `args.skill` 按序连接（非 silent 工具，SSE 可靠）。
辅口径：trace `skill_continue.skills` + run2 特征工具（batch 含 `start_batch`、learning 含 `create_learning_plan` 不含 `start_batch`、
recap `skill_write_blocked` 含 `create_node`）。silent 工具不得用 SSE 断言。
通过标准：OFF vs ON `deepStrictEqual` 且等于预期（`["batch"]`/`["learning"]`/`["recap"]`）；组合链不测（c2 已覆盖）。

### 4.3 report 两组数字：不断"相等"，断"可比"

输入 OFF/ON 双目录 trace（M1 缺席整体 `deferred`）。比较三条：表结构一致 + `hitRate` 同类（同 null 或同有限）+
`|ΔprefixStableRate| <= 0.05`（mock 下 messages 几乎全同，容差只吸 `ts`/时序噪音）。
落盘 `plan/tmp/{YYYY-MM-DD}-m6-baseline.md`（人读）+ `m6-baseline.json`（机器读，全 null-fail-open）。

---

## 5. M6 报告模板（三段式强制结构）

```markdown
# M6 基线报告：三 Skill 加载-测量-对比闭环（{YYYY-MM-DD})
## 1. 结论先行
1. 基线命中率：{null 无账单 / 测得值}——预期内基线，是下阶段每一刀的比较起点，不是成绩单。
2. 理论可命中率：{值}（{L1/L2} 口径），M0=B 时的主指标。
3. 文件源等价性：{等价/不等价}。等价→MS4 达成；不等价→列首个不等项打回 M3。
## 2. 双遍一致性证据（输入×字节×序列判定表）
## 3. 两组命中率数字（report 原样粘贴 + F1/F2 口径声明；n/a 是无账单不是 0）
## 4. 环境与复现（commit、M1/M2/M3 落盘状态、hash 级、录制、复现命令）
```

要点：区分 `0`（测得零命中）与 `null`（无账单）；必须有一句"下阶段每一刀前后对比此表"，否则基线无意义。

---

## 6. 测试用例（3 mock 门 + 1 real 哨）

**落点**：mock 进 `npm test`（新文件 `src/agents/skills/m6-infra-harness.test.ts`，超 250 行则拆）；
report 落盘辅助放 `scripts/m6-baseline.mjs`（薄包装，不进 bundle）；real 哨放 `test-real/` 默认 `only-cached`。

mock 剧本（canned multiRound，OFF/ON 同一引用）：
- T-batch：`activate_skill(batch)` → 接单文本 → `start_batch(原话)` → 后台启动文本（planner/sub fast-fail mock）。
- T-learning：`activate_skill(learning)` → 规划文本 → `create_learning_plan(勾股定理)` → 建好文本。
- T-recap：`activate_skill(recap)` → 接单文本 → `search_nodes(数学)` → `create_node`(预期 rejected) → 总结文本。
seeding：`u1` + math 学科 + `node-a/b/c` 真实节点（工具报不存在即跑飞）。

- **TC-M6-1 双遍字节一致（门）**：6 turns 收集字节证据（L1/L2）；断言 OFF vs ON `deepStrictEqual` + 全局单 done。失败打回 M3。
- **TC-M6-2 激活序列一致（门）**：复用 TC-M6-1 产物；断言序列 deepStrictEqual + 预期值 + run2 特征 + assistant 条数（各 2）+ 全局单 done。
- **TC-M6-3 report 可重复 + 可比（门；M1 缺席降级为缺席声明测试）**：同目录两次输出 `deepStrictEqual`；OFF vs ON 结构/同类/容差三断言；
  M0=B 时 `hitRate` 出现 `0` 即红（"0 冒充测得"回归锁）。
- **TC-M6-R 真机哨（real）**：T-batch 单遍 OFF，`skillBatch: true`，`max_tokens ≥ 4096`，后台 poll 上限 15 分钟；
  模糊断言（activate_skill + start_batch 出现过、单 done、2 assistant、后台 completed）；禁固定全序列。

---

## 7. 金丝雀与出口

1. **结构**：diff 仅新增测试/脚本/报告；7 个生产文件（tools/agent-flow/context/chat-service/loader/types/definitions）零改动可 grep 自证。
2. **单测**：TC-M6-1/2/3 + `npm test` + smoke 全绿。
3. **录制零漂移**：任一既有 `prompt_hash` 失配即打回（免费哨兵）。

plan §9 MS4 勾兑：双遍一致性（TC-1/2）+ 基线归档（三段式 + JSON）+ 全 plan 不动提示词一字（结构证明）——缺一即 MS4 未达成。

---

## 8. 回滚

删测试门 + 真机哨（含已进 git 的录制）+ 辅助脚本 → smoke 全绿即完成。报告双文件**保留**（归档是资产）；
`data-test-m6-*/` 随测试清理自动删。"回滚 M6 不等于基础设施失效"（删的是实验脚本，M1–M5 保留）——写进报告 §4 防误解。

---

## 9. 执行清单（2 天）与需现场确认清单

| 时段 | 事项 | 产出 |
|---|---|---|
| Day1 上午 | 确认 M1/M3 落盘（hash key 拼写、report 导出形态、file-source 签名/落点/行尾）→ 定 hash 级与解析调用 | 对齐纪要 |
| Day1 下午 | 三输入定稿 + 剧本 + 序列化器 + OFF/ON 双跑通 | TC-M6-1/2 绿 |
| Day2 上午 | report 双跑 + 双文件 + TC-M6-3（含 M1 缺席降级） | 基线数字 |
| Day2 下午 | real 哨（有 key 录一条，无 key 验证 skip）+ 金丝雀 + smoke + 归档 | MS4 达成 |

需现场确认：M1/M3 落盘全套；mock 发送捕获钩子有无；`skillBatch` 联合类型拼写；测试发现规则；`test-config.json` 形态；`plan/tmp` 命名日期。
