# 左边栏图标与交互调研 · Session Handoff

## 任务边界

初始要求：美化左边栏图标，调研入口及内部 UI 行为，先写出分析和优化方向，并持续记录状态。后续用户只授权修复三处输入丢失。

## 当前进度（2027-01-01）

**已完成：图标、16 个入口的[调研报告](../2027-01-01-left-sidebar-ux.md)及[三处输入丢失修复](2027-01-01-sidebar-draft-fixes.md)。** 最终 pre-commit 和 smoke 均通过。P1、P2 仅为建议。

- [x] 已确认主工作树 `D:\work_dir\knowledge_map`、分支 `dev`、基线 `1286924c`，起始工作区干净；Node v20.19.1，npm 10.8.2。
- [x] 已定位 `packages/frontend/src/components/LeftSidebar/LeftSidebar.tsx`：含条件入口共 16 个 SVG；移动端使用另一套导航。
- [x] 已用隔离 HTTP 测试数据运行真实 React Layout，在项目 Chromium 记录改前桌面图标与位置。临时产物在 `%TEMP%\kw-sidebar-review-1286924c\before*`。依赖树切走丢草稿、Skill 预填覆盖已复现并写入报告。
- [x] 已接续会话 `01a2cf09-a5e0-7e02-a614-1a8eaf7047b0`（调用次数上限），核对工作树和基线。中断前最后一步已经替换 SVG；接续后微调拼图居中，将反馈改为对话气泡。代码仅涉及 `LeftSidebar/SidebarIcon.tsx`（新增）和 `LeftSidebar/LeftSidebar.tsx`。
- [x] 最终版 Chromium 检查：桌面 1280×800 的 16 个入口标题、纵坐标与基线一致，图框 20×20、点击区 36×36，编辑态红色、配色选择、网页 14 个入口、手机 390×844 底栏正常。保留了原布局、显隐、事件和文案。
- [x] 已将搜索定位、刷新误提示、快捷键冲突、配色菜单、低窗口裁切、隐藏焦点、画像、设置并发、导入、历史和学习计划等结果补入报告，按实测和源码分析区分。仅模拟 HTTP，未跑真实 LLM 或打包验收。
- [x] Node v20.19.1、npm 10.8.2：shared → backend → frontend 构建通过；LeftSidebar、Layout.mobile、DesktopLayout.pin-docked 3 个文件共 53/53 通过；smoke 6 组全绿（48.7 s）。

临时证据目录：`%TEMP%\kw-sidebar-review-1286924c\`。改前 / 改后全屏图 `before.png`、`after.png`，按标题排版的图标对照 `comparison.png`，另有 `after2x-rail.png`、`web-rail.png`、`build-*.log`、`focused.log`、`smoke.log`。临时文件可被系统清理，长期结论以调研报告为准。
