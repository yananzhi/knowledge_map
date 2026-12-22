# 节点类型 × 操作交叉验证报告（2026-12-22）

## 一、仅看代码的预测（在运行矩阵实测之前写）

### 1. 范围与判定口径

节点类型：

| 代号 | node_type | 含义 |
|---|---|---|
| K | `knowledge` | 普通知识/组织节点 |
| N | `page:note` | 笔记节点 |
| Q | `page:quiz` | 测验/考试题页 |
| E | `page:exercise` | 练习页 |

操作：

- **新建子节点**：在目标父节点下创建节点。普通节点走 `MapService.addNode`，笔记节点走 `MapService.addNoteNode`（或 `NoteService.createNote`）。
- **复制**：`MapService.cloneSubtree`，即编辑模式“复制 → 粘贴”。
- **移动**：`MapService.moveNode`，即编辑模式“剪切 → 粘贴”。

### 2. 预测矩阵

#### 2.1 新建子节点（父节点类型 × 子节点类型）

| 父节点 \ 子节点 | K | N | Q | E |
|---|---|---|---|---|
| K | 允许 | 允许 | 允许 | 允许 |
| N | 允许 | 允许 | 允许 | 允许 |
| Q | 允许 | 允许 | 允许 | 允许 |
| E | 允许 | 允许 | 允许 | 允许 |

预测依据：

- `MapService.addNodeInternal` 只对父节点做两类检查：父节点存在、父节点不是软链接；没有按 `node_type` 限制父节点或子节点类型。
- `MapService.addNoteNode` 复用同一路径；子节点是 `page:note` 时必须走专门入口，但父节点可以是任意非软链接节点。
- `NoteService.createNote` 也只拒绝父节点不存在或父节点是软链接。
- 额外层（工具/前端菜单）可能只提供“新建成普通 knowledge 子节点”或调用专用笔记创建接口，但这是入口差异，不是 `MapService` 的结构限制。

#### 2.2 复制（源节点类型 × 目标父节点类型）

| 源 \ 目标父 | K | N | Q | E |
|---|---|---|---|---|
| K | 允许 | 允许 | 允许 | 允许 |
| N | 允许 | 允许 | 允许 | 允许 |
| Q | 允许 | 允许 | 允许 | 允许 |
| E | 允许 | 允许 | 允许 | 允许 |

预测依据：

- `MapService.cloneSubtree` 对目标父节点只检查：存在、不是软链接、不形成环；没有按 `node_type` 过滤目标父节点。
- 源节点为 `page:note` 时要求有合法 `note_uid` 与可读的笔记包，并给副本分配新 `note_uid`；这是源节点的身份要求，不限制目标父节点类型。
- 源节点为 `page:quiz` / `page:exercise` / `knowledge` 时按原 node_type 复制。
- 前端 `canPaste` 只拒绝软链接目标（以及自身/后代），不按四种类型过滤；因此修复编辑模式选中问题后，四种目标类型都应可作为粘贴目标。

#### 2.3 移动（源节点类型 × 目标父节点类型）

| 源 \ 目标父 | K | N | Q | E |
|---|---|---|---|---|
| K | 允许 | 允许 | 允许 | 允许 |
| N | 允许 | 允许 | 允许 | 允许 |
| Q | 允许 | 允许 | 允许 | 允许 |
| E | 允许 | 允许 | 允许 | 允许 |

预测依据：

- `MapService.moveNode` 对目标父节点只检查：存在、不是软链接、不形成环。
- 编辑模式下“剪切”只改变父关系，不改变源节点的 `node_type` / `note_uid` / 内容。

#### 2.4 对所有 16×3 个组合的总体预测

**48/48 在数据层应全部允许。** 代码里没有“笔记节点不能有子节点”“题页不能有子节点”“笔记不能拷到题页下面”这类按类型设置的阻碍。

唯一需要在报告里单列的是前端交互层：在修复前，带页面指示器的节点（包括笔记/题页节点）存在透明点击热区吞掉编辑模式点击的问题，会导致“数据上能粘贴、UI 上选不中目标”的假性拒绝。

### 3. 非结构性差异（代码阅读附带发现）

- `profile-service.ts` 的 `isQuizLikeNode` 只包含 `page:quiz` / `page:wrongbook`，没有包含 `page:exercise`。
- `MapService.readWeakConcepts` / `readLatestScore` 只读取 `child.node_type === "page:quiz"` 的直接子节点。
- 错题本聚合（`wrongbook-aggregation.ts`）则同时识别 `page:quiz` 与 `page:exercise`。
- 内容生成规范、判分/评估提交、视觉审核守卫等链路把两者都当作“题页”处理。

这些是语义/统计链路差异，不是拷贝、移动、新建的结构性限制。

## 二、实际测试结果

### 1. 实测方式

- 新增后端服务层矩阵测试：`packages/backend/src/services/node-type-operation-matrix.test.ts`
- 命令：`node --import tsx --test src/services/node-type-operation-matrix.test.ts`（backend 目录，Node v20.19.1）
- 日志：`data/logs/round74-node-type-matrix-20261222.log`
- 测试使用真实的 `MapService`（默认 domain 并发模式）和临时地图目录；四种节点类型均按真实结构落盘：
  - `page:note` 走 `addNoteNode`，带 UID 与 `note.md`；
  - `page:quiz` / `page:exercise` 带 HTML 文件；
  - 复制走 `cloneSubtree`，移动走 `moveNode`。

实测矩阵：

#### 1.1 新建子节点

| 父节点 \ 子节点 | K | N | Q | E |
|---|---|---|---|---|
| K | ✅ 通过 | ✅ 通过 | ✅ 通过 | ✅ 通过 |
| N | ✅ 通过 | ✅ 通过 | ✅ 通过 | ✅ 通过 |
| Q | ✅ 通过 | ✅ 通过 | ✅ 通过 | ✅ 通过 |
| E | ✅ 通过 | ✅ 通过 | ✅ 通过 | ✅ 通过 |

#### 1.2 复制

| 源 \ 目标父 | K | N | Q | E |
|---|---|---|---|---|
| K | ✅ 通过 | ✅ 通过 | ✅ 通过 | ✅ 通过 |
| N | ✅ 通过 | ✅ 通过 | ✅ 通过 | ✅ 通过 |
| Q | ✅ 通过 | ✅ 通过 | ✅ 通过 | ✅ 通过 |
| E | ✅ 通过 | ✅ 通过 | ✅ 通过 | ✅ 通过 |

笔记节点复制后均生成了新 `note_uid`，未复用源 UID。

#### 1.3 移动

| 源 \ 目标父 | K | N | Q | E |
|---|---|---|---|---|
| K | ✅ 通过 | ✅ 通过 | ✅ 通过 | ✅ 通过 |
| N | ✅ 通过 | ✅ 通过 | ✅ 通过 | ✅ 通过 |
| Q | ✅ 通过 | ✅ 通过 | ✅ 通过 | ✅ 通过 |
| E | ✅ 通过 | ✅ 通过 | ✅ 通过 | ✅ 通过 |

汇总：**48/48 组合通过**（16 个新建 + 16 个复制 + 16 个移动）；测试 3/3 通过。

### 2. 编辑模式点击笔记节点的 bug 复现与修复验证

新增组件级用例（在 `KnowledgeMap.test.tsx` 内，不写 E2E）：

- 测试名：`edit mode: clicking a note node's 📝 indicator selects it instead of being swallowed`
- 修复前：用例失败，`onSelectedNodesChange` 没有被调用；日志：`data/logs/round74-editmode-note-indicator-red-20261222.log`
- 修复后：用例通过，点击 `.page-indicator-hit` 后选中集包含 `math-notes`，且没有触发 `onNodePageOpen`；日志：`data/logs/round74-editmode-note-indicator-green-20261222.log`
- 回归：`KnowledgeMap.test.tsx` 全文件 **74/74 通过**，日志：`data/logs/round74-knowledgemap-suite-20261222.log`
- 前端全量：**116 个测试文件、1247 个用例全部通过**，日志：`data/logs/round74-frontend-suite-20261222.log`
- 前后端构建：均 exit=0，日志：`data/logs/round74-builds-20261222.log`

说明：jsdom 不做真实几何 hit-testing，因此单测直接点击 `.page-indicator-hit` 来复现事件被 `stopPropagation` 吞掉的处理器逻辑；几何重叠已在之前真实浏览器诊断中确认。修复点在进入和更新两条 D3 注册路径上，编辑模式下不再 `stopPropagation`，让事件冒泡到节点的选择处理器。

## 三、预测 vs 实测对比

| 项目 | 代码预测 | 实测 | 结论 |
|---|---|---|---|
| 父节点 / 子节点结构限制 | 四种类型互相都允许 | 48/48 通过 | 一致 |
| 笔记节点作为父节点 | 允许 | 允许 | 一致 |
| 题页作为父节点 | 允许 | 允许 | 一致 |
| 笔记 / 题页 / 知识节点互相复制 | 允许 | 允许 | 一致 |
| 笔记 / 题页 / 知识节点互相移动 | 允许 | 允许 | 一致 |
| 编辑模式下带指示器的笔记节点能否选中 | 代码审查发现指示器点击被吞（此前真实浏览器已定位） | 修复前失败；修复后通过 | 修复后一致 |

### 1. 结果解读

- **结构层没有任何“按 node_type 禁止父子关系”的隐藏规则。** `addNode` / `addNoteNode` / `cloneSubtree` / `moveNode` 只根据父节点是否存在、是否为软链接、是否成环来拒绝；`page:note` 的来源校验（带 `note_uid`、笔记包、`note.md`）也不限制目标父节点类型。
- 之前用户看到的“不能粘到笔记节点下面”确实不是数据层限制，而是编辑模式下页面指示器热区吞掉点击，导致目标节点选不中；数据层直接执行复制/移动是成功的。
- 从代码能预测到“只有软链接是叶子、类型之间没有额外限制”，但仅看代码**不容易**预判到 UI 的几何点击问题：`.page-indicator-hit` 覆盖标签区域属于布局/命中测试事实，需要真实浏览器复现（本轮用 jsdom 直接触发指示器点击，验证修复后的处理器行为）。这是这次“看代码”和“实测”之间唯一明显的能力边界。

### 2. 附带的非结构性差异（代码阅读发现，不属于节点关系限制）

- `profile-service.ts` 的 `isQuizLikeNode` 只识别 `page:quiz` / `page:wrongbook`，未包含 `page:exercise`。
- `MapService.readWeakConcepts` / `readLatestScore` 只读取 `page:quiz` 子节点。
- 但 `wrongbook-aggregation.ts`、题页内容规范、判分/评估提交、视觉审核守卫等把 `page:quiz` 与 `page:exercise` 统一当作题页处理。

结论：**本轮测试范围内，四种节点类型（knowledge / page:note / page:quiz / page:exercise）在新建子节点、复制、移动三类结构操作上全部互通；需要修补的是编辑模式的 UI 选择链路，而不是后端节点关系规则。**
