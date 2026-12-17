# Prompt 性能诊断：执行计划

## 前置条件

- [x] 测试脚本已写好：`scripts/prompt-perf-test.mjs`
- [x] 已验证脚本可跑通（dummy prompt + 直连讯飞 API）
- [x] 直连讯飞 API：`https://maas-coding-api.cn-huabei-1.xf-yun.com/anthropic`
- [x] 重试机制：502/503/504/429/网络错误/流中断 → 整个变体重跑，最多 3 次
- [x] 结果追加保存：`plan/tmp/prompt-perf-results.jsonl`，不会被覆盖

## 执行配置

| 项目 | 值 |
|---|---|
| **Model** | xopglm51 |
| **Base URL** | `https://maas-coding-api.cn-huabei-1.xf-yun.com/anthropic`（直连讯飞，不走本地代理） |
| **User Message** | `我需要你给我生成一个小数的认识学习页面。`（真实 prompt） |
| **Max Tokens** | 100000（V10 变体为 16384） |
| **Tools** | 16 个工具定义（与生产一致） |
| **变体间间隔** | 30s |
| **每轮变体数** | 11 个（V0 基线 + V1-V9 嫌疑1-9 + V10 max_tokens） |
| **总轮数** | 3 轮 |

## 时间估算

每个变体预期耗时：
- LLM 生成 ~16,000 output tokens @ ~29 tok/s ≈ **~550s（~9 分钟）**
- 加上 30s 间隔

**单轮耗时**：11 × 550s + 10 × 30s = 6,350s ≈ **~106 分钟（~1 小时 46 分钟）**

**三轮总耗时**：3 × 106 分钟 + 2 × 5 分钟 = 328 分钟 ≈ **~5.5 小时**（含轮间 5 分钟等待，全自动无需手动干预）

## 执行步骤

### Step 1：切换到真实 prompt

编辑 `scripts/prompt-perf-test.mjs` 第 37 行，将 `USE_REAL_PROMPT` 改为 `true`：
```
const USE_REAL_PROMPT = true;
```

### Step 2：一键跑 3 轮

```bash
node scripts/prompt-perf-test.mjs --rounds=3
```

- 自动连续跑 3 轮，每轮 11 个变体
- 轮间自动等 5 分钟（Anthropic cache TTL）
- 变体间等 30s
- 遇 502/503 等错误自动重跑整个变体（最多 3 次）
- 结果追加到 `plan/tmp/prompt-perf-results.jsonl`
- 预计总耗时 ~5.5 小时，无需手动干预

### Step 3：分析结果

三轮跑完后，分析 `plan/tmp/prompt-perf-results.jsonl`：
- 按 `variant_id` 分组，取每个变体 3 轮的 output_tokens 中位数
- 计算各变体相对 V0 基线的 output_tokens 下降百分比
- 按 output_tokens 下降幅度排序
- 确认哪些嫌疑点成立

## 可选：只跑关键变体快速验证

如果 5 小时太长，可以先只跑 4 个关键变体验证方向：

```bash
node scripts/prompt-perf-test.mjs --only V0,V1,V5,V10 --rounds=3
```

- V0：基线
- V1：去掉「3倍以上」（预期影响最大之一）
- V5：简化「5项必含要求」（预期影响最大）
- V10：max_tokens=16384

4 个变体 × ~550s + 3 × 30s ≈ **~40 分钟/轮**，三轮 ~2 小时。

## 异常处理

| 情况 | 处理 |
|---|---|
| 502/503/504/429 | 自动重跑整个变体，最多 3 次（间隔 30s→60s→120s） |
| 流中断 | 同上，自动重跑 |
| 3 次重跑都失败 | 记录 error，继续下一个变体 |
| 非重试型错误（400 等） | 记录 error，继续下一个变体 |
| 脚本被 Ctrl+C 中断 | 已跑完的变体结果已保存，下次跑会追加新 round_id |

## 结果文件格式

每行一个 JSON，关键字段：

```json
{
  "round_id": "round-1784909328610",
  "timestamp": "2026-07-25T10:00:00.000Z",
  "variant_id": "V0",
  "variant_label": "基线（生产配置）",
  "suspect": "none",
  "user_message": "我需要你给我生成一个小数的认识学习页面。",
  "prompt_chars": 13631,
  "prompt_delta_chars": 0,
  "max_tokens": 100000,
  "attempt": 0,
  "ttfb_ms": 6935,
  "first_content_token_ms": 6935,
  "total_ms": 6936,
  "output_tokens": 15908,
  "input_tokens": 8915,
  "tok_per_sec": 29.3,
  "finish_reason": "end_turn",
  "html_size_chars": 45000,
  "tool_calls": [{"name": "create_node", "input_keys": ["node_id", "node_label", "parent_id", "html"]}],
  "text_length": 200,
  "stream_interrupted": false
}
```
