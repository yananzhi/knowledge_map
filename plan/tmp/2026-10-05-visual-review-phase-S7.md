# S7 状态记录 — 集成验证 + 真机跑通（**进行中：集成层已建**）

> Phase: **S7** ｜ 日期：2026-10-05 ｜ 工作树：`D:\work_dir\kw_tmp_worktree`
> **状态：🟡 进行中**。集成层（真 chromium + 真拼图 + mock 模型）已建并全绿；
> **真机跑通**（真视觉模型）未做 —— 它需要用户确认出站成本。

---

## 1. 已完成：S7 的**集成层**（本轮）

### 1.1 为什么必须有这一层
之前每个模块都有单测，但**没有一个用例同时穿过三者的接缝**：

```
capture（真 chromium）→ prepareImages（真 canvas 缩放 + 真拼图）
  → buildCriticPrompt → runCritic（mock 模型）→ parseFindings → 结果
```

接缝处的 bug（字段名不符 / Buffer 类型不符 / 路径约定不符）**单测抓不到**。
S5 审查抓到的"**PNG 贴 JPEG 标签**"就是这类 —— 单测用假 Buffer 一路绿，真跑才暴露。

### 1.2 为什么不需要真 LLM
`runVisualReview` 的依赖全部注入 ⇒ `resolveModel` 给 `createMockModel` 即可。
真实视觉模型的验证属"真机跑通"，是**另一个层次**（见 §3）。

### 1.3 用例（`pipeline/integration.test.ts`，**9 条，全绿**）
| 用例 | 验的是什么 |
|---|---|
| **真实 seed 页走完整链路** | capture→prepare→critic→parse 全通，`verdict` 正确落到结果 |
| **mock 返回 issues** | findings（含 `target`/`severity`）一路传到结果 |
| **prompt 里的图片来自真实编码产物** | 图片数 ≥1、字节非空、`mediaType` 统一 `image/jpeg` |
| **JPEG 魔数 `FF D8`** | ← **"PNG 贴 JPEG 标签"的端到端回归锁**（单测抓不到，只有真跑编码才验得出） |
| **`off` 档零开销** | 整条链路上 `capturePage` **调用次数 = 0** |
| **页面不存在 ⇒ degraded 而非 failed** | §17.8.7 的不变量在集成层也成立 |
| **【C1】报告真的落到盘上** | `runVisualReviewForNode` → `store` → 磁盘，`pathExists` + 读回校验 |
| **【C1】findings 内容也进报告** | 不是只写个状态（含 `observed` 等明细） |
| **【C1】跳过也落盘** | `off` 档写 `status:"skipped"` + `skipReason`（用户能分清"为什么没审"） |

> **两条最有价值**：
> 1. **JPEG 魔数** —— 把 S5 那个高危 bug 从"已修"升级成"**有端到端锁**"（之前它在单测里永远绿）
> 2. **C1 的三条** —— 关掉了 S3 交接过来的遗留项"`_visual_review.json` 是否真的出现"，
>    **且不需要真 LLM**（S3 当时以为它必须真机才能验）

---

### 1.4 本轮补的覆盖缺口（S7 审查者点名的"未覆盖区域"）

审查者明确指出 **`renderVisualReviewReport` 的 markdown 产物零断言** ——
而它是**用户唯一能看到的东西**：渲染错了，前面整条链路再对也白搭。
（既有用例只断言 `outcome`/`findings` 这些**结构化字段**，从没读过渲染结果。）

**新增 `report-render.test.ts`（17 条，零浏览器零模型）**：

| 组 | 关键断言 |
|---|---|
| pass | 无 findings ⇒ **空串**（不打扰）；有 low ⇒ 提一句且**不谎报有问题** |
| fixed | 交代修了几个；**不把已修的当"残留问题"再列一遍** |
| issues-remain | 列出未解决（含严重度与期望值）；**有已修+有残留时两个数字都出现**（不能让用户以为全修好了） |
| skipped | 4 种 skipReason **各自给出可自救的说明**；notes 一并呈现 |
| degraded | 说明未完成 + **页面本身不受影响**；**仍要列 findings**（真实缺陷不能被吞掉）+ 标注"未经验证" |
| **不变量** | **任何 outcome 的文本都不得出现"页面失败"** |

> 结果：**17/17 一次通过** —— 渲染器本身是对的，缺的只是断言。

---

## 2. 仍属 S7 的"真机跑通"（**等免费模型**）

> ⚠️ **2026-10-05 用户决定：space bunny 今日不再免费，真机部分暂停。**
> 清单与"怎么跑"已写清，等有可用模型时直接执行。

需要**真视觉模型 + 真浏览器 + 真页面**，验的是"整条链路在生产配置下能不能跑"：

| # | 要验的 | 需要什么 | 为什么不能用 mock 替代 |
|---|---|---|---|
| 1 | 真视觉模型能返回**可解析的 findings** | 真 LLM（如 `deepseek-v4.1-flash`） | mock 只能验"解析器对不对"，验不了"模型愿不愿意按格式答" |
| 2 | 故意埋视觉错误的页面 ⇒ 模型**真的看得出来** | 真 LLM | 这是功能的核心价值主张，只能真跑 |
| 3 | 真 `runFix` 改文件（S5 审查 #1 的端到端面） | 真 LLM + 文件系统 | 决策层已锁（`shouldDisableAutoFix`），但"真改成功"未验 |

> **C1（`_visual_review.json` 真的出现）已在本轮关掉** —— 用集成层即可，**不需要真 LLM**。
> S3 当时以为它必须真机才能验，是又一次"没拆到可测位置"的误判。

⚠️ **这 3 项都涉及出站成本**（真 LLM 调用）。**等用户提供可用模型再做** ——
见 S6 归档 §4.2.5 的事实清单（模型名要先用 `GET /models` 核对、推理模型要留足 max_tokens 等）。

---

## 3. 与 S6 未决项的关系

S7 的"真机跑通"**不依赖** S6.3/S6.4：
- S6.3（缺 `data-viz-intent` 是否阻断校验）影响的是**结构校验**，不影响视觉审核链路
- S6.4（刷 sidecar）影响的是 **real 测试套件能否回放**，不影响生产行为

⇒ S7 可以独立推进（除需授权的那两项）。

---

## 4. 本轮验证

| 项 | 结果 |
|---|---|
| `pipeline/integration.test.ts` | **10 / 10 全绿**（含真 chromium） |
| **`pipeline/report-render.test.ts`（本轮新增）** | **17 / 17 全绿** |
| **visual-review 全量（26 文件）** | **478 / 478 全绿** |
| smoke 全量 | **PASS 240.8s / exit 0** |
| `backend` 编译 | exit 0 |

---

## 6. ⚠️ 最终门 `smoke-slow` 是红的 —— 但**不是本次改动引起的**（已做因果实验）

### 6.1 事实
本轮第一次跑目标的最终验收项 `smoke-slow`：

```
backend:slow      FAIL    943.6s      # tests 1666 / pass 1664 / fail 2
frontend:slow     PASS     99.5s      # 96 files / 904 pass / 2 skipped
TOTAL             FAIL   1043.1s
```

**失败的只有一个测试文件**：`src/agents/skills/m6-infra-harness.test.ts`
→ `TC-M6-1 batch：OFF/ON 发送字节一致`。

失败形态：`assert.deepEqual(on.systemHashes, off.systemHashes)` —— 两个 system prompt 哈希
**顺序对调**（`af3af3cf` 与 `dee5519b` 互换位置），不是内容差异。

### 6.2 因果实验（做了，不是猜）
| 步骤 | 结果 |
|---|---|
| 单独跑该文件 ×3 | **稳定 6 过 / 2 挂**（不是抖动） |
| **临时禁用**我新增的 `visual-self-check` 变体后重跑 | **仍然 6 过 / 2 挂** |
| `git status` 检查 prompt 相关文件 | `context-prompts.ts` **未改动**（S6.1 的改动已在 S6.2 搬迁时还原）；`variants.ts` **纯新增 39 行 / 0 删除** |

⇒ **该失败与本次工作无关，是既有问题**（`m6-infra-harness` 比的是同一 run 内
OFF/ON 两种模式的 hash 序列，属 skill 装配子系统的时序/顺序问题）。

### 6.3 这意味着什么
- **它不阻塞 S0~S7 各阶段**：阶段门是 `smoke`（全绿，200s 左右）
- **它阻塞"最终门"**：目标要求 `smoke` + `smoke-slow` 双绿
- 该测试属 `src/agents/skills/`（**本次工作完全没碰**）

**交给用户的判断**：这是既有失败，修它属于本次功能之外的工作。
我可以去查（但那是另一个子系统），也可以只如实上报。

---

## 7. 下一轮执行清单

1. 补 S7 的正交设计（维度：链路接缝 / 门禁零开销 / 降级语义 / 报告落盘 / 取消传播）
2. 跑 **隔离审查**（用 S5 验证过的**窄范围·硬预算**形态：3 文件 / ≤10 次调用 / 读完就写）
3. **等授权**后做真机跑通（§2 的 4 项）
4. 归档 `milestone-smoke-visual-review-S7.log`
5. 全部完成后跑**最终门**：`smoke` + `smoke-slow`
