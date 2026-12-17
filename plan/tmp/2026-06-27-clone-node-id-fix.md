# 修复 clone 操作生成的 node ID 违反格式约束

## Context

clone 节点时，`resolveCloneIds()` 用数字后缀（`-2`、`-3`）解决 ID 冲突，但 node ID 格式约束 `/^[a-z]+(-[a-z]+)*$/` 不允许数字。导致：

1. 复制出的子节点 ID 如 `math-number-big-intro-2` 被 `path-guard.ts` 的 `isValidNodeId()` 拒绝，返回 400
2. 页面 HTML 文件中引用的 URL 指向无效 node ID，无法加载

share-service 中的 `resolveConflicts()` 已有正确的字母后缀实现（`-b`、`-c`...），且经过生产验证。应复用该逻辑。

## 改动清单

### 1. 提取公共 ID 冲突解决函数到 `packages/backend/src/services/node-id-utils.ts`

从 `share-service.ts` 提取 `resolveConflicts` 的核心逻辑为通用函数：

```typescript
// node-id-utils.ts
export const NODE_ID_RE = /^[a-z]+(-[a-z]+)*$/;

/** Resolve ID conflicts using alphabetic suffixes (-b, -c, ...).
 *  Reuses the same logic as share-service's resolveConflicts. */
export function resolveIdConflicts(
  ids: Iterable<string>,
  existingIds: Set<string>,
): Map<string, string> {
  const idMap = new Map<string, string>();
  const usedIds = new Set(existingIds);

  for (const originalId of ids) {
    let candidate = originalId;
    if (usedIds.has(candidate)) {
      let suffixCode = 98; // 'b' — avoid 'a' to distinguish from original
      while (usedIds.has(`${candidate}-${String.fromCharCode(suffixCode)}`)) {
        suffixCode++;
        if (suffixCode > 122) break; // safety: z is the last letter
      }
      candidate = `${candidate}-${String.fromCharCode(suffixCode)}`;
    }
    usedIds.add(candidate);
    idMap.set(originalId, candidate);
  }

  return idMap;
}

/** Sanitize an ID to match NODE_ID_RE */
export function sanitizeId(raw: string): string {
  return raw
    .toLowerCase()
    .replace(/[^a-z0-9-]/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "")
    .replace(/(\d)/g, (d) => `n${d}`);
}
```

### 2. 修改 `packages/backend/src/services/map-service.ts`

- 删除 `resolveCloneIds()` 私有函数（第 1351-1371 行）
- 导入 `resolveIdConflicts` from `node-id-utils.js`
- 在 `cloneSubtree()` 中替换调用：
  - 旧：`const idMap = resolveCloneIds(subtreeIds, existingIds);`
  - 新：`const idMap = resolveIdConflicts(subtreeIds, existingIds);`
- 返回类型从 `Record<string, string>` 变为 `Map<string, string>`，需调整下游代码：
  - `idMap[originalId]` → `idMap.get(originalId) ?? ...`
  - `idMap[sourceNodeId]` → `idMap.get(sourceNodeId)!`

### 3. 修改 `packages/backend/src/services/share-service.ts`

- 删除私有的 `resolveConflicts()` 函数和 `NODE_ID_RE` 常量
- 导入 `resolveIdConflicts`, `NODE_ID_RE`, `sanitizeId` from `node-id-utils.js`
- `resolveConflicts()` 保留为薄包装（处理 idPrefix 拼接 + sanitizeId 前处理），内部调用 `resolveIdConflicts`

### 4. 修改 `packages/backend/src/agents/path-guard.ts`

- 删除 `NODE_ID_REGEX` 常量（第 5 行）
- 导入 `NODE_ID_RE` from `../services/node-id-utils.js`
- 替换所有 `NODE_ID_REGEX` 引用为 `NODE_ID_RE`

### 5. 修复测试 `packages/backend/src/services/map-service-move-clone.test.ts`

测试 B-04 期望数字后缀，需改为字母后缀。

### 6. 新增 `packages/backend/src/services/node-id-utils.test.ts`

单元测试覆盖：基本冲突、连续冲突、无冲突、sanitizeId。

## 关键文件

| 文件 | 操作 |
|---|---|
| `packages/backend/src/services/node-id-utils.ts` | **新建** |
| `packages/backend/src/services/node-id-utils.test.ts` | **新建** |
| `packages/backend/src/services/map-service.ts` | 修改 |
| `packages/backend/src/services/share-service.ts` | 修改 |
| `packages/backend/src/agents/path-guard.ts` | 修改 |
| `packages/backend/src/services/map-service-move-clone.test.ts` | 修改 |

## 验证步骤

1. `cd packages/backend && npm test` — 全部 mock 测试通过
2. 手动验证：在 UI 中复制含子节点的树，子节点页面可正常打开
3. 导入导出回归：确认 share-service 测试通过
4. `npm run build` — 全量编译通过
