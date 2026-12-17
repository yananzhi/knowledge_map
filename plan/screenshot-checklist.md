# 说明书截图清单

截图放在 `packages/frontend/public/manual/img/` 目录下，文件名与 HTML 中 `data-screenshot` 属性值一致。

截图完成后重新打开说明书页面即可看到，不需要改代码。

## 截图列表

| # | 文件名 | 所在章节 | 截什么 | 注意事项 |
|---|---|---|---|---|
| 1 | `overview-desktop.png` | 首页-欢迎使用 | 桌面端完整界面，用红框标注三个区域（左侧栏、中间地图+标签页、右侧对话面板） | 截全屏，标注清晰 |
| 2 | `quick-start-sidebar-settings.png` | 快速开始 | 左侧栏，高亮 ⚙️ 设置图标位置 | 可以只截左侧栏区域 |
| 3 | `quick-start-add-llm.png` | 快速开始 | 设置面板中"添加 LLM 配置"的表单界面，各字段已填写 | 填写示例数据，API Key 可以打码 |
| 4 | `quick-start-chat-input.png` | 快速开始 | 对话框中输入"我想学分数"的界面 | 展示输入框和发送按钮 |
| 5 | `chat-panel.png` | 和AI对话 | 对话面板各区域标注（输入框、引导词、消息列表、会话管理） | 用红框标注各区域 |
| 6 | `chat-guidance.png` | 和AI对话 | 选中一个知识节点后，对话框上方出现的引导词按钮 | 需要先选中一个节点 |
| 7 | `chat-sessions.png` | 和AI对话 | 会话管理界面（会话列表、新建/删除按钮） | 展示多个会话 |
| 8 | `map-overview.png` | 知识地图 | 知识地图整体视图，有多个不同类型的节点 | 展示学科节点+知识节点+页面节点 |
| 9 | `map-search.png` | 知识地图 | 搜索节点弹窗界面（Ctrl+K 打开） | 输入一个搜索词，展示搜索结果 |
| 10 | `page-viewer.png` | 学习页面与考试 | 一个完整的学习页面示例，包含文字+公式+图片 | 选一个内容丰富的页面 |
| 11 | `page-quiz.png` | 学习页面与考试 | 考试答题界面，有选择题或填空题 | 展示题目和选项 |
| 12 | `wrongbook.png` | 学习页面与考试 | 错题本界面 | 需要有做错的题目 |
| 13 | `export-node.png` | 导入与导出 | 右键菜单中的"导出此节点"选项 | 右键一个有子节点的节点 |
| 14 | `import-modal.png` | 导入与导出 | 导入对话框，选择了文件后的预览状态 | 展示文件选择和预览列表 |
| 15 | `history-panel.png` | 历史与版本 | 历史管理面板，展示版本列表 | 展示多条操作记录 |
| 16 | `mobile-layout.png` | 手机端使用 | 手机端完整界面（底部导航+地图/对话/页面视图） | 用手机浏览器访问或 Chrome DevTools 手机模拟 |
| 17 | `quick-start-api-key` → 实际无此截图 | — | — | — |

> 注：第17项 `quick-start-api-key` 在初始设计时提到过，但最终 quick-start.html 中没有对应的截图占位符，不需要截。

## 截图规范

- **格式**：PNG
- **尺寸**：建议宽度 800-1200px，不要太大以免页面加载慢
- **标注**：用红色边框/箭头标注关键区域，标注文字用中文
- **打码**：API Key 等敏感信息需要打码处理
- **命名**：文件名 = `data-screenshot` 值 + `.png`，例如 `overview-desktop.png`

## 截图放入后的效果

放入 `img/` 目录后，需要把 HTML 中的截图占位符替换为实际 `<img>` 标签。示例：

替换前：
```html
<div class="screenshot-placeholder" data-screenshot="overview-desktop">
  <div class="placeholder-icon">📷</div>
  <div class="placeholder-desc">截图：桌面端界面总览（标注各区域功能）</div>
  <div class="placeholder-hint">将截图放在 public/manual/img/overview-desktop.png</div>
</div>
```

替换后：
```html
<img src="img/overview-desktop.png" alt="桌面端界面总览" style="width:100%;border-radius:8px;border:1px solid #e0e0e0;margin:20px 0" />
```
