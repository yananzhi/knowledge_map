# 自检修复闭环：认领分支 + A4 分级 + 接线 + Debug 人工按钮

日期：2026-09-29　工作树：主工作树（dev）　用户拍板：选项 A（全套闭环）

## Context（为什么改）

自检报告已经能报出 A4 孤儿页，但**修不了**：

1. `archive_page` / `backfill_binding` 定义在 `agents/tools/selfcheck-repair-tools.ts`，装配入口是
   `createAgentTools` 第 19 参 `SelfcheckWiring`，而生产唯一调用点 `agent-flow.ts:755` 只传到第 18 参
   ⇒ **今天任何 LLM 都拿不到这些工具**，报告里的 `toolHint` 是空头支票（内层 LLM 已如实反馈并拒绝假修）。
2. Debug 页**没有**「归档」按钮（内层 LLM 从工具名推断出了幻觉按钮）。
3. 只实现了**丢弃**分支（archive），缺**认领**分支（adopt）。孤儿页最常见成因是"该登记没登记"
   （写入成功但 node.json 没跟上 / 导入复制文件没登记 / 归档只摘一半），不是"废弃副本"。
   只给 archive ⇒ 默认把所有孤儿当垃圾，默认值就错了。
4. A4 对**所有**孤儿无脑给 `archive_page`，但"孤儿就是展示页"那一类会被 archive 的 fail-closed 守卫
   **必然拒绝**（`planArchive` 发现 primary 会变 ⇒ 抛 `PrimaryPageArchiveError`）⇒ 工具调用注定失败。
5. `archiveHtmlFiles` 的守卫用**派生规则** `pickPrimaryHtmlFile`，不是真实展示页
   `pickBoundOrDerivedPrimary` ⇒ 当"有效绑定 ≠ 派生规则"时会**误拒**归档一个与显示页无关的备份。
   而 A1 只查"绑定失效"，不管"绑定有效但与派生不一致"，该状态今天无任何探针覆盖。

## 语义设计（先定契约，再写码）

### 不变量

- **认领永不换页**：`adopt_page` 只把磁盘顶层文件登记进 `html_files`；若被认领文件就是派生展示页，
  顺手把 `primary_html_file` 显式写成它（读侧本来就回落显示它 ⇒ 用户看到的页面不变）。
  显式要求 `set_primary` 但派生展示页不在认领清单里 ⇒ **拒绝**（fail-closed）。
- **归档等同丢弃**，保持现有 fail-closed 语义；分类后不再把"展示页孤儿"交给 archive。
- 认领是**无损**操作（fixability A）；归档才可能隐藏内容（合并产物节点 ⇒ B）。

### A4 分级规则（一个节点最多出两条 finding，避免一条 toolHint 混装两种语义）

| 条件 | 分组 | toolHint |
|---|---|---|
| `html_files` 为空且有孤儿（登记机制整个没落地） | 全部认领 | `adopt_page{nodeId, filenames: all, setPrimary: true}` |
| 孤儿 === 派生展示页（登记残缺，展示页没登记） | 认领组 | `adopt_page{nodeId, filenames:[it], setPrimary: true}` |
| 其余孤儿（已登记集合非空且不是展示页） | 归档组 | `archive_page{nodeId, filenames: rest}` |
| 孤儿名字**非法**（页面路由 `ROOT_FILE_NAME_REGEX` 拒绝，如双后缀）且不是展示页 | 归档组 | `archive_page`（detail 注明"打不开，只能归档或人工改名"） |
| 名字非法**且**是展示页 | 无工具 | B 类 + `manualGuide`（自动改名本轮不做） |
| 合并产物节点（analogy-thinking / money-management）的**归档组** | 归档组 | `archive_page` 但 fixability **B** + detail 警告"归档=隐藏内容"；认领组仍是 A |

### 工具集（最小完备）

- `archive_page`（已有）＝ 丢弃留底
- `adopt_page`（**新增**）＝ 认领（登记 + 可选显式绑定 + 可选改名 `target_name`）
- `backfill_binding`（已有）＝ 把绑定指回**已在册**的派生页（与 adopt 的分工：adopt 管"不在册"）
- `relocate_page`（跨节点移交）/ `delete_page`（硬删）本轮**不做**，A4 不给这两类的 toolHint；
  跨节点错放走 B 类 manualGuide（"文件名属于别的节点，需人工移交"）
- `create_node + relocate` 组合（升格为节点）本轮不做

## 改动清单（按风险从低到高，分阶段落地，每阶段独立可验）

### Phase 1 — 纯新增 + 探针分级（零 prompt-hash 影响）

1. `packages/backend/src/services/map/page-filename.ts`（新）
   - 抽出页面路由的 basename 规则 `PAGE_BASENAME_REGEX` + `isReachablePageFilename(name)`；
     `routes/pages.ts` 改为 import（**不复制规则**）。
2. `packages/backend/src/services/map/html-adopt.ts`（新，纯函数）
   - `planAdopt({files, nodeId, filename, registered, boundPrimary})` → `{isTopLevel, alreadyRegistered, isDisplayPage, reachable}`
   - `planAdoptSetPrimary({...})` → 是否该写绑定（不变量：不换页）
   - `PageAdoptError`（带 `info.reason`: `not-top-level | already-registered | source-missing | unreachable-name | primary-not-adopted`）
3. `MapService.adoptHtmlFiles(userId, nodeId, filenames, {setPrimary?})`（写锁内：先全校验再全应用 + 写后 fail-closed 断言"展示页不变"）
4. `archiveHtmlFiles` 守卫改用真实展示页：`planArchive` 增加可选 `boundPrimary`，`archiveHtmlFiles` 先读 node 再传入；
   `planArchive` 的 `currentPrimary/nextPrimary` 走 `pickBoundOrDerivedPrimary`
5. `agents/tools/selfcheck-repair-tools.ts`：新增 `adopt_page` 工具（快照 + 复检 A4 + 回执），
   加入 `SELFCHECK_REPAIR_TOOL_NAMES`
6. `services/selfcheck/probes/a4-orphan-pages.ts`：按上表分级、分组出 finding、detail 写清"下一步"
7. 更新既有断言 + 新增分级用例（认领类 / 归档类 / 混合 / 名字非法 / 绑定≠派生）

### Phase 2 — 人工路径（HTTP + Debug 页，零 prompt-hash 影响）

8. `services/selfcheck/repair-actions.ts`（新）：把"认领/归档"抽成路由与工具**共用**的执行入口
   （单一事实来源，避免工具与路由两套语义分叉）
9. `routes/selfcheck-routes.ts`：`POST /api/debug/selfcheck/:userId/repair`
   body `{checkId, action: "adopt"|"archive", nodeId, filenames, setPrimary?}` → 回执（含快照 hash + 复检结论）
   日志规范：`req.log.error({userId, nodeId, action, err})`
10. `frontend/src/pages/DebugPage.tsx` + `services/api/debug.ts`：按 finding 的 toolHint 渲染
    「认领 / 归档」按钮 → POST → 显示回执（快照 hash + 复检通过与否）

### Phase 3 — 下放给 LLM（有 blast radius，最后做）

11. `agents/agent-flow.ts:795`：主聊天轮（`isRun1`，即 `!activeSkill`）传 `selfcheck: {}`
    —— 排除 run2-batch/run3/review 等 Skill 驱动轮，避免给批量生成塞诊断工具
12. 记录影响：run1 的 real 用例 `header_hash` 变 ⇒ sidecar `tool-schemas.expected.json` 漂移（fail-loud）
    ⇒ 跑 `npm run test:real:refresh`（0 token，断言全过才刷）复核 sidecar
13. `plan/双层自检/自检框架设计.md`（doc 工作树）同步 §4 链条与工具契约

## 关键文件

- 新增：`services/map/page-filename.ts`、`services/map/html-adopt.ts`、`services/selfcheck/repair-actions.ts`
- 改：`services/map-service.ts`（adopt + archive 守卫）、`services/map/html-archive.ts`（planArchive 可选 boundPrimary）、
  `services/selfcheck/probes/a4-orphan-pages.ts`、`agents/tools/selfcheck-repair-tools.ts`、
  `routes/selfcheck-routes.ts`、`routes/pages.ts`、`agents/agent-flow.ts`、
  `frontend/src/pages/DebugPage.tsx`、`frontend/src/services/api/debug.ts`

## 验证步骤

1. 每步 TDD：先写失败测试 → 改码 → 单测绿。
2. `npm run build -w @knowledge-world/shared && backend && frontend` 全量编译。
3. `node scripts/test.mjs smoke`（改完代码），提交前 `pre-commit`。
4. 活体端到端（dev 数据 + `intro/orphan-probe.html` 夹具）：
   - 认领：把夹具**临时改名为展示页孤儿形态**验证认领路径，或直接对夹具按 A4 分级结果调 repair 路由；
   - 归档：`archive_page` → 文件进 `archive/`、A4 归零、`intro.html` 展示页不变；
   - Debug 页按钮点一次，确认回执与复检结论可见；
   - 主聊天里说"帮我自检并修一下"，确认 LLM 真能调到工具（Phase 3 后）。
5. Phase 3 后：`npm run test:real:refresh` 复核 sidecar。

## 回退

- Phase 1/2 全是新增分支，删掉新文件即回到现状；Phase 3 是单行 `selfcheck: {}`，注释掉即回退。
- 修盘动作前一律 `autoCommitIfAvailable` 快照，回执带 hash，可用现成 history revert。
