# 已完成计划归档

本目录只存放已通过当前代码、测试或提交记录核实为完整完成的计划。只写了设计、完成了部分阶段、仍等待评审/验收/产品拍板，或仅为调研与交接记录的文件，不因日期较早或出现“完成”字样而自动归档。

归档规则：

1. 先读计划的目标、范围、未完成项与实施结果，再核对当前代码、测试或对应提交。
2. 多阶段计划只要仍有阶段未完成，就留在原处；可独立完成的子计划可单独归档。
3. 在本目录尽量保留原有相对目录结构，并检查/修正仍有效的仓库内引用。
4. 配套材料仅在明确属于该计划且移动后引用仍清楚时一起归档；共享证据、运行时数据与仍被活动计划使用的材料留在原处。

按批次核验并归档，完成的文件在下方逐项列出。

## 首批归档（2026-06-06 至 2026-06-08）

以下计划已逐篇阅读目标与验收步骤，并在当前 dev `091a01f7` 中核对实现文件和测试存在后归档。归档后相对代码/设计链接已调整为从 `plan/done/tmp/` 指向仓库根目录。

| 原路径（现路径在 `done/tmp/`） | 完成依据 |
|---|---|
| `2026-06-06-auto-latex-rendering-mutationobserver.md` | `packages/backend/src/agents/html-templates.ts` 已包含延迟队列和 MutationObserver；`agents/html-utils.test.ts` 与 `html-templates-quiz-state.test.ts` 覆盖模板和队列行为。 |
| `2026-06-06-no-auto-page-refresh.md` | 当前 `PageViewer`/桌面与移动布局保留页面状态并显示手动刷新入口；`PageViewer.test.tsx` 覆盖标记、点击刷新。实现提交 `56a1eea4`。 |
| `2026-06-06-node-search-feature.md` | `NodeSearch`、KnowledgeMap 搜索 handle、Desktop/MobileLayout 入口均存在；`NodeSearch.test.tsx`、`Layout.search-open.test.tsx` 与地图高亮测试覆盖。实现提交 `83004dd9`。 |
| `2026-06-06-quiz-extract-questions.md` | `agents/quiz-extract.ts`、`quiz-evaluate-prompts.ts` 和 quiz 工具槽均已落地；`quiz-extract.test.ts` 覆盖抽取与摘要。实现提交 `70590a1c`。 |
| `2026-06-06-quiz-two-step-submit.md` | 模板包含本地 `checkAnswers()` 与后续 AI `evaluateAnswers()` 两步；`html-utils.test.ts`、quiz 模板状态测试及 `quiz-evaluate.test.ts` 覆盖模板和判分。 |
| `2026-06-07-node-expand-collapse-buttons.md` | KnowledgeMap 使用 `.expand-btn` 与 `.navigate-up-btn`，并覆盖桌面/移动交互；`KnowledgeMap.test.tsx` 有聚焦上移、展开状态、按钮边界测试。实现提交 `fb1f0d4e`。 |
| `2026-06-07-search-focus-node-highlight.md` | 搜索目标在当前焦点子树之外时会清焦点后再定位/高亮；`KnowledgeMap.test.tsx` 对该流程有专项测试。实现提交 `ea53de49`。 |
| `2026-06-08-wrongbook-page-display.md` | Desktop/MobileLayout 已渲染 `WrongbookViewer`，含分类筛选、active/cleared 分区和统计；`WrongbookViewer.*.test.tsx` 覆盖渲染与交互。实现提交 `08bbc5a9`。 |
| `2026-06-08-wrongbook-show-original-question.md` | `WrongRecord` 保存并展示 `question_text`/`options`；`WrongbookViewer.latex.test.tsx` 和 selection 测试覆盖题干/选项呈现。实现提交 `93f28895`。 |
| `2026-06-07-remove-system-llm-default-and-multistep.md` | 当前运行配置从用户连接解析；设置无系统默认项；`ContentGenConfigSchema` 只接受 `simple` / `single-file`，旧 `multi-step` 在 `services/migration/pure.ts` 转为 `single-file`。未配置时 ChatPanel 以本地引导回应拦截发送（按钮仍可点，和旧计划细节不同）；`ChatPanel.test.tsx` 有相关覆盖。 |
| `2026-06-09-node-move-cut-copy-paste.md` | 单图 move/clone 服务与 API、KnowledgeMap 剪切板和桌面/移动操作已实现；后续扩展跨图传输。服务、路由、前端 edit-state、桌面/移动 parity 测试均存在。原设计链接已从新归档位置修正。 |
| `2026-06-12-explore-html-agent.md` | 8 项任务均在计划中标记完成；当前 `html-search.ts`、`explore-html-agent.ts`、`html-tools.ts` 及对应单测/真实用例存在，`get_node` 大文件结构摘要与 search/range 工具槽均接入。原设计文档链接已调整。 |
| `2026-06-15-review-animation-mode-config.md` | 当前 config schema、V3→V4 迁移、SettingsPanel `review_animation_mode` 三档、Agent wiring 与 off/always 测试均存在；后续视觉审核另增 `visual_review_mode`，不影响此三档审核配置计划已完成。 |
| `2026-06-18-backend-serve-frontend-static.md` | 当前 `server-main.ts` 注册 `@fastify/static`、解析前端 dist 并为非 API GET 提供 SPA fallback；静态服务只在找到 dist 时注册，API 健康路由保留。 |
| `2026-07-09-git-commit-id-injection.md` | 当前有 `build-info.ts`、build-info route、构建时 git/version/buildTime 注入和 Settings About 展示；debug process 测试也核对 build info。 |
| `2026-12-21-note-standalone-browser-page.md` | 独立 `/note` SPA、TabBar URL 与真实浏览器 E2E 已实现；计划中的只读快照后来被 `252aa8f5` 扩展为可编辑笔记，归档文件顶部已注明现状迁移。 |
| `2026-12-25-auto-compaction-implementation.md` | dev `c1322b3b` 已落地阶段 B；真实模型与真实浏览器闭环、定向测试、构建、smoke 与 pre-commit 均有执行记录。使用说明和设计验收已回填在相关 docs。 |

这批归档只搬移 Markdown 计划；未移动日志、fixture 或运行时数据。移动前 `plan/tmp/` 的命名规则示例已改成通用示例，避免指向已归档路径。
