# 左侧栏三处输入丢失修复 · 任务状态

2027-01-01 · 主工作树 `D:\work_dir\knowledge_map` · dev @ `1286924c` · Node v20.19.1 / npm 10.8.2

**已完成**：[调研报告](../2027-01-01-left-sidebar-ux.md)中的三项 P0 均已复现、修复并完成回归。依赖树切走后保留修改和撤销栈，关闭或换文件可保存、放弃或取消；Skill 模板经确认后追加到原会话，不自动发送；画像暂离后保留编辑内容和失败提示，可重试。

## 顺序与断点

1. [x] 已核对工作树和环境，创建本记录。
2. [x] 已从会话 `01a2cf19-2895-7810-90dc-c8420d173ebf` 续接。未改实现前的失败记录：`data/logs/sidebar-red.log`，依赖树两端切回节点名均还原、Skill 同时覆盖输入与本地草稿、画像保存失败切回丢失。修正年级选择器后在原代码复跑（`sidebar-profile-red.log`），画像两例均因切回退出编辑失败。
3. [x] 接续会话 `01a2cf26-75fb-7131-8872-35c3dbb3f400`。依赖树 5 例均红（`sidebar-graph-red.log`），另有批关、切图与保存并发复现（`sidebar-layout-extra-red.log`、`sidebar-editor-red.log`）。三选弹窗、Skill 与画像已通过定向测试（分别 12、96、18 项）。
4. [x] 接续会话 `01a2cf2e-b5f4-7e22-9dde-0b52fb1f6eae`、`01a2cf2f-b620-7d21-9de4-84497dc6ed3c`。两条关闭测试在弹窗 Promise 释放确认锁前就同步再次关闭；改为等待用户点击完成，保留生产防重入。复用 jsdom SVG 尺寸垫片解决 d3-zoom 的 baseVal 异常。重现见 `sidebar-layout-repro.log`；布局、画布、画像、导航和弹窗 28 文件 307/307 通过（`sidebar-layout-retest.log`）。
5. [x] 额外复现窗口跨越手机布局断点后依赖树重建丢稿（`sidebar-resize-red.log`）。两套布局共用同一编辑器容器；切回仍能撤销。布局两文件 43/43 通过（`sidebar-resize-final.log`）。
6. [x] shared → backend → frontend 编译通过（`resume-build-*.log`）。项目 Chromium 隔离验证桌面 1280×800 和手机 390×844：Skill 取消、追加、聚焦、落盘且未发送；画像保存失败后暂离、入口未保存标记、返回重试；依赖树切走后按 Delete 或退格、切回、取消关闭再放弃（`sidebar-ui-3.log`、`sidebar-ui-mobile-graph.log`）。使用真实 React 布局、模拟 HTTP 响应，未对生产数据写入，未调用 LLM。
7. [x] 首次 pre-commit（`resume-pre-commit.log`）仅 `NoteViewer.selection-context.test.tsx:154` 选区范围断言失败（前端 1843/1844）。单文件原样复跑两次均通过（`sidebar-note-selection-1.log`、`sidebar-note-selection-2.log`）。
8. [x] 11:39:10 完整复跑 pre-commit 六组全部通过（295.7 秒，`resume-pre-commit-retry.log`）。前端 205 个文件、1844/1844 通过，包含第 7 项原样复跑的笔记选区用例。
9. [x] 11:42:14 smoke 六组全部通过（44.9 秒，`resume-smoke.log`）。两次运行均在最后一次源码修改之后，完整日志位于项目根目录 `data/logs/`。

## 并行续接

- 会话 `01a2cf42-da81-7ce3-a9a0-7e04595a9b0b` 接续 Skill / 画像验证。已复现 A 尚未恢复时切至 B 误带 A 的输入、URL 交接到 B 却加载 A 草稿，以及直接预填覆盖 B（`sidebar-chat-restore-red.log`、`sidebar-skill-url-red.log`）。现在按输入框所属会话读取、确认与写入。扩大复测（`sidebar-chat-restore-green.log`）发现首次发送创建会话、笔记校验失败时输入清空；已修复并确认聊天、URL 交接、笔记用例 85/85 通过（`sidebar-chat-restore-final.log`）。
- 会话 `01a2cf42-6ab8-7372-9f7d-459d74e979cc` 已完成依赖树、后端代理定向回归（`resume-proxy-focused.log`，133/133）及编译，启动 pre-commit 后达到调用上限。由上述 Skill 会话接续统一验证，保留原有后端工作。
- 上述 Skill 会话独立复测笔记选区后也中断。母会话 `01a2cf4a-412a-7ec0-a3e5-d8d7df3e6b85` 派 `regression_relay` 继续完整回归和记录。
- 会话 `01a2cf55-515c-7c61-bf58-e468c13cf311` 接替母会话，核对第 8 项完整结果，执行第 9 项并回填。宿主测试使用 Node v20.19.1、`CODEBUDDY_SAFE_DELETE_ENABLED=0`。本轮无剩余待办。
