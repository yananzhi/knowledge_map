# 旧说明书逐章覆盖缺口地图（主代理通读 zh-CN 10 章 + feat 主干对照）

> 结论先行：10 章全部需要动，其中 settings/chat/page 三章接近重写，
> 另需新增 4-6 章。旧图 16 张中至少 3 张必重截（page-quiz/page-viewer 超长、
> quick-start-sidebar-settings 被放大模糊），3 张总览图需验证缩小后可读性。

## 现有章

| 章 | 现状 | 2.0 缺口 | 处置 |
|---|---|---|---|
| welcome(index) | 6 特性卡+4步上手+界面总览 | 特性卡缺长程/画像/计划/Skill/依赖图；总览图 UI 已变 | 重写特性区+重截总览图 |
| quick-start | 4 步+API Key 表+推荐模型 | 预设改 OpenCode/Command Go；表单已重排中文化；推荐模型待确认 | 重写第一步+重截 3 图 |
| chat-guide | 面板/引导词/技巧/会话/操作卡 | 缺：图片发送、abort 中止、ask_user 选项卡、后台任务状态条+提示音、当前页面上下文、工具卡持久化开关、batch 进度面板 | 大改+新增截图 |
| map-guide | 类型/状态/操作/右键/搜索/编辑/导出 | 缺：Insert 插入+双击原地编辑、右键新项（进入页面/浏览器打开）、正文内容搜索、跨端同步 | 中改+补截图 |
| page-guide | 打开/标签/考试/错题/刷新 | 缺：答题持久化+清除、两步提交（提交→评估入错题本）、难度阶梯、归档、浏览器打开、visual-review 红色横幅 | 大改+重截超长图（page-viewer/page-quiz 必拆） |
| settings-guide | LLM 表+示例+介绍页/动画/配色/数据目录 | 缺：Command Go 预设、表单重排+高级折叠、模型下拉、proxy_url、openai_store 无状态模式、model-list 获取、LLM 导出含 Key 选项、引导式开关、长程开关、页面风格三档、self_check/visual_review/thinking_mode | 接近重写 |
| import-export | 节点/地图 ZIP 导入导出 | 缺：学习计划导出导入、LLM 配置导出导入 | 中改 |
| history-guide | 列表/预览/回退/快照 | 基本稳定；补：依赖图编辑快照、回退互斥提示（方案B） | 小改+重截面板图 |
| mobile-guide | 访问/布局/导航/更多/差异 | 缺：“更多”新入口（画像/学习计划/…以代码为准）、新功能移动端挂载说明 | 中改+重截布局图 |
| faq | 11 问 | 缺：中文 Key 报错、长任务卡住、提示音、图片发不出、代理配置、model-list 失败 | 增补 6-8 问 |

## 候选新增章（与 feat 主干 1-7 对应）

1. 长程任务与批量建页（batch 进度/后台/通知/恢复）
2. 学习画像（Profile 面板/自描述/掌握度）
3. 学习计划（面板/推进/双向链接/导入导出）
4. 引导式学习与摸底（开关/probe 卷/前置探测）
5. Skill 管理（创建/管理/下一轮生效）
6. 依赖图编辑器（编辑页/跨学科/上传/YAML）

> 是否 6 章全立 vs 合并（如 2+3+4 合“个性化学习”），Phase2 定，记决策档 D1-4。

## 旧图 16 张处置初判（原生尺寸见执行记录）

- 必重截：page-quiz（2160x4147 显示高 1349px 超长）、page-viewer（2378x3358
  高 994px 超长）、quick-start-sidebar-settings（原生 281px 被 50% 放大到
  352px 会模糊）。
- 验证后定：map-overview（2716px 缩到 704px，标注字可能看不清）、
  overview-desktop（2219px→704px）、wrongbook（2606px→704px）。
- 暂保留：其余 10 张（chat 系/export/import/history/map-search/mobile/
  add-llm/chat-input），重截对应章节时顺手刷新。
