# 学习计划导入导出 · 可执行级详细设计

> 日期 2026-09-25 · 状态：设计（未实现）· 目标读者：接手实现的 AI agent
> 前序粗稿：同目录 `2026-09-21-done-sound-and-html-link-design.md` 无关；本功能是对“子树导入导出”的正交扩展。
> 用户已确认：①导出一键无清单；②导入建容器节点按计划顺序重排；③容器名用所学知识节点名（`goal_concept`）；④Task 页跟所属概念走；⑤异常全自动处理+事后告知。

---

## 1. 现状代码地图（实现前必读，都有行号）

### 1.1 后端分享链路

| 文件 | 关键事实 |
|---|---|
| `packages/backend/src/routes/share.ts:9-100` | 4 个端点：`GET /api/share/:userId/export/:nodeId`、`GET /api/share/:userId/export-full`、`POST /api/share/:userId/preview`（body=整包 zip）、`POST /api/share/:userId/import?parent_id=&id_prefix=`。全部 `req.log` 打点，失败 500。 |
| `packages/backend/src/app.ts:55,67,114` | `bodyLimit 50MB`；ZIP 上传 body 收成 Buffer 的逻辑与 `shareRoutes` 注册都在 `createApp`，所以 **server/桌面 fork 双模式天然共用**，新端点只要注册进 `createApp` 就双模式生效。 |
| `packages/backend/src/services/share-service.ts:73-168` | `exportSubtree`（root 转 `exportFullMap`）、`packZip`：先写 `manifest.json`，再逐节点原样拷 `node.json` + 顶层 `*.html` + 白名单 `wrongbook.json/quiz-evaluation.json`（`EXTRA_NODE_JSON_FILES`）；读不到 `node.json` 就 `logWarn` 跳过该节点（不断整个导出）。 |
| `share-service.ts:170-282` | `parsePackage`：只认 `manifest.json` + `nodes/{id}/node.json｜*.html｜extra.json`（`parts.length===3`，多层目录忽略）；`upgradeManifest`；`data_version>当前` 拒绝（中文案“请升级应用”）；`data_version<当前` 走 `upgradeNodeDataToCurrent`；零节点报错。`previewImport`：`resolveConflicts` 定 id_map，统计 html 数，full-map（`root_id==="root"&&root_ids`）与单 subtree 分支返回不同 `ImportPreview`。 |
| `share-service.ts:284-489` | `forkSubtree`：**`parsePackage` 在锁外，`readFullMap+resolveConflicts+写` 全在 `mapService.withWriteLock` 内**（注释写明并发 clone 会撞后缀）；`remapNode`（parent/children 经 id_map，**relations 丢包外边**）；HTML 经 `addHtmlFiles(allowBindingChange:true)` 写（持写锁+登记 html_files），extra json 经 `remapExtraJsonIds` 写；最后 `backfillPrimaryHtmlFileForNode`（先写文件后回填，顺序不可反）；`bumpRevision`。路由层 `routes/share.ts:79,89` 另做 **pre/post-import git 快照**并返回 `commit_hash/post_commit_hash`（快照在路由层，不在 service 层；纠正初稿“无 commit”说法）。 |
| `services/share/remap.ts:23-95` | `remapHtmlUrls`：按 idMap keys 最长优先拼正则，只改 `/api/pages/{任意user}/{旧id}/`，同时把 user 段改成导入方；包外 id 不动。`remapExtraJsonIds`：只改 `parent_node_id / source_exam_nodes / wrong_records[].exam_node_id`，坏 JSON 原样返回。 |
| `services/share-migrators.ts:1-31` | `CURRENT_FORMAT_VERSION=1`，`migrators={}` 空表。`upgradeManifest`：缺 `format_version` 按 v1 解析；`v>当前` 抛英文错。**加 kind 必须升到 2 并补 migrator（哪怕 v1→v2 是恒等），否则旧版读新包行为未定义。** |
| `shared/src/schemas/share.ts:16-56` | `ShareZipManifest{format_version,data_version,root_id,root_ids?,exported_at,app_version?}`；`ImportPreview{root_id,root_ids?,root_label,node_count,html_count,conflicts,proposed_id_map}`；`ForkResult{id_map,imported_count,html_count,root_labels?}`。**新增字段必须 optional，保证旧客户端 zod 不炸。** |

### 1.2 学习计划数据层

| 文件 | 关键事实 |
|---|---|
| `backend/src/services/learning-plan-service.ts:103-143` | 文件 `packages/backend/data/{userId}/learning-plan.json`；`readPlansSafe` 损坏→`learning-plan.json.corrupt-{ts}`（5 档后缀重试）后空档起步，不抛。`atomicWrite` 经 `tmp→atomicRename`（Windows EPERM 重试）。`runExclusive` 是**独立于 MapService.writeLock 的 per-user 串行队列**（`writeQueue`）。 |
| `learning-plan-service.ts:174-231` | `createPlan` 同 goal 复用：`normalizeGoalForDedup` 去前缀/括号/标点/全角转半角，空归一不参与去重；`IN_PROGRESS=[probing,planning,active,paused]`；复用时**沿用旧 id+旧 status+旧条目进度**（`mergeStatusById/mergeConceptProgress`），新骨架只补充。`status:completed/abandoned` 禁止作为初始状态。 |
| `learning-plan-service.ts:414-471` | `resolvePlanLinks`（GET 详情读时调用，不落盘）：存量 `node_id` 只要“存在且有点可开的页（含后代有页）”就保留，否则按 `normalizeLinkText(label)` 全图精确同名唯一匹配重解析。**含义：导入后只要新容器 id 存在且有页，链接就钉在新拷贝上，不会漂回同名旧节点；删了新拷贝才可能漂。** |
| `learning-plan-service.ts:480-538` | `detachNodesFromPlans` 清 5 处 `node_id`（concepts/tasks/prereq/application/extension），置 `undefined`，touch 才推 `updated_at`，有清才写盘。调用方：`routes/map.ts:218`（batch-delete 后 best-effort）、`agents/tools/map-tools.ts:583`（单删）。**导入容器被删同样走这里变纯文本。** |
| `learning-plan-service.ts:558-680` | `sanitizeConcepts` 防环（悬空/自引/成环边剔除+logWarn）、`cleanExtensionRefs` 过滤悬空 `relates_to`、`mergeStatusById` 同 id 沿用旧 status。导入的 plan 必须**原样过一遍这三个函数**后再落盘，否则脏包能写坏推进器。 |
| `routes/learning-plan-routes.ts:30-136` | 仅 3 端点：`GET /list?status=`、`GET /:planId`（内部调 `resolvePlanLinks`）、`POST /:planId/advance`（400/404/500 分类，`BAD_REQUEST_MARKERS`）。**无导出导入端点，无锁暴露。** |

### 1.3 地图服务写路径

| 文件 | 关键事实 |
|---|---|
| `map-service.ts:147,222-306` | `withWriteLock` per-user 互斥（可重入）；`writeNode` 拆 mastery 写 `node.json+mastery.json` 两份，V7+ guidance 缺省时保现盘值；`readFullMap` 读不到 map.json 会 `initUser(DEFAULT_SUBJECTS)` 建模板——**空库导入容器时正好用上，preview 父下拉只有根。** |
| `map-service.ts:458-491` | `addHtmlFiles` 默认拒绝改变展示页绑定（`BindingChangeError`），**导入必须传 `allowBindingChange:true`**（forkSubtree 已如此）。 |
| `map-service.ts:132` | `bumpRevision` 只推内存 revision + 轮询客户端，不管 git。 |

### 1.4 前端链路

| 文件 | 关键事实 |
|---|---|
| `frontend/src/services/api/share.ts:10-74` | `apiExportSubtree(userId,nodeId)`→`requestBlob("share:exportSubtree",{_url...})`；`apiPreviewImport`/`apiImportSubtree`→`sendBlob("share:previewImport"/"share:importSubtree")`；transport 无二进制能力时抛固定英文错（测试依赖该文案）。 |
| `frontend/src/services/http-transport.ts:177-203,216-224` | `requestBlob=GET+res.blob()`，`sendBlob=POST Content-Type:application/zip+res.json()`；实际 URL 全由 `params._url` 决定，channel 名在 HTTP 层被忽略（`ipc-transport.ts` 已 `@deprecated`，桌面端同样走 `HttpTransport+baseUrl=http://localhost:3001`，`ElectronTransport` 无 requestBlob/sendBlob，M1 测试锁死该架构）。**结论：`apiExportLearningPlan` 复用 `share:exportSubtree` 通道名、仅换 `_url` → transport 零改动；新起通道名则必须改 `transport.test.ts` 白名单（见 §6 C6）。** |
| `frontend/src/components/Layout/useLayoutState.ts:282-320` | `handleExportNode/handleExportFullMap`：blob→`URL.createObjectURL`→野 `a` 标签（不挂 DOM）`a.download`（`{nodeId}-share.zip`，root 回落 `knowledge-map-share.zip`）`click()` 后立即 `revoke`——**成功无 toast、无刷新**，失败 `alert(t("layout.exportFailed"))`。`handleImportNode` 只是选中节点+开 modal；**`handleImportComplete` 当前无参（不消费 ForkResult），plan 导入要读 `result.kind` 做跳转必须改其签名**，默认 `mapRefreshKey+1` 关 modal。**plan 导出下载照抄该模式；plan 导入完成后除 map 刷新还要开计划面板（`setLearningPlansOpen(true)`）。** |
| `frontend/src/components/ImportModal/ImportModal.tsx:26-279` | 三步状态机 `select-file→preview→importing`；zip 校验（扩展名/mime）；preview 后拉 `apiGetMap` 组 `parentOptions`（DFS，root 单选项）；`defaultParentId` 进 modal 时同步一次；冲突只展示前 5。**plan 包分支点：选文件后按 preview 返回的 `kind` 切换文案/隐藏父下拉（纯计划包隐藏）。** |
| `frontend/src/components/LearningPlanPanel/LearningPlanPanel.tsx:89-177,391-442` | 卡片手风琴：`summaries→expandedId→detail` 两次拉取（`mapVersion` 变重拉详情，死链消失）；`plan-actions` testid 区；卡片 testid `plan-card-{id}`；直链按钮 testid `plan-goto-{concept|task|prereq|application|extension}-{id}`。**导出 `⋯` 建议放卡片标题行 `statusBadge` 右侧，testid `plan-menu-{id}`，菜单项 `plan-export-{id}` / `plan-export-pages-{id}`。** |
| `frontend/src/components/Layout/{DesktopLayout,MobileLayout,SharedOverlays}.tsx` | `LearningPlanPanel` 经 SharedOverlays 挂载，`mapVersion={mapRefreshKey}`，`onNavigateToNode=handlePlanGotoNode`。移动端面板全屏+ImportModal 底部弹层（`isMobile` 分支），**两端共用同一套 api，改共用组件同时影响两端，禁止只测桌面。** |
| `frontend/src/i18n/zh-CN.json:527-543` + en-US/zh-TW | `import.*` 段 16 个 key（注意既有文案全是地图子树语义，如 selectHint“导入知识节点子树”、previewRoots“顶级科目”，plan 复用需新 key）；`map.exportSubtree` 在 map 段。`i18n-search-keys.test.ts` 做 key 检查——**新增 key 必须三语同齐。已知坑：zh-TW 缺 `learningPlans.section.extensions`；`learningPlans.itemStatus.*` 与 `status.generating` 三语全缺（靠 `defaultValue` 兜底）——新 key 不许学这两种坏例子。** |
| `frontend/src/services/transport.test.ts:960-996` | 前端 channel 白名单断言双向（含 `share:*` 4 个 + desktopOnly 例外表）。**本次复用既有通道名，零改动；谁新起通道名谁改此表，否则 smoke 红。** |

---

## 2. 总体方案（冻结项）

1. **包格式**：ZIP 复用；`manifest.json` 加 `kind: "plan" | "plan-with-pages"`（缺省视为旧 `subtree` 包），`plan-with-pages` 另加 `plan_id: string`、`page_ids: string[]`。`format_version` 升 **2**（v1→v2 migrator 恒等+补 `kind` 缺省）。`plan.json` 放单个 `LearningPlan` 全量。`nodes/` 目录结构、白名单、升级链与现有完全一致。
2. **导出入口**：计划卡片 `⋯` 两项，一键下载，无二次对话框。文件名 `{planId}-plan.zip` / `{planId}-plan-with-pages.zip`。
3. **导入入口**：复用 `ImportModal` + 复用 `share:previewImport / share:importSubtree` 通道，靠 `manifest.kind` 自适应（**不新增 transport channel、不新增顶层路由文件**，只在 share 路由内部分支）。纯计划包隐藏“挂到哪里”；含页面包保留该下拉（语义：容器放哪）。
4. **导入写模型**：容器节点 `label = plan.goal_concept`（30 字截断+`…`），`id` 经 `tryDeriveSemanticId(label)→sanitizeId→resolveIdConflicts` 派生（非法/空回退 `plan-{planId前8}`）；容器挂目标父下，包内页面按 §4.4 顺序重写 `parent=容器id` 成为其 children；plan 内 5 处 `node_id` 经 `id_map` 重写，缺失置 `undefined`；`ref/depends_on/relates_to` 走现有 sanitize 语义；`prebuild` 置空（F06）；终态 status 原样保留。
5. **计划冲突**：`normalizeGoalForDedup` 命中进行中计划 → 新建（新 id + goal 后缀 ` (导入MM-DD)`），绝不覆盖、不合并进度。id 撞 plan id 同样新建。
6. **锁与原子**：两阶段提交——阶段一 `mapService.withWriteLock` 写容器+页面并产出 `id_map`；阶段二 `LearningPlanService.runExclusive` 经新公开方法 `importPlan` 写计划。阶段二失败不回滚页面（toast 部分成功+可单独重导纯计划包补救），文档与 toast 必须诚实写“页面已导入、计划未写入”。

---

## 3. 后端详细设计（按文件给到函数签名级）

### 3.1 `packages/shared/src/schemas/share.ts`（Step 1）

```ts
export const PlanPackageKind = z.enum(["subtree", "plan", "plan-with-pages"]);
export const ShareZipManifestSchema = z.object({
  format_version: z.number().default(1),
  data_version: z.number().default(1),
  root_id: z.string(),                       // plan 包填 "plan:{planId}"（占位，保证旧代码 root 语义不断）
  root_ids: z.array(z.string()).optional(),
  kind: PlanPackageKind.default("subtree"),  // 新增 optional
  plan_id: z.string().optional(),            // kind!=subtree 时必填（用 superRefine 约束）
  page_ids: z.array(z.string()).optional(),
  exported_at: z.string().datetime(),
  app_version: z.string().optional(),
});
export const PlanImportPreviewSchema = ImportPreviewSchema.extend({
  kind: PlanPackageKind.default("subtree"),
  plan_goal: z.string().optional(),
  plan_status: z.string().optional(),
  plan_concept_count: z.number().optional(),
  plan_id_action: z.enum(["reuse-id", "new-id"]).default("reuse-id"),
});
export const PlanForkResultSchema = ForkResultSchema.extend({
  kind: PlanPackageKind.default("subtree"),
  plan_id: z.string().optional(),
  plan_goal: z.string().optional(),
  container_id: z.string().optional(),       // 含页面包的容器节点 id
  dead_links: z.number().default(0),         // 置 undefined 的条目数
  renamed_pages: z.number().default(0),
});
```

* 约束：`superRefine`——`kind!=="subtree"` 则 `plan_id` 必填；`plan-with-pages` 则 `page_ids` 必填（可空数组）。
* 旧客户端读新 manifest：`kind` 未知枚举值会 zod 失败 → 旧版错文本身就是“请升级”，可接受；新客户端读旧包：缺省 `subtree`，零回归。

### 3.2 `packages/backend/src/services/share-migrators.ts`（Step 1）

* `CURRENT_FORMAT_VERSION = 2`；`migrators[1] = (d) => ({kind:"subtree", ...d, format_version:2})`。
* 单测：v1 无 kind 包 parse 出 `kind==="subtree"`；`format_version:99` 抛错含 “upgrade required”。

### 3.3 导出：`share-service.ts` 新增（Step 2）

```ts
collectPlanLinks(plan: LearningPlan): string[]  // 纯函数，可单测
// 顺序：prereq → concepts DFS → concept.tasks → applications → extensions；去重保序；跳过 undefined/空串
exportSubtreePlan(userId: string, planId: string, withPages: boolean): Promise<Buffer>
```

* 实现：经 `LearningPlanService.getPlan` 取 plan（无则 404 `Plan not found: {id}`）；`withPages=false` → manifest `{kind:"plan", root_id:"plan:{id}", plan_id}` + `plan.json`，无 `nodes/`；`true` → 先 `collectPlanLinks`，再 `readFullMap` 过滤“不存在的 id”（计数 dead，导出跳过），`page_ids` 为过滤后序列，复用 `packZipWithPlan`（=现有 `packZip` 另加 `plan.json` 条目）。
* 零链接 + `withPages=true` → 自动降级 P 包，并在返回值附带 `note`（路由转 toast；服务层返回 `{buffer, deadLinks, downgraded}` 比单 Buffer 好， signature 定为该结构，旧 `exportSubtree` 不动）。
* `prebuild.status==="running"` 的 plan 导出：`plan.json` 内 `prebuild` 置空后再打包（F06），落盘数据不动。

### 3.4 导入：`share-service.ts` 新增（Step 3）

```ts
parsePlanPackage(zip: Buffer): Promise<{ manifest, plan: LearningPlan, nodes: Map<...> }>
previewPlanImport(userId, zip): Promise<PlanImportPreview>
importPlanPackage(userId, zip, parentId: string, opts?: { id_prefix?: string }): Promise<PlanForkResult>
buildContainerOrder(plan: LearningPlan, available: Set<string>): string[]  // 纯函数，§1.3 顺序
deriveContainerId(goalConcept: string, planId: string, existing: Set<string>): string // 纯函数
rewritePlanLinks(plan, idMap, available): { plan, deadLinks } // 纯函数
```

* `parsePlanPackage`：复用 `parsePackage` 的 zip 遍历（抽出 `parseZipEntries` 内函数，两者共用，避免 fork 两份 entry 解析逻辑）；`plan.json` 缺失/坏 JSON/`LearningPlanSchema` 失败 → 400 类中文错（路由映射 §3.5）。
* `previewPlanImport`：不写盘。返回基类字段（`node_count=page_ids去重后实际存在数`，`html_count` 累加）+ plan 字段；`plan_id_action` 按 `normalizeGoalForDedup` 预判（复用 LearningPlanService 的去重谓词，抽成导出的纯函数 `isGoalInProgress(plans, goal, concept)` 供路由/服务共用，避免两份去重逻辑漂移）。
* `importPlanPackage` 两阶段（§2.6）：阶段一锁内——定 `id_map`（容器 id 先占位进 existing 再定页面，避免容器与页面互撞，D03 类）、建容器节点（`status:"unvisited"`，label 截断，children 按 `buildContainerOrder` 经 id_map 映射）、逐页 `remapNode(parent=容器)` + `addHtmlFiles(allowBindingChange:true)` + extra remap + `backfillPrimaryHtmlFileForNode`、挂容器到 `parentId`（不存在回退 root，E03；`parentId==="root"` 进 `map.children` 否则 push 进父 `children`，与 forkSubtree 同语义）；阶段二 `learningPlanService.importPlan(rewrittenPlan)`（§3.6 新方法，内部 `runExclusive` + sanitize 三件套 + 冲突新建）。
* `relations` 包外剔除、`children` 包外剔除与 forkSubtree 一致；包内页-页原 `children` 关系**丢弃**（容器顺序为准），但页内 `relations` 包内边保留（知识关联不断）。
* HTML/extra remap 复用 `remapHtmlUrls/remapExtraJsonIds`，不写新正则。

### 3.5 `routes/share.ts` 改动（Step 2+3）

* 新增 `GET /api/share/:userId/export-plan/:planId?with_pages=0|1`（复用导出 headers/filename 模式；挂 `/api/share` 前缀而非 `/api/learning-plans`，避开 `:planId` 参数路由的顺序坑，见 C15）。
* `POST /preview` 与 `POST /import` 内部分支：`parsePackage` 成功走老路；失败缺 plan 特征则试 `parsePlanPackage`（先嗅 `manifest.kind`，读 manifest 只需解一次 zip——把 AdmZip 实例复用，不要解两次大包，G04）。
* 错误映射：plan 缺失→404；schema 非法→400（`req.log.warn` 带 issues）；未来 `format_version`→400 中文“请升级应用”；500 兜底。沿用现有 `req.log.error({userId,err})` 格式。

### 3.6 `learning-plan-service.ts` 新增（Step 3）

```ts
async importPlan(userId: string, plan: LearningPlan): Promise<{ id: string; action: "inserted" | "renamed-new" }>
```

* `runExclusive` 内：`readPlansSafe`（损坏先备份，C09）→ 去重谓词命中进行中 → 新 id（`sanitizeId(plan.id+"-import-"+MMDD)`，非法回退 `plan-{8位随机小写}`，保证 `NODE_ID_RE`）+ goal 后缀 → `sanitizeConcepts/cleanExtensionRefs` → 禁止终态初始（`completed/abandoned` 原样保留是导入特例，**不要复用 createPlan 的拒绝逻辑**，C08）→ `atomicWrite`。
* 不复用 `createPlan` 整函数（它会合并旧进度，导入必须独立成新计划），只复用 `normalizeGoalForDedup + IN_PROGRESS` 谓词（抽纯函数）。

---

## 4. 前端详细设计（按文件给到 testid/key 级）

### 4.1 `services/api/learning-plan.ts` 新增（Step 4）

```ts
apiExportLearningPlan(userId, planId, withPages: boolean, transport?): Promise<Blob>
// _url: `/api/share/${userId}/export-plan/${planId}?with_pages=${withPages?1:0}`
```

* 通道复用 `share:exportSubtree` 的 requestBlob 分发（`_url` 不同而已），transport 零改动。

### 4.2 `LearningPlanPanel.tsx`（Step 4）

* 卡片标题行 `statusBadge` 右侧加 `⋯` 按钮（`data-testid=plan-menu-{s.id}`，`aria-label=t("learningPlans.action.more")`，样式沿用 `actionButton` 尺寸 `minHeight:22`）。
* 下拉菜单（最简 `position:absolute` div，如 ImportModal 遮罩模式，点外关闭）：两项 `plan-export-{id}`（`learningPlans.action.exportPlan`“导出计划”）、`plan-export-pages-{id}`（`…exportPlanWithPages`“导出计划（含页面）”）。
* 点击处理：`apiExportLearningPlan(getUserId(), id, false|true)` → 复用 `handleExportNode` 下载模式（`a.download = withPages ? "{id}-plan-with-pages.zip" : "{id}-plan.zip"`）→ 失败 `alert(t("layout.exportFailed"))`。下载中禁用菜单（`advancing` 复用或独立 `exportingId` state）。
* 组件测试：沿 `LearningPlanPanel.test.tsx` mock api 模式，加 3 例（菜单开合、仅计划下载文件名、含页面下载文件名）。

### 4.3 `ImportModal.tsx`（Step 5）

* `apiPreviewImport` 返回加 `kind` 判别（`as PlanImportPreview` 宽松解析，老包无 kind 即 subtree，零回归）。
* `kind==="plan"`：标题 `import.titlePlan`“导入学习计划”，正文 `import.previewPlan`（`「{{goal}}」·{{conceptCount}}概念·{{appCount}}应用·{{extCount}}向外连接·{{status}}`），**隐藏父下拉与 idPrefix**（计划不挂树），确认调原 `apiImportSubtree(USER_ID,"root",blob)`（parent 忽略，文档注明）。
* `kind==="plan-with-pages"`：标题同上，追加行 `import.previewPlanPages`（`含 {{pageCount}} 个页面 → 新建“{{container}}”（按计划顺序重排）`）+ 冲突行复用 `conflictsFound` + 父下拉保留（label 改 `import.parentLabelPlan`“容器放到：”）+ idPrefix 高级保留。
* 成功后 `onImportComplete(result as ForkResult)` 不变；Layout 层按下述刷新（§4.4）。
* 测试：`ImportModal` 新增 plan/plan-with-pages/subtree 三快照分支用例（mock `apiPreviewImport` 返回不同 kind）。

### 4.4 `useLayoutState.ts`（Step 5）

* `handleImportComplete(result?)`：现有 `mapRefreshKey+1` 保留；若 `(result as PlanForkResult).kind` 以 `plan` 开头 → 另 `setLearningPlansOpen(true)`（带用户去看新计划）+ toast（如 `alert` 太重则用现有 toast 通道，至少 `console` 留痕；文案 `import.importedPlan`“已导入计划「{{goal}}」+{{pages}}页面（{{renamed}}重命名，{{dead}}失链变纯文本）”）。
* 桌面/移动：逻辑全在 `useLayoutState`（两端共用），`MobileLayout/DesktopLayout` 不动；只验证两端（§7 S5）。

### 4.5 i18n（Step 4+5，**三语同提交**）

`zh-CN/en-US/zh-TW` 各加（中/英/台）：

```
learningPlans.action.more=更多/More/更多
learningPlans.action.exportPlan=导出计划/Export plan/匯出計畫
learningPlans.action.exportPlanWithPages=导出计划（含页面）/Export plan with pages/匯出計畫（含頁面）
import.titlePlan=导入学习计划/Import learning plan/匯入學習計畫
import.previewPlan=「{{goal}}」·{{conceptCount}}个概念·{{appCount}}个应用·{{extCount}}个向外连接·{{status}}/…/…
import.previewPlanPages=含 {{pageCount}} 个页面，将新建“{{container}}”并按计划顺序重排/…/…
import.parentLabelPlan=容器放到：/Place container under:/容器放到：
import.importedPlan=已导入计划「{{goal}}」+{{pages}}个页面（{{renamed}}个重命名，{{dead}}个失链变纯文本）/…/…
```

---

## 5. 与已有功能的冲突表（实现时逐条消）

| ID | 冲突 | 结论（已定，不讨论） |
|---|---|---|
| C1 | `format_version` 1→2 | 旧版读新 plan 包：manifest zod（旧 schema 无 kind，用 `stripUnknown` 还是 reject？本仓库 `ShareZipManifestSchema.parse` 默认 strip → 旧版会把 plan 包误当 subtree 导致 `root_id:"plan:x"` 找不到节点。**必须在 v2 migrator 里让旧版显式拒绝**：由于旧代码无法改，缓解手段是新包 `root_id` 保持 `plan:{id}` 前缀 + 文档注明“旧版导入报 node not found 即需升级”。升级提示文案进新版，旧版行为不变（接受不完美）。 |
| C2 | 双锁（`withWriteLock` per-user FIFO+重入 vs `runExclusive` per-user 串行队列，两套独立、无统一顺序） | 两阶段串行、先 map 后 plan、**绝不嵌套**（现存唯一顺序即 map→plan：batch-delete 持 map 锁内调 detach，`map.ts:214-219`；反向嵌套必死锁）；阶段二失败页面保留（§2.6）。 |
| C3 | `createPlan` 复用语义 vs 导入新建 | 导入不用 `createPlan`（会合并进度，且拒绝 `completed` 初始态、`learning-plan-service.ts:178-180`，而导入 C08 要求终态原样保留）；只复用 `normalizeGoalForDedup+IN_PROGRESS` 去重谓词（抽纯函数防漂移）；新写 `importPlan`。 |
| C4 | `resolvePlanLinks` 读时重解析 | 导入写盘用存量 id；读时保留逻辑保证钉在新拷贝（§1.2），无需额外冻结。 |
| C5 | `detachNodesFromPlans` | 容器删除→全 plan 变纯文本，符合预期；导入不屏蔽 detach。 |
| C6 | transport channel 白名单（`transport.test.ts:960-996` 双向断言） | **本次零新通道**，`apiExportLearningPlan` 复用 `share:exportSubtree` 通道名。谁加新通道谁改此表，否则 smoke 红。 |
| C7 | `bodyLimit 50MB`（app.ts） | plan 包同限；超限前端提示复用 `layout.exportFailed`，不新开通道。 |
| C8 | git 历史（`learning-plan.json` 被 git 跟踪，`learning-plan-service.test.ts:F1`；`restoreSnapshot` 排除名单仅 config/.gitignore/_orphan/_trash/_inbox，plan 在恢复集合内，`git-state-service.ts:333-336`） | share import 路由已有 pre/post 快照（`share.ts:79,89`），复用该路由即自动覆盖 plan 文件；回退会连 plan 带图一起恢复（整快照粒度，无 plan 单独回退）。`view-state.json` 同样被跟踪但同样不进包（C4 联动）。 |
| C9 | `addHtmlFiles` 绑定保护 | 导入统一 `allowBindingChange:true`（含容器空节点首写）。 |
| C10 | `backfillPrimaryHtmlFileForNode` 顺序 | 先写文件后回填（V14 旧包语义），容器本身无 html 跳过回填。 |
| C11 | preview 快照 vs 锁内实际（G02） | toast/结果一律用锁内实际数，preview 仅供展示。 |
| C12 | 面板 `mapVersion` 重拉 | 导入成功 `mapRefreshKey+1` 触发详情重拉，新 links 即时可点；`resolvePlanLinks` 保证旧详情不崩。 |
| C13 | `prebuild.running` 跨机迁移 | 置空（F06），占位“生成中”不迁移。 |
| C14 | `relations` 包外边 | 剔除（与 forkSubtree 一致），不静默保留野指针。 |
| C15 | 新端点路由顺序（`learning-plan-routes.ts` 仅 3 端点，`GET /:userId/:planId` 参数路由在前） | 字面段（`export`/`import`/`preview`）必须注册在 `:planId` 参数路由之前，或仿 `share.ts` 另起独立前缀；否则 `export-plan` 被吞进 `planId` 导致 404 错位。Step 2 联调第一项即验此顺序。 |
| C16 | 原子性不对称（plan `tmp→atomicRename` 带 EPERM 重试 vs `writeMap` 直接 `writeJson`，`map-service.ts:229-237`）+ 损坏整档粒度（单 plan 非法即整文件备份+全下线） | 导入写前若目标 `learning-plan.json` 已损坏，沿现有行为备份+清空后插入（旧 plans 丢失，C09）；跨 plan+map 无事务，靠 share 路由 pre/post git 快照兜底（C8），不在本版做双文件事务。 |
| C17 | 可开页门控（`resolvePlanLinks.isOpenable` 要求自带/后代有页，否则 GET 详情返回 `undefined` 链接但不落盘） | 导入页均带 html（或“仅结构”），容器子页天然可开，门控通过；`scope=first` 未建页条目显示无链属正常现状语义，不在导入侧补偿。 |

---

## 6. 边界用例 60（每条含归属步骤与 harness）

> P=仅计划 W=含页面。Harness：S=service 单测，R=route 集成，F=前端组件，E=E2E。无特别注明期望均为“不中断+自动降级+计数进 toast/result”。

### A. 导出收集（S，Step 2）

| ID | 输入 | 期望 |
|---|---|---|
| A01 | W 零链接 | 降级 P 包；`note=downgraded-no-links` |
| A02 | 5 处各1链+2 重复 | `page_ids` 去重 4，`nodes/` 4 目录，顺序=collectPlanLinks 序 |
| A03 | 链向已删节点 | 跳过+`deadLinks=1`（读 `readFullMap` 快照判定） |
| A04 | 节点有结构无 HTML | 照常出 `node.json` |
| A05 | 节点 dir 缺 `node.json` | 跳过+计数（沿用 packZip warn） |
| A06 | 含 `viz/` 非白名单 | 不打包 |
| A07 | concept orphan parent | 导出无影响 |
| A08 | `goal_concept` 空串 | 导出 OK；容器回退见 E05 |

### B. 包完整性（R，Step 3）

B01 缺 manifest→`invalid share package: missing manifest.json`；B02 缺 plan.json→400“无效计划包：缺少 plan.json”；B03 plan.json 坏 JSON→400 可解析错；B04 schema 缺 goal→400 首 issue；B05 `nodes/` 空 + kind=W→降级 P（`kind` 结果改 plan）；B06 `page_ids` 多声明→以实际为准；B07 多余目录→照收；B08 `format_version` 未来→400“请升级应用”；B09 `data_version` 高→沿用中文错；B10 `data_version` 低→双升级（node+plan 缺省）。

### C. 计划冲突（R/S，Step 3）

C01 无进行中同 goal→原 id 插入（`action=inserted`）；C02 同 goal 进行中→新 id+goal 后缀 ` (导入MM-DD)`（`renamed-new`）；C03 id 撞 plan 但 goal 不同→同样新建；C04 concept 重复 id→留首；C05 depends_on 环/悬空→剔边；C06 relates_to 悬空→过滤项；C07 跨 plan `ref`→原样保留；C08 completed/abandoned→原样保留（特例，不过 createPlan 拒绝逻辑）；C09 目标 `learning-plan.json` 损坏→备份 `.corrupt-` 后插入；C10 阶段二写失败→页面保留+报 plan 失败（两阶段语义，单测 mock atomicWrite 抛错断言容器仍在）。

### D. 页面 ID（R/S，Step 3）

D01 零冲突原 id；D02 1 冲突自动后缀+`renamed_pages=1`；D03 包内 sanitize 互撞→逐个后缀且全过 `NODE_ID_RE`；D04 大写/空格/中文→sanitize，仍非法 400 点名；D05 id_prefix 拼出非法→400 提示改前缀；D06 旧 node 缺 children→migrator 补；D07 手改 mastery 黑字段→剥离；D08 同 node 被引 3 次→单节点三链同指；D09 包外 parent→改容器；D10 relations 包外→剔除，包内→重写。

### E. 容器挂载（R，Step 3）

E01 root→进 `map.children` 且 `parent=undefined`；E02 挂知识节点→父 children 追加；E03 父不存在→回退 root+`note=parent-fallback`；E04 容器 id 冲突→后缀；E05 goal_concept 非法/空→`plan-{id前8}`；E06 空库→容器即全图；E07 重导同一包→容器/页面/计划三者各自再后缀新建；E08 删容器→detach 全变纯文本（断言 5 处）。

### F. 排序链接（S/R，Step 3）

F01 标准计划断言容器 children 序列；F02 无页概念的 task 占位规则；F03 缺页条目置 `undefined`；F04 HTML 互链改 user+id，包外不动；F05 extra json 三字段重写、坏 JSON 原样；F06 running prebuild 置空。

### G. 并发与体积（R，Step 3/6）

G01 preview 包损坏→只 preview 错不写盘；G02 preview 与锁内实际差→以实际为准；G03 双包并发→`withWriteLock` 串行无后缀碰撞（起两个 import 并发断言 id 不同）；G04 超 50MB→413/提示。

### H. 版本语言回归（Step 1/5/6）

H01 旧 subtree 包新版读→全回归（原 share 套件重跑）；H02 新 plan 包字段缺省→`kind` 缺省 subtree；H03 超长/emoji goal→label 截断 30+`…`，plan 原文不动；H04 三语 key 齐（`tsc`+i18n 测试绿）。

---

## 7. 分步实施（每步独立可跑可验，严禁跨步）

> 统一前置：Node 用合规 `v20.19.1`（`$env:LOCALAPPDATA\nvm\v20.19.1\node.exe`，`nvm use` 本机不生效）；全量编译 `npm run build -w @knowledge-world/shared && npm run build -w @knowledge-world/backend && npm run build -w @knowledge-world/frontend`；小改跑 `node scripts/test.mjs smoke`（~3min），跨模块跑 `pre-commit`。

* **Step 1 — 包契约**：改 `shared/share.ts` + `share-migrators.ts` + 两单测文件。验收：v1 包解析出 `kind=subtree`；v2 plan 包解析 OK；`format_version:99` 错文案；旧 subtree 单测全绿。验证：`backend` manifest 子集 + `shared` 构建。
* **Step 2 — 仅导出后端**：`share-service.collectPlanLinks/exportSubtreePlan` + `routes/share.ts:export-plan`（注意 C15 路由顺序，先注册字面段）+ service 单测（A 组）+ route 404/400 两例。测试落点：沿用 `share-service.test.ts` 套路（manifest/root_ids/preview 断言风格）与 `routes/learning-plan-routes.test.ts` 的 Fastify inject 风格；plan 测试无已提交 fixture，全用进程内临时目录（`data-test-learning-plan-*` + `removeDirWithRetry` 前后清理，仿 `learning-plan-service.test.ts:17,61-66`），确定性时间/id 走 `nowFn/idGen` 注入。验收：curl 导出 P/W 包，解压结构与 §2 一致；零链接降级；坏 planId 404。验证：backend 相关单测 + 手工解包。
* **Step 3 — 导入后端**：`parsePlanPackage/previewPlanImport/importPlanPackage/buildContainerOrder/deriveContainerId/rewritePlanLinks` + `learning-plan-service.importPlan` + preview/import 路由分支 + B–G 单测/集成。E08 detach 断言必须覆盖 5 处（含 extensions，仿 X8）。验收：P 包往返计划一致；W 包往返容器序=F01、links 可点、计数正确；C02/C10/E03/E07 按表；并发 G03。验证：backend 全量 + ≥1 真实 zip fixture。
* **Step 4 — 前端导出**：`apiExportLearningPlan` + 卡片 `⋯` 菜单 + 3 语 key（仅导出相关）+ 面板组件测试。验收：桌面+移动各点一次，文件名正确，失败 alert；三语切换无缺 key。验证：frontend manifest 子集。
* **Step 5 — 前端导入**：`ImportModal` kind 分支 + `useLayoutState.handleImportComplete` 刷新/跳转 + 剩余 key + 组件测试。验收：P 包无父下拉一键成；W 包父下拉+计数文案；成功跳计划面板；三语。验证：frontend 全量 + 手工双包。
* **Step 6 — 回归收尾**：60 例扫表（未覆盖的补齐）、旧 subtree/import 全回归、detach 联动、transport 白名单（应零改）、`pre-commit` 全绿、更新本设计“已验证”章节。**测试准入注意：新测试文件默认只进 `smoke-slow`，如需进 `smoke` 必须同步改 `scripts/smoke.manifest.json`**（现有 plan/share 用例在 manifest 内，detach/dedup/resolve 在外）。验收：`node scripts/test.mjs pre-commit` 绿 + E2E 一次真实往返（两用户/两浏览器）录屏或步骤记录。

每步输出：代码 + 测试 + 本设计对应章节的“已验证”勾选，不欠账到下一步。

---

## 8. 风险与回滚

1. C1 旧版误解析（`root_id:"plan:x"` 报 node not found）：接受，靠新版错文案+文件名区分缓解，不做旧版补丁。
2. 两阶段部分成功（页入计划败）：诚实 toast + 支持纯计划包重试；不做跨文件事务。
3. git 回滚粒度（C8，已纠正初稿）：复用 share import 路由即自带 pre/post 快照（含 plan 文件），整快照回退可连 plan 带图一起恢复；无 plan 单独回退，不在本版做。两阶段部分成功（页入计划败）仍需诚实 toast + 纯计划包重试。
4. 大包内存（AdmZip 全内存+解两次风险）：路由内复用单次解包结果；50MB 上限外的问题单独立项。
