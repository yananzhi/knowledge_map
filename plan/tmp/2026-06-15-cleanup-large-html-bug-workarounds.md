# 清理大文件编辑 bug 的猜测性代码

**日期**: 2026-06-15
**状态**: 待执行（下一个 session）
**关联**: [bug-agent-edit-large-html-no-response.md](bug-agent-edit-large-html-no-response.md)

## 背景

Agent 编辑大 HTML 文件时出现 `finish_reason: "other"` 导致无响应。我们花了很多时间猜测原因并写了各种修复代码。最终发现根因是 **huolilink 代理在 GLM-5.1 thinking 阶段截断 SSE 流**，不是我们代码的问题。换个代理就完全正常。

现在知道了真实原因，需要回头审视当时基于猜测写的代码：
- 有些是通用改进，应该保留（如避免把整个 HTML 塞进上下文）
- 有些是针对错误假设的 hack，应该干掉（如主动加提示语让 Agent 编辑）

## 意图

1. **梳理**：找出所有为了解决这个 bug 而写的代码（agent-flow.ts 中的 nudge/retry、系统提示词变更等）
2. **分类**：哪些是有用的通用改进、哪些是基于错误假设的 hack
3. **清理**：干掉那些基于错误假设的代码，保留通用改进
4. **测试**：清理后跑全量测试确认无破坏

## 已知资料

### 根因确认

huolilink 代理在 GLM-5.1 thinking 阶段截断 SSE 流：
- 没有发送 `message_delta`（含 stop_reason）和 `message_stop` 事件
- AI SDK 将缺失的 stop_reason 映射为 `finish_reason: "other"`
- 问题是间歇性的（约 80% 复现率），换讯飞代理完全正常
- thinking 内容分析：模型在分析循环但不是幻觉，流在模型即将输出答案时被截断

### 可能需要清理的代码方向

1. **nudge/retry 逻辑**（agent-flow.ts 中的 no-op retry）：检测到 Agent 只用只读工具后注入提示语，强行让 Agent 编辑。这是基于"Agent 不知道要编辑"的假设，实际原因是代理截断导致 Agent 根本没机会输出工具调用
2. **系统提示词中关于 HTML 编辑的强化指令**：如果是为了强迫 Agent 编辑而加的，可能不需要
3. **其他针对"Agent 不编辑"症状的 workaround**

### 可能应该保留的代码方向

1. **避免整个 HTML 塞进上下文**（read_html_range、search_html、explore_html 工具）：这是通用优化，减少 token 消耗
2. **custom fetch 拦截器**（llm.ts）：诊断工具，长期有用
3. **大响应转储**（llm.ts + LLM_FETCH_DUMP_DIR）：诊断工具
4. **chat-cli.sh + chat-cli-parser.py**：诊断工具
5. **step 元数据日志**（agent-flow.ts）：诊断信息

### 关键文件

- `packages/backend/src/agents/agent-flow.ts` — no-op retry / nudge 逻辑、SILENT_TOOLS
- `packages/backend/src/agents/tools/` — HTML 相关工具定义
- `packages/backend/src/services/llm.ts` — custom fetch 拦截器（保留）
- `packages/backend/data/default/agents/*.md` — 系统提示词

### bug 追踪文档

[bug-agent-edit-large-html-no-response.md](bug-agent-edit-large-html-no-response.md) 中有完整的根因分析、假设验证结果、改进方向列表。"改进方向"章节里列的方向也需要根据根因重新评估——哪些还有意义，哪些已经不需要了。
