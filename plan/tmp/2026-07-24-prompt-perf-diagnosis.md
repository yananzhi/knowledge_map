# Prompt 性能诊断计划：10 个嫌疑点切除实验

## Context

用户反馈：生成学习页面时 LLM 响应时间达分钟级（233s+），而编程 Agent 通常 10-60 秒。
直连上游测试已确认：同一 prompt "小数的认识"，LLM 生成了 15,908 output tokens @ 29.3 tok/s = 543s。
**瓶颈是 output token 数量，不是 input。** 编程 Agent output < 2k token 所以 10-60s，我们 output ~16k 所以分钟级。

## 测试用 Prompt

**用户消息（所有变体固定不变）**：
```
我需要你给我生成一个小数的认识学习页面。
```

这是用户实际触发慢响应的 prompt，也是我们直连测试跑过 543s / 15,908 output tokens 的同一条。用它做基线，10 个变体的对比才有实际意义。

## 实验方法：逐个切除

**核心思路**：每个变体只改一个嫌疑点（去掉或极简化），其他保持生产配置不变。看哪个切除后 output_tokens 下降最显著。

- 所有变体使用**相同用户消息**："我需要你给我生成一个小数的认识学习页面。"
- 所有变体使用**相同模型**：xopglm51（Anthropic 协议，直连上游，不经代理）
- **随时可执行**，不限制时间段（当前已观察到慢，直接测）
- 所有变体使用**相同工具集**：全部 16 个工具（与生产一致）
- 所有变体使用**相同 max_tokens**：100000（与生产一致，嫌疑 10 除外）
- **分轮执行**：10 个变体跑完一轮 → 记录结果 → 下一轮再跑 10 个。不要每个变体连跑 3 次（LLM 有 Cache，连跑会命中缓存导致数据失真）
- 轮间间隔由用户控制（可以隔几小时甚至隔天再跑下一轮），脚本支持**追加保存**结果
- 变体间间隔 30s

## 10 个嫌疑点

### 嫌疑 1：「内容要充实 — 3 倍以上」

**位置**：`context-prompts.ts` 第 284 行
**原文**：
```
5. **内容要充实**：每个 <h2> 章节下至少要有：一段解释性文字 + 一个 example 或互动元素。不要只写2-3句话就结束一个章节。总内容长度至少是基础模板的3倍以上。
```
**切除方式**：替换为 `5. **内容适度**：每个章节写2-3段文字即可，保持简洁。`
**怀疑理由**："3倍以上"直接诱导 LLM 生成大量内容，可能是 output_tokens 爆炸的第一主因。

---

### 嫌疑 2：「互动可视化 — 必须包含动画」

**位置**：`context-prompts.ts` 第 276 行
**原文**：
```
1. **互动可视化**：尽量加入图形界面、动图或可互动的动画来直观展示概念。优先使用纯 CSS 动画（@keyframes）、SVG 图形或简单的内联 JavaScript 交互。注意：动画可能有 bug，在页面上添加反馈提示...
```
**切除方式**：替换为 `1. **可视化**：如需可视化，用简单的图片或示意图即可，不需要复杂动画。`
**怀疑理由**：CSS 动画 + SVG + JS 交互代码量巨大，一个动画可能占 500-2000 token。

---

### 嫌疑 3：「考试/练习页面规范」

**位置**：`context-prompts.ts` 第 196-254 行（约 60 行）
**原文**：完整的 data-q-id / data-answer / data-explanation / data-concepts 规范 + 表单控件规范 + 答案收集流程 + 两步提交按钮
**切除方式**：整段删除（约 60 行，~2400 字符）
**怀疑理由**：生成介绍页时不需要考试规范，但这些规范在 system prompt 中占大量篇幅，LLM 可能"参考"这些规范给介绍页也加上测验内容。即使不加测验，理解这些规范也消耗 thinking token。

---

### 嫌疑 4：「CSS 类参考表」

**位置**：`context-prompts.ts` 第 255-271 行
**原文**：10+ 个预定义 CSS 类的详细说明（.example / .tip / .real-world / .counter-intuitive / .prerequisites / .animation-container / .back-btn / .submit-btn / .evaluate-btn / .interactive / .feedback-hint）
**切除方式**：替换为 `可用 CSS 类：.example（示例）、.tip（提示）、.real-world（现实联系）、.interactive（可互动）。其他类按需使用。`
**怀疑理由**：CSS 类说明本身不长，但 LLM 可能因为看到这么多预定义类而倾向于"每个都用上"，增加输出量。

---

### 嫌疑 5：「介绍页面 5 项必含要求」

**位置**：`context-prompts.ts` 第 273-284 行
**原文**：
```
每个介绍页面**必须**包含以下所有部分，内容要充实详细，不要简短敷衍：
1. 互动可视化
2. 现实问题联系
3. 前置概念
4. 反直觉之处
5. 内容要充实
```
**切除方式**：替换为 `介绍页面应包含：标题、概念解释、1-2个示例。其他内容按需添加。`
**怀疑理由**：5 项"必须"要求 LLM 每一项都生成内容，直接推高 output。这是嫌疑 1+2 的组合版，但更根本——去掉"必须包含所有"的约束，LLM 可能自然减少输出。

---

### 嫌疑 6：「HTML 内容规范中的按钮和公式规范」

**位置**：`context-prompts.ts` 第 185-194 行
**原文**：返回按钮 + 提交答案按钮 + 评估答案按钮 + LaTeX 公式规范 + Unicode 禁令
**切除方式**：替换为 `HTML 规范：只需 body 片段，用 <h1> 标题、<h2> 分节、<p> 正文。数学公式用 $...$ 和 $$...$$。`
**怀疑理由**：3 个按钮规范（back-btn / submit-btn / evaluate-btn）在介绍页中只有 back-btn 有用，但 LLM 可能因为看到 submit-btn 和 evaluate-btn 而给介绍页也加测验功能。LaTeX 规范中的禁令列表也增加理解负担。

---

### 嫌疑 7：「工具使用规范在 system prompt 中的大段描述」

**位置**：`context-prompts.ts` 第 16-184 行（约 170 行）
**原文**：每个工具的详细使用说明（create_node 的 node_id 规则、parent_id 选择规则、学科归属表、update_node 的参数说明、edit_html 的约束、search_html 的命名规则和搜索策略、修复页面时的工具选择策略等）
**切除方式**：替换为极简版——每个工具一行说明：
```
工具：create_node(创建节点) / update_node(更新节点) / edit_html(编辑HTML) / search_html(搜索HTML) / get_node(查询节点) / ...
```
**怀疑理由**：工具的 description 已经在工具定义中提供了，system prompt 中的 170 行详细说明是重复的。虽然用户认为这不会影响生成速度，但切除它可以验证：如果 output_tokens 不变，确认 H7 无影响；如果 TTFB 下降，说明 input 规模影响推理速度。

---

### 嫌疑 8：「学科归属表 + parent_id 选择规则」

**位置**：`context-prompts.ts` 第 25-46 行
**原文**：6 个学科的 ID/名称/涵盖领域表 + 4 条 parent_id 选择规则 + 跨学科禁止提醒
**切除方式**：替换为 `创建节点时选择合适的父节点，不要跨学科放置。`
**怀疑理由**：学科归属表本身不长（~500 字符），但 LLM 可能在生成 node_id 时"表演"学科判断逻辑，增加 thinking token。且这段规范与工具定义中的 node_id description 有重复。

---

### 嫌疑 9：「软件使用 9：「软件使用常见问题速查」

**位置**：`context-prompts.ts` 第 337-350 行
**原文**：8 个常见问题的完整回答（配置AI / AI不回复 / AI回复为空 / 测试连接报错 / 知识地图没节点 / 学习页面空白 / 导出数据 / 手机端连接 / 如何备份）
**切除方式**：整段删除（约 14 行，~800 字符）
**怀疑理由**：这段内容与"生成学习页面"完全无关，但 LLM 需要理解并"记住"这些信息。对 output 影响可能不大，但对 thinking token 可能有影响。作为对照组——如果切除后无变化，说明"无关内容"不影响生成速度。

---

### 嫌疑 10：「max_tokens=100000」

**位置**：`config.json` 的 `max_tokens` 字段
**原文**：100000
**切除方式**：改为 16384
**怀疑理由**：大预算可能让 LLM 倾向于"填满"允许空间。16384 足以生成完整介绍页（约 4000-5000 中文字 + HTML 标签），但远低于 100000。如果 output_tokens 远少于生产配置且页面质量可接受，说明 max_tokens 是隐性推手。

---

## 采集指标

每个变体采集：

| 指标 | 说明 |
|---|---|
| `ttfb_ms` | 首字节时间 |
| `first_content_token_ms` | 首个 content token 时间 |
| `total_ms` | 总耗时 |
| `output_tokens` | 输出 token 数（**核心指标**） |
| `input_tokens` | 输入 token 数 |
| `tok_per_sec` | 输出速度 |
| `finish_reason` | 结束原因（end_turn / length） |
| `html_size_chars` | 生成的 HTML 字符数（从 tool call 参数中提取） |

## 预期结果排序

按对 output_tokens 影响从大到小排序的预期：

1. **嫌疑 5**（5 项必含要求）→ 去掉"必须包含所有"，output 可能下降 50%+
2. **嫌疑 1**（3 倍内容）→ 去掉"3倍以上"，output 可能下降 30-40%
3. **嫌疑 2**（互动可视化）→ 去掉动画要求，output 可能下降 20-30%
4. **嫌疑 10**（max_tokens）→ 降到 16384，output 被约束在合理范围
5. **嫌疑 3**（考试规范）→ 去掉无关规范，output 可能下降 10-20%
6. **嫌疑 6**（按钮+公式规范）→ 简化后 output 可能略降
7. **嫌疑 4**（CSS 类参考）→ 影响可能较小
8. **嫌疑 8**（学科归属表）→ 影响可能较小
9. **嫌疑 7**（工具使用规范）→ 对 output 影响可能最小，但对 TTFB 可能有影响
10. **嫌疑 9**（FAQ 速查）→ 预期无影响（对照组）

## 实现步骤

### Step 1：编写测试脚本 `scripts/prompt-perf-test.mjs`

- 读取生产配置的 system prompt（从 context-prompts.ts 编译后的 dist/ 或直接拼字符串）
- 定义 10 个变体，每个变体只修改一个嫌疑点
- 使用 Anthropic Messages API 直连上游
- 采集所有指标，输出 JSON 结果
- **结果追加保存**：每次运行的结果追加到 `plan/tmp/prompt-perf-results.jsonl`（每行一个 JSON，含 round_id + timestamp + variant_id + 所有指标）
- **支持分轮执行**：每次运行就是一轮，跑完 10 个变体后退出。用户隔一段时间再跑下一轮，结果自动追加
- **去 Cache 设计**：同一轮内 10 个变体按顺序跑（变体间 30s 间隔），轮间由用户控制时间间隔

### Step 2：执行测试

- 运行 `node scripts/prompt-perf-test.mjs` 跑一轮（10 个变体，约 50 分钟）
- 隔一段时间（几小时或隔天）再跑一轮，结果追加到同一文件
- 跑满 3 轮后取每个变体的中位数
- 轮间拉长时间，让 LLM Cache 失效，避免数据失真

### Step 3：分析结果

- 按 output_tokens 下降幅度排序
- 确认哪些嫌疑点成立
- 给出具体优化建议（哪些规范可以精简/条件化）

## 关键源码参考

| 文件 | 内容 |
|---|---|
| `packages/backend/src/agents/context-prompts.ts` | 全部 3 个 system prompt 常量 |
| `packages/backend/src/agents/context.ts` | `buildSystemPrompt()` 组装逻辑 |
| `packages/backend/src/agents/tools-schemas.ts` | 16 个工具的 JSON Schema |
| `packages/backend/src/agents/tools/*.ts` | 工具 description |
| `packages/backend/data/default/config.json` | LLM 配置 |
