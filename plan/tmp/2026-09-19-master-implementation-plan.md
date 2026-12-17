# 四任务串行实施总计划（2026-09-19）

> 本文档是**排期与依赖判断**的唯一入口；每项任务的详细设计各自成文（见 §2 的链接）。
> 原则：**串行执行、一次只动一条链路**，避免 `services/map/*` / 前端 / 数据盘 三方交叉。

---

## 1. 现状盘点（截至 2026-09-19 16:0x，均有证据）

| # | 事项 | 状态 | 证据 |
|---|---|---|---|
| A | **线上 route B 两页合一** | ✅ **已执行并提交** | 数据仓库提交 `e82876b merge-consolidate: analogy-thinking / money-management 两页合一（route B）`；两个节点目录作用域 `git status` 干净；备份 `kw-merge-consolidate-20260919-153031.tgz`（122M）+ tag `pre-fix-merge-consolidate-20260919`；改前 HEAD `3456a19` |
| B | **归档方案（§2.8-C）设计** | ✅ 完成 | `plan/tmp/2026-09-19-html-archive-design.md`（732 行）；主 agent 抽检 7/7 `file:line` 通过；已按内容搜索方案回填"不得声称连带修掉搜索 bug"的更正 |
| C | **内容搜索打开对应页（§2.8-A）设计** | ✅ 完成 | `plan/tmp/2026-09-19-content-search-open-file-design.md`（529 行）；抽检 5/5 通过（后端**已返回 `htmlFile`**，缺口 100% 在前端两行） |
| D | **绑定显式化（§6.5）设计** | ⏳ **未完成**（agent 仍在写） | 工作区尚无 `plan/tmp/2026-09-19-primary-binding-field-design.md` |
| E | **主工作树未提交改动** | ⚠️ 44 项 | 本次绑定漂移修复：35 改 + 9 新增（含 A/B/C 三份文档、`93-*` 新用例与录制） |
| F | 线上数据盘 9 个旧脏文件 | ⚠️ 与本任务无关 | 上一个被打断 turn 的遥测残留（chat-sessions / traces / cache-stats / llm-raw-logs / replay-log + `nodes/new-node-n7/node.json`）；按方案 A 我们**不碰**它们 |

---

## 2. 四任务依赖分析（结论：**互不阻塞**，但有两处"接触点"）

| 任务 | 触碰面 | 阻塞关系 | 与其他任务的接触点 |
|---|---|---|---|
| **A. route B 数据整合** | 线上数据盘（两个节点目录） | 无 | 归档迁移脚本**必须跳过**这两个节点（归档设计已硬编码跳过）——A 已完成，接触点消失 |
| **B. 归档（§2.8-C）** | `routes/pages.ts`、新 `services/map/html-archive.ts`、`MapService.archiveHtmlFile[s]()`、迁移脚本、`routes/history-routes.ts`（真 bug） | 无 | ① 与 C 有一处**oracle 对齐**（归档页 `/versions` 返回 `null` ⇒ C 必须用"页面路由探测"判定可用性，C 的设计已如此选型）；② 与 D 有一处**语义依赖**：B 的"不得归档当前展示页"判定，在 D 落地后应改读显式绑定字段 |
| **C. 内容搜索打开对应页（§2.8-A）** | 纯前端（`NodeSearch.tsx`、`useLayoutState.ts`、新 `search-open-target.ts`、i18n）+ 前端测试；后端只补测试 | 无 | 若 B 先做，归档页不再进索引 ⇒ C 的降级分支要在 B 之后**复核一次**（设计 §9.5.2 已写明） |
| **D. 绑定显式化（§6.5）** | `packages/shared` schema（+`CURRENT_DATA_VERSION`/migrator/升级测试）、`readFullMap` 顺序语义、`html-target`/`guard`、导入导出格式版本、工具与前端 | **被"设计未完成"阻塞** | 会**改变 B 的判定依据**（所以 B 先做、D 后做，D 顺手把 B 的检查改成读字段） |

**判定：没有"必须先做谁"的硬依赖**；唯一有意义的次序是 **B 先于 D**（否则 D 落地后要回头改 B 的那处判定），以及 **C 的降级分支在 B 之后复核一次**。故串行次序按"设计就绪度 + 风险/改动面从小到大"排。

---

## 3. 串行实施计划（我按此执行；每步可独立提交、独立回滚）

### S0｜收口工作树（**待你点头**，10 分钟）
把当前 44 项拆成 5 个 commit（**只提交本地，不 push**，除非你要求）：
1. `refactor(map): 抽出 resolveHtmlWriteTarget（页面写入目标单一事实来源）`
2. `fix(map): update_node 未命名时复用当前主文件 + guard 全量 bindingChanges + 回执告知`
3. `fix(map): addHtmlFiles 绑定不变不变量 + 收口 share-service 绕过路径`
4. `feat(map): 拆 merge_nodes / 新增 combine_pages（M3）`
5. `docs+test: 提示词与工具描述、金标/录制重 bake、93 用例、三份设计文档`
> 不点头也没关系：S1 只动前端文件，与上面这批**零文件重叠**，可以并行推进。

### S1｜C. 内容搜索打开对应页（**设计已就绪，立刻开工**）
- 交付：`NodeSearch` 正文命中回传整条结果 → `useLayoutState.handleSearchContentSelect` → 打开 `/api/pages/{user}/{nodeId}/{htmlFile}`；降级判定纯函数 `search-open-target.ts`；桌面+移动双端；标题搜索**一行不动**。
- 验收：设计 §6.2 的 F-1~F-28（先落纯函数表驱动 + NodeSearch 双端 + 一个新的 Layout 集成用例），既有 `NodeSearch.test.tsx:152-175` 保持绿。
- 验证：`& $n20 scripts/test.mjs frontend`（v20.19.1）+ `smoke`。
- 工时：约 4–5h + 1h 验证。**无阻塞决策**（唯一细节：可用性 oracle 选"路由探测"，已在设计里定）。

### S2｜B. 归档（设计已就绪；分 4 个小步）
1. ✅ **C1 `feat(pages)`: `servePage` 加 `archive/` fallback**（2026-09-19 完成）
   —— `routes/pages.ts` 新增 `ARCHIVE_SUBDIR` + `resolveReadablePage()`；仅 root 页面兜底（`viz/` legacy 路由不动）；
   命中归档页时 `req.log.info` 留痕。测试：`routes/pages.test.ts` 新增 6 条（归档 200 / 顶层优先 / 两边都没有 404 /
   非法名仍 400 不因归档放行 / viz 不兜底 / versions 端点不认归档页）→ **15/15 通过**。
2. ✅ **C2 `fix(history)`: 历史预览修复**（2026-09-19 完成）
   —— `routes/history-routes.ts` 的 html 检测改为**恰好 3 段路径**（排除 `archive/` 等子目录），
   `html_file` 改用 `pickPrimaryHtmlFile`（规范名优先）。测试：**新文件** `routes/history-preview-real.test.ts`
   （走真实路由；现有 `history-routes.test.ts` 是复制 handler 测自己）3 条 → **3/3 通过**。
3. ✅ **C3 `feat(map)`: `archiveHtmlFile[s]()` 数据层能力 + `html-archive.ts`**（2026-09-19 完成）
   —— 新增 `services/map/html-archive.ts`（`HTML_ARCHIVE_DIR` / `findArchivedHtmlFiles` / `planArchive` 复用 `pickPrimaryHtmlFile` / `PrimaryPageArchiveError`）
   + `MapService.archiveHtmlFile[s]()`（同一把写锁；**默认拒绝归档当前展示页**＝ A-1 的默认口径；幂等；目标名唯一化 `{base}-{n}.html`；
   写后断言 fail-closed，失败把文件移回并整批回滚；`allowBindingChange` 时才允许换页并 `logWarn`）。
   测试：**新文件** `services/map/html-archive.test.ts` 的 T-U1~T-U8 → **8/8 通过**；已加入 `scripts/smoke.manifest.json`（backend:manifest 2211 → 2219）。
   > 注：落地时把设计里 T-U7/T-U8 的**预期**改对了（原写法把"归档副本不参与推导"与"新顶层文件会抢绑定"混为一谈：
   > 写一个字母序更靠前的新顶层文件**确实**会被 `BindingChangeError` 拦住，那是正确行为）。
4. ✅ **C4 迁移脚本**（2026-09-19 完成）
   —— 新增 `services/map/html-archive-migration.ts`（纯计划器：白名单必需 / 合并产物默认跳过 / 主页面一律不动 / 老 URL 列表 / 双点文件名警告）
   + `scripts/archive-orphan-pages.ts`（CLI：默认 dry-run、`--apply` 需 `--nodes`、`--all --apply` 需 `--confirm-all`、`--json`；
   **走 `MapService.archiveHtmlFiles` 而不是裸 fs**，避免"文件移走但 node.json 还引用"的半成品）。
   测试：`services/map/html-archive-migration.test.ts` 的 T-M1~T-M7 → **7/7 通过**（含 argv 解析回归：曾经把脚本路径当成 dataDir）；两处都加进 `scripts/smoke.manifest.json`。
   另用**线上真实数据副本**端到端验证过脚本（dry-run 计划 + apply 落盘 + html_files 收敛，三个节点全对）。
5. ✅ **C5 存量数据操作**（2026-09-19 执行，提交 **`c61ba75`**）
   —— 快照：tag `pre-archive-orphans-20260919`（@ `e82876b`）+ 备份 `/root/backups/kw-archive-orphans-20260919-162953.tgz`（122M）。
   归档 3 个文件的**非主页面**：`general-learn-shortcut/learn-shortcut.html`、`math-cube-nets-threethree-demo/math-cube-nets-33-demo.html`、
   `science-stevenson-replace-sun-intro/stevenson-replace-sun.html.html`；暂存自证 9 条（3×A/D/M）、非目标脏条目逐条未变、API 三个节点 `html_files` 各剩 1 条且 `html_file` 不变。
   ⚠️ **老 URL 目前在线上 404/400**（部署的是 `308aa63`，还没有 C1 的 archive fallback）⇒ **要等新代码部署后才会恢复 200**（那双点文件名的节点本来就 400）。
6. ✅ **悬挂引用清理**（2026-09-19 执行，提交 **`0f8cb54`**）
   —— `school-cleanup-result` 的 `children` 里两条指向回收站节点的引用（`financial-management` / `analogical-reasoning`，二者内容已并入同级兄弟节点）已清空；
   tag `pre-fix-dangling-children-20260919`。全库扫描另发现 **1 处同类**：`science → school-doesnt-teach`（该节点已进回收站），**未动**，见遗留文档 §8。
- 明确不做：不新增 agent 工具（会改 `inputSchema` ⇒ 录制 hash 再失效）；**不 bump `CURRENT_DATA_VERSION`**（登记进数据格式文档 :126 的"兼容扩展登记"表）。
- 工时：C1+C2+C3+C4 ≈ 2–2.5 天。

### S3｜D. 绑定显式化（**设计未完成 ⇒ 不排期实施**）
设计到货后我要先核对四件套（`CURRENT_DATA_VERSION` 递增 / migrator / 版本化 schema 映射 / 升级测试）、`readFullMap` 磁盘排序覆盖顺序的修法、导入导出 `CURRENT_FORMAT_VERSION` 影响、存量 6 个多文件节点的迁移预期。核对通过再排期（预计改动面最大，放最后）。

### S3｜D. 绑定显式化（A 案）—— ✅ P0-a / P0-b 已落地（2026-09-19）

> 设计：`plan/tmp/2026-09-19-primary-binding-field-design.md`（A 案：`primary_html_file` 兜底 + 冻结）。

**P0-a（schema + 读侧字段优先，零行为变化）**
- `packages/shared/src/schemas/map.ts`：`CURRENT_DATA_VERSION 13 → 14`、`SUPPORTED_DATA_VERSIONS` 追加 14；
  `KnowledgeNodeSchema` 新增 `primary_html_file: z.string().nullable().default(null)`；
  **新增 `KnowledgeNodeV13Schema`**（改动前形状快照，不含新字段）+ `resolveNodeSchema` 加 `version <= 13` 分支
  （解析老节点不得凭空注入新字段）；顺带修正过期注释。
- `services/map/html-files.ts`：新增 `pickBoundOrDerivedPrimary()`（**"用户看到哪一页"的唯一事实来源**：有效绑定优先，
  缺失/失效回落 `pickPrimaryHtmlFile`）与 `isBoundPrimaryStale()`。
- `services/map-service.ts`：`readFullMap` 改用 `pickBoundOrDerivedPrimary`；对"失效绑定"与"半迁移状态
  （`_version>=14 && 有页面 && 字段 null`）各记一条可搜索 `logWarn`；`addNode`/两处节点字面量显式 `primary_html_file: null`。
- `services/migration/pure.ts`：`upgradeNodeV13toV14`（**no-op**，纯 migrator 无 fs）+ 注册 `13`；
  `services/data-migrators.ts`：新增 eager `migrateV13ToV14`（版本推进）+ 注册 `13`（缺它会让迁移循环抛错——实测踩到）。
- 测试：`map.test.ts` 版本锁同步 14 + 新增"V13 不注入字段 / V14 默认 null / 保留显式值"；
  `map-service-html-binding.test.ts` 新增"绑定优先于派生 / 失效绑定回落不抛错 / 未绑定回落派生" → **12/12**。

**P0-b（存量回填：迁移即冻结现状，幂等）**
- 新增 `services/map/primary-backfill.ts`（**唯一有 fs 的回填入口**，避免 `data-migrators → map-service` 循环依赖）：
  `backfillPrimaryHtmlFileForNode()`（仅在 `null && 磁盘有页面` 时写入 `= pickPrimaryHtmlFile(...)`，已绑定不重算，零页面不造绑定）
  + `backfillPrimaryHtmlFileTree()`。
- 接线两处：`data-migrators.upgradeUserData`（**所有 migrator 写盘之后**回填 + 汇总 `logWarn`）；
  `share-service.forkSubtree`（**先落文件再回填**，旧包 ≤13 导入路径）。
- 测试：新增 `services/map/primary-backfill.test.ts` **8/8**（多文件/单文件/零页面/已绑定/二次幂等字节不变；
  以及升级集成：**迁移后 `html_file` 与迁移前相等**、`_version=14`、二次升级零写入、回填值 = `pickPrimaryHtmlFile` 结果）。

**验证**：`shared` 50/50；`backend` **3049/3051**（2 条为并发抖动：`agent-flow` 的 ENOTEMPTY 清理竞态 + M8 时序集成，
**单跑分别 53/53、19/19 全绿**）；`frontend` 99 文件全绿；`electron` 21、`audit` PASS。

⚠️ **两条必须知情的后果**：
1. **线上/DEV 数据仍是 `_version=13`**：部署含本改动的代码后，`upgradeUserData` 会把 237 个有页面节点回填
   `primary_html_file`（= 冻结当前显示页，零翻转），零页面节点保持 null。
2. **数据版本是单向门**：v14 数据回滚到旧代码（`308aa63`）时，旧代码的 `SUPPORTED_DATA_VERSIONS` 不含 14 ⇒ 
   会把用户判为"unsupported data version 14"。回滚老代码前需把 `map.json`/node.json 的 `_version` 降回 13
   （或先确认 `readNode` 容错），见设计附录 B 待确认清单。

### 横切约束（每一步都适用）
- **串行**：同一时间只改一条链路；`services/map/*` 与前端不同时改。
- **任何工具/schema 变更都要先算录制代价**（`computePromptHash` 含 `inputSchema`；遗留文档 §1 已积压 ~55 份旧 hash 录制）。
- 每步结束跑：`& $n20 scripts/test.mjs smoke`（开发时）、提交前 `pre-commit`；**v20.19.1 必须**。
- 线上数据操作一律：**先 tag + tar 备份 → 作用域 `git add <两个目录>`（禁 `-A`/`-a`）→ `git show --name-status` 自证只动目标路径 → 提交前打印作用域 status**。

---

## 4. 待你拍板（不阻塞 S1）
1. **S0**：现在拆 5 个 commit 吗？（只本地，不 push）
2. **B-A1**：允许"归档当前展示页"吗？（默认：不允许，需显式参数）
3. **S3**：绑定显式化是"必做"还是"等有真实产品需求再做"？（它的设计到货后我会先给代价评估）
