# Scheme C 批量页面版本轮询 — 正交场景设计（2026-09-03）

## Context

聊天改 A 页面时，所有打开的页面（包括未改的 B）都显示刷新横幅。根因：
`GET /api/map/:userId/revision` 是 per-user 全局计数器（`map-service.ts:85`），
前端 `useMapSyncPoller` 变化即 `refreshMap({markTabs:true})`
（`useLayoutState.ts:397-401`）全量标脏。SSE `updated_nodes` 精确路径存在，
但会被 poller 的 catch-up 全量标记覆盖。

用户选定方案 C，且要求：前端打开的页面也要 poll，但**页面多时不能 N 个并行 poll**。
因此采用**中央单 poller + 后端批量版本接口**：一个 tick 只发一个请求，携带所有
打开页面的文件清单。

## 改动清单

1. 后端 `routes/pages.ts`：新增 `POST /api/pages/:userId/versions`
   `{files:[{nodeId,file}]} → {versions: Record<"nodeId/file", string|null>}`。
   版本 = `mtimeMs-size`（`fse.stat`，不读文件）。缺失/非法路径 → 该项 `null`
   （表示“变了”，调用方标脏；单个坏项不整单 400）。空数组 → `{}`。
   上限 100/请求，超限 400。无磁盘格式变更，不 bump `CURRENT_DATA_VERSION`。
2. 前端 `services/api/pages.ts`（新建）：`apiGetPageVersions(userId, files)`。
3. 前端 `hooks/usePageVersionPoller.ts`（新建）：中央单 poller。
   从 `tabs` 提取 page 文件（仅 `/api/pages/...`，见 §维度1），去重，零页签跳过请求；
   首轮建基线不回调；之后仅把版本变化的 tab id 回调 `onStale(tabIds)`。
   hidden 暂停，失败吞错下轮重试。streaming 中**不暂停**（标脏只是横幅，不丢状态）。
4. `useLayoutState.ts`：map poller 改 `refreshMap({})`（只刷树，不标页签）；
   接入 page poller，按返回 tabIds 精确 `needsRefresh:true`。SSE `handleMapUpdate`
   精确路径保持不变（即时性）。`handleManualRefresh` 保持全标（用户显式意图）。
5. 抽取 `parsePageFileUrl(url)` 共享工具（`useLayoutState` 与 `PageViewer` 现各有一份正则）。

## 正交维度

- D1 tab 集合：0 页签 / 1 页签 / 多页签不同 node / 多页签同 node 不同 file /
  同 URL 重复 tab / 非 page tab 混杂（help/manual/preview/wrongbook/map 无 url）
- D2 版本变化：无变化 / 单文件内容变 / 多文件变 / 文件被删（→null）/
  新开 tab（建基线不报）/ 同 ms 内大小变 / 大小同 mtime 变
- D3 基线/重置：首轮建基线不回调 / userId 切换重置 / 失败不破坏基线
- D4 轮询控制：hidden 暂停+可见恢复即 poll / 空列表零请求 / 单 tick 单请求 /
  超 cap 服务端 400（前端按 100 分片或直接传，tab 数 <100 实际达不到）
- D5 既有行为保持：树仍全刷（mapRefreshKey+1）/ SSE 即时精确路径不动 /
  只打横幅不强制 remount（quiz 状态保持）/ 手动刷新仍全标
- D6 安全/非法：非法 userId→400 / 非法 nodeId→该项 null / 路径穿越 file→该项 null /
  超 cap→400 / files 非数组→400
- D7 双模式/双布局：server 与 desktop 同走 HttpTransport（desktop 经 baseUrl 直连
  backend，无需 IPC）；desktop/mobile 共用同一 hook（Layout 两分支之前共享 state）

## 维度→用例映射（Step3 落地）

后端（`routes/pages-versions.test.ts`）：现存文件有版本 / 缺失→null /
空数组→{} / 超 100→400 / 非法 userId→400 / 穿越 file→该项 null 整单 200 /
viz 子目录 / 改写后版本变且**他文件版本不变**（本任务核心回归）；
前端（`hooks/usePageVersionPoller.test.ts` + `services/api/pages.test.ts`）：
首轮建基线零回调 / 单文件变只报对应 tab / 多 tab 单请求 / 零页签零请求 /
新 tab 加入不误报旧 tab / 非 page tab 忽略 / 失败吞错基线保持 /
parse 工具覆盖 plain/viz/manual/history。
