# 长程任务生成页面的跨节点按钮失效调研

> 调研日期：2026-07-31
> 状态：**已定位根因，暂不实现**（用户选择"先调研"）。后续实现需走 dev-with-tdd-review 流程。

## Context（为什么查）

长程任务（orchestrator 批量 dispatch page-gen 子任务）生成了 5 个行星介绍页
（mercury/venus/earth/mars/jupiter，在 `packages/backend/data/default/nodes/`）。
LLM 在每个页面里自加了"上一颗/下一颗"导航按钮，但点击全部无效。

## 现象：LLM 生成的按钮 URL

节点 HTML 里 LLM 用的是**裸 hash**（直接拿节点 id 当 anchor）：

| 页面 | 按钮链接 |
|---|---|
| mercury | `href="#venus"` |
| venus | `href="#mercury"` / `href="#earth"` |
| earth | `href="#venus"` / `href="#mars"` |
| mars | `href="#earth"` / `href="#jupiter"` |
| jupiter | `href="#mars"` |

来源：`packages/backend/data/default/nodes/{planet}/{planet}.html`

## 根因链路（5 环）

1. **节点 HTML 在 iframe 沙箱里渲染**——`packages/frontend/src/components/PageViewer/PageViewer.tsx`
   用 `<iframe src>` (server) / `<iframe srcDoc>` (desktop)，sandbox=`allow-scripts allow-same-origin`。

2. **iframe 与父窗口唯一通道是 postMessage，只定义了 4 个 action**——
   `PageViewer.tsx:122-149` 的 `crossOriginActions`：
   - `open_help_page` → 打开**帮助手册**（faq/quick-start，不是知识节点）
   - `navigate_back` → 返回
   - `submit_answers` / `evaluate_answers` → 提交测验
   - **没有"跳转到另一个知识节点"的 action。**

3. **裸 `#venus` 点击后只改 iframe 内部 hash，父窗口无感知**——
   PageViewer 没监听 iframe hashchange，没拦截 `<a>` 点击。点了等于没点。

4. **`open_help_page` 也开不了知识节点**——
   `useLayoutState.ts:463` 的 `handleOpenHelp(page)` 路径写死 `/manual/{lang}/{page}.html`，
   只能开 manual 帮助页。
   打开知识节点的正确入口是 `handleNodePageOpen(nodeId, htmlFile, label)`（`useLayoutState.ts:520`，
   构造 `/api/pages/{userId}/{nodeId}/{htmlFile}` 并 openPageTab），但它**只由地图点击节点触发，
   没暴露给 iframe**。

5. **LLM 生成 `#venus` 是因为 system prompt 完全没告诉它 URL 规则**——
   `packages/backend/src/agents/sub-agent/page-gen-spec.ts:68-105` 的 `PAGE_GEN_SYSTEM_PROMPT`
   全文里，关于链接/导航/跨节点跳转的内容是**零**。LLM 按 Web 常识自由发挥写了同站 hash 互链。

## 关键对比：真实 URL 机制 vs LLM 写的

| | 真实机制 | LLM 写的 |
|---|---|---|
| 帮助手册 | `manual://page_id` → 前端转 `#kw-manual--page_id`（`MessageContent.tsx:42`）→ `open_help_page` postMessage | — |
| 知识节点 | 地图点击 → `handleNodePageOpen` → `/api/pages/{userId}/{nodeId}/{htmlFile}` | `#venus`（裸 hash，无效）|

**注意**：`manual://` 是帮助手册专用，page_id 是 quick-start/faq 等固定值（`manual-index-data.ts`），
跟知识节点 id（mercury/venus）是两套体系。**知识节点之间压根没有定义任何跳转协议。**

## 可用的基础设施（实现时复用）

- iframe 内已有全局通信函数 `postToHost(action, payload)`（`html-templates.ts:106`），
  已有 `goBack()` / `submitAnswers()` 封装。新增跨节点跳转只需加 `openNode(nodeId)` 封装。
- 父窗口打开知识节点的现成入口：`handleNodePageOpen(nodeId, htmlFile, label)`（`useLayoutState.ts:520`）。

## 实现方案（待用户拍板交互形态后启动）

涉及前端 + 后端 prompt 两层，必须双模式（desktop/server）验证。

### A. 前端：新增"打开知识节点"的 postMessage 通道
- `PageViewer.tsx` 的 `crossOriginActions` 加 `open_node` action
- `html-templates.ts` 注入脚本加 `openNode(nodeId)` 封装（调 `postToHost("open_node", { nodeId })`）
- `open_node` 触发 `handleNodePageOpen`——需前端能按 nodeId 查到 htmlFile+label
  （可能要补一个轻量查询，或让 postMessage payload 直接带 htmlFile+label，
  由 LLM 在按钮里写死 `<button onclick="openNode('venus','venus.html','金星')">`）

### B. Prompt：告诉 LLM 用通道而非 `<a href>`
- `PAGE_GEN_SYSTEM_PROMPT`（`page-gen-spec.ts:68`）加"页面间互链规则"段：
  - 跳转其它知识节点用 `<button onclick="openNode(...)">`，**禁止** `<a href="#xxx">` / `http://` / `localhost`
  - 说明节点 HTML 在 iframe 沙箱，普通链接无法跨节点跳转
  - 仅当目标节点确实存在（同批次兄弟节点）时才加导航按钮

### 交互形态选项（用户暂未选，实现前需定）
1. **原位替换当前页**：点按钮当前 PageViewer 换成目标节点（像翻页）。最贴近 LLM 原意。
2. **新开标签页**：复用 `openPageTab`，和地图点击节点行为一致，可来回切 tab。
3. （用户当前选了"先调研，暂不实现"）

## 待办

- [ ] 用户确认交互形态（原位替换 / 新开 tab）
- [ ] 走 dev-with-tdd-review：正交场景设计 → 用例 → 实现 → 隔离 review → smoke → 存档
- [ ] 双模式验证（desktop iframe srcDoc + server iframe src）
- [ ] 已生成的 5 个行星页是否要回填修复（regen or 手动改按钮）
