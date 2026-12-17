# chunk-2 用户可见提交（215–321，子代理判定，18项）

- 92ca9ac7 | feat: C第三Skill recap+委托查表 | “总结/回顾一下”只读汇总已学 | 学习计划
- f9e00fdc | feat: F-R1-8A学科例外+E-plumbing | “学数学”等学科主题恒进系统规划 | 学习计划
- 1dcbe6b4 | feat: I文字债+F-L2-2选路+G探针+H打包+42重录 | “上次学到哪”续学；后台建页提示带batch_id；悬空确认单自动丢弃 | 学习计划
- 44305f56 | M7 Phase D：用户与UI | 会话统计条+轮次明细（⚠️后被b60616d2双pill取代，终态为准） | chat-guide
- d1dad443 | fix: ask_user挂起卡片SSE丢失保活 | 提问卡断线重连不消失 | chat-guide
- dd8c9c53 | feat: M8终态/里程碑通知 | 长任务完成/失败后聊天收终态摘要 | 长程任务
- 0f76c3e2 | feat: M10用户Skill可管理 | （⚠️后移至左栏面板，终态为准） | Skill
- 971e78d5 | fix(move_node): 顶层索引清理 | 移动一级节点后不重复显示 | map-guide
- 86446290 | feat(skill): Skill左栏面板+ID/展示名分离 | 左栏Skill面板入口（双端），可改展示名 | Skill
- 94f1fd05 | fix(skill): 文件源Skill并入装配表 | Skill启用后真正生效 | Skill
- 308aa63b | feat(skill): 聊天框创建用户Skill | “用对话创建”预填聊天框，聊天可新建/改Skill | Skill
- 56b0cf38 | fix(map): 页面绑定修复 | 编辑不写错文件；新增combine_pages内容合并；merge_nodes收窄纯结构 | page-guide
- 93280274 | feat(map): 页面归档机制 | 删改后旧链接仍可开；历史预览修复 | history-guide
- 27b67020 | feat(frontend): 搜索命中打开文件 | 点正文结果直接打开文件页 | map-guide
- b60616d2 | feat(m12): StatsPills双pill+i18n | 缓存命中率+时长双pill，点击明细弹窗 | chat-guide
- 27c148be | fix(m12): 弹窗锚定pill正上方 | 桌面端明细弹窗对齐 | chat-guide
- 48142054 | feat: LLM表单重排+中文化+高级折叠+Command Go预设 | 设置-LLM表单中文化，新增Command Go | settings-guide
- b60f7640 | feat(phase5): 标题下拉长任务进度面板 | 聊天标题下拉完整BatchProgressPanel | 长程任务

## 排除89个

docs 35 / test含重录 25 / infra 15 / refactor零行为 9 / dev-debug 3 / chore 2

## 终态注意

- 44305f56 SessionStatsBar → 被 b60616d2 StatsPills 取代：手册写双pill。
- 0f76c3e2 设置内Skill区 → 被 86446290 左栏面板取代：手册写左栏面板。
