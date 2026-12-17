# ShareManifest 传输格式约束

> **文档状态：✅ Phase A 已全面实现**（2026-06 审计）
> Phase B（`publishSubtree` / `forkSharedNode`）尚未实现，文档注明是"增量添加"。

## 未实现的功能点（待实践）

| # | 功能 | 说明 |
|---|------|------|
| 1 | Phase B — `publishSubtree()` | 服务端共享发布，代码中无实现 |
| 2 | Phase B — `forkSharedNode()` | 服务端共享 fork，代码中无实现 |

## 代码新增但文档未提及的设计点

| # | 设计点 | 代码位置 |
|---|--------|---------|
| 1 | `root_ids` 可选字段（全量导出模式） | `share.ts` schema 第17行 `root_ids: z.array(z.string()).optional()` |
| 2 | `remapHtmlUrls`（HTML 内容中 iframe URL 重映射） | `share-service.ts` 第336-343行 |
| 3 | `topologicalSort`（父节点先于子节点写入，保证写入顺序） | `share-service.ts` 第347-366行 |
| 4 | ShareService 构造函数注入 MapService 接口（依赖注入解耦） | `share-service.ts` 构造函数 |

## 1. 背景

知识节点导出/导入功能引入了 ShareManifest 传输格式。该格式对节点数据结构和 ID 命名施加了额外约束，后续开发（修改 node.json schema、新增节点字段、改变 ID 生成规则）必须遵守，否则会破坏导出/导入的兼容性。

## 2. 节点 ID 命名约束

导入时需要重映射 ID 以解决冲突，重映射后的 ID 必须匹配：

```
/^[a-z]+(-[a-z]+)*$/
```

**约束**：新增节点时，自动生成的 ID 必须只包含小写字母和连字符，不含数字、大写、下划线或其他字符。

**原因**：冲突解决算法通过后缀递增（`math` → `math-2`）生成新 ID，并要求结果符合上述正则。若原始 ID 含数字或其他字符，sanitize 逻辑会改写它，可能导致不可预测的映射。

**当前符合情况的 ID**：`math`、`chinese`、`algebra`、`linear-algebra` 等。

**违反约束的 ID 示例**：`math2`、`node_1`、`MyNode`、`中文节点`。

若未来需要放宽 ID 规则，需同步修改：
- `packages/backend/src/services/share-service.ts` 中的 `NODE_ID_RE` 和 `sanitizeId`
- `resolveConflicts` 的后缀递增逻辑
- ShareManifest version 递增 + 升级器

## 3. ShareManifest V1 格式

```typescript
{
  version: number,          // 当前为 1，breaking change 时递增
  root_id: string,         // 导出子树的根节点 ID
  nodes: Record<
    string,                // key 为原始 ID（导出时的 ID）
    {
      node: KnowledgeNode, // 结构数据（同 node.json，不含 mastery 字段）
      html_files: Record<string, string>,  // filename → content
    }
  >,
  meta: {
    exported_at: string,   // ISO 8601 datetime
  },
}
```

### 3.1 关键设计决策

| 决策 | 说明 | 不可随意更改 |
|---|---|---|
| mastery 不导出 | 共享/fork 的节点应从 unvisited 开始 | 是 — 改的话需要加 `include_mastery` 选项 + 新 version |
| HTML 内联 | `html_files` 是 `Record<filename, content>`，避免 zip 依赖 | 是 — 改为外部引用需新 version |
| filename 约定 | `viz/` 目录下的 HTML 以 `viz/{filename}` 为 key | 是 — 导入时按 key 写入对应路径 |
| version 缺失 | 视为 1 | 是 — 与项目 `_version` 体系一致 |
| 导出文件名 | `{rootNodeId}-share.json` | 否 — 纯前端约定 |

### 3.2 node 字段与存储层 node.json 的关系

manifest 中的 `node` 字段是 node.json 的子集：

- 包含 KnowledgeNodeSchema 定义的所有字段（id, label, parent, children, level, grade, tags, status, relations, node_type, html_files）
- **不含** mastery 字段（mastery, last_topic, first_learn, last_review）
- 导入时，mastery 字段自动置空，status 重置为 `"unvisited"`

**约束**：若未来 node.json 新增字段，需决定该字段是否纳入 ShareManifest：

1. **纳入**：修改 `ShareNodeEntrySchema`，递增 manifest version，编写升级器
2. **不纳入**：在 `exportSubtree` 中显式剔除，在 `forkSubtree` 中使用默认值

不可静默忽略 — 新字段要么显式导出，要么显式排除。

## 4. 版本兼容规则

| 场景 | 行为 |
|---|---|
| 缺失 version 字段 | 视为 version 1 |
| 低版本客户端读高版本 manifest | 拒绝，报 "manifest version N not supported, upgrade required" |
| 高版本客户端读低版本 manifest | 升级器链自动迁移到当前版本 |
| 升级器缺失 | 报错 "missing migrator v{X}→v{X+1}" |

**约束**：任何导致旧版 manifest 无法直接导入的 schema 变更，必须递增 `CURRENT_MANIFEST_VERSION` 并编写升级器。升级器是纯函数 `(data: unknown) => unknown`，在 `share-migrators.ts` 中注册。

**当前版本**：`CURRENT_MANIFEST_VERSION = 1`（定义在 `packages/backend/src/services/share-migrators.ts`）

## 5. ID 冲突解决算法

定义在 `packages/backend/src/services/share-service.ts` 的 `resolveConflicts` 函数。

步骤：
1. 可选前缀：若提供 `id_prefix`（如 `shared-`），加到所有 ID 前面
2. 正则校验：不符合 `NODE_ID_RE` 的 ID 经 `sanitizeId` 改写
3. 碰撞检测：与目标用户已有 ID 比较
4. 后缀递增：碰撞时追加 `-2`、`-3`… 直到唯一
5. 内部引用重映射：parent/children/relations 按 id_map 映射；不在 manifest 中的 relations 移除
6. 根节点 parent：设为用户选择的 parentId（`"root"` 表示顶级，对应 parent 字段为 undefined）

**约束**：冲突解决结果必须保证：
- 所有映射后的 ID 在目标用户中唯一
- 映射后的 ID 符合 `NODE_ID_RE`
- 子树的内部引用（parent/children）保持一致，不出现悬空引用
- 外部 relations（指向 manifest 外的节点）被丢弃，不报错

## 6. 导入时对节点数据的处理

`forkSubtree` 对写入的节点做以下变换：

| 字段 | 处理 |
|---|---|
| `id` | 按 id_map 重映射 |
| `parent` | 根节点设为用户选择的 parentId；子节点按 id_map 重映射 |
| `children` | 按 id_map 重映射，不在 manifest 中的子节点丢弃 |
| `relations` | 按 id_map 重映射，不在 manifest 中的 relations 丢弃 |
| `status` | 强制重置为 `"unvisited"` |
| `mastery/last_topic/first_learn/last_review` | 不写入（mastery.json 为空） |
| `html_files`（数组） | 根据实际写入的 HTML 文件更新 |
| 其他字段 | 原样保留 |

## 7. 导出时对节点数据的处理

`exportSubtree` 对导出的节点做以下变换：

| 字段 | 处理 |
|---|---|
| mastery 字段 | 剔除（mastery, last_topic, first_learn, last_review） |
| `html_files`（数组） | 保留在 node 字段中 |
| HTML 文件内容 | 读取磁盘文件，内联到 `html_files` Record |
| 不可读的 HTML 文件 | 跳过并记录 logWarn，不报错 |

## 8. 与 Phase B（服务端共享）的关系

Phase B 增量添加，不修改 Phase A 代码：

| Phase B 新增 | 复用的 Phase A 代码 |
|---|---|
| `publishSubtree()` | 调用 `exportSubtree` |
| `forkSharedNode()` | 调用 `forkSubtree` |
| 共享目录 manifest | 同格式，同 version 体系 |
| `resolveConflicts` | 直接复用 |
| `upgradeManifest` | 直接复用 |

**约束**：Phase A 的 `exportSubtree`、`forkSubtree`、`resolveConflicts` 是 Phase A/B 共用核心，不可为 Phase A 做破坏性修改而不考虑 Phase B 兼容。
