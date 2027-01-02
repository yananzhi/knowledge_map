# 错题本页面展示设计与实现计划

## Context

错题本（`page:wrongbook`）是考试系统的核心组成部分，后端已有完整的实现（数据schema、API路由、错题聚合逻辑、毕业判定），但**前端尚未实现错题本的展示页面**。当前点击错题本节点时，由于 `html_files: []`，节点不可点击，用户无法查看自己的错题记录。

**问题**：错题本节点 `node_type: "page:wrongbook"`，`html_files: []`——没有 HTML 文件，不像 `page:quiz` 那样有一个 HTML 页面可以在 PageViewer 的 iframe 中展示。错题本的数据是结构化的 `wrongbook.json`，需要专门的 UI 来渲染。

**目标**：设计错题本的展示 UI（类似页面查看的方式），确认做错次数和做对次数的记录情况，输出详细设计文档和执行计划。

---

## 1. 数据格式分析

### 1.1 错题本核心数据 (`wrongbook.json`)

```
WrongBookFile {
  _version: number,
  parent_node_id: string,      // 挂载的知识节点 ID
  entries: WrongBookEntry[]     // 按概念聚合的错题条目
}

WrongBookEntry {
  entry_id: string,
  concept_category: string,     // 知识分支分类（如 "几何", "代数", "分数"）
  concept: string,              // 薄弱概念名（聚合 key，如 "通分"）
  wrong_records: WrongRecord[], // 该概念下的错题详情列表
  wrong_count: number,          // 累计做错次数 ← ✅ 有
  first_wrong_at: string,      // 首次做错时间
  last_wrong_at: string,        // 最近做错时间
  last_reviewed_at: string|null,// 最近复习时间
  status: "active"|"cleared",   // 毕业状态
  source_exam_nodes: string[],  // 来源考试节点（纯信息性）
}

WrongRecord {
  exam_node_id: string,        // 来源考试节点 ID
  question_ref: string,        // 题号（如 "Q1"）
  user_answer: string|string[],// 用户答案
  correct_answer: string|string[],// 正确答案
  analysis: string,             // 解析
  wrong_at: string,            // 做错时间
}
```

### 1.2 做对/做错次数的记录

| 数据 | 做错次数 | 做对次数 | 存储位置 |
|------|---------|---------|---------|
| 逐题累计做对/做错 | ✅ `wrong_count` | ✅ `correct_count` | `quiz-evaluation.json` 的 `QuestionResult` |
| 概念维度做错次数 | ✅ `wrong_count` | ❌ **没有** | `wrongbook.json` 的 `WrongBookEntry` |
| 概念维度毕业判定 | ✅ status=active | ✅ status=cleared（跨考试 correct_count≥3） | `wrongbook.json` → 通过遍历子孙考试节点 `quiz-evaluation.json` 判定 |

**关键结论**：
- `wrongbook.json` 中**只记录做错次数**（`wrong_count`），**不记录做对次数**
- 做对次数权威存储在考试节点的 `quiz-evaluation.json` 的 `QuestionResult.correct_count`
- 概念的毕业（`cleared`）是通过遍历子孙考试节点的 `correct_count` 总和≥3 来判定的
- 如需在 UI 展示概念维度的做对次数，需要**实时聚合**子孙考试节点的数据

### 1.3 已有后端 API

| API | 方法 | 说明 |
|-----|------|------|
| `/api/wrongbook/:userId/:nodeId` | GET | 按错题本节点 ID 读取 wrongbook.json |
| `/api/wrongbook/:userId/by-knowledge/:knowledgeNodeId` | GET | 按知识节点 ID 沿祖先链查找错题本 |

---

## 2. UI 设计方案

### 2.1 设计决策：错题本不用 HTML 页面，用专属 React 组件

**理由**：
- 错题本数据是结构化的 `wrongbook.json`，不是 LLM 生成的自由 HTML
- 用 React 组件渲染可以实现更丰富的交互（折叠/展开、筛选、复习操作）
- 不需要后端生成 HTML 模板再注入，减少复杂度

**实现方式**：在 PageViewer 层做路由判断——当 tab 的 URL 匹配错题本路由时，渲染 `WrongbookViewer` 组件而非 iframe。

### 2.2 WrongbookViewer 组件设计

#### 桌面端

```
┌──────────────────────────────────────────────────────────────┐
│ [知识地图] [分数测验 ×] [数学错题本 ×]                         │  ← TabBar
├──────────────────────────────────────────────────────────────┤
│                                                              │
│  📕 数学错题本                                                │
│                                                              │
│  ┌─ 统计概览 ──────────────────────────────────────────────┐  │
│  │  📊 5 个薄弱概念  ·  3 个已掌握  ·  8 道错题            │  │
│  │  ┌──────┐  ┌──────┐  ┌──────┐                          │  │
│  │  │ ⚠️ 5 │  │ ✅ 3 │  │ 📝 8 │                          │  │
│  │  │薄弱点│  │已掌握│  │总错题│                          │  │
│  │  └──────┘  └──────┘  └──────┘                          │  │
│  └─────────────────────────────────────────────────────────┘  │
│                                                              │
│  ┌─ 按分支筛选 ───────────────────────────────────────────┐  │
│  │ [全部] [分数 (3)] [几何 (2)] [代数 (0)]                │  │
│  └─────────────────────────────────────────────────────────┘  │
│                                                              │
│  ── ⚠️ 薄弱概念 ──────────────────────────────────────────── │
│                                                              │
│  ▸ 通分                              做 2 次  ·  最近 6/5  │
│    ├─ Q1 (分数测验)  你答"2/5"  正确"5/6"                   │
│    │  💡 通分错误：1/2+1/3应先通分为3/6+2/6=5/6             │
│    └─ Q3 (分数测验)  你答"1/2"  正确"5/6"                   │
│       💡 没有先通分直接相加...                                │
│                                                              │
│  ▸ 分数比较大小                        做 1 次  ·  最近 6/5  │
│    └─ Q4 (分数测验)  未作答  正确"1/4 < 1/3"                │
│       💡 未作答，比较分数大小的方法...                         │
│                                                              │
│  ── ✅ 已掌握（毕业） ─────────────────────────────────────── │
│                                                              │
│  ▸ 最简分数                          ✅ 做对 3+ 次  ·  毕业  │
│    ├─ Q2 (分数测验 #1)  你答"3/6"  正确"1/2"               │
│    └─ Q2 (分数测验 #2)  你答"1/2"  ✅ 正确                  │
│                                                              │
│  ┌─ 操作按钮 ─────────────────────────────────────────────┐  │
│  │  [🔄 针对薄弱点出题]  [📤 导出错题]                     │  │
│  └─────────────────────────────────────────────────────────┘  │
│                                                              │
└──────────────────────────────────────────────────────────────┘
```

#### 移动端

```
┌──────────────────────────┐
│  ← 数学错题本     🔄出题  │  ← MobileHeader
├──────────────────────────┤
│                          │
│  📊 5 薄弱 · 3 掌握      │
│                          │
│  [全部] [分数] [几何]     │  ← 横向滑动筛选
│                          │
│  ⚠️ 薄弱概念             │
│                          │
│  ▸ 通分        ×2  6/5   │
│    Q1 你答"2/5"→应"5/6"  │
│    💡 通分错误...         │
│                          │
│  ▸ 比较大小    ×1  6/5   │
│    Q4 未作答→"1/4<1/3"   │
│                          │
│  ✅ 已掌握               │
│                          │
│  ▸ 最简分数  ✅ 3+对 毕业 │
│                          │
└──────────────────────────┘
│  🗺️  │  📄  │  💬  │  ⋯  │  ← MobileBottomNav
```

### 2.3 交互细节

1. **展开/折叠**：每个概念条目默认折叠（只显示概念名 + 错误次数 + 最近时间），点击展开看具体错题记录
2. **分支筛选**：顶部按 `concept_category` 筛选标签，点击过滤显示对应分支
3. **状态分组**：`active`（薄弱概念）和 `cleared`（已掌握）分两组显示
4. **时间显示**：相对时间（"3 天前"），hover 显示绝对时间
5. **空状态**：错题本无条目时显示鼓励文案："暂无错题，继续保持！"

> **用户决策**：Phase 1 不做"针对薄弱点出题"功能，只做错题展示。出题功能后续迭代再加。

### 2.4 做对次数展示

用户选择了**后端 API 扩展返回**方案——在 `GET /api/wrongbook/:userId/:nodeId` 的响应中，为每个 `WrongBookEntry` 增加 `correct_count` 字段，后端实时聚合子孙考试节点的 `correct_count` 总和。

**具体方案**：
- `WrongBookEntry` 的 Zod Schema **不变**——`wrongbook.json` 文件不存 `correct_count`
- 后端在响应 API 请求时，**动态计算**每个 entry 的 correct_count：遍历挂载知识节点的子孙考试节点，读取 `quiz-evaluation.json`，统计包含该 concept 的题目的 `correct_count` 总和
- API 响应体扩展为 `WrongBookEntry & { correct_count: number }`——新增字段仅在 API 响应中返回，不持久化
- UI 中：`cleared` 状态的概念显示"✅ 做对 {correct_count} 次 · 已毕业"，`active` 状态的概念不显示做对次数

---

## 3. 详细设计

### 3.1 前端路由适配

在 `Layout.tsx` 中，当用户点击 `page:wrongbook` 节点时，打开一个特殊 tab，URL 格式为：
```
/api/wrongbook/{userId}/{nodeId}
```

**Tab 数据结构扩展**：
```typescript
interface Tab {
  id: string;
  title: string;
  url?: string;
  type?: "map" | "page" | "preview" | "wrongbook";  // 新增 "wrongbook"
  // ...existing fields
}
```

**渲染逻辑**：
在 Layout.tsx 的内容区，当 `activeTab.type === "wrongbook"` 时，渲染 `<WrongbookViewer>` 而非 `<PageViewer>`。

### 3.2 WrongbookViewer 组件

**文件位置**：`packages/frontend/src/components/WrongbookViewer/WrongbookViewer.tsx`

**Props**：
```typescript
interface WrongbookViewerProps {
  userId: string;
  nodeId: string;           // 错题本节点 ID
  onNavigateBack?: () => void;
  onRequestPractice?: (concepts: string[]) => void;  // 针对薄弱点出题
}
```

**状态**：
```typescript
interface WrongbookViewerState {
  data: WrongBookFile | null;
  loading: boolean;
  error: string | null;
  expandedEntries: Set<string>;      // 展开的 entry_id 集合
  activeCategory: string | null;     // 当前筛选的 concept_category（null=全部）
  statusFilter: "all" | "active" | "cleared";
}
```

**数据获取**：
- 调用 `GET /api/wrongbook/:userId/:nodeId`
- 需要：新增前端 API 函数 `apiGetWrongbook(userId, nodeId)`

### 3.3 后端 API 调整

当前 `GET /api/wrongbook/:userId/:nodeId` 返回 `WrongBookFile` 数据（直接读取 `wrongbook.json`）。

**需要扩展**：为每个 entry 动态计算 `correct_count`（概念维度的累计做对次数）。

**扩展方式**：
1. 在 `wrongbook.ts` 路由中，读取 `wrongbook.json` 后，遍历挂载知识节点的子孙考试节点
2. 对每个 entry，读取子孙考试节点的 `quiz-evaluation.json`，统计 `question_results` 中 `concepts[]` 包含该 entry.concept 的题目的 `correct_count` 总和
3. 将 `correct_count` 追加到响应体中的每个 entry 上

**复用已有逻辑**：`determineGraduation` 函数（[quiz-evaluate.ts:663](../../../packages/backend/src/agents/quiz-evaluate.ts#L663)）已经实现了遍历子孙考试节点统计 correct_count 的逻辑。可以抽取为公共函数 `computeConceptCorrectCount`，供路由和聚合逻辑共同使用。

**响应体扩展**：
```typescript
// API 响应中的 entry 类型
type WrongBookEntryWithCorrectCount = WrongBookEntry & {
  /** 概念维度的累计做对次数（API 动态计算，不持久化） */
  correct_count: number;
};
```

### 3.4 KnowledgeMap 点击适配

当前 `KnowledgeMap` 在点击节点时，检查 `has_html` → 有则调用 `onNodePageOpen`。`page:wrongbook` 节点 `html_files: []`，所以 `has_html = false`，不会触发打开页面。

**适配方案**：在 KnowledgeMap 中，对 `page:wrongbook` 节点特殊处理——即使 `has_html=false`，也调用 `onNodePageOpen`（或新增专门的回调）。

更简单的方案：**给 `page:wrongbook` 节点一个虚拟的 html_file 值**，如 `__wrongbook__`，让 KnowledgeMap 能识别并触发打开。但这会污染数据。

**推荐方案**：扩展 `onNodePageOpen` 的回调签名，或在 KnowledgeMap 中判断 `node_type === "page:wrongbook"` 时走特殊分支。

### 3.5 具体代码变更

#### 3.5.1 新文件

| 文件 | 说明 |
|------|------|
| `packages/frontend/src/components/WrongbookViewer/WrongbookViewer.tsx` | 错题本展示组件 |
| `packages/frontend/src/components/WrongbookViewer/WrongbookViewer.test.tsx` | 组件测试 |
| `packages/frontend/src/components/WrongbookViewer/index.ts` | 导出 |

#### 3.5.2 修改文件

| 文件 | 变更 |
|------|------|
| `packages/frontend/src/services/api.ts` | 新增 `apiGetWrongbook(userId, nodeId)` |
| `packages/frontend/src/components/TabBar/TabBar.tsx` | Tab.type 增加 `"wrongbook"` 选项 |
| `packages/frontend/src/components/Layout/Layout.tsx` | 点击 `page:wrongbook` 节点时打开错题本 tab；内容区根据 tab type 渲染 WrongbookViewer 或 PageViewer；两套布局（桌面/移动端）都需适配 |
| `packages/frontend/src/components/KnowledgeMap/KnowledgeMap.tsx` | `page:wrongbook` 节点点击处理——即使 `has_html=false` 也触发打开 |
| `packages/frontend/src/components/MobileHeader/MobileHeader.tsx` | 错题本页面的返回按钮标题适配 |

#### 3.5.3 修改的后端文件

| 文件 | 变更 |
|------|------|
| `packages/backend/src/routes/wrongbook.ts` | `GET /api/wrongbook/:userId/:nodeId` 响应中为每个 entry 动态计算 `correct_count` |
| `packages/backend/src/agents/quiz-evaluate.ts` | 抽取 `computeConceptCorrectCount` 公共函数，供路由和 `determineGraduation` 共用 |

#### 3.5.4 不需要修改的文件

- `packages/shared/src/schemas/wrongbook.ts` — Schema 不变（`correct_count` 仅在 API 响应中动态计算）
- `packages/backend/src/services/map-service.ts` — 读写 `wrongbook.json` 的方法不变

---

## 4. 执行计划

### Step 1: 后端 API 扩展（correct_count）
- 在 `quiz-evaluate.ts` 中抽取 `computeConceptCorrectCount` 公共函数
- 修改 `determineGraduation` 复用该函数
- 在 `wrongbook.ts` 路由中，为每个 entry 动态计算 `correct_count` 并返回
- 添加路由测试验证 `correct_count` 字段

### Step 2: 前端 API 层
- 在 `api.ts` 中新增 `apiGetWrongbook(userId, nodeId)` 函数
- 支持桌面端 IPC 和服务端 HTTP 两种模式
- 返回类型包含 `correct_count`

### Step 3: Tab 类型扩展
- 在 `TabBar.tsx` 的 `Tab.type` 中新增 `"wrongbook"` 类型
- tab 标题前加 📕 emoji 区分

### Step 4: KnowledgeMap 点击适配
- 在 KnowledgeMap 中，当点击节点且 `node_type === "page:wrongbook"` 时，触发打开错题本 tab
- 在 `onNodePageOpen` 回调中传递 `node_type` 信息，或新增 `onWrongbookOpen` 回调

### Step 5: WrongbookViewer 组件
- 实现核心展示组件
- 统计概览、分支筛选、概念分组、展开/折叠
- `cleared` 状态显示做对次数（来自 API 的 `correct_count`）
- 空状态、加载/错误状态
- 组件单元测试

### Step 6: Layout 集成
- 桌面端：根据 tab type 在内容区渲染 WrongbookViewer 或 PageViewer
- 移动端：在 pages 视图中支持错题本 tab 的点击和全屏展示
- 处理 tab 打开逻辑
- 双模式验证

---

## 5. 测试计划

### 5.1 单元测试

| 测试 | 文件 | 说明 |
|------|------|------|
| `apiGetWrongbook` | `api.test.ts` | API 调用正确、参数正确、返回值解析 |
| `WrongbookViewer` 渲染 | `WrongbookViewer.test.tsx` | 空状态、有数据渲染、分组、筛选、展开/折叠 |
| `WrongbookViewer` 交互 | `WrongbookViewer.test.tsx` | 筛选切换、条目展开/折叠 |
| `computeConceptCorrectCount` | `quiz-evaluate.test.ts` | 正确统计概念维度的 correct_count |
| `GET /api/wrongbook` correct_count | `wrongbook.test.ts` | API 响应包含 correct_count 字段 |

### 5.2 集成测试

| 测试 | 说明 |
|------|------|
| 点击 `page:wrongbook` 节点 → 打开 tab → 渲染 WrongbookViewer | Layout + KnowledgeMap 集成 |
| 桌面端/移动端两端都正常 | 双模式验证 |

### 5.3 已有后端测试（无需修改）

- `packages/backend/src/routes/wrongbook.test.ts` — 路由测试 ✅
- `packages/backend/src/test-cases/67-wrongbook-aggregation/` — 聚合逻辑测试 ✅

---

## 6. 风险与待决策

| 项 | 说明 | 建议 |
|----|------|------|
| 做对次数展示 | `WrongBookEntry` 无 `correct_count`，需后端 API 动态计算 | 后端 API 扩展返回 `correct_count`（仅响应中，不持久化） |
| 错题本节点样式 | 地图上错题本节点当前无特殊样式 | 后续可加特殊图标/颜色区分 |
| concept_category 来源 | Phase 1 是 knowledgeNodeLabel 简单赋值 | 后续 Phase 2 可引入 LLM 分类 |
| 双模式不可互伤 | 改动涉及 Layout 两套布局 | 改完必须双模式验证 |
| "针对薄弱点出题" | 用户决定 Phase 1 不做 | 后续迭代再加 |
