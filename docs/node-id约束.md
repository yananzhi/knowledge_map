# Node ID 约束

## 规则

Node ID 必须匹配以下正则：

```
/^[a-z][a-z0-9]*(-[a-z][a-z0-9]*)*$/
```

即：**小写字母段 + 连字符分隔**，每段必须以字母开头，后面可跟数字。不允许大写、不允许下划线、不允许连续连字符、不允许纯数字开头。

| 合法 | 非法 | 原因 |
|---|---|---|
| `math` | `Math` | 大写 |
| `math-fraction` | `math_fraction` | 下划线 |
| `grade4-vocab` | `4vocab` | 纯数字开头 |
| `math2` | `math-2` | 段以数字开头（应为 math2 或 math-two） |
| `science-mechanics` | `science-` | 尾部连字符 |
| `a-b-c` | `-a-b` | 首部连字符 |
| `cat` | `cat--dog` | 连续连字符 |

> **2026-07-16 变更**：正则从 `/^[a-z]+(-[a-z]+)*$/` 放宽为 `/^[a-z][a-z0-9]*(-[a-z][a-z0-9]*)*$/`，允许段内含数字（如 `grade4`、`math2`），但每段仍必须以字母开头。原因：LLM 生成 `math-2` 等含数字 ID 是自然倾向，旧正则禁止数字导致反复被 Guard 打回重试，严重影响执行速度。

## 约束生效的位置

| 位置 | 文件 | 作用 |
|---|---|---|
| 路由层安全校验 | `packages/backend/src/agents/path-guard.ts` `isValidNodeId()` | 拒绝不合法的 nodeId，返回 400 |
| 导入冲突解决 | `packages/backend/src/services/share-service.ts` `NODE_ID_RE` + `sanitizeId()` | 验证 + 清洗生成的 ID |
| Zod schema | `packages/shared/src/schemas/map.ts` `id: z.string()` | ⚠️ 未加 regex 约束，仅靠运行时校验 |

## 导入时 ID 冲突解决

导入 ZIP 时如果节点 ID 与已有节点冲突，需要生成新 ID。冲突解决必须生成符合规则的 ID：

- **用数字后缀**：`math` 冲突 → `math-2`，再冲突 → `math-3`（从 2 开始，原 ID 隐含为 1）
- 数字后缀合法：`math-2` 中 `2` 虽然是纯数字段，但作为连字符后的段，`NODE_ID_RE` 要求每段以字母开头——**注意**：`math-2` 仍不合法（段 `2` 以数字开头），应使用 `math2` 或 `math-two` 风格

> **实际行为**：`resolveIdConflicts` 生成 `math-2`、`math-3` 等，这些 ID 中后缀段 `2`/`3` 以数字开头，**不匹配** `NODE_ID_RE`。这是一个已知的边界情况——冲突解决生成的 ID 在实际使用中通过 `map-service` 的 `renameNodeId` 路径写入，该路径会做 `NODE_ID_RE` 校验。如果需要严格合规，冲突解决应改为 `math2`、`math3` 风格（无连字符数字后缀）。

## id_prefix 场景

导入时可指定 `id_prefix`（如 `shared-`），拼接后可能产生不合法 ID（如 `shared-Math`），`sanitizeId()` 会清洗：
1. 转小写
2. 非法字符替换为连字符
3. 连续连字符合并
4. 首尾连字符去除
5. 段首数字加 `n` 前缀（`2math` → `n2math`，`grade-4vocab` → `grade-n4vocab`）

**注意**：`sanitizeId` 可能仍产生不合法输出（如纯数字输入），所以清洗后必须再过 `NODE_ID_RE` 验证。

## 临时 id 与 label 分离（手动插入节点）

用户手动 Insert 插入的节点用一个约定临时 id `new-node`（冲突时 `new-node-2`/`new-node-3`，由 `resolveIdConflicts` 生成），由 `TEMP_NODE_ID_PREFIX` / `isTempNodeId()` 标识。临时节点的 label 用 i18n 本地化显示（如「新节点」/「New node」），**id 与 label 彻底分离**：

- **label（显示名）**：任意语言，用 i18n。
- **id（机器标识）**：英文固定 `new-node`，不依赖 label。中文「新节点」经 `sanitizeId` 得空串（非法），所以 id 不能从中文 label 派生。

用户在原地编辑改名保存时，用 `tryDeriveSemanticId(newLabel, existingIds)` 决定是否改 id：
- 新 label 经 `sanitizeId` 后合法（如英文「fraction」）-> 改 id 为 `fraction`（重链：`POST /nodes/:nodeId/rename-id`）。
- 新 label 是中文或 sanitize 后仍非法 -> **保留临时 id `new-node`，只改 label**（`PUT /nodes/:nodeId`）。
- 已是语义化 id 的节点（seed/agent 给的）改名 -> 一律只改 label 不改 id。

`renameNodeId` 是重链操作（与 `moveNode`/`cloneSubtree` 同等范围）：移动节点目录、更新 parent.children / map.json / 子节点 parent / relations / html URL / wrongbook & quiz-evaluation 引用。复用 `collectSubtreeIds` / `remapCloneHtmlUrls` / `remapCloneHtmlUrls`。

**不改数据版本**：label 字段 V1 起就存在，改名不改 schema；node_id 变更是重链（文件移动 + 引用重写）不是数据格式变更，**不需要递增 `CURRENT_DATA_VERSION`**。

## 修改 node-id 相关代码时的检查清单

1. 新增生成 nodeId 的代码 → 确保输出匹配 `NODE_ID_RE`
2. 修改 `NODE_ID_RE` → 同步更新 `packages/shared/src/schemas/node-id.ts`（唯一正则定义源），并考虑 Zod schema 是否也需要加约束
3. 修改冲突解决逻辑 → 冲突后缀必须匹配 `NODE_ID_RE`
4. 修改 `sanitizeId` → 清洗后必须再验证 `NODE_ID_RE`
5. 新增路由使用 nodeId → 必须调用 `isValidNodeId()` 校验

## 手动插入与原地编辑的 id 联动

用户可通过 **Insert 键 / 右键「插入子节点」** 手动建节点，并**双击节点文字**原地编辑 label。新插入节点的 id 与 label 分离：

- **label（显示名）** 用 i18n 本地化（zh-CN「新节点」/ en-US「New node」），可任意语言。
- **id（临时）** 用约定前缀 `new-node`（`TEMP_NODE_ID_PREFIX`，实现在 `packages/shared/src/schemas/node-id.ts`），冲突时 `resolveIdConflicts` 生成 `new-node-2` / `new-node-3`。**id 不依赖 label**，因此中文默认名不会让 id 非法。

**保存时的 id 联动规则**（`apiRenameNode` 实现）：

- 用 `isTempNodeId(id)` 判断当前 id 是否仍为临时默认值（`new-node` / `new-node-*`）。
- 若是临时 id，用 `tryDeriveSemanticId(newLabel, existingIds)` 尝试从新 label 派生合法 id：`sanitizeId(newLabel)` 后过 `NODE_ID_RE` 才算合法，再去冲突。派生成功 → 调 `POST /nodes/:nodeId/rename-id` 重链（改 id + label 原子一步）；派生失败（如纯中文名 sanitize 后为空）→ 只改 label，保留临时 id。
- 若是语义化 id（seed/agent 给的），改名一律只改 label（`PUT /nodes/:nodeId`），不改 id。

**`new-node` 是约定保留名**（类似系统保留字）：不得作为语义化 id 赋给节点。

## 数据版本判断

label 字段 V1 起就有（map schema），改名不改 schema；node_id 变更是重链（`renameNodeId` 移动目录 + 重写 parent.children / map.json entry / 子节点 parent / relations / html URL / wrongbook & quiz 引用），不是数据格式变更。**本特性不升 `CURRENT_DATA_VERSION`，无需 migrator。** 重链复用 `cloneSubtree` 已验证的 `remapCloneHtmlUrls` / `remapCloneExtraJsonIds` 工具。
