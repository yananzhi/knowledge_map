# 从死掉的 Session 恢复进度

当 Claude Code session 因 API 错误（502/503）、max tokens 耗尽、或其他原因中断时，
可以从 session 的 transcript 文件中提取进度信息，在新 session 中继续工作。

## Session 数据位置

```
~/.claude/projects/d--work-dir-knowledge-map/
├── {sessionId}.jsonl                    # 主 session transcript
├── {sessionId}/                        # session 子目录
│   ├── subagents/                       # 子 agent 的 transcript
│   │   ├── agent-{id}.jsonl             # 子 agent 执行记录
│   │   └── agent-{id}.meta.json         # 子 agent 描述（任务名、agent 类型）
│   └── tool-results/                    # 工具执行结果缓存
└── memory/                              # 跨 session 持久化记忆
```

Windows 实际路径：`C:\Users\{user}\.claude\projects\d--work-dir-knowledge-map\`

## 快速恢复流程

### 第 1 步：找到目标 Session

```bash
# 列出所有 session，按大小排序找最大的（通常是最近工作的）
ls -lhS ~/.claude/projects/d--work-dir-knowledge-map/*.jsonl | head -5

# 或者按修改时间排序
ls -lt ~/.claude/projects/d--work-dir-knowledge-map/*.jsonl | head -10
```

记下 `{sessionId}`，后续步骤都用它。

### 第 2 步：确认 Session 的任务内容

```bash
# 读取第一条用户消息，确认这是哪个 session
head -3 {sessionId}.jsonl | python3 -c "
import sys, json
for line in sys.stdin:
    obj = json.loads(line)
    if obj.get('type') == 'user' and 'message' in obj:
        msg = obj['message']
        if isinstance(msg, dict) and msg.get('role') == 'user':
            content = msg.get('content', '')
            if isinstance(content, list):
                for block in content:
                    if isinstance(block, dict) and block.get('type') == 'text':
                        print(block['text'][:500])
            elif isinstance(content, str):
                print(content[:500])
            break
"
```

### 第 3 步：查看 AI 标题（快速摘要）

Session 启动时 AI 会生成标题，写在 `ai-title` 类型的消息里：

```bash
grep '"ai-title"' {sessionId}.jsonl | python3 -c "
import sys, json
for line in sys.stdin:
    obj = json.loads(line)
    print(obj.get('aiTitle', '?'))
"
```

### 第 4 步：提取 Assistant 关键输出

提取 session 中所有 assistant 的文本输出，找到进度汇总、分析结论等：

```bash
python3 << 'EOF'
import json, sys
sys.stdout.reconfigure(encoding='utf-8')

with open('{sessionId}.jsonl', 'r', encoding='utf-8') as f:
    lines = f.readlines()

for i, line in enumerate(lines):
    try:
        obj = json.loads(line)
        if obj.get('type') == 'assistant':
            msg = obj.get('message', {})
            if isinstance(msg, dict):
                content = msg.get('content', [])
                if isinstance(content, list):
                    for block in content:
                        if isinstance(block, dict) and block.get('type') == 'text' and len(block.get('text','')) > 100:
                            print(f'=== Line {i} ===')
                            print(block['text'][:2000])
                            print()
    except:
        pass
EOF
```

### 第 5 步：确认哪些文件被实际修改了

查看 session 中对项目文件的所有 Edit/Write 操作：

```bash
python3 << 'EOF'
import json, sys
sys.stdout.reconfigure(encoding='utf-8')

with open('{sessionId}.jsonl', 'r', encoding='utf-8') as f:
    lines = f.readlines()

edits = []
for i, line in enumerate(lines):
    try:
        obj = json.loads(line)
        if obj.get('type') == 'assistant':
            msg = obj.get('message', {})
            if isinstance(msg, dict):
                content = msg.get('content', [])
                if isinstance(content, list):
                    for block in content:
                        if isinstance(block, dict) and block.get('type') == 'tool_use':
                            name = block.get('name', '')
                            inp = block.get('input', {})
                            if name in ('Edit', 'Write'):
                                fp = inp.get('file_path', '')
                                edits.append((i, name, fp))
    except:
        pass

print(f'Total file edits: {len(edits)}')
for line_no, tool, fp in edits:
    print(f'  Line {line_no}: {tool} {fp}')
EOF
```

### 第 6 步：检查子 Agent 完成状态

如果 session 使用了子 Agent（Agent tool），检查哪些完成了、哪些中断了：

```bash
# 列出所有子 agent 的任务描述和 transcript 行数
python3 << 'EOF'
import json, sys, os, glob
sys.stdout.reconfigure(encoding='utf-8')

meta_dir = '{sessionId}/subagents/'

for meta_file in sorted(glob.glob(os.path.join(meta_dir, '*.meta.json'))):
    with open(meta_file, 'r', encoding='utf-8') as f:
        meta = json.loads(f.read())
    desc = meta.get('description', '?')
    agent_id = os.path.basename(meta_file).replace('.meta.json', '')
    transcript_file = os.path.join(meta_dir, f'{agent_id}.jsonl')

    with open(transcript_file, 'r', encoding='utf-8') as f:
        tlines = f.readlines()

    # Check if agent has substantial final text (analysis completed)
    has_final = False
    for tline in reversed(tlines):
        try:
            obj = json.loads(tline)
            if obj.get('type') == 'assistant':
                msg = obj.get('message', {})
                if isinstance(msg, dict):
                    content = msg.get('content', [])
                    if isinstance(content, list):
                        for block in content:
                            if isinstance(block, dict) and block.get('type') == 'text' and len(block.get('text','')) > 200:
                                has_final = True
                                break
                if has_final:
                    break
        except:
            pass

    status = 'DONE' if has_final else 'INCOMPLETE'
    print(f'  [{status}] {len(tlines):3d} lines | {desc}')
EOF
```

### 第 7 步：提取子 Agent 的分析结果

从已完成的子 agent transcript 中提取最终分析文本：

```bash
python3 << 'EOF'
import json, sys, os, glob
sys.stdout.reconfigure(encoding='utf-8')

meta_dir = '{sessionId}/subagents/'

for meta_file in sorted(glob.glob(os.path.join(meta_dir, '*.meta.json'))):
    with open(meta_file, 'r', encoding='utf-8') as f:
        meta = json.loads(f.read())
    desc = meta.get('description', '?')
    agent_id = os.path.basename(meta_file).replace('.meta.json', '')
    transcript_file = os.path.join(meta_dir, f'{agent_id}.jsonl')

    with open(transcript_file, 'r', encoding='utf-8') as f:
        tlines = f.readlines()

    last_text = ''
    for tline in reversed(tlines):
        try:
            obj = json.loads(tline)
            if obj.get('type') == 'assistant':
                msg = obj.get('message', {})
                if isinstance(msg, dict):
                    content = msg.get('content', [])
                    if isinstance(content, list):
                        for block in content:
                            if isinstance(block, dict) and block.get('type') == 'text' and len(block.get('text','')) > 200:
                                last_text = block['text']
                                break
                if last_text:
                    break
        except:
            pass

    if last_text:
        print(f'\n{"="*60}')
        print(f'### {desc}')
        print(f'{"="*60}')
        print(last_text[:3000])
EOF
```

## Transcript JSONL 格式参考

每行是一个 JSON 对象，常见 type：

| type | 说明 |
|------|------|
| `user` | 用户消息，`message.content` 含文本或 IDE 选区 |
| `assistant` | AI 回复，`message.content` 是数组，含 `text` 和 `tool_use` 块 |
| `tool_result` | 工具执行结果（对应用户侧的权限审批） |
| `system` | 系统消息（context 窗口压缩、提醒等） |
| `queue-operation` | session 入队/出队操作 |
| `ai-title` | AI 生成的 session 标题 |
| `last-prompt` | 最近一次用户输入 |
| `attachment` | 附加信息（skill listing、file-history 等） |
| `file-history-snapshot` | 文件修改快照 |

### 子 Agent meta.json 格式

```json
{
  "agentType": "general-purpose",   // agent 类型
  "description": "分析 04-Agent核心流程.md",  // 任务描述
  "toolUseId": "call_xxx"          // 对应主 transcript 的 tool_use ID
}
```

### Assistant content 块类型

| block.type | 说明 |
|------------|------|
| `text` | 文本输出，`text` 字段含内容 |
| `tool_use` | 工具调用，`name` 含工具名，`input` 含参数 |

## 常见恢复场景

### 场景 1：批量任务完成到一半

1. 提取主 transcript 中的进度汇总消息（assistant text 块）
2. 用第 5 步确认哪些文件已实际修改
3. 用第 6/7 步确认哪些子 agent 已完成分析
4. 区分「已完成 + 已写入」vs「已完成但未写入」vs「未完成」
5. 在新 session 中只继续未完成的部分

### 场景 2：子 Agent 结果丢失

子 agent 的分析结果存在 transcript 中，即使主 session 死掉了，
子 agent 的 transcript 仍然是完整的。用第 7 步可以提取。

### 场景 3：Session 死于 API 502/503

通常是 LLM 代理临时不可用。检查 transcript 末尾：
```bash
tail -20 {sessionId}.jsonl | grep -i "error\|502\|503"
```
确认死因后，直接在新 session 继续未完成的工作即可。

### 场景 4：Session 死于 max tokens

主 transcript 会在 context window 被压缩后继续（`system` type 消息），
但如果彻底超出限制，session 会中断。已写入磁盘的文件修改不受影响，
只丢失了「还未执行的步骤」。从最后的 assistant 输出中确认断点位置。
