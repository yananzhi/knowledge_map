# 导入导出介质从 JSON 改为 ZIP

> Date: 2026-06-24
> 决策已确认：纯 ZIP（不兼容旧 JSON）/ 顺手修 URL 改写 bug / 导出集合保持现有但去掉 viz/ / ZIP 库用 archiver

## Context（为什么改）

当前导入导出中间介质是单个 JSON 文件（`ShareManifestV1`），HTML 内容以字符串内嵌在 JSON 的
`nodes[id].html_files` 里。问题：

1. JSON 把所有 HTML 当字符串塞进去，体积大、不可读、无法保留"文件结构"。
2. 已知 bug：导入后导出再导入，HTML 里跨节点链接打不开。根因在
   `share-service.ts:336 remapHtmlUrls` 的正则 `/([a-z]+(-[a-z]+)*)/` **不匹配含数字的 ID**，
   而冲突重映射会产生 `-2`、sanitize 会产生 `n2` 这类带数字 ID，导致这些节点的
   `/api/pages/{userId}/{oldId}/` 链接不被改写。这是 bug，不是格式问题，换 ZIP 不会自动消失，
   本次顺手修。
3. viz/ 多文件模式已废弃，导出导入不再处理 viz/。

目标：导出导入中间介质改为 ZIP，**保持磁盘原始文件结构**（`nodes/{id}/node.json` + `*.html`），
manifest 只放元信息。导入时因目标树 ID 不同，做 ID 重映射 + HTML URL 改写。

## 关键事实（已核对代码）

- 后端核心：`packages/backend/src/services/share-service.ts`、`share-migrators.ts`、`routes/share.ts`
- 数据落盘结构：`data/{userId}/nodes/{nodeId}/node.json` + `*.html`（+ `mastery.json` /
  `wrongbook.json` / `quiz-evaluation.json` / `guidance.json`，均为按用户/可重生数据，**不导出**）
- `mapService.readNode()` 返回 node+mastery 合并体；但磁盘上的 `node.json` 本身**不含 mastery**
  （mastery 在单独的 mastery.json），所以导出可直接拷贝磁盘 node.json，天然不泄漏 mastery。
- 传输层：桌面端也走 HTTP（`ipc-transport.ts` 已废弃，desktop 用 HttpTransport 连 localhost:3001），
  → ZIP 走二进制 HTTP 下载/上传即可，**无 IPC 二进制障碍**。
- `HttpTransport.request` 当前 `return res.json()`，不支持二进制；需扩展。
- 项目当前无 ZIP 库依赖。
- 旧 JSON 格式字段：`version` / `root_id` / `root_ids?` / `nodes{node,html_files}` / `meta.exported_at`。
  导出时剥离 mastery（`mastery/last_topic/first_learn/last_review`）。导入时 status 重置为 unvisited。

---

## 一、导出用什么结构？

### ZIP 内部布局（镜像磁盘文件结构）

```
manifest.json                       # 元信息（见下）
nodes/{nodeId}/node.json            # 直接拷贝磁盘 node.json（不含 mastery）
nodes/{nodeId}/*.html               # 该节点目录下所有顶层 .html（不递归 viz/）
```

- 子树导出：`root_id` = 被导出节点 id，包含该节点及全部后代。
- 全量导出：`root_id` = "root"，`root_ids` = 顶级节点 id 列表，包含所有节点。
- 文件路径里的 `{nodeId}` 是**导出时的原始 ID**；导入时按 idMap 重命名目录写盘。
- node.json 原样拷贝（含其 `html_files` 数组、`_version`、`status` 等）；mastery.json 不拷贝。

### manifest.json 字段

```jsonc
{
  "format_version": 1,        // ZIP 格式版本（新格式从 1 起；区别于旧 JSON 的 version:1）
  "data_version": 5,          // 导出时的 CURRENT_DATA_VERSION，供导入做 node schema 迁移
  "root_id": "algebra",       // 子树模式；全量模式为 "root"
  "root_ids": ["math"],       // 仅全量模式
  "exported_at": "ISO-8601",
  "app_version": "1.0.5"      // 可选，诊断用
}
```

## 二、哪些信息不能导出？

| 文件/字段 | 是否导出 | 原因 |
|---|---|---|
| `node.json` 结构字段（id/label/parent/children/relations/node_type/level/grade/tags/html_files/_version） | ✅ 导出 | 知识结构本身，可分享 |
| `*.html` 页面内容 | ✅ 导出 | 内容本身 |
| `mastery.json`（mastery/last_topic/first_learn/last_review/quiz_count/last_quiz_at/concepts） | ❌ 不导出 | 按用户的学习进度，私密且不可移植 |
| `wrongbook.json` | ❌ 不导出 | 按用户的错题记录 |
| `quiz-evaluation.json` | ❌ 不导出 | 按用户的测验评估结果 |
| `guidance.json` | ❌ 不导出 | 可由 LLM 重生的引导词 |
| `viz/` 子目录 | ❌ 不导出（废弃格式） | 多文件 viz 已废弃，不再迁移 |
| `node.json.status` | ⚠️ 导出但导入时重置为 "unvisited" | 保持现有行为：导入的节点视为未学 |
| `sessions/` `traces/` `raw-logs/` | ❌ 不导出 | 不在节点目录内，本就不导出 |

> 与现状唯一差异：**去掉 viz/**。其余导出集合不变。

## 三、是否需要元信息记录导出信息？

是，用 `manifest.json`（见上）。关键作用：
- `root_id` / `root_ids`：导入时知道哪些是顶级节点、要挂到哪个父节点下。
- `data_version`：导入时用 `resolveNodeSchema(data_version)` 解析 node.json；若低于
  `CURRENT_DATA_VERSION`，跑 data-migrators 升级（跨版本导入兼容）。
- `format_version`：未来 ZIP 格式演进的 migrator 入口（沿用 share-migrators 机制）。
- `exported_at` / `app_version`：诊断追溯。

---

## 四、导入需要做什么转换？（树状 ID 限制）

导入流程（`forkSubtreeZip`），与现有 `forkSubtree` 逻辑对应，但介质换成 ZIP：

1. **解压** ZIP 到内存（archiver 解包；或 unzipper），读 `manifest.json` + 扫描 `nodes/*/`。
2. **版本升级**：`format_version` → 当前；`data_version` → 用对应 schema 解析 node.json（必要时跑 data-migrators）。
3. **ID 冲突重映射**（`resolveConflicts`，逻辑不变）：前缀 + 现有 ID 碰撞检测 + `-2` 后缀递增 + sanitize。
   产出 `idMap: { oldId → newId }`。
4. **拓扑排序**（`topologicalSort`，不变）：父先于子。
5. **逐节点写盘**：
   - `remapNode`：重写 `id`/`parent`/`children`/`relations`（指向 manifest 外的 relation 丢弃）；
     顶级节点的 `parent` 改为所选父节点；`status` 重置为 `"unvisited"`。
   - 写到 `nodes/{newId}/node.json`（**目录名按 newId 重命名**——这是 ZIP 相对 JSON 的核心差异）。
   - 顶级节点挂到 parent：parent="root" 时加进 `map.children`，否则 push 进 parent.children。
   - 写 HTML：拷贝 `nodes/{oldId}/*.html` → `nodes/{newId}/*.html`，内容跑 `remapHtmlUrls`（见下）。
   - node.json 的 `html_files` 数组原样保留（文件名不含 ID，可移植）。
6. 返回 `ForkResult { id_map, imported_count, html_count }`。

### Bug 修复：remapHtmlUrls（核心）

现状（`share-service.ts:336`）：
```ts
return html.replace(/\/api\/pages\/([^/]+)\/([a-z]+(-[a-z]+)*)\//g, ...)
```
问题：`[a-z]+(-[a-z]+)*` 不匹配含数字的 ID（`-2`、`n2`、`cat-n2`），这些链接不被改写 → HTML 打不开。
另外正则保留原 userId，跨用户导入时 URL 仍指向导出者。

修复方案：用 idMap 显式构造替换，而非依赖 ID 字符模式。
- 收集 idMap 全部 `oldId`（按长度降序，避免 `cat` 误匹配 `category`），转义后拼成 alternation 正则。
- 匹配 `/api/pages/{anyUserId}/{oldId}/`，替换为 `/api/pages/{importingUserId}/{newId}/`
  （userId 也改写为导入者，修正跨用户导入）。
- 用单次正则扫描 + 查表替换，O(n)。

TDD：先写失败测试 `forkSubtreeZip remaps URLs for IDs containing digits`（构造含 `-2`/`n2` 的 idMap，
断言 HTML 内 `/api/pages/{user}/{oldId}/` 被改写为 newId），当前正则下失败 → 修复后通过。

---

## 五、改动清单

### 后端
- `packages/backend/package.json`：新增 `archiver`（打包）+ 解包库（`unzipper` 或 `adm-zip`，
  二选一；倾向 `unzipper` 与 archiver 流式风格一致）+ `@types/*`。
- `packages/shared/src/schemas/share.ts`：
  - 新增 `ShareZipManifestSchema`（format_version/data_version/root_id/root_ids?/exported_at/app_version?）。
  - 删除/替换 `ShareManifestV1Schema`、`ShareNodeEntrySchema`（纯 ZIP，旧 JSON 类型不再需要）。
  - 保留 `ImportPreviewSchema`、`ForkResultSchema`（shape 不变）。
- `packages/backend/src/services/share-migrators.ts`：改为按 `format_version` 升级 ZIP manifest。
- `packages/backend/src/services/share-service.ts`（重写核心）：
  - `exportSubtreeZip(userId, nodeId): Promise<Buffer>` / `exportFullMapZip`：archiver 打包
    manifest.json + nodes/{id}/node.json + *.html。去掉 viz/ 分支。
  - `previewImportZip(userId, zipBuf): Promise<ImportPreview>`：解包 → 读 manifest → 计算
    idMap/conflicts/计数 → 返回预览。
  - `forkSubtreeZip(userId, zipBuf, parentId, opts): Promise<ForkResult>`：解包 → 上述转换流程。
  - 修复 `remapHtmlUrls`（digit ID + 跨用户 userId）。
  - 抽取共享内部模型 `ParsedSharePackage { manifest, nodes: Map<id, {nodeJson, htmlFiles}> }`，
    供 export/import 复用；`resolveConflicts`/`topologicalSort`/`remapNode` 保持纯函数复用。
- `packages/backend/src/routes/share.ts`：
  - export 路由：返回 `application/zip`，`Content-Disposition: attachment; filename="*.zip"`，
    send Buffer/流。
  - preview/import 路由：接受 `application/zip` 原始 body；parent_id/id_prefix 走 query 参数
    （`?parent_id=&id_prefix=`，因为 body 是二进制不能放 JSON 字段）。
- `packages/backend/src/app.ts`：注册 `application/zip` content-type-parser，收集为 Buffer。
- `packages/backend/src/services/share-service.test.ts`：改写为 ZIP round-trip 测试；
  新增 digit-ID URL 改写 bug 复现测试（TDD）。

### 前端
- `packages/frontend/src/services/transport.ts`：Transport 接口新增可选
  `requestBlob(channel, params): Promise<Blob>` 与 `sendBlob(channel, params, blob): Promise<unknown>`。
- `packages/frontend/src/services/http-transport.ts`：实现上述两个方法（fetch + res.blob() / body=blob）。
- `packages/frontend/src/services/api.ts`：
  - `apiExportSubtreeZip`/`apiExportFullMapZip`：返回 Blob。
  - `apiPreviewImportZip(userId, blob)`、`apiImportSubtreeZip(userId, parentId, blob, idPrefix?)`：
    二进制上传。
  - 删除旧 JSON 的 `apiExportSubtree`/`apiPreviewImport`/`apiImportSubtree`（纯 ZIP）。
- `packages/frontend/src/components/Layout/Layout.tsx`（`handleExportNode`/`handleExportFullMap`，
  ~L207/L224）：下载 `.zip` blob，文件名改 `.zip`。
- `packages/frontend/src/components/ImportModal/ImportModal.tsx`：
  - `accept=".zip"`；`handleFileSelect` 改为读 `arrayBuffer`（不再 JSON.parse）。
  - 字段校验（root_id/nodes/meta）前移到后端（ZIP 无法前端预检）；前端只做"非空 + 扩展名"校验。
  - preview/import 调用改为二进制版本；manifest state 改为持有 `File`/`ArrayBuffer`。

### 文档
- `docs/` 新增 ZIP 导入导出格式说明（manifest 字段、目录结构、不导出项、ID 重映射规则）。
- 删除/更新旧 JSON 格式相关文档（若有）。

### 不动
- `packages/backend/src/routes/pages.ts` 的 `/api/pages/:userId/:nodeId/viz/:fileName` 旧路由：
  保留（服务磁盘上历史 viz 数据），仅不再导出导入 viz。标注 deprecated。

---

## 六、验证步骤

1. **TDD bug 修复**：`share-service.test.ts` 新增 `forkSubtreeZip remaps URLs for IDs containing digits`
   复现测试 → 跑 `npm test` 应失败 → 修 `remapHtmlUrls` → 通过。
2. **ZIP round-trip 单测**（mock）：导出子树 → 解包校验 manifest/目录结构 → 导入到不同父节点 →
   校验 ID 重映射、status 重置、mastery 未带入、HTML URL 改写、viz 未带入。
3. **全量编译**：`npm run build`（shared→backend→frontend）。
4. **全量测试**：`cd packages/backend && npm run test:all`，commit message 带 `[test-all:passed]`。
5. **手动验证**（⚠️ 本次含功能改动）：
   - 导出一个节点 → 得到 `.zip`，解压检查结构符合预期、无 mastery.json/viz/。
   - 导入该 zip 到不同父节点 → 节点出现、HTML 可打开、跨节点链接（含被重命名为 `-2` 的节点）可跳转。
   - 导入产生 ID 冲突 → 自动加后缀，HTML 链接仍正确。
   - 桌面端（Electron）+ 服务端（HTTP）双模式各跑一遍导出导入。
6. 双模式不可互伤：share 路由属共享层，desktop/server 都走 HTTP，重点验证 Electron 模式下
   blob 下载/上传正常（baseUrl 指向 localhost:3001）。

## 七、风险与注意

- **去 JSON 兼容**：用户已有的 `.json` 导出文件将无法导入（已确认接受）。
- **二进制上传**：Fastify 默认不解析 `application/zip`，必须注册 content-type-parser，否则 415。
- **大体积**：知识地图通常不大，archiver 内存/流式均可；若未来超大，改流式管道。
- **跨用户 userId 改写**：属行为修正（原代码保留旧 userId 是潜在 bug），需在 PR 说明。
- **viz 去除**：若有用户的导出依赖 viz 跨节点引用，导入后该 viz 丢失——已确认 viz 为废弃格式。
