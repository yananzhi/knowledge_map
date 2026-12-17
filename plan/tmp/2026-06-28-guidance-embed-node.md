# 引导词（guidance）内嵌 node.json + 灯泡"就绪才显示"改造

## Context（为什么改）

**问题**：知识地图节点上的 💡 灯泡，只要选中节点就无条件亮起，但点击后前端才调 `apiGetNodeGuidance` 实时请求后端，后端首次会调 LLM 生成引导词（秒级延迟），期间前端无任何 loading 反馈 → 用户感觉"点了没反应"。

**根因**：引导词存在独立缓存文件 `nodes/{id}/guidance.json`，与节点结构解耦。灯泡显隐（`KnowledgeMap.tsx:1203` 的 `showGuidanceIcon = isSelected && ...`）完全不看 guidance 是否就绪。

**目标**（用户确认方向 A：保留灯泡）：
1. 把 guidance 从独立文件迁入 node.json 内嵌字段 `guidance`，让节点数据自带引导词状态。
2. 灯泡改为"引导词就绪才显示"：选中节点有 guidance → 灯泡亮 → 点击用本地数据零延迟弹窗；无 guidance → 不亮 → 后台生成 → 就绪后亮。
3. 走正规数据 schema 升级流程（V6→V7 + migrator + 测试），符合 CLAUDE.md 数据格式兼容升级规范。

---

## 改动清单

### 1. Schema 升级 V6→V7 — `packages/shared/src/schemas/map.ts`
- `CURRENT_DATA_VERSION` 6 → 7；`SUPPORTED_DATA_VERSIONS` 加 7
- 新增 `KnowledgeNodeV6Schema`：当前 `KnowledgeNodeSchema`（:62-75）的拷贝，**无 guidance**，作为旧版固化
- `KnowledgeNodeSchema`（V7）新增字段：`guidance: NodeGuidanceSchema.nullable().default(null)`
  - `.default(null)`：parse 缺失时自动补 null，readNode/writeNode 不必特判；导出剥离后导入也自动补 null
- `resolveNodeSchema(version)`（:78-81）：`version===1`→V1；`version<=6`→V6Schema；否则 V7
- `KnowledgeNode` 类型（:138）自动继承 guidance 字段

### 2. 数据迁移 — `packages/backend/src/services/data-migrators.ts`
- 新增纯函数 `upgradeNodeV6toV7(raw)`：**no-op**（`return raw`）。理由：纯函数只操作 raw node.json 对象，无法读 guidance.json 文件；guidance.json→node.json 合并必须在 IO 层。与 V2→V3/V4/V5/V6 的 no-op 模式一致。注册到 `nodeDataMigrators[6]`。
- 新增 IO migrator `migrateV6ToV7(userId, dataDir)`：
  - 复用 `migrateAllNodeJson`（:136）遍历模式，遍历 `nodes/`（含 `_trash/`）
  - 每个 node 目录：若 `guidance.json` 存在 → `NodeGuidanceSchema.safeParse` → 成功则读 node.json，写 `node.guidance = parsed`，stamp `_version=7`，用 `KnowledgeNodeSchema.safeParse` 校验后写回，删除 guidance.json；safeParse 失败则 `logWarn` 跳过（保留 guidance.json 供下次重试，node.json 仍 stamp `_version=7`）
  - **幂等**：guidance.json 不存在 → 只 stamp `_version=7`
  - 更新 `map.json._version = 7`
- 注册到 `migrators[6]`
- `upgradeSingleNodeData`（:539 lazy 归一化）**不必改**：V7 schema 的 `.default(null)` 自动兜底
- 顶部 import `NodeGuidanceSchema`

### 3. map-service 改造 — `packages/backend/src/services/map-service.ts`
- **删除** `guidancePath`（:615-617）
- `readGuidance`（:620-630）：改为 `const node = await this.readNode(userId, nodeId); return node.guidance ?? null`。但 `getOrGenerateGuidance` 内部已 readNode（:750），直接用 `currentNode.guidance`，删除独立的 readGuidance 调用（:747）
- `writeGuidance`（:635-639）：改为 writeLock 内 read-modify-write：
  ```ts
  await this.withWriteLock(userId, async () => {
    const node = await this.readNode(userId, nodeId);
    await this.writeNode(userId, { ...node, guidance: data });
  });
  ```
  - writeNode（:249-274）会拆分 mastery 字段写两个文件，guidance 留在 node.json 部分 ✅
  - 可重入锁（AsyncLocalStorage，:153-171）保证 getOrGenerateGuidance 内部 writeGuidance→writeNode 嵌套不死锁
  - LLM 生成（generateFn）在锁外执行，不阻塞同 user 其他写操作
- `getOrGenerateGuidance`（:734-808）：用 `currentNode.guidance` 替代 `readGuidance` 调用；`needsRegeneration`/生成逻辑不变；`writeGuidance` 调用不变（内部已改写 node.json）
- `readFullMap`（:277-314）：**无需改**。readNode 已含 guidance，spread 自然带出；零额外 IO。不做全图 needsRegeneration 判断（开销大）
- `guidanceGenLocks`（:642）保留——防同节点并发 LLM 调用，与存储位置无关

### 4. share 导出/导入 — `packages/backend/src/services/share-service.ts`
- **导出不剥离 guidance**：guidance 内嵌后是 node.json 的一部分数据，导出时随 node.json 一起带走（`packZip` :105-109 原样追加磁盘 node.json，无需改）。好处：接收方导入后直接复用导出方已生成的引导词，省一次 LLM 调用；guidance 过期由 `needsRegeneration` 在接收方下次选中时自然处理。
- 导入（:186-198）：旧版 ZIP（V6 及以下）node.json 无 guidance → `upgradeNodeDataToCurrent`（纯函数 no-op）→ `KnowledgeNodeSchema.parse` 的 `.default(null)` 补 null；新版 ZIP（V7）node.json 自带 guidance → 直接保留。无需额外代码。
- **兼容性**：旧版本代码读 V7 ZIP 时，其 KnowledgeNodeSchema 不含 guidance，zod 默认 strip 未知字段，guidance 被丢弃不报错；新版本读旧 ZIP 时 `.default(null)` 兜底。双向兼容。
- 仅需更新 `share-service.test.ts:126` 断言：原"导出不含 guidance"改为"导出不含 mastery.json/wrongbook/viz 独立文件"（guidance 不再是独立文件，内嵌字段允许存在）

### 5. 前端 API 类型 — `packages/frontend/src/services/api.ts`
- `apiGetNodeGuidance`（:317-329）返回类型补全：`{ words; is_fallback; node_label; generated_at: string; needs_regeneration: boolean }`
- `FullMapData`（:9-11）：nodes 类型自动带 guidance（KnowledgeNode 已含）

### 6. 灯泡显隐 + 本地弹窗 — `packages/frontend/src/components/KnowledgeMap/KnowledgeMap.tsx`
- `KnowledgeMapHandle`（useImperativeHandle，:575-578）新增方法：`getLocalGuidance(nodeId): GuidanceWord[] | null` → `fullMapDataRef.current?.nodes[nodeId]?.guidance?.words ?? null`
- 灯泡显隐（:1203-1206）：`showGuidanceIcon` 增加 `&& !!(fullMapDataRef.current?.nodes[d.data.id]?.guidance?.words?.length)`
- 灯泡 effect deps（:1255）**加入 `treeData`**：loadData 在 :390 先更新 fullMapDataRef，:403 setTreeData 触发重渲染 + 灯泡 effect 重跑（deps 含 treeData）→ 读到最新 guidance → 重判显隐。无需额外 tick。
- 灯泡点击（:1227-1237）与 title（:1252）不变

### 7. 生成编排下沉 Layout — `packages/frontend/src/components/Layout/Layout.tsx`
- `handleGuidanceIconClick`（:535-557）改为**本地优先**：先 `knowledgeMapRef.current?.getLocalGuidance(nodeId)`，有则 `setGuidancePopover({nodeId, nodeLabel, words: local, anchorRect})`（零延迟，不调 API）；无则防御性走原 API 路径（正常情况灯泡不亮不会触发）
- 新增 `useEffect` 监听 `selectedNodeId`（**移动端+桌面端共用，须在 desktop early return 前无条件调用，满足 Rules of Hooks**）：
  - selectedNodeId 变化 → abort 上一个 in-flight（`guidanceAbortRef` :537）
  - 防抖 setTimeout 300ms（避免快速切换选中触发大量 LLM 调用）
  - 调 `knowledgeMapRef.current?.getLocalGuidance(selectedNodeId)`：null → `apiGetNodeGuidance`（后端 getOrGenerateGuidance 统一处理"无则生成/过期则重生"）→ 成功后 `refreshMap()`（:384，更新 fullMapDataRef → 灯泡亮）；非 null → 静默 `apiGetNodeGuidance`（带 signal）刷新过期，`needs_regeneration` 则 `refreshMap()`
  - 清理函数：clearTimeout + abort
- `handleGuidanceWordClick`（:559-567）不变；选中变化关闭 popover（:570-574）不变

### 8. 不需改动
- `packages/backend/src/routes/map.ts`（:184-241）：返回结构不变
- `packages/electron/src/ipc-handlers.ts`（:515-575）：返回结构不变
- `packages/frontend/src/components/GuidancePopover/GuidancePopover.tsx`：props 不变

---

## 测试用例（TDD，CLAUDE.md 规范）

### 后端 data-migrators.test.ts
1. `upgradeNodeV6toV7` 纯函数：V6 node.json（无 guidance）→ no-op，`upgradeNodeDataToCurrent(raw,6)` stamp `_version=7`
2. `migrateV6ToV7`：V6 目录（node.json 无 guidance + guidance.json 存在）→ 迁移后 node.json.guidance = guidance.json 内容，guidance.json 删除，map.json `_version=7`
3. 幂等：guidance.json 不存在 → 只 stamp `_version=7`，不报错
4. guidance.json 损坏（safeParse 失败）→ logWarn 跳过，保留 guidance.json，node.json 仍升级 `_version=7`
5. 遍历 `_trash/` 子节点
6. V1→V7 链式迁移
7. 回退：migrateV6ToV7 抛错 → git resetToCommit + `_migration_failed=true`，文件保持迁移前

### 后端 schema 解析测试
8. V7 schema：node.json 含合法 guidance → parse 通过，guidance 保留
9. V7 schema：node.json 缺 guidance → parse 通过，`guidance === null`
10. `resolveNodeSchema(6)` 返回 V6Schema，`resolveNodeSchema(7)` 返回 V7Schema

### 后端 map-service 测试
11. `writeGuidance` 写后 `readNode().guidance` 正确
12. `getOrGenerateGuidance` 首次生成 → 再次调用命中缓存（needsRegeneration=false）
13. `readFullMap` 返回 nodes 含 guidance（有则原值，无则 null）
14. 可重入锁：getOrGenerateGuidance 内部 writeGuidance→writeNode 不死锁

### 后端 share-service.test.ts
15. 更新 :126 测试：导出 ZIP 不含 mastery.json/wrongbook/viz 独立文件（guidance 内嵌进 node.json，允许存在）；导出方节点带 guidance 时，ZIP 内 node.json 保留 guidance 字段
16. 导入旧版 ZIP（node.json 无 guidance）→ readNode 的 `.guidance === null`；导入新版 ZIP（带 guidance）→ guidance 保留

### 前端测试
17. KnowledgeMap：选中节点有 guidance → 灯泡渲染；无 guidance → 不渲染
18. KnowledgeMap：`getLocalGuidance(nodeId)` 返回本地 words / null
19. Layout：选中无 guidance 节点 → 防抖后触发 apiGetNodeGuidance → 成功后 refreshMap
20. Layout：快速切换选中（<300ms）→ 只触发最后一次，前面 abort
21. Layout：灯泡点击（本地有 guidance）→ 不调 apiGetNodeGuidance，直接弹窗
22. 移动端：生成完成 → 灯泡亮 → 点击弹窗 → 选词 → 切 chat view

---

## 风险与权衡
- **readFullMap 内存**：每节点多一个 guidance 字段（~几百字节），全图千节点 ~几百 KB，可忽略。比"全图 needsRegeneration 判断"（N×M 次 IO）省得多。
- **writeLock 行为变化**：writeGuidance 从锁外变锁内 read-modify-write，但只在写文件瞬间持锁，LLM 生成在锁外，不阻塞同 user 其他写操作。
- **双模式验证**：改动集中在 map-service（共享层），desktop IPC 与 server HTTP 都调 getOrGenerateGuidance，返回结构一致，双模式自动受益。需双模式手动实测灯泡零延迟弹窗。
- **前端重绘驱动**：fullMapDataRef 是 ref，靠 treeData 加入灯泡 effect deps 驱动重判（loadData 先更 ref 再 setTreeData，时序保证读到最新）。

## 验证步骤
1. `npm run build`（根目录，shared→backend→frontend 全量编译）
2. `cd packages/backend && npm run test:all`（含 mock + real，mixed-cache-test）
3. 重点跑 data-migrators / map-service / share-service 测试
4. 双模式手动验证：
   - 启动 desktop（Electron）+ server（HTTP），选中新节点观察灯泡不亮→几秒后亮→点击秒弹
   - 选中已有缓存节点 → 灯泡立即亮 → 点击秒弹
   - 快速切换选中节点 → 不触发大量 LLM 调用
5. 迁移验证：用现有 V6 数据目录启动 → 检查 guidance.json 被合并进 node.json 并删除、map.json `_version=7`

## 实施顺序
1. shared schema（V7 + V6Schema + resolveNodeSchema）+ schema 测试
2. data-migrators（纯函数 + IO migrator + 注册表）+ 迁移测试
3. map-service（readGuidance/writeGuidance/getOrGenerateGuidance 改造）+ 测试
4. share-service（导出保留内嵌 guidance，仅更新测试断言）+ 测试更新
5. 前端 api.ts（返回类型补全）
6. KnowledgeMap（getLocalGuidance handle + 灯泡显隐 + treeData deps）+ 测试
7. Layout（handleGuidanceIconClick 本地优先 + 生成触发 useEffect + 防抖/abort）+ 测试
8. 双模式手动验证 + 全量测试
