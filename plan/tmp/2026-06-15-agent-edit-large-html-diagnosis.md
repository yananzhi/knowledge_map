# 诊断报告：Agent 编辑大 HTML 文件时无响应

**日期**: 2026-06-15
**问题**: 让 Agent 修改"光的折射介绍"页面的动画时，有时能改好，有时没响应

## 复现方式

```bash
# 启动服务
bash scripts/restart.sh

# 用 CLI 工具测试
bash scripts/chat-cli.sh "修复光的折射介绍页面中第一个动画的问题：水面和筷子弯曲点位置不一致" \
  --node science-light-refraction-intro --timeout 300
```

## 根因分析

### 故障链

1. **Step 0-3**: Agent 正常搜索代码 — `search_html` → `read_html_range` × 3（只读工具）
2. **Step 4**: GLM-5.1 推理模型进入思考阶段（`reasoning-start`），思考了 ~100 秒，**只输出了 `reasoning-delta`，没有 `text-delta` 或 `tool-call`**，最终以 `finish_reason: "other"` 结束
3. **No-op retry 触发**: 检测到 Agent 只用了只读工具没有调用 `edit_html`，注入 nudge 消息重试
4. **No-op retry 重蹈覆辙**: Retry 阶段又是 `search_html` → `read_html_range` × 2 → 思考卡住 → `finish_reason: ""`，依然没有调用 `edit_html`

### 根因

**GLM-5.1 推理模型在面对复杂大 HTML 编辑任务时的失败模式**：

- 反复搜索/阅读代码（只读操作），迟迟不调用 `edit_html`
- 在需要做决策调用 `edit_html` 时，推理阶段消耗完 output budget 或超时
- `finish_reason: "other"` 是推理模型的典型失败模式——思考了很久但没产出有效输出
- No-op retry 注入的 nudge 消息不够强——LLM 仍然选择先搜索而不是直接编辑

### 关键证据

```
Step 0: 2807ms,  tokens=12875, finish=tool-calls (search_html)
Step 1: 1518ms,  tokens=25892, finish=tool-calls (read_html_range)
Step 2: 3431ms,  tokens=15872, finish=tool-calls (read_html_range)
Step 3: 2648ms,  tokens=16684, finish=tool-calls (read_html_range)
Step 4: 100295ms, tokens=?,     finish=other     (reasoning only, no output!)
```

- Step 4 耗时 100 秒，`usage: {}`（空），`finish_reason: "other"`
- 所有 step 的 `cumulative_output_tokens = 0`（usage 提取失败，可能是协议适配问题）

### "有时能改好"的原因

推测与以下因素相关：
1. **上下文窗口大小**: 如果之前已有对话历史，LLM 可能已看过代码，直接调用 edit_html
2. **搜索结果质量**: 如果 search_html 返回了足够的上下文，LLM 可能在一次推理中就决定调用 edit_html
3. **推理模型的随机性**: GLM-5.1 有时在推理后直接输出 tool-call，有时陷入"过度分析"

## 可能的改进方向

### 1. 强化 no-op retry 的 nudge 消息

当前 nudge:
```
[系统提示：你刚才只查看了代码但没有进行修改。请立即使用 edit_html 工具完成修改，不要只输出文字描述。]
```

问题：LLM 收到 nudge 后仍然选择先搜索。可以考虑：
- 在 nudge 中附带之前搜索到的关键代码片段，避免 LLM 再次搜索
- 更强的指令："禁止再次调用 search_html 或 read_html_range，只使用 edit_html"

### 2. 限制搜索轮次

- 在系统提示中明确："对于已选中的节点，最多搜索 3 次，然后必须调用 edit_html"
- 或在代码层面限制：如果连续 3 次只读工具调用，自动注入 nudge

### 3. 处理 `finish_reason: "other"`

- 当检测到 `finish_reason: "other"` 时，除了 no-op retry，还可以：
  - 缩减上下文后重试（去掉之前的搜索结果，只保留 nudge + 关键代码）
  - 切换到非推理模式（`experimental_thinking: {type: "disabled"}`）后重试

### 4. 修复 usage 统计

所有 step 的 `cumulative_output_tokens = 0`，说明 Anthropic 协议适配器没有正确提取 usage。
这导致无法准确判断是否因 token budget 耗尽导致失败。

## 工具

- **chat-cli.sh**: `bash scripts/chat-cli.sh "prompt" --node NODE_ID --timeout 300`
  - `--raw`: 打印原始 SSE 事件
  - `--summary`（默认）: 打印结构化摘要，自动检测只读模式和 finish_reason=other
