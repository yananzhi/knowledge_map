# 特性：导入单文件 HTML 到空节点（儿童游戏 HTML 导入）

日期：2026-08-25

## Context

用户有孩子做的单文件 HTML 游戏（如 D:/work_dir/gold/偷金子.html：48KB、纯 canvas+JS、
零外部引用、localStorage try/catch 包裹），想通过界面导入到知识地图中没有页面的节点。
要求导入过程自动验证 HTML 能否显示。

产品决策（已确认）：仅限空节点（has_html=false）可导入；单文件上限 20MB。

关键调研结论：
- PageViewer 本来就是 iframe 渲染，无需额外加框。server 模式 sandbox 带 allow-same-origin
  （localStorage 正常）；desktop 模式 srcDoc 沙箱无 allow-same-origin（localStorage 被禁，
  但目标游戏均 try/catch 包裹 → 降级不崩），且有「在浏览器中打开」兜底全功能。
- 前端两种模式都走 HttpTransport（channel 名被忽略，只认 _url/_method）→ 新增 API
  零 Electron 改动。
- 后端已有 MapService.addHtmlFile(userId, nodeId, filename, content) 写盘+更新 node.json。
- 文件名统一存为 {nodeId}.html（与 findPrimaryHtmlFile 主页面约定一致，规避中文文件名 URL 编码问题）。

## 改动清单

后端：
1. 新文件 packages/backend/src/routes/page-import-routes.ts：
   POST /api/pages/:userId/:nodeId/import-html，body {content}，route bodyLimit 30MB；
   校验链：userId/nodeId 格式→节点存在→非 wrongbook→html_files 为空→content 非空
   字符串且 ≤20MB 且含 <html/<body 标记；通过后 addHtmlFile({nodeId}.html)
2. app.ts 注册路由

前端：
3. services/api/map.ts：apiImportNodeHtml(userId, nodeId, content) 走 transport.request
4. 新组件 components/KnowledgeMap/HtmlImportDialog.tsx：
   - scanExternalRefs(content)：扫相对路径 src/href 引用（导入后会 404 的资源）
   - 预览 iframe（sandbox=allow-scripts, srcDoc）让用户肉眼确认能跑
   - 外部资源警告列表 + 取消/确认按钮
5. KnowledgeMap.tsx：隐藏 <input type=file accept=.html>；桌面右键菜单与移动端
   bottom sheet 各加「导入 HTML」（条件 !has_html && 非 wrongbook && 非 root）；
   onChange 读文本→弹预览框→确认调 apiImportNodeHtml→loadData() 刷新
6. i18n 三文件加 key（map.importHtml 等）

## TDD 步骤

1. 失败测试先行：
   - backend src/routes/page-import-routes.test.ts（happy path/已有页面 409/
     不存在 404/wrongbook/超大/非法格式/非法 userId）
   - frontend src/components/KnowledgeMap/KnowledgeMap.import-html.test.tsx
     （空节点菜单出现并走通选择文件→对话框→确认调用 api；has_html 节点无此项；
     对话框显示外部资源警告）
2. 红→实现→绿；隔离子代理 review；整改。
3. 全量编译 + smoke。

## 验证命令

```bash
cd packages/backend && node --import tsx --test src/routes/page-import-routes.test.ts
cd packages/frontend && npx vitest run src/components/KnowledgeMap/KnowledgeMap.import-html.test.tsx
node scripts/test.mjs smoke
```
