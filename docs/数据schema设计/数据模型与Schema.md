# 数据模型与 Schema 设计

> **文档状态：⚠️ 严重过时**（2026-06 审计）
>
> **未实现功能点**：
> | # | 功能点 | 说明 |
> |---|---|---|
> | 1 | auto_intro 参数 | create_node 不含此参数，代码走了 plan_intro_page 多步生成路径 |
> | 2 | VALID_TRANSITIONS 状态机 | isValidTransition() 直接 return true，VALID_TRANSITIONS 常量不存在 |
> | 3 | NodeStatus 含 "learning" | V2+ 已移除，映射为 unvisited |
> | 4 | profile.json 学生画像 | Schema/服务/路由均未实现（V2计划） |
> | 5 | actions.jsonl session_id 写入 | schema有定义但 record_progress 工具未传入 |
> | 6 | config.json _version 文档写2 | 实际 CURRENT_DATA_VERSION=4 |
> | 7 | chat-sessions auto_archive 标注待实现 | 代码已实现(messages>=100自动归档) |
> | 8 | _orphan.json 自动检测 | readFullMap 不调用 detectOrphans()，需手动触发 |
>
> **已过时设计点**：CURRENT_DATA_VERSION=2→4；NodeStatus 4值→3值；MasterySchema 缺 V3 扩展(quiz_count/concepts)；NodeTypeSchema 缺 page:wrongbook；LLMConfig 缺 max_tokens；UserConfig 缺 content_gen/_version；SessionMeta 缺 title_source；MapRoot 缺 _version/_migration_failed

> **2026-12-25 复核（数据/Agent 文档同步）**：
> - 当前 `CURRENT_DATA_VERSION = 19`。V19 移除 `page:exercise`，练习页并入 `page:quiz`（`packages/backend/src/services/migration/upgrade-node-type-v19.ts`）；V17 新增 `page:note` / `note_uid`。
> - `config.json` 已改为连接式结构，版本为独立的 `CURRENT_CONFIG_VERSION = 18`（`packages/shared/src/schemas/config.ts:5`）：`llms` 的 value 是 `LlmConnectionSchema`（含 `models[]`，每个模型可配 `context_window_tokens` / `max_tokens` / `thinking_*` / `vision` / `proxy_url`）。旧单 LLM 形态仍可兼容读取。
> - 模型元数据可按 models.dev 目录尽力填充（`packages/backend/src/services/model-metadata.ts`）；设置页 token 数量输入支持 `128K` / `1.5M` 简写（`packages/frontend/src/utils/token-count.ts`）。二者都是设置辅助，不是上下文预算统计。
> - 本页 §3.1、§5.1、§8 与附录保留早期 V1–V3 设计快照；当前字段以 `packages/shared/src/schemas/` 为准，V19 具体变更见 [数据格式 兼容升级方案.md](数据格式 兼容升级方案.md)。

本文档定义用户数据目录结构、各数据文件的精确 Schema（Zod 定义）、命名规范、三层日志设计、受保护路径，以及 V1→V2→V3 的演进记录。

---

## 1. 用户数据目录结构

每个用户拥有独立数据目录 `data/{userId}/`，用户之间完全隔离。

```
data/{userId}/
  ├── map.json                       # 顶层知识树（根节点 + 学科分支引用）
  ├── config.json                    # 用户 LLM 配置（⚠️ 含 API key，敏感）
  │
  ├── chat-sessions/                 # 对话历史（多 session 目录）
  │   ├── _index.json               # session 索引（列表 + 元数据）
  │   ├── {sessionId}.json          # 活跃 session
  │   └── _archive/                  # 归档 session
  │       └── {sessionId}.json
  │
  ├── nodes/                         # 知识节点（每个节点 = 一个文件夹）
  │   ├── {nodeId}/                  # 节点文件夹
  │   │   ├── node.json              #   结构化元数据（低频写）
  │   │   ├── mastery.json           #   学习描述（LLM 高频写）
  │   │   └── *.html                 #   HTML 页面文件（零到多个）
  │   │
  │   ├── _trash.json                # 回收站索引（元数据）
  │   ├── _trash/                    # 被删节点的文件夹
  │   │   └── {nodeId}/
  │   │       ├── node.json
  │   │       ├── mastery.json
  │   │       └── *.html
  │   ├── _inbox.json                # 收件箱（未确定归属的知识节点）
  │   └── _orphan.json               # 孤立节点记录
  │
  ├── actions.jsonl                  # 学习动作记录流（追加写入）
  └── traces/                        # 调试日志目录（admin-only）
      └── {traceId}.jsonl
```

### 目录层级设计原则

| 原则 | 说明 |
|---|---|
| 文件即数据 | JSON 文档就是数据源，后端直接读写，不经过数据库 |
| 一个用户一个目录 | 用户间完全隔离，目录即沙箱 |
| 节点 = 文件夹 | 每个知识节点是 `nodes/{id}/` 文件夹，内含 node.json + mastery.json + HTML 文件 |
| Page=Node | 页面型节点与普通知识节点结构相同，只是多了 HTML 文件 |
| 深度有界 | 知识树嵌套深度上限 20 层（Guard 层强制） |
| 特殊文件 _ 前缀 | `nodes/` 下的特殊文件/文件夹以 `_` 前缀标识，节点 ID 禁止 `_` 前缀 |

### 节点文件夹示例

```
nodes/
  math/                        # 数学节点（知识点型）
    ├── node.json
    └── mastery.json

  math-fraction/               # 分数节点（知识点型）
    ├── node.json
    └── mastery.json

  math-fraction-exercise/      # 分数练习（页面型节点）
    ├── node.json
    ├── mastery.json
    └── fraction-exercise.html

  math-fraction-intro/         # 分数介绍（页面型节点，auto_intro 创建）
    ├── node.json
    ├── mastery.json
    └── math-fraction-intro.html
```

---

## 2. 文件命名规范

### 2.1 userId

```
正则：/^[a-zA-Z0-9_-]+$/
最小长度：1
最大长度：64
```

安全约束：userId 不可包含路径分隔符（`/`、`\`）、路径遍历字符（`..`）、特殊字符。当前 MVP 硬编码为 `"default"`。

### 2.2 nodeId

```
正则：/^[a-z]+(-[a-z]+)*$/
示例：math, math-fraction, math-fraction-add
```

设计约束：
- 至少包含一个连字符（根级学科节点除外，如 `math`）
- 连字符数量暗示层级深度
- 最大深度 20 层（Guard 层强制）
- **禁止 `_` 前缀**——`_` 前缀保留给特殊系统文件
- nodeId 即为文件夹名：`nodes/{nodeId}/`

### 2.3 HTML 文件名

```
格式：{语义化名称}.html 或 {nodeId}.html
示例：fraction-exercise.html, math-fraction-intro.html
```

存储位置：`nodes/{nodeId}/*.html`（直接在节点文件夹根目录）。

### 2.4 traceId

```
格式：t_{timestamp}_{random}
示例：t_1747302595123_a1b2c3
```

生成规则：由 `generateTraceId()` 函数生成，时间戳 + 4 位随机字符。

### 2.5 sessionId

```
格式：s_{timestamp}
示例：s_20260515_100000
```

时间戳精确到秒，使用本地时间便于人工识别。可选关联 `node_id`。

---

## 3. Schema 定义

> 以下 Zod Schema 与代码 `packages/shared/src/schemas/` 保持同步。

> 版本提示：下方代码片段与枚举是早期快照（缺 `page:wrongbook`、`page:note` 等）；当前定义见 `packages/shared/src/schemas/map.ts:30-70`，`page:exercise` 只保留在 V18 及以前的冻结枚举（`NodeTypeV18Schema`）中。

### 3.1 node.json — 结构化元数据

变更频率低，节点创建后基本不变。

```typescript
// packages/shared/src/schemas/map.ts

const NodeStatus = z.enum(["unvisited", "learning", "mastered", "need_review"]);

const NodeTypeSchema = z.enum([
  "knowledge",        // 组织/概念节点（如"分数"）
  "page:intro",       // 介绍页面
  "page:exercise",    // 练习页面
  "page:review",      // 复习总结页面
  "page:quiz",        // 测验页面
  "page:reference",   // 参考资料/小抄页面
  "page:other",      // 其他不便于分类的页面类型
]);

const KnowledgeNodeSchema = z.object({
  id: z.string(),
  label: z.string(),
  parent: z.string().optional(),
  children: z.array(z.string()).default([]),
  level: z.enum(["primary", "middle", "high", "college", "general"]).default("general"),
  grade: z.string().optional(),
  tags: z.array(z.string()).default([]),
  status: NodeStatus.default("unvisited"),
  relations: z.array(z.string()).default([]),
  node_type: NodeTypeSchema.default("knowledge"),
  html_files: z.array(z.string()).default([]),
});
```

| 字段 | 类型 | 必填 | 说明 |
|---|---|---|---|
| `id` | string | 是 | 唯一标识，kebab-case，禁止 `_` 前缀 |
| `label` | string | 是 | 中文显示名称 |
| `parent` | string? | 否 | 父节点 ID，根级学科节点无 parent |
| `children` | string[] | 否（默认 []） | 子节点 ID 列表 |
| `level` | enum | 否（默认 `"general"`） | 学段：primary / middle / high / college / general |
| `grade` | string? | 否 | 具体年级，如 `"3"` / `"7"` / `"大一"` |
| `tags` | string[] | 否（默认 []） | 自由标签，可搜索、可聚类 |
| `status` | enum | 否（默认 `"unvisited"`） | 学习状态 |
| `relations` | string[] | 否（默认 []） | 关联节点 ID（横向联系） |
| `node_type` | enum | 否（默认 `"knowledge"`） | 节点类型，冒号分隔 |
| `html_files` | string[] | 否（默认 []） | HTML 文件名列表，按写入顺序 |

**节点类型语义**：

| node_type | 语义 | 典型用途 |
|---|---|---|
| `knowledge` | 组织/概念节点 | 知识分类、分组，如"分数" |
| `page:intro` | 介绍页面 | 知识点入门介绍、概念解释 |
| `page:exercise` | 练习页面 | 互动练习题 |
| `page:review` | 复习总结 | 知识点回顾与总结 |
| `page:quiz` | 测验页面 | 正式测验、考试模拟 |
| `page:reference` | 参考资料 | 公式表、小抄、速查手册 |
| `page:other` | 其他页面 | 不便于归类的内容 |

**V19 变更**：上表 `page:exercise` 行自 V19 起作废（并入 `page:quiz`）；`page:note` 自 V17 起加入。当前有效值见 `NodeTypeSchema`。

**设计决策**：用 `page:intro` 冒号分隔而非嵌套对象——Zod 扁平简单、LLM schema 直接、`startsWith("page:")` 判断方便、`split(":")` 提取子类型。

**示例**（知识点节点）：
```json
{
  "id": "math-fraction",
  "label": "分数",
  "parent": "math",
  "children": ["math-fraction-intro", "math-fraction-add"],
  "level": "middle",
  "grade": "7",
  "tags": ["基础运算"],
  "status": "learning",
  "relations": ["math-decimal"],
  "node_type": "knowledge",
  "html_files": []
}
```

**示例**（页面节点）：
```json
{
  "id": "math-fraction-intro",
  "label": "分数介绍",
  "parent": "math-fraction",
  "children": [],
  "level": "middle",
  "grade": "7",
  "tags": [],
  "status": "learning",
  "relations": [],
  "node_type": "page:intro",
  "html_files": ["math-fraction-intro.html"]
}
```

**示例**（多 HTML 节点）：
```json
{
  "id": "math-fraction-exercise",
  "label": "分数练习",
  "parent": "math-fraction",
  "children": [],
  "level": "middle",
  "grade": "7",
  "tags": [],
  "status": "learning",
  "relations": [],
  "node_type": "page:exercise",
  "html_files": ["fraction-exercise-v1.html", "fraction-exercise-v2.html"]
}
```

### 3.2 mastery.json — 学习描述

LLM 高频读写，独立于 node.json 避免并发冲突和全量重写。

```typescript
const MasterySchema = z.object({
  mastery: z.string().optional(),
  last_topic: z.string().optional(),
  first_learn: z.string().datetime().optional(),
  last_review: z.string().datetime().optional(),
});
```

| 字段 | 类型 | 必填 | 说明 |
|---|---|---|---|
| `mastery` | string? | 否 | 自然语言描述学到什么程度 |
| `last_topic` | string? | 否 | 最近学习的内容摘要 |
| `first_learn` | datetime? | 否 | 首次学习时间 |
| `last_review` | datetime? | 否 | 最后复习时间 |

**示例**：
```json
{
  "mastery": "能做简单分数加减，未学乘除",
  "last_topic": "分数通分与约分",
  "first_learn": "2026-05-19T10:00:00Z",
  "last_review": "2026-05-19T14:30:00Z"
}
```

**合并类型**：API / 内存中使用 `KnowledgeNode = z.infer<typeof KnowledgeNodeSchema> & Mastery`，合并 node.json 和 mastery.json 的字段。

### 3.3 状态机

```
VALID_TRANSITIONS = {
  "unvisited":    ["learning"],
  "learning":     ["mastered", "need_review"],
  "mastered":      ["need_review"],
  "need_review":  ["learning", "unvisited"],
}
```

| 当前状态 | 允许转换到 | 触发条件 |
|---|---|---|
| unvisited | learning | 用户发起学习 |
| learning | mastered | 通过 quiz 测验（Guard 校验） |
| learning | need_review | 超过复习阈值 |
| mastered | need_review | 超过复习阈值 |
| need_review | learning | 用户开始复习 |
| need_review | unvisited | 重置节点 |

### 3.4 多 HTML 文件模型

- 一个节点可有零到多个 HTML 文件
- 写入新 HTML 时不删除旧文件（防死链接）
- `html_files` 列表持久化在 `node.json` 中，按写入顺序排列
- "主页面"判定优先级：`{nodeId}.html` > 字母序第一个
- `has_html` 运行时字段：有任意 HTML 即为 true
- `html_file` 运行时字段：返回主页面文件名

### 3.5 auto_intro 级联创建

`create_node` 新增 `auto_intro: boolean` 参数。当 `node_type` 为 `knowledge` 且 `auto_intro=true` 时：

1. 创建知识点节点（node_type="knowledge"）
2. 自动在其下创建 `{nodeId}-intro` 子节点（node_type="page:intro"）
3. 自动生成模板 HTML

Guard 计数：`auto_intro=true` 计为 2 个有效节点。

### 3.6 map.json — 地图索引

```typescript
const MapRootSchema = z.object({
  id: z.string(),
  label: z.string(),
  children: z.array(
    z.object({
      id: z.string(),
      label: z.string(),
      ref: z.string(),    // 节点文件路径，如 "nodes/math/node.json"
    })
  ),
});
```

**示例**：
```json
{
  "id": "root",
  "label": "知识地图",
  "children": [
    { "id": "math", "label": "数学", "ref": "nodes/math/node.json" },
    { "id": "chinese", "label": "语文", "ref": "nodes/chinese/node.json" },
    { "id": "english", "label": "英语", "ref": "nodes/english/node.json" },
    { "id": "science", "label": "科学", "ref": "nodes/science/node.json" },
    { "id": "general", "label": "通识", "ref": "nodes/general/node.json" },
    { "id": "profession", "label": "专业知识", "ref": "nodes/profession/node.json" }
  ]
}
```

---

## 4. 特殊节点 Schema

### 4.1 _trash.json — 回收站

```typescript
const TrashEntrySchema = z.object({
  id: z.string(),
  label: z.string(),
  deleted_at: z.string().datetime(),
});

const TrashSchema = z.object({
  entries: z.array(TrashEntrySchema).default([]),
});
```

存储方式：`_trash.json` 只存元数据用于列表展示。删节点时整个文件夹移到 `_trash/{nodeId}/`，恢复时移回来。

上限：50 条，30 天过期自动清理。

### 4.2 _inbox.json — 收件箱

```typescript
const InboxSchema = z.object({
  entries: z.array(KnowledgeNodeSchema).default([]),
});
```

收件箱存轻量节点快照（最多 10 条），因为收件箱节点还没有文件夹。归位时创建文件夹结构。

### 4.3 _orphan.json — 孤立节点记录

```typescript
const OrphanEntrySchema = z.object({
  id: z.string(),
  reason: z.string(),
  detected_at: z.string().datetime(),
});

const OrphanSchema = z.object({
  entries: z.array(OrphanEntrySchema),
});
```

记录引用断裂的节点（`parent` 字段指向不存在的节点），`readFullMap` 时自动检测。

---

## 5. 配置与对话 Schema

### 5.1 config.json — 用户 LLM 配置

```typescript
const LLMConfigSchema = z.object({
  protocol: z.enum(["openai", "anthropic"]).default("openai"),
  provider: z.string().default("deepseek"),
  model: z.string().default("deepseek-chat"),
  api_key: z.string().optional(),
  base_url: z.string().default("https://api.deepseek.com"),
});

const UserConfigSchema = z.object({
  llms: z.record(z.string(), LLMConfigSchema).optional(),
  active_llm: z.string().optional(),
});
```

**多 LLM 格式**：`llms` 是具名配置的 record，`active_llm` 指定当前激活的配置名。向后兼容旧单 LLM 格式 `{ llm: LLMConfig }`，服务层自动迁移。

**2026-12-25 现状（连接式配置，`CURRENT_CONFIG_VERSION = 18`）**：
- `_version` 为 `CURRENT_CONFIG_VERSION`，不跟随 `CURRENT_DATA_VERSION`。
- `llms` 是 `Record<connectionId, LlmConnection>`；连接含 `name`、`protocol`（`openai` / `openai-responses` / `anthropic` / `google`）、`provider`、`base_url`、`api_key?`、`openai_store?`、`default_model`、`models: LlmModel[]`。模型级字段含 `context_window_tokens?`、`max_tokens?`、`thinking_mode?`、`thinking_budget?`、`thinking_effort?`、`vision?`、`proxy_url?`。
- `active_llm` 存连接 ID；会话可用 `llm_selection` 覆盖选中的连接与模型。旧 `llms: Record<name, LLMConfig>` 由 `ConfigService` 兼容迁移为连接。
- 连接导出文件 `.kw-llm.json` 当前 `_version = LLM_CONNECTION_FILE_FORMAT_VERSION = 3`（v2 旧连接级 `proxy_url` 由 `upgradeLlmConnectionFile` 升级导入）；旧单 LLM 导出文件 `LLMConfigFileSchema` 仍保留 `_version = 1`。
- 模型元数据（`context_window_tokens` / `max_tokens` / `vision`）由设置页调用 `POST /api/config/model-metadata/:userId` 从 models.dev 目录尽力匹配，仅填充空字段；token 数量输入支持 `128K` / `1.5M` 简写。

**安全标注**：
- 含敏感数据：`api_key` 是用户 LLM API 密钥
- 工具禁止读取：Agent 工具不可通过任何途径读取此文件
- API 掩码返回：`GET /api/config/{userId}` 返回时 `api_key` 仅显示末 4 位

### 5.2 chat-sessions/ — 对话历史

```typescript
const ChatMessageSchema = z.object({
  role: z.enum(["user", "assistant"]),
  content: z.string(),
  ts: z.string().datetime(),
});

const SessionMetaSchema = z.object({
  id: z.string(),
  node_id: z.string().optional(),
  title: z.string().optional(),
  created_at: z.string().datetime(),
  updated_at: z.string().datetime(),
  message_count: z.number().int().min(0).default(0),
  archived: z.boolean().default(false),
});

const ChatSessionIndexSchema = z.object({
  _version: z.number().default(1),
  sessions: z.array(SessionMetaSchema).default([]),
  active_session_id: z.string().optional(),
});

const ChatSessionSchema = z.object({
  id: z.string(),
  node_id: z.string().optional(),
  title: z.string().optional(),
  created_at: z.string().datetime(),
  messages: z.array(ChatMessageSchema).default([]),
});
```

归档策略：session 消息数 > 100 时自动归档到 `_archive/`（常量定义已有，自动触发逻辑待实现）。

---

## 6. actions.jsonl — 学习动作记录

```typescript
const ActionRecordSchema = z.object({
  ts: z.string().datetime(),
  node_id: z.string(),
  action: z.enum(["start_learn", "complete_page", "quiz_result", "review"]),
  detail: z.string().optional(),
  score: z.number().min(0).max(100).optional(),
  session_id: z.string().optional(),
});
```

| 字段 | 类型 | 必填 | 说明 |
|---|---|---|---|
| `ts` | datetime | 是 | 动作发生时间 |
| `node_id` | string | 是 | 操作的知识节点 ID |
| `action` | enum | 是 | 动作类型 |
| `detail` | string | 否 | 自然语言描述 |
| `score` | number 0-100 | 否 | 测验分数，仅 quiz_result |
| `session_id` | string | 否 | 关联的 session ID |

**动作类型与触发**：

| action | 触发工具 | 说明 |
|---|---|---|
| `start_learn` | `record_progress` | 用户开始学习某节点 |
| `complete_page` | `record_progress` | 用户完成一个学习页面 |
| `quiz_result` | `record_progress` | 用户完成测验并得分 |
| `review` | `record_progress` | 用户发起复习 |

**示例**：
```jsonl
{"ts":"2026-05-19T10:00:00Z","node_id":"math-fraction","action":"start_learn","detail":"开始学习分数","session_id":"s_20260519_100000"}
{"ts":"2026-05-19T14:30:00Z","node_id":"math-fraction","action":"quiz_result","detail":"分数加减测验","score":85}
```

---

## 7. 三层日志职责划分

| 日志层 | 文件 | 职责 | 写入时机 | 读取场景 | 数据归属 |
|---|---|---|---|---|---|
| 对话层 | `chat-sessions/` | 用户与 AI 对话文本 | 每次对话结束 | 页面刷新恢复会话 | 用户数据 |
| 学习动作层 | `actions.jsonl` | 结构化学习动作 | `record_progress` 执行 | AgentContext 构建；复习机制；统计 | 用户数据 |
| 调试层 | `traces/{traceId}.jsonl` | 请求完整生命周期 | 请求处理中实时追加 | admin/开发者调试 | admin-only |

**traces 与 actions 的关系**：
- traces 记录 Agent 的**所有内部事件**（LLM 调用、工具执行、Guard、LoopBreaker）
- actions 只记录**面向用户的学习动作**（start_learn、complete_page、quiz_result、review）

---

## 8. Schema 版本策略

### 8.1 版本字段

| 文件 | 版本字段 | 当前版本 |
|---|---|---|
| `map.json` | `_version` | 2 |
| `node.json` | `_version` | 2 |
| `mastery.json` | `_version` | 2 |
| `config.json` | `_version` | 2 |
| `chat-sessions/_index.json` | `_version` | 1 |

> 2026-12-25 现状：`map.json` / `node.json` 为 19；`config.json` 为独立的 18；`mastery.json` 的 `_version` 随数据版本写入；`chat-sessions/_index.json` 默认 2。

`actions.jsonl`、`traces/*.jsonl` 仍不加版本号（追加写入）。

版本号为全局统一版本，存在 `map.json` 的 `_version` 中，其他文件的 `_version` 与其同步。
详细的兼容升级机制见 [数据格式 兼容升级方案.md](数据格式 兼容升级方案.md)。

### 8.2 读写规则

```
读取时：若 _version 字段缺失 → 视为版本 1
写入时：始终写入当前版本号（CURRENT_DATA_VERSION）
```

---

## 9. 受保护路径

以下路径/文件对 Agent 工具层完全不可访问：

| 路径 | 原因 | 保护方式 |
|---|---|---|
| `config.json` | 包含 API key 等敏感凭证 | `validateSafePath()` 禁止工具读取 |
| `.git/` | Git 版本控制目录 | 路径中包含 `.git` 段即拒绝 |
| `.env` | 环境变量，可能含密钥 | 文件名黑名单 |
| `credentials.json` | 凭证文件（预留） | 文件名黑名单 |
| `*.local` | 本地覆盖配置 | 文件名黑名单 |
| `nodes/_tmp/` | 临时文件 | `_` 前缀路径拒绝工具写入 |
| `nodes/_orphan.json` | 系统内部数据 | `_` 前缀文件拒绝工具写入 |

详细的 `validateSafePath()` 规范见 [03-安全与完整性约束.md](03-安全与完整性约束.md)。

---

## 10. 前端 API 响应格式

| API | 响应格式 | 数据来源 |
|---|---|---|
| `GET /api/map/{userId}` | `FullMapData` = `MapRoot & { nodes: Record<string, KnowledgeNode> }` | map.json + 所有 node.json + mastery.json |
| `GET /api/chat/{userId}/sessions` | `SessionMeta[]` | chat-sessions/_index.json |
| `GET /api/chat/{userId}/sessions/{sessionId}` | `ChatSession` | session 文件 |
| `POST /api/chat/{userId}` | SSE 流：text / tool_call_start / tool_call_end / done / error | 实时生成 |
| `GET /api/config/{userId}` | `UserConfig`（api_key 掩码） | config.json |
| `POST /api/config/{userId}/llms` | `{ ok: true }` | config.json |
| `PUT /api/config/{userId}/llms/{name}` | `{ ok: true }` | config.json |
| `GET /api/pages/{userId}/{nodeId}/{fileName}` | HTML 文件 | nodes/{nodeId}/{fileName} |

**存储格式 vs API 格式差异**：

| 文件 | 存储格式 | API 格式 | 差异 |
|---|---|---|---|
| map.json | children 含 `ref` | FullMapData 含 `nodes` 字典 | API 合并 map + node + mastery |
| config.json | api_key 明文 | api_key 掩码 | 安全脱敏 |
| node.json + mastery.json | 两个文件 | 合并为 KnowledgeNode 类型 | API 层合并 |

---

## 11. 实现状态

| # | 项 | 状态 | 代码文件 | 测试数 |
|---|---|---|---|---|
| 1 | validateSafePath() 路径校验 | ✅ 已实现 | path-guard.ts | 41 |
| 2 | API key 掩码 | ✅ 已实现 | config.ts routes | 7 |
| 3 | _ 前缀路径访问控制 | ✅ 已实现 | path-guard.ts | 含在 #1 |
| 4 | nodeId 正则修复 + move_node bug 修复 | ✅ 已实现 | path-guard.ts, tools.ts | 10 |
| 5 | Page=Node 模型 + HTML 直接存节点文件夹 | ✅ 已实现 | map-service.ts, tools.ts | 7 |
| 6 | chat-sessions 多 session | ✅ 已实现 | chat-service.ts, chat.ts routes | 23 |
| 7 | 特殊节点 _trash/_inbox/_orphan | ✅ 已实现 | map-service.ts | 19 |
| 8 | map.json _version + ref required | ✅ 已实现 | map.ts shared | 3 |
| 9 | VALID_TRANSITIONS 移到 shared + ActionRecordSchema | ✅ 已实现 | map.ts shared | 14 |
| 10 | node_type + html_files + auto_intro | ✅ 已实现 | map.ts, tools.ts | — |
| 11 | merge_nodes + add_intermediate_node 工具 | ✅ 已实现 | tools.ts, guard.ts | — |
| 12 | 多 LLM 配置（llms record + active_llm） | ✅ 已实现 | config.ts shared | — |

---

## 附录：V1 → V2 → V3 演进对比

### V1 → V2

| 项目 | V1 | V2 |
|---|---|---|
| 节点存储 | `nodes/{id}.json`（单文件） | `nodes/{id}/node.json`（文件夹内） |
| 学习描述 | `first_learn`/`last_review` 在节点 JSON 内 | 独立 `mastery.json` |
| 页面 | `pages` 数组在节点 JSON 内 + `pages/` 子目录 | Page=Node：HTML 直接放在节点文件夹 |
| 回收站 | `_trash.json` 存完整节点快照 | `_trash.json` 只存元信息，文件夹移入 `_trash/` |
| map.json ref | `"nodes/math.json"` | `"nodes/math/node.json"` |
| 新增字段 | — | level / grade / tags / relations |

### V2 → V3

| 项目 | V2 | V3 |
|---|---|---|
| 节点类型 | 无区分，靠 has_html 隐式推断 | `node_type` 显式标记 |
| HTML 文件 | 一个节点最多一个 HTML | 多个 HTML 文件，`html_files` 持久化列表 |
| HTML 替换 | 新文件删除旧文件 | 旧文件保留，防止死链接 |
| 介绍页面 | 需要单独 create_node 调用 | `auto_intro=true` 级联创建 |
| 子节点合并 | 不支持 | `merge_nodes` 和 `add_intermediate_node` 工具 |
| 深度检查 | page 节点也受限 | page 类型节点豁免深度检查 |
