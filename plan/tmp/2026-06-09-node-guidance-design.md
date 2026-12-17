# P1 节点引导词（Node Guidance）详细设计

## Context

引导词系统设计文档（`docs/内容设计/引导词系统设计.md`）定义了三类引导词，P0（聊天引导词）已完整实现：
- `generate-chat-guidance.ts` — LLM 生成函数
- `ChatGuidanceWordSchema` + `FALLBACK_GUIDANCE` — shared schema
- SSE `chat_guidance` 事件 + `GET /api/chat/:userId/guidance` — 后端路由
- `ChatPanel` 中的 chip 渲染 + 竞态处理 — 前端

P1（节点引导词）完全未实现。本文档补全 P1 的详细设计，重点覆盖原文档未触及的决策点：
- **UI 渲染位置**（当前无 NodeDetail 组件）
- **API 获取方式 & 生成触发时机**
- **LLM Prompt 完整设计**
- **降级策略 & 并发保护**
- **双模式（HTTP / IPC）适配**

---

## 1. UI 渲染位置

### 1.1 设计决策：节点上💡图标 + 点击弹出浮层

**方案**：在 D3 地图节点上显示一个💡小图标，点击/触摸图标弹出引导词浮层。

**为什么不在 ChatPanel 顶部做**：
- 用户选中节点时正在看地图，引导词应该出现在视觉焦点处，而不是需要切视图才能看到
- 移动端 chat 和 map 是不同视图，ChatPanel 顶部方案需要切视图才能看到节点引导词
- 💡图标方案让节点引导词与节点在视觉上紧密关联，用户直觉理解

**为什么不在 SVG 上做无条件悬浮窗**：
- 每次选中节点都弹窗会干扰地图浏览
- 💡图标方案给了用户主动权——想看引导词就点💡，不想看就忽略

**💡图标与地图交互的兼容性**：
- 💡图标只在节点被选中（`selectedNodeId === nodeId`）时才显示
- 图标区域很小（约 16x16px），不影响地图拖拽/缩放手势
- 点击💡图标时 `stopPropagation()`，不触发地图的 click→deselection 逻辑
- 移动端 touch 事件同样 `stopPropagation()`
- 浮层出现后，点击浮层外部或拖拽地图时关闭浮层

### 1.2 交互流程

```
用户点击节点 → 节点高亮（selectedNodeId 变化）
    │
    ├─ 节点右上角出现💡图标
    │
    ├─ 用户点击💡 → 弹出浮层显示引导词 chips
    │   │
    │   ├─ 用户点击某条引导词 chip →
    │   │   → 浮层关闭
    │   │   → 消息发送到 ChatPanel
    │   │   → 桌面端：ChatPanel 自动展开（如果折叠的话）
    │   │   → 移动端：自动切换到 chat 视图
    │   │
    │   ├─ 用户点击浮层外部 → 浮层关闭
    │   │
    │   └─ 用户拖拽/缩放地图 → 浮层关闭
    │
    └─ 用户点击其他节点 → 上一个💡消失，新节点出现💡
```

### 1.3 浮层定位

- 浮层定位在节点矩形右侧偏下（`left: nodeRight + 8, top: nodeTop`）
- 如果右侧空间不足（接近视口右边缘），浮层改为左侧显示
- 浮层最大宽度 240px，自动换行
- 浮层 z-index 高于 SVG 内容

```
  ┌──────────┐
  │  分 数 💡│──→ 点击💡
  └──────────┘
               ┌─────────────────┐
               │ 分数:            │
               │ [看看介绍]       │
               │ [做题?]          │
               │ [生活里哪用？]   │
               └─────────────────┘
```

### 1.4 移动端差异

- 💡图标更大（24x24px vs 桌面 16x16px），方便 touch target
- 移动端点击💡后浮层定位可能超出视口 → 改为**底部 sheet** 样式
- 点击引导词 chip 后，自动切换到 chat 视图（`setMobileView("chat")`）
- 移动端浮层底部 sheet 不影响地图交互（sheet 出现时 overlay 覆盖，点 overlay 关闭）

### 1.5 节点引导词 vs 聊天引导词

两者**互斥显示**，不同时出现。但它们在不同位置：

| 场景 | 节点引导词 | 聊天引导词 |
|------|----------|----------|
| 用户选中节点 + 点击💡 | 地图浮层显示 ✅ | ChatPanel 不显示（有 selectedNodeId） |
| 用户选中节点 + 未点💡 | 不显示 | ChatPanel 不显示 |
| 用户未选中节点 + 空白会话 | 不显示 | ChatPanel 输入框上方显示 ✅ |
| 用户未选中节点 + 有对话 | 不显示 | ChatPanel 输入框上方显示 ✅ |

**ChatPanel 聊天引导词的守卫调整**：当 `selectedNodeId` 存在时，聊天引导词 timer **仍然可以触发** — 因为用户可能不点💡，而是直接在 ChatPanel 里打字。但聊天引导词的 prompt 会包含 selectedNode 信息，所以内容上不会与节点引导词完全重复。

### 1.6 KnowledgeMap 组件变更

在 `KnowledgeMap.tsx` 的 D3 更新函数中：

```typescript
// 选中节点时添加💡图标
const selectedGroup = g.selectAll<SVGGElement, TreeNode>(".node-group")
  .filter(d => d.id === selectedNodeId);

selectedGroup.each(function(d) {
  const group = d3.select(this);
  // 检查是否已有💡图标
  if (group.select(".guidance-icon").empty()) {
    group.append("text")
      .attr("class", "guidance-icon")
      .attr("x", nodeWidth / 2 + 4)  // 节点右上角偏移
      .attr("y", -nodeHeight / 2 - 2)
      .attr("text-anchor", "middle")
      .attr("font-size", isMobile ? "16" : "12")
      .text("💡")
      .style("cursor", "pointer")
      .on("click", (event) => {
        event.stopPropagation();  // 不触发地图 deselection
        onGuidanceIconClick?.(d.id);  // 新增 prop
      });
  }
});

// 非选中节点移除💡图标
g.selectAll<SVGGElement, TreeNode>(".node-group")
  .filter(d => d.id !== selectedNodeId)
  .select(".guidance-icon")
  .remove();
```

### 1.7 新增 GuidancePopover 组件

独立组件，管理浮层的渲染、定位和交互：

```tsx
interface GuidancePopoverProps {
  nodeId: string;
  nodeLabel: string;
  words: ChatGuidanceWord[];
  anchorRect: DOMRect;       // 💡图标的视口位置
  onWordClick: (word: ChatGuidanceWord) => void;
  onClose: () => void;
  isMobile: boolean;
}
```

- 桌面端：`position: fixed` 相对 `anchorRect` 定位
- 移动端：底部 sheet 样式（`position: fixed; bottom: 0`）
- 点击 chip → `onWordClick` → 浮层关闭 → 消息发到 ChatPanel

### 1.8 状态提升

节点引导词的请求和浮层状态需要从 `KnowledgeMap` 提升或通过回调通信：
- `KnowledgeMap` 管理：💡图标渲染、`onGuidanceIconClick` 回调
- `Layout` 管理：请求节点引导词 API、渲染 `GuidancePopover`、处理 chip 点击→发消息到 ChatPanel

```typescript
// Layout.tsx 新增 state
const [guidancePopover, setGuidancePopover] = useState<{
  nodeId: string;
  nodeLabel: string;
  words: ChatGuidanceWord[];
  anchorRect: DOMRect;
} | null>(null);
```

---

## 2. API 获取方式

### 2.1 设计决策：独立 API + 读时触发

**方案选择**：

| 方案 | 优劣 | 结论 |
|------|------|------|
| 扩展 readNode | readNode 变慢（首次等 LLM） | ❌ |
| readFullMap 批量返回 | 首次加载很慢 | ❌ |
| **独立 API + 读时触发** | 解耦、可异步加载、前端先 skeleton | ✅ |

**独立 API**：`GET /api/nodes/:userId/:nodeId/guidance`

**读时触发**：
1. 前端选中节点时，请求 `GET /api/nodes/:userId/:nodeId/guidance`
2. 后端收到请求后，先读 `guidance.json`
3. 如果 `guidance.json` 不存在 → 生成
4. 如果 `needsRegeneration()` → 重新生成
5. 如果有效 → 直接返回

**为什么不在写时触发**：
- agent-flow 中 `update_status`、`update_mastery` 等工具已经在写路径上，再追加 LLM 调用会显著增加延迟
- 一次对话中可能连续调多个工具（update_mastery + update_status），写时触发会重复生成
- 读时触发用 `generated_for` 快照做智能判断，只在真正需要时才调 LLM

### 2.2 API 响应格式

```typescript
GET /api/nodes/:userId/:nodeId/guidance

Response 200:
{
  "words": [
    { "text": "还没学分数？", "message": "我想学分数，先给我看看介绍" },
    { "text": "分数下面有啥？", "message": "分数下面有哪些子话题？给我介绍一下" }
  ],
  "is_fallback": false,
  "generated_at": "2026-06-09T10:00:00Z",
  "needs_regeneration": false,
  "node_label": "分数"
}
```

- `needs_regeneration`: 是否触发了重新生成（前端可用于调试日志）
- `is_fallback`: 是否用了 fallback（前端可用于区分样式）
- `node_label`: 节点名称（前端在 chip 区域前显示"分数:"标签）

### 2.3 前端请求时序

```
用户选中节点（selectedNodeId 变化）
    │
    ├─ 如果节点已有 nodeGuidanceWords 且是同一节点 → 不请求
    │
    ├─ 如果节点切换或首次选中 → 请求 guidance API
    │   │
    │   ├─ 请求中用户切换节点 → abort 请求，发新请求
    │   │
    │   └─ 请求返回 → 设置 nodeGuidanceWords
    │       - 返回空 words → 不显示 chip
    │       - 返回 fallback → 显示 fallback chips
    │       - 返回 LLM 生成 → 显示 chips
    │
    └─ 用户取消选中 → 清空 nodeGuidanceWords
```

---

## 3. 数据持久化

### 3.1 guidance.json 文件结构

```json
{
  "words": [
    {
      "text": "还没学分数？",
      "message": "我想学分数，先给我看看介绍"
    }
  ],
  "generated_at": "2026-06-09T10:00:00Z",
  "generated_for": {
    "status": "unvisited",
    "mastery": null,
    "last_topic": null,
    "child_count": 3,
    "child_status_distribution": {
      "unvisited": 2,
      "need_review": 1,
      "mastered": 0
    },
    "weak_concepts": [],
    "latest_score": null,
    "node_type": "knowledge"
  }
}
```

**与原设计文档的差异**：
- 去掉 `id` 和 `priority` 字段 — 引导词不需要唯一标识（前端用 index 做 key），不需要排序（LLM 生成时已考虑优先级）
- 增加 `child_status_distribution` — 子节点状态分布比 `child_count` 更精细
- 增加 `latest_score` — 最近考试分数（来自 quiz-evaluation.json）
- 增加 `node_type` — 不同 node_type 的引导词不同
- `generated_for` 不再存 `weak_concepts` 数组，改为从 `quiz-evaluation.json` 实时读取 — 避免数据冗余

### 3.2 Shared Schema

在 `packages/shared/src/schemas/map.ts` 中新增：

```typescript
export const GuidanceWordSchema = z.object({
  text: z.string(),
  message: z.string(),
});

export type GuidanceWord = z.infer<typeof GuidanceWordSchema>;

export const NodeGuidanceSchema = z.object({
  words: z.array(GuidanceWordSchema),
  generated_at: z.string().datetime(),
  generated_for: z.object({
    status: z.string(),
    mastery: z.string().nullable(),
    last_topic: z.string().nullable(),
    child_count: z.number(),
    child_status_distribution: z.object({
      unvisited: z.number(),
      need_review: z.number(),
      mastered: z.number(),
    }),
    weak_concepts: z.array(z.string()),
    latest_score: z.number().nullable(),
    node_type: z.string(),
  }),
});

export type NodeGuidance = z.infer<typeof NodeGuidanceSchema>;
```

### 3.3 MapService 读写

在 `MapService` 中新增 `readGuidance` / `writeGuidance` 方法，与 `readQuizEvaluation` / `writeQuizEvaluation` 模式一致：

```typescript
private guidancePath(userId: string, nodeId: string): string {
  return path.join(this.nodeDir(userId, nodeId), "guidance.json");
}

async readGuidance(userId: string, nodeId: string): Promise<NodeGuidance | null> {
  const filePath = this.guidancePath(userId, nodeId);
  try {
    if (!(await fse.pathExists(filePath))) return null;
    const raw = await fse.readJson(filePath);
    return NodeGuidanceSchema.parse(raw);
  } catch {
    logWarn("map-service: readGuidance failed", { userId, nodeId });
    return null;
  }
}

async writeGuidance(userId: string, nodeId: string, data: NodeGuidance): Promise<void> {
  const parsed = NodeGuidanceSchema.parse(data);
  await fse.ensureDir(this.nodeDir(userId, nodeId));
  await fse.writeJson(this.guidancePath(userId, nodeId), parsed, { spaces: 2 });
}
```

**注意**：guidance 写入**不在** `withWriteLock` 内 — guidance.json 是缓存性质的数据，丢失可重建，不需要与 node.json/mastery.json 同步写锁。

### 3.4 数据格式兼容

- `guidance.json` 是新文件，不影响现有 schema
- **不需要递增 `CURRENT_DATA_VERSION`** — 没有修改已有数据格式
- `moveToTrash` / `restoreFromTrash` 已移动/恢复整个节点目录，guidance.json 自然跟随
- `guidance.json` 不存在视为 null（触发首次生成）

---

## 4. LLM 生成逻辑

### 4.1 新文件：`packages/backend/src/agents/generate-node-guidance.ts`

### 4.2 完整 System Prompt

```
你是一个面向小学生的AI学习伙伴的引导词生成器。你的任务是根据知识节点的状态，生成让用户「关于这个知识点，我现在可以做什么」的引导词。

核心目标：让用户觉得这个知识点跟他有关系，给他一个明确的下一步。

引导词按节点状态和掌握程度分类：

1. **unvisited（未学过）**：入门引导
   - 告诉用户这个知识是什么、在生活中哪里见得到
   - 如果有子话题，提示用户选一个开始
   - 好例子：「还没学过分数？先看看生活中哪里用得到」「分数下面有通分、约分几个子话题，从哪个开始？」
   - 坏例子：「请学习分数的基础知识」（太教科书）

2. **unvisited + 有子节点**：结构引导
   - 帮用户了解这个话题下有哪些分支
   - 好例子：「分数下面有3个子话题，先看看哪个有趣？」「加减和乘除，你想先了解哪个？」
   - 坏例子：「请浏览子节点」（没有吸引力）

3. **need_review + 有薄弱概念**：薄弱引导
   - 提醒用户在哪些概念上失分了，建议复习
   - 好例子：「上次考试通分扣分了，要不要重新看看？」「约分还不太熟，再练一下？」
   - 坏例子：「请复习薄弱知识点」（太空泛）

4. **need_review + 无明显薄弱**：巩固引导
   - 鼓励用户做练习巩固
   - 好例子：「掌握得不错了，做几道题试试？」「来个小测验检验一下？」
   - 坏例子：「请做练习题巩固」（不像小孩说的话）

5. **mastered（已掌握）**：进阶引导
   - 鼓励用户探索更难的内容或教别人
   - 好例子：「已经学会了！试试更有挑战的？」「帮弟弟妹妹学这个？」「看看有没有关联的新知识」
   - 坏例子：「请学习进阶内容」（没有动力）

6. **page:quiz / page:exercise**：考试/练习节点引导
   - 好例子：「做做这个测验？」「看看上次哪里做错了？」「再试一次？」

7. **page:wrongbook**：错题本引导
   - 好例子：「重新做做错题？」「看看哪些概念还薄弱？」

格式规则：
- 每条引导词包含 text（显示文本，8字以内，口语化）和 message（点击后发送的完整消息，自然口语）
- text 是 chip 上显示的短文本，必须口语化、有吸引力、像小孩会说的话
- message 是点击后 AI 收到的完整消息，必须语义明确，让 AI 能精准回应
- 生成 3-5 条引导词
- 输出 JSON 数组：[{"text":"...","message":"..."}, ...]
- 只输出 JSON，不要其他文字
```

### 4.3 User Prompt Builder

```typescript
function buildNodeGuidancePrompt(context: NodeGuidanceInput): string {
  const parts: string[] = [];

  parts.push(`节点名称：${context.label}`);
  parts.push(`节点类型：${context.node_type}`);
  parts.push(`学习状态：${context.status}`);

  if (context.mastery) {
    parts.push(`掌握程度：${context.mastery}`);
  }
  if (context.last_topic) {
    parts.push(`最近学习：${context.last_topic}`);
  }
  if (context.children.length > 0) {
    parts.push(`子话题：${context.children.join("、")}`);
    parts.push(`子话题状态分布：${context.child_status_distribution.unvisited}个未学、${context.child_status_distribution.need_review}个待复习、${context.child_status_distribution.mastered}个已掌握`);
  }
  if (context.weak_concepts.length > 0) {
    parts.push(`薄弱概念：${context.weak_concepts.join("、")}`);
  }
  if (context.latest_score !== null) {
    parts.push(`最近考试分数：${context.latest_score}/100`);
  }

  return `请为以下知识节点生成 3-5 条引导词，告诉用户"关于这个知识点，你现在可以做什么"。

要求：
- 根据节点的状态和掌握程度选择合适的引导词类型
- text 8字以内，message 自然口语
- 引导词要口语化、有吸引力，像小伙伴会说的话

上下文：
${parts.join("\n")}`;
}
```

### 4.4 NodeGuidanceInput 类型

```typescript
interface NodeGuidanceInput {
  label: string;
  node_type: string;
  status: string;
  mastery: string | null;
  last_topic: string | null;
  children: string[];
  child_status_distribution: { unvisited: number; need_review: number; mastered: number };
  weak_concepts: string[];
  latest_score: number | null;
}
```

### 4.5 核心生成函数

```typescript
export async function generateNodeGuidance(
  llmConfig: LLMConfig,
  input: NodeGuidanceInput,
  modelOverride?: LanguageModelV3,
  signal?: AbortSignal,
  dataDir?: string,
  userId?: string,
): Promise<NodeGuidanceResult> {
  // Already aborted → return fallback
  if (signal?.aborted) {
    return { words: NODE_FALLBACK_GUIDANCE, isFallback: true };
  }

  // No LLM configured → return fallback
  if (!llmConfig.api_key) {
    return { words: NODE_FALLBACK_GUIDANCE, isFallback: true };
  }

  const model = createModel(llmConfig, modelOverride);

  try {
    const result = await streamText({
      model,
      system: NODE_GUIDANCE_SYSTEM_PROMPT,
      messages: [{ role: "user", content: buildNodeGuidancePrompt(input) }],
      maxOutputTokens: 4096,
      ...(llmConfig.protocol === "anthropic"
        ? { experimental_thinking: { type: "disabled" } as any }
        : {}),
      abortSignal: signal,
      timeout: { chunkMs: 60_000 },
    });

    const text = await result.text;
    const stripped = stripMarkdownCodeFence(text);

    // Parse + validate (same pattern as generateChatGuidance)
    let parsed: unknown;
    try {
      parsed = JSON.parse(stripped);
    } catch {
      return { words: NODE_FALLBACK_GUIDANCE, isFallback: true };
    }

    if (!Array.isArray(parsed)) {
      return { words: NODE_FALLBACK_GUIDANCE, isFallback: true };
    }

    const valid = parsed
      .filter((w: unknown) => {
        if (typeof w !== "object" || w === null) return false;
        const obj = w as Record<string, unknown>;
        return typeof obj.text === "string" && typeof obj.message === "string";
      })
      .map((w: Record<string, unknown>) => ({
        text: String(w.text).slice(0, MAX_NODE_TEXT_LENGTH),  // 8 chars
        message: String(w.message),
      }));

    if (valid.length === 0) {
      return { words: NODE_FALLBACK_GUIDANCE, isFallback: true };
    }

    const truncated = valid.slice(0, MAX_NODE_GUIDANCE_COUNT); // 5
    const padded = truncated.length < MIN_NODE_GUIDANCE_COUNT  // 3
      ? [...truncated, ...NODE_FALLBACK_GUIDANCE.slice(0, MIN_NODE_GUIDANCE_COUNT - truncated.length)]
      : truncated;

    return { words: padded, isFallback: false };
  } catch {
    return { words: NODE_FALLBACK_GUIDANCE, isFallback: true };
  }
}
```

### 4.6 节点 Fallback 引导词

按 status 分类的 fallback：

```typescript
const NODE_FALLBACK_GUIDANCE_BY_STATUS: Record<string, ChatGuidanceWord[]> = {
  unvisited: [
    { text: "看看介绍", message: "我想学这个，先给我看看介绍" },
    { text: "有啥子话题？", message: "这个下面有哪些子话题？" },
    { text: "生活里哪用？", message: "这个在生活中哪里用得到？" },
  ],
  need_review: [
    { text: "复习一下", message: "帮我复习一下这个知识点" },
    { text: "做几道题", message: "给我出几道题练练" },
    { text: "我哪里不会？", message: "告诉我这个知识点我哪里还不太会" },
  ],
  mastered: [
    { text: "试试更难的？", message: "有没有更有挑战性的内容？" },
    { text: "教教别人？", message: "怎么用简单的话给别人解释这个？" },
    { text: "看看关联的", message: "跟这个有关联的其他知识有哪些？" },
  ],
};

// 通用 fallback（status 不匹配时使用）
const NODE_FALLBACK_GUIDANCE: ChatGuidanceWord[] = [
  { text: "看看介绍", message: "我想学这个，先给我看看介绍" },
  { text: "做几道题", message: "给我出几道题练练" },
  { text: "生活里哪用？", message: "这个在生活中哪里用得到？" },
];

function getNodeFallback(status: string): ChatGuidanceWord[] {
  return NODE_FALLBACK_GUIDANCE_BY_STATUS[status] ?? NODE_FALLBACK_GUIDANCE;
}
```

### 4.7 needsRegeneration 判断

```typescript
function needsRegeneration(
  guidance: NodeGuidance | null,
  currentNode: KnowledgeNode,
  childStatusDistribution: { unvisited: number; need_review: number; mastered: number },
  weakConcepts: string[],
  latestScore: number | null,
): boolean {
  if (!guidance) return true;                    // 不存在 → 需要生成
  if (guidance.words.length === 0) return true;  // 空 → 需要生成

  const gf = guidance.generated_for;

  if (gf.status !== currentNode.status) return true;
  if (gf.mastery !== (currentNode.mastery ?? null)) return true;
  if (gf.child_count !== currentNode.children.length) return true;
  if (gf.child_status_distribution.unvisited !== childStatusDistribution.unvisited) return true;
  if (gf.child_status_distribution.need_review !== childStatusDistribution.need_review) return true;
  if (gf.child_status_distribution.mastered !== childStatusDistribution.mastered) return true;
  if (gf.latest_score !== latestScore) return true;
  // node_type 变化（罕见，但 create_node 可以 update_node 改 type）
  if (gf.node_type !== currentNode.node_type) return true;

  // weak_concepts 比较（排序后比较，顺序无关）
  const sortedNew = [...weakConcepts].sort();
  const sortedOld = [...gf.weak_concepts].sort();
  if (sortedNew.join(",") !== sortedOld.join(",")) return true;

  return false;
}
```

---

## 5. 生成触发时机 & 并发保护

### 5.1 读时触发流程

```
GET /api/nodes/:userId/:nodeId/guidance
    │
    ├─ MapService.readGuidance() → null
    │   → 触发 generateNodeGuidance() → writeGuidance() → 返回
    │
    ├─ MapService.readGuidance() → 有数据 + needsRegeneration()
    │   → 触发 generateNodeGuidance() → writeGuidance() → 返回
    │
    └─ MapService.readGuidance() → 有数据 + 不需要重新生成
        → 直接返回
```

### 5.2 并发保护：Stale-While-Revalidate

**问题**：多个客户端同时请求同一节点的 guidance，都发现需要重新生成 → 重复 LLM 调用。

**方案**：使用 `MapService` 级别的 `guidanceGenerationLocks: Map<string, Promise<NodeGuidance>>`。

```typescript
// MapService 内新增
private guidanceGenLocks = new Map<string, Promise<NodeGuidance>>();

async getOrGenerateGuidance(
  userId: string, nodeId: string, llmConfig: LLMConfig, ...
): Promise<{ guidance: NodeGuidance; isFallback: boolean; regenerated: boolean }> {
  const lockKey = `${userId}/${nodeId}`;

  // 如果已有在途的生成请求，等待它
  if (this.guidanceGenLocks.has(lockKey)) {
    const guidance = await this.guidanceGenLocks.get(lockKey)!;
    return { guidance, isFallback: false, regenerated: true };
  }

  const existing = await this.readGuidance(userId, nodeId);

  // 收集当前节点状态用于判断
  const currentNode = await this.readNode(userId, nodeId);
  const childDist = await this.computeChildStatusDistribution(userId, currentNode.children);
  const weakConcepts = await this.readWeakConcepts(userId, nodeId);
  const latestScore = await this.readLatestScore(userId, nodeId);

  if (!needsRegeneration(existing, currentNode, childDist, weakConcepts, latestScore)) {
    return { guidance: existing!, isFallback: false, regenerated: false };
  }

  // 需要生成 — 加锁
  const genPromise = (async () => {
    const input = buildNodeGuidanceInput(currentNode, childDist, weakConcepts, latestScore);
    const result = await generateNodeGuidance(llmConfig, input, ...);
    const guidance: NodeGuidance = {
      words: result.words,
      generated_at: new Date().toISOString(),
      generated_for: buildGeneratedFor(currentNode, childDist, weakConcepts, latestScore),
    };
    await this.writeGuidance(userId, nodeId, guidance);
    return guidance;
  })();

  this.guidanceGenLocks.set(lockKey, genPromise);

  try {
    const guidance = await genPromise;
    const isFallback = guidance.words.every(w =>
      NODE_FALLBACK_GUIDANCE.some(f => f.text === w.text)
    );
    return { guidance, isFallback, regenerated: true };
  } finally {
    this.guidanceGenLocks.delete(lockKey);
  }
}
```

### 5.3 computeChildStatusDistribution

读取所有子节点的 status 并计数：

```typescript
async computeChildStatusDistribution(
  userId: string, childIds: string[]
): Promise<{ unvisited: number; need_review: number; mastered: number }> {
  const result = { unvisited: 0, need_review: 0, mastered: 0 };
  for (const childId of childIds) {
    try {
      const child = await this.readNode(userId, childId);
      if (child.status in result) {
        result[child.status as keyof typeof result]++;
      }
    } catch {
      // skip unreadable children
    }
  }
  return result;
}
```

### 5.4 readWeakConcepts / readLatestScore

从 quiz-evaluation.json 提取：

```typescript
async readWeakConcepts(userId: string, nodeId: string): Promise<string[]> {
  // 查找该节点的 page:quiz 子节点
  const node = await this.readNode(userId, nodeId);
  const concepts: string[] = [];
  for (const childId of node.children) {
    try {
      const child = await this.readNode(userId, childId);
      if (child.node_type === "page:quiz") {
        const evalData = await this.readQuizEvaluation(userId, childId);
        if (evalData?.evaluation?.weak_points) {
          concepts.push(...evalData.evaluation.weak_points.map(wp => wp.concept));
        }
      }
    } catch { /* skip */ }
  }
  return [...new Set(concepts)]; // dedupe
}

async readLatestScore(userId: string, nodeId: string): Promise<number | null> {
  const node = await this.readNode(userId, nodeId);
  let latestScore: number | null = null;
  let latestTime = "";
  for (const childId of node.children) {
    try {
      const child = await this.readNode(userId, childId);
      if (child.node_type === "page:quiz") {
        const evalData = await this.readQuizEvaluation(userId, childId);
        if (evalData?.evaluation?.score !== undefined && evalData.taken_at > latestTime) {
          latestScore = evalData.evaluation.score;
          latestTime = evalData.taken_at;
        }
      }
    } catch { /* skip */ }
  }
  return latestScore;
}
```

---

## 6. 后端路由 & IPC 适配

### 6.1 HTTP 路由

在 `packages/backend/src/routes/map.ts`（或新建 `routes/node-guidance.ts`）新增：

```typescript
app.get("/api/nodes/:userId/:nodeId/guidance", async (req, reply) => {
  const { userId, nodeId } = req.params as { userId: string; nodeId: string };

  try {
    const configService = new ConfigService(config.dataDir);
    const llmConfig = await configService.getEffectiveLLMConfig(userId);
    const mapService = new MapService(config.dataDir);

    const result = await mapService.getOrGenerateGuidance(
      userId, nodeId, llmConfig as any,
      undefined,  // modelOverride
      req.raw.aborted ? AbortSignal.abort() : undefined, // signal
    );

    return {
      words: result.guidance.words,
      is_fallback: result.isFallback,
      generated_at: result.guidance.generated_at,
      needs_regeneration: result.regenerated,
      node_label: /* read from node */ currentNode.label,
    };
  } catch (err) {
    const status = await mapService.readNode(userId, nodeId).catch(() => null);
    const fallback = getNodeFallback(status?.status ?? "unvisited");
    return {
      words: fallback,
      is_fallback: true,
      generated_at: new Date().toISOString(),
      needs_regeneration: false,
      node_label: status?.label ?? nodeId,
    };
  }
});
```

### 6.2 Electron IPC 适配

**ipc-channels.ts** 新增：
```typescript
NODE_GET_GUIDANCE: "node:getGuidance",
```

**ipc-handlers.ts** 新增：
```typescript
ipcMain.handle(IpcChannels.NODE_GET_GUIDANCE, async (_event, params) => {
  const userId = extractUserId(params);
  const nodeId = params.nodeId as string;
  // ... 与 HTTP 路由相同逻辑，使用共享 service
});
```

**frontend api.ts** 新增：
```typescript
export async function apiGetNodeGuidance(
  userId: string,
  nodeId: string,
  signal?: AbortSignal,
  transport: Transport = defaultTransport(),
): Promise<{ words: ChatGuidanceWord[]; is_fallback: boolean; node_label: string }> {
  return transport.request("node:getGuidance", {
    _url: `/api/nodes/${userId}/${nodeId}/guidance`,
    userId,
    nodeId,
    _signal: signal,
  }) as Promise<{ words: ChatGuidanceWord[]; is_fallback: boolean; node_label: string }>;
}
```

---

## 7. 前端集成

### 7.1 Layout.tsx 状态管理

节点引导词的请求和浮层状态在 Layout 中管理（因为 Layout 同时持有 KnowledgeMap 和 ChatPanel 的引用）：

```typescript
// Layout.tsx 新增
const [guidancePopover, setGuidancePopover] = useState<{
  nodeId: string;
  nodeLabel: string;
  words: ChatGuidanceWord[];
  anchorRect: DOMRect;
} | null>(null);
const guidanceAbortRef = useRef<AbortController | null>(null);

// 💡图标点击处理
const handleGuidanceIconClick = useCallback(async (nodeId: string, anchorRect: DOMRect) => {
  // 清理上一次请求
  if (guidanceAbortRef.current) guidanceAbortRef.current.abort();

  const controller = new AbortController();
  guidanceAbortRef.current = controller;

  try {
    const { words, node_label } = await apiGetNodeGuidance(USER_ID, nodeId, controller.signal);
    if (!controller.signal.aborted) {
      setGuidancePopover({
        nodeId,
        nodeLabel: node_label,
        words,
        anchorRect,
      });
    }
  } catch {
    if (!controller.signal.aborted) {
      setGuidancePopover({
        nodeId,
        nodeLabel: nodeId,
        words: NODE_FALLBACK_GUIDANCE,
        anchorRect,
      });
    }
  }
}, []);

// 引导词 chip 点击处理
const handleGuidanceWordClick = useCallback((word: ChatGuidanceWord) => {
  setGuidancePopover(null);
  // 发消息到 ChatPanel
  chatPanelRef.current?.sendMessage(word.message);
  // 移动端自动切到 chat 视图
  if (isMobile) {
    setMobileView("chat");
  }
}, [isMobile]);
```

### 7.2 KnowledgeMap props 扩展

```typescript
// KnowledgeMap 新增 prop
interface KnowledgeMapProps {
  // ...existing props...
  onGuidanceIconClick?: (nodeId: string, anchorRect: DOMRect) => void;
}
```

D3 更新函数中，💡图标点击时获取图标的 `getBoundingClientRect()` 作为 `anchorRect` 传给回调。

### 7.3 GuidancePopover 组件

新建 `packages/frontend/src/components/GuidancePopover/GuidancePopover.tsx`：

```tsx
interface GuidancePopoverProps {
  nodeLabel: string;
  words: ChatGuidanceWord[];
  anchorRect: DOMRect;
  onWordClick: (word: ChatGuidanceWord) => void;
  onClose: () => void;
}

export function GuidancePopover({ nodeLabel, words, anchorRect, onWordClick, onClose }: GuidancePopoverProps) {
  const isMobile = useIsMobile();

  // 点击外部关闭
  useEffect(() => {
    const handler = (e: MouseEvent | TouchEvent) => {
      if (!(e.target as HTMLElement).closest(".guidance-popover")) {
        onClose();
      }
    };
    document.addEventListener("mousedown", handler);
    document.addEventListener("touchstart", handler);
    return () => {
      document.removeEventListener("mousedown", handler);
      document.removeEventListener("touchstart", handler);
    };
  }, [onClose]);

  if (isMobile) {
    // 移动端：底部 sheet
    return (
      <div className="guidance-popover" style={{
        position: "fixed", bottom: 0, left: 0, right: 0,
        background: "#fff",
        borderTopLeftRadius: 16, borderTopRightRadius: 16,
        padding: "16px 12px",
        boxShadow: "0 -2px 8px rgba(0,0,0,0.15)",
        zIndex: 10000,
      }}>
        <div style={{ fontSize: 13, color: "#666", marginBottom: 8 }}>
          {nodeLabel}:
        </div>
        <div style={{ display: "flex", flexWrap: "wrap", gap: 8 }}>
          {words.map((w, i) => (
            <button key={i} onClick={() => onWordClick(w)} ...>
              {w.text}
            </button>
          ))}
        </div>
      </div>
    );
  }

  // 桌面端：定位浮层
  const left = anchorRect.right + 8;
  const top = anchorRect.top;
  // 检查是否超出右边界，若超出则左侧显示
  const shouldFlipLeft = left + 240 > window.innerWidth;

  return (
    <div className="guidance-popover" style={{
      position: "fixed",
      left: shouldFlipLeft ? anchorRect.left - 248 : left,
      top,
      background: "#fff",
      borderRadius: 12,
      padding: "12px",
      boxShadow: "0 2px 12px rgba(0,0,0,0.15)",
      zIndex: 10000,
      minWidth: 180,
      maxWidth: 240,
    }}>
      <div style={{ fontSize: 12, color: "#999", marginBottom: 8 }}>
        {nodeLabel}:
      </div>
      <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
        {words.map((w, i) => (
          <button key={i} onClick={() => onWordClick(w)} ...>
            {w.text}
          </button>
        ))}
      </div>
    </div>
  );
}
```

### 7.4 Layout.tsx 渲染 GuidancePopover

```tsx
{/* GuidancePopover — 渲染在 Layout 最外层（z-index 最高） */}
{guidancePopover && (
  <GuidancePopover
    nodeLabel={guidancePopover.nodeLabel}
    words={guidancePopover.words}
    anchorRect={guidancePopover.anchorRect}
    onWordClick={handleGuidanceWordClick}
    onClose={() => setGuidancePopover(null)}
  />
)}
```

### 7.5 selectedNodeId 变化时关闭浮层

```typescript
// 当选中的节点变化或取消选中时，关闭浮层
useEffect(() => {
  if (!selectedNodeId || guidancePopover?.nodeId !== selectedNodeId) {
    setGuidancePopover(null);
  }
}, [selectedNodeId]);
```

### 7.6 ChatPanel 聊天引导词的调整

现有 `guidanceWords`（聊天引导词）逻辑**基本不变**：
- 空白会话时仍触发 2 秒 timer
- 对话后仍通过 SSE `chat_guidance` 事件接收

**唯一调整**：聊天引导词的 timer 和请求在 `selectedNodeId` 存在时**仍然允许触发**。理由：
- 用户可能选中节点但不点💡，而是直接在 ChatPanel 打字
- 聊天引导词的 prompt 已包含 selectedNode 信息，内容不会与节点引导词完全重复
- 两者在不同位置（地图浮层 vs ChatPanel），不会视觉冲突

---

## 8. 与 Chat Guidance 的去重

### 8.1 设计决策：不做去重

节点引导词和聊天引导词是**互斥显示**的，永远不会同时出现在 UI 上。因此不需要去重逻辑。

### 8.2 场景切换时的 UX

```
用户选中节点 → 显示节点引导词
用户取消选中 → 清空节点引导词 → 触发聊天引导词 timer
用户点击节点引导词 chip → 发消息 → 两种 chips 都清空 → AI 回复后出现聊天引导词
```

---

## 9. 日志

### 9.1 后端 trace log

```typescript
// generateNodeGuidance 内
logInfo("[node-guidance] START", { userId, nodeId, status, child_count });
// 生成完成后
logInfo("[node-guidance] DONE", { userId, nodeId, is_fallback, word_count, words });
```

### 9.2 路由日志

```typescript
req.log.info({ userId, nodeId, is_fallback, regenerated }, "node: GET guidance");
```

### 9.3 前端开发日志

```typescript
if (import.meta.env.DEV) {
  console.log("[node-guidance] received:", words, "for node:", selectedNodeId);
  console.log("[node-guidance] cleared, reason:", "node_deselected" | "message_sent");
}
```

---

## 10. 修改文件清单

| 文件 | 改动 |
|------|------|
| `packages/shared/src/schemas/map.ts` | 新增 `GuidanceWordSchema`, `NodeGuidanceSchema`, `NODE_FALLBACK_GUIDANCE`, `getNodeFallback()` |
| `packages/shared/src/schemas/index.ts` | 导出新增类型 |
| `packages/backend/src/agents/generate-node-guidance.ts` | **新建** — 核心生成函数 + system prompt + user prompt builder |
| `packages/backend/src/services/map-service.ts` | 新增 `readGuidance` / `writeGuidance` / `getOrGenerateGuidance` / `computeChildStatusDistribution` / `readWeakConcepts` / `readLatestScore` / `guidanceGenLocks` |
| `packages/backend/src/routes/map.ts`（或新建 `node-guidance.ts`） | 新增 `GET /api/nodes/:userId/:nodeId/guidance` |
| `packages/electron/src/ipc-channels.ts` | 新增 `NODE_GET_GUIDANCE` |
| `packages/electron/src/ipc-handlers.ts` | 新增 IPC handler |
| `packages/frontend/src/services/api.ts` | 新增 `apiGetNodeGuidance()` |
| `packages/frontend/src/components/GuidancePopover/GuidancePopover.tsx` | **新建** — 浮层/底部 sheet 组件 |
| `packages/frontend/src/components/KnowledgeMap/KnowledgeMap.tsx` | 新增 `onGuidanceIconClick` prop、💡图标 D3 渲染、`stopPropagation` |
| `packages/frontend/src/components/Layout/Layout.tsx` | 新增 `guidancePopover` state、`handleGuidanceIconClick`、`handleGuidanceWordClick`、渲染 `GuidancePopover` |

---

## 11. 测试策略

### 11.1 后端单元测试：`generate-node-guidance.test.ts`

| # | 测试名称 | 输入 | 预期 |
|---|---------|------|------|
| 1 | unvisited 节点生成入门引导 | status=unvisited, 无子节点 | LLM 被调用，prompt 含"未学过" |
| 2 | unvisited + 有子节点生成结构引导 | status=unvisited, 3 子节点 | prompt 含子话题信息 |
| 3 | need_review + 有薄弱生成薄弱引导 | status=need_review, weak=["通分"] | prompt 含薄弱概念 |
| 4 | need_review + 无薄弱生成巩固引导 | status=need_review, weak=[] | prompt 无薄弱概念 |
| 5 | mastered 生成进阶引导 | status=mastered | prompt 含"已掌握" |
| 6 | page:quiz 节点 | node_type=page:quiz | prompt 含考试类型 |
| 7 | LLM 返回有效引导词 | mock 返回 JSON | 解析正确 |
| 8 | LLM 返回超过 5 条截断 | mock 返回 6 条 | 取前 5 条 |
| 9 | LLM 返回少于 3 条补充 fallback | mock 返回 2 条 | 保留 2 + 补 1 fallback |
| 10 | LLM 超时走 fallback | timeout | 返回 status-based fallback |
| 11 | LLM 格式非法走 fallback | mock 返回非 JSON | 返回 fallback |
| 12 | text 超过 8 字截断 | mock text=20字 | 截断至 8 字 |
| 13 | AbortSignal 已 aborted | pre-aborted | 直接返回 fallback |
| 14 | needsRegeneration: status 变化 | status 从 unvisited→need_review | 返回 true |
| 15 | needsRegeneration: child_count 变化 | child_count 3→4 | 返回 true |
| 16 | needsRegeneration: 无变化 | 完全匹配 | 返回 false |
| 17 | needsRegeneration: guidance null | 不存在 | 返回 true |
| 18 | fallback 按 status 分类 | status=need_review | 返回 need_review fallback |

### 11.2 后端路由测试

| # | 测试名称 | 预期 |
|---|---------|------|
| 19 | GET guidance 首次生成 | 200, words 非空 |
| 20 | GET guidance 缓存命中 | 200, 不调 LLM |
| 21 | GET guidance status 变化重新生成 | 200, needs_regeneration=true |
| 22 | GET guidance 节点不存在 | 200, 返回通用 fallback |
| 23 | GET guidance 用户不存在 | 200, 返回通用 fallback |
| 24 | GET guidance 3 秒超时 | 200, 返回 status-based fallback |
| 25 | GET guidance abort 支持 | 发请求后断开，不抛错 |

### 11.3 前端测试

| # | 测试名称 | 预期 |
|---|---------|------|
| 26 | 选中节点显示💡图标 | D3 渲染中出现💡 |
| 27 | 点击💡弹出浮层 | GuidancePopover 渲染，apiGetNodeGuidance 被调用 |
| 28 | 点击💡时 stopPropagation | 不触发地图 deselection |
| 29 | 点击浮层外部关闭 | GuidancePopover 消失 |
| 30 | 点击引导词 chip → 发消息 | chatPanelRef.current.sendMessage 被调用 |
| 31 | 点击引导词 chip → 移动端切视图 | setMobileView("chat") |
| 32 | 切换节点关闭旧浮层 | guidancePopover 清空 |
| 33 | 取消选中节点移除💡 | D3 中💡图标移除 |
| 34 | 桌面端浮层右侧定位 | anchorRect.right + 8 |
| 35 | 移动端浮层底部 sheet | position: fixed; bottom: 0 |

### 11.4 IPC 测试

| # | 测试名称 | 预期 |
|---|---------|------|
| 33 | node:getGuidance IPC 正确调用 | 返回引导词 |
| 34 | IPC 与 HTTP 返回格式一致 | 同一结构 |

---

## 12. 验证步骤

1. **编译**：`npm run build` 确认 shared → backend → frontend 编译通过
2. **单元测试**：`cd packages/backend && npm test` 确认新测试通过
3. **手动测试**：
   - 启动应用，选中一个节点，确认 ChatPanel 顶部出现节点引导词 chips
   - 点击 chip，确认消息发送到聊天框并得到 AI 回复
   - 更新节点状态（通过聊天让 AI 调 update_status），重新选中节点，确认引导词变化
   - 取消选中节点，确认节点引导词消失，聊天引导词恢复
   - 移动端浏览器重复上述测试
4. **双模式验证**：Desktop (Electron) + Server (HTTP) 均测试

---

## 13. 不做的事

| 不做 | 原因 |
|------|------|
| ChatPanel 顶部显示节点引导词 | 改为地图节点💡图标+浮层，引导词与节点视觉关联更直觉 |
| 节点引导词和聊天引导词同时显示 | 互斥更清晰，不会让用户困惑 |
| 节点引导词持久化到 session | 不持久化，节点状态变化时自动重建 |
| guidance.json 的数据版本迁移 | 新文件不影响现有 schema，不需要递增 CURRENT_DATA_VERSION |
| 写时触发生成 | 增加写路径延迟，读时触发 + generated_for 快照更高效 |
| 批量预生成所有节点引导词 | 首次加载太慢，按需生成更合理 |
| 悬停(hover)触发浮层 | 桌面端可行但移动端无 hover，统一用点击更一致 |
