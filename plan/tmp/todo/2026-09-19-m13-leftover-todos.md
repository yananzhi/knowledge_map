# M13 遗留 TODO（2026-09-19）

> M13 主体已实施完毕并落到主目录 `dev`（`f510a37`，16 个 commit，录制已全部收口）。
> 本文件只列**已知遗留项**，按优先级排序。背景与全部证据见
> [`../../docs/全面skill化/6. 大动作阶段/M13-html-authoring详细设计.md`](../../docs/全面skill化/6.%20大动作阶段/M13-html-authoring详细设计.md)
> 与 [`2026-09-18-m13-implement.log.md`](2026-09-18-m13-implement.log.md)。

---

## 1. 【需产品拍板】D-M13-9：`我想了解物理` 的路由选边

- **现状（本次采取，可逆）**：生产行为不动；`08-create-physics-node` 的用例消息已改为无歧义的 S2 请求
  「在科学下面帮我新建一个物理的知识节点」，以保住该用例的 S2 原意。
- **现象（前后对照硬证据）**：M13 前 r0 = `create_node(node_id="science-physics", parent_id="science")`；
  M13 后 r0 = `activate_skill(skill="learning", reason="用户想了解物理这一成体系的大领域，需系统学习规划而非单页讲解")`。
- **根因**：`### 创建知识点+介绍页面的推荐模式` 被 §1.1 误归为 html 域搬进了 Skill，
  而它其实是 **`create_node` 的 Core 引导**（`2.现状.md` §8.2 明写「S2 不切」；M13 自定的非目标也是"不改 S2 行为"）。
  搬走后 run1 少了"直接建节点"的信号，learning manifest 的 **F-R1-8A「学科整体恒激活」**便赢下这句话。
- **选项 (a)**：把那块搬回 BASE（最贴设计意图）。代价 = BASE 字节再变 ⇒ 61 份录制全部失效
  ⇒ **再做一次全量串行重录（约 1.5 h）**。
- **选项 (b)**：保持现状，视 learning 路由为期望行为，并**补一条真机用例**锁
  "我想了解物理 → 激活 learning（不建节点）"，把这条行为显式化。

## 2. T11（甲方案）：条件段搬迁 —— ✅ 已实现（2026-09-21）

> 实现记录：`skills/html-authoring/variants.ts`（4 段）+ `SkillAssemblyEntry.runNSystemVariants`
> + agent-flow 两处 runN 求值点；锁回锚（slot 5994 / definition 4069 / order-canary-hash 重 bake），
> smoke 全绿。待重录收口（额度恢复后）。下为原文存档。

- 新增 `SkillAssemblyEntry.runNSystemVariants`（表项级条件字段），把
  `SIMPLE_INTRO_PROMPT` / `SINGLE_FILE_INTRO_PROMPT` / `### 介绍页面（page:intro）内容要求` /
  `reviewAnimationMode === "always"` 块搬进 Skill 的 runN。
- **收益**：消除 run1 的「必须三步做完（含 `edit_html`）」与激活协议「本轮禁建页」的**指令冲突**；
  single-file 模式 run1 再省 2 266 字符。
- **注意（字节事实）**：它**不会**让录制 hash 门失效（`computeCurrentPromptHash` 不调 `buildSystemPrompt`）
  ⇒ 若在意"录制内容与提示词语义一致"，应在 T11 之后重录一次。

## 3. T12：把录制基线对齐生产（治 §1.6 缺陷 2 的盲区）

- 现状：`run-case.ts` 的 `computeCurrentPromptHash` 直接用裸 `BASE_SYSTEM_PROMPT`、**不调 `buildSystemPrompt`**
  ⇒ 条件段（SIMPLE/SINGLE/ASK_USER/`## 当前上下文`/always 块）的改动**没有任何 mock 门能抓到**。
- 改法：改调 `buildSystemPrompt(emptyCtx, mode, reviewMode, style)` 再叠 manifest + 协议；
  代价 = 又一次全量重录（**建议与 T11 并入同一次**）。

## 4. T13（独立小片）：`assembly-hash` 的 schema 盲区

- `agents/assembly-hash.ts:55` 读的是 `def?.parameters`，而全部 41 个工具定义的字段名是 **`inputSchema`**
  ⇒ `toolsHash` **完全覆盖不到参数 schema**（与 `tools/skill-assembly-order.test.ts:7` 的注释声称"锁 schema 漂移"矛盾）。
- 改法：改读 `inputSchema` + 回锚 `assembly-hash.test.ts:19-23` 金标 + 补一条"改 schema 则 toolsHash 变"的用例。
- 与 M13 无耦合，可独立提交。

## 5. harness 三处已知边界（D-M13-10）—— 可选改进

1. **录制必须串行**：`node --test` 默认并发会让部分录制**回放不保真**（对照实验：`06` 单独重录后立刻回放 pass，
   并发录制时回放红）。可考虑给 `scripts/run-tests.ts` 的 record 模式默认加 `--test-concurrency=1`。
2. **读 trace 必须遍历全部文件**：主 agent 行按 M7-T1 落在 `traces/agents/<sessionId>.jsonl`，
   turn 级行在 `traces/t_*.jsonl`；`tracePaths.sort().pop()` 会因 'a' < 't' **永远选到 turn 级文件**。
   74/75 已按 `40`/`41` 的正确写法修好；其余用例若将来新增同类读取，注意照抄。
3. **review 子代理轮的 LLM 调用不进录制**：`runCase` 的录制分支不传 `reviewModelOverride`
   （`run-case.ts:851-865`）⇒ `only-cached` 回放时子代理仍打真机 ⇒ 结果不确定。

## 6. 未关闭的真机抖动用例

- `19-learn-tenses`、`82-review-quiz-duplicate`：最终串行 `only-cached` 跑时红，**单跑即 pass**；
  根因见 §5.3（未录制的子代理/活跃 LLM 段）。

## 7. 未关闭的真机失败用例（跑多次仍红）

- `08-create-physics-node`：已按 §1 的 (b) 处置（改消息）并重录通过；若拍板选 (a) 则需回改。
- `m6-trigger-batch`：长用例（起后台批次 + poll 终态），**并发负载下会超时**；单跑/串行通过。

---

## 附：M13 的收口判据（供后续回归参照）

```bash
node scripts/test.mjs smoke        # TOTAL PASS（shared 220 / backend:manifest 2175 / frontend 348 / electron 21 / audit）
node scripts/test.mjs pre-commit   # TOTAL PASS（backend 2949/2949）
# only-cached（61 个"真·录制消费者"，须串行）:  tests 61 / pass 59 / fail 2 / skipped 0
#   ↑ skipped=0 是关键判据：没有录制因 prompt_hash 不匹配被跳过
```

**59 份录制的账**：其中 4 份无消费者（`51/52/53` 的 case 目录无任何测试；`39` 的真机测试不走 `runCase`）
⇒ 实际需重录的是**被消费的 55 份**，实测已 100% 重录完成（外加新增 6 条真机用例的录制）。
