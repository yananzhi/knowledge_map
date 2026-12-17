线上环境聊天只回一句话就截止 —— 问题总结
项目位置
服务器：ssh root@180.76.60.240
项目目录：~/project/knowledge_map
线上地址：http://180.76.60.240:5173/
现象
用户在聊天中提问后，AI助手每次只回复一句简短的"让我看看..."，从不会真正执行工具操作（如修复HTML）。三轮对话都是如此：

用户：筷子转折点问题 → 助手："让我先看看这个页面的当前内容"
用户：请重新生成动画 → 助手："好的，让我先看看当前页面的完整内容"
用户：你怎么停了 → 助手："抱歉！让我马上查看页面内容"
根因
GLM-5.1（通过火狸代理）在多步工具调用场景下行为异常：

Step 0：模型正常调用 get_node(include_html=true) → finish_reason: tool-calls ✅
Step 1：模型收到工具结果后，应该继续调用 edit_html 修复页面，但实际只输出了一句短文本，不再调用任何工具 → finish_reason: other ❌
由于 Step 1 没有 tool calls，AI SDK 的 do-while 循环条件为 false，agent 循环直接终止
Step 1 的 finish_reason 为 "other"（非标准的 "stop"），且 usage_total 为 None
关键数据
指标	值
当前活跃模型	GLM-5.1（火狸代理，anthropic协议）
备选模型	deepseek-v4-pro（已配置未激活）
max_tokens	100000
maxSteps	30
光的折射HTML大小	46KB
Step 0 token 消耗	~9660
Step 1 token 消耗	None（代理未返回usage）
加重因素
get_node(include_html=true) 返回的 HTML 内容太大（46KB），GLM-5.1 作为推理模型面对超大上下文时选择"先看看再说"而不是继续操作
火狸代理返回非标准 stop_reason，被 AI SDK 映射为 "other"
现有工具
✅ search_nodes — 已存在，按名称/状态/标签等搜索节点，返回轻量元数据（无HTML）
✅ get_node — 返回节点详情，include_html=true 时包含完整HTML
✅ edit_html — 修改HTML内容（old_string/new_string替换）
用户提议的方案
当 get_node 返回的 HTML 太大时，改为使用 search_nodes 找到要编辑的部分，避免一次性加载全部 HTML 导致模型"放弃"。 这可以有效降低上下文压力，让模型能继续工作。