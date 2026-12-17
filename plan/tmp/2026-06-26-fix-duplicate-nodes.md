# 修复节点重复显示 + 清理环境数据

## Context

Agent 创建"通识"节点时，`addNode(root, general)` 直接 push 到 `map.children` 而没有检查是否已存在同 id 条目，导致 map.json 中出现两个 `general`。前端渲染时两个都展开，"通识"、"学习游戏"、"数学打地鼠"显示两份，点击时两个同 id 节点都被选中。

此外，旧数据（V1 初始化）的 ref 格式为 `nodes/general.json`，新代码的 ref 格式为 `nodes/general/node.json`，迁移系统从未修正 ref 格式。虽然 `ref` 字段当前**不被读取**（`readFullMap` 用 `nodePath()` 根据 id 构造路径），但作为数据一致性问题应在迁移中修正。

## 修改清单

### Bug 1：`addNode` 缺少重复检查

**文件**：`packages/backend/src/services/map-service.ts` 第 324-327 行

**修改**：在 `map.children.push(...)` 前增加与 `restoreFromTrash` 相同的重复检查：

```typescript
if (parentId === "root") {
  const map = await this.readMap(userId);
  if (!map.children.some((c) => c.id === node.id)) {  // 新增
    map.children.push({ id: node.id, label: node.label, ref: `nodes/${node.id}/node.json` });
  }  // 新增
  await this.writeMap(userId, map);
}
```

### Bug 2：迁移修正 ref 格式

**文件**：`packages/backend/src/services/data-migrators.ts`

**修改**：在 V4→V5 迁移（或新增 V5→V6 迁移）中，遍历 `map.json.children`，将 `ref` 格式从 `nodes/{id}.json` 修正为 `nodes/{id}/node.json`。

选择方案：**新增 V5→V6 迁移**，因为 V4→V5 已有用户跑过了，不应修改已有迁移。递增 `CURRENT_DATA_VERSION` 到 6。

具体改动：
1. `packages/shared/src/schemas/map.ts`：`CURRENT_DATA_VERSION` 从 5 改为 6，`SUPPORTED_DATA_VERSIONS` 增加 6
2. `packages/backend/src/services/data-migrators.ts`：新增 `migrateV5ToV6` 函数，修正 ref 格式 + stamp `_version = 6`
3. 在 migrators registry 中注册 `5: migrateV5ToV6`

`migrateV5ToV6` 逻辑：
```typescript
async function migrateV5ToV6(userId: string, dataDir: string): Promise<void> {
  const userDir = path.join(dataDir, userId);
  const mapPath = path.join(userDir, "map.json");

  if (await fse.pathExists(mapPath)) {
    try {
      const mapData = await fse.readJson(mapPath);
      // Fix ref format: nodes/{id}.json → nodes/{id}/node.json
      if (Array.isArray(mapData.children)) {
        for (const child of mapData.children) {
          if (typeof child.ref === "string" && /^nodes\/[^/]+\.json$/.test(child.ref)) {
            const id = child.id;
            child.ref = `nodes/${id}/node.json`;
          }
        }
      }
      // Deduplicate children by id (keep last occurrence = newer ref format)
      if (Array.isArray(mapData.children)) {
        const seen = new Map<string, number>();
        const deduped: typeof mapData.children = [];
        for (const child of mapData.children) {
          if (seen.has(child.id)) {
            deduped[seen.get(child.id)!] = child; // overwrite with newer
          } else {
            seen.set(child.id, deduped.length);
            deduped.push(child);
          }
        }
        mapData.children = deduped;
      }
      mapData._version = 6;
      await fse.writeJson(mapPath, mapData, { spaces: 2 });
    } catch (err) {
      logWarn("data-migrators: failed to migrate map.json V5→V6", { ... });
    }
  }
}
```

### 环境数据清理

删除 `data/default/` 目录下的全部内容（用户的实际数据目录），让后端重启时通过 `initUser` 重新初始化干净数据。

```bash
rm -rf /home/zaczh/workdir/knowledge_map/data/default/
```

重启后端后，`readFullMap` 会检测到 map.json 不存在，自动调用 `initUser(userId, DEFAULT_SUBJECTS)` 初始化。

## 关键文件

- `packages/backend/src/services/map-service.ts` — addNode 重复检查
- `packages/backend/src/services/data-migrators.ts` — V5→V6 迁移
- `packages/shared/src/schemas/map.ts` — CURRENT_DATA_VERSION

## 验证步骤

1. `cd packages/backend && npm run build` — 编译通过
2. `npm test` — 现有测试通过
3. 删除 `data/default/`，重启后端，验证：
   - `curl http://localhost:3001/api/map/default` 返回 6 个不重复的 children
   - 每个 ref 格式为 `nodes/{id}/node.json`
   - 前端地图显示 6 个学科节点，无重复
4. 通过 Agent 创建一个已存在的根节点（如"通识"），验证不会重复
