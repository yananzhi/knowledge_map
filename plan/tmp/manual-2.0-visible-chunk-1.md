# chunk-1 用户可见提交（108–214，子代理判定，35项）

- 30209b4e | feat(learning-tools): 七工具装配 | 学习规划/摸底出题/批量判定回写画像 | 学习计划/chat-guide
- c1698a0b | feat(context): 学习请求准则+plans_summary注入 | 宽泛请求引导细化，计划摘要入对话 | chat-guide/学习计划
- 1a7ed353 | feat(learning-plan): 路由+LearningPlanPanel双端面板 | 计划面板双端入口，查看/手动推进/两步放弃 | 学习计划
- 35e094c7 | feat(guided-learning): Settings引导式系统学习开关 | 设置新增引导式开关（后被C6/Phase6退役，终态无此开关） | settings-guide/学习计划
- 84742afc | fix: Responses无状态中转+白名单截断 | 设置新增无状态开关（仅responses协议） | settings-guide/faq
- caad0621 | feat(settings): 移除火狸/讯飞预设+OpenCode Go预设 | 预设更换+协议提示，手册同步 | settings-guide/quick-start
- 5e19d7ae | fix+feat: 报错循环/页面链接应用内打开/右键浏览器打开 | 页面链接应用内打开；右键“在浏览器中打开” | chat-guide/map-guide
- a17e0b46 | fix: 导入HTML后立即刷新+快照+进度条 | 导入后地图立即显示📄，弹窗进度条/Toast | import-export
- 2e8e4738 | feat(chat): 注入当前活跃页面到LLM上下文 | Agent感知当前打开页面 | chat-guide
- 4e826edc | fix: SettingsPanel二次保存409 | 连续保存不再409 | settings-guide/faq
- 3d9dc6be | feat(guided-learning): probe选择题摸底卷 | 自动建page:quiz含“我不会” | 学习计划/page-guide
- 7b1d0af1 | feat: 小UI优化+计划推断细化 | 历史/画像/设置面板新增钉住📌按钮 | history-guide/settings-guide/画像
- e94a1eba | feat: LLM导出可选含Key，导入入口迁移 | （后被fb87430e回退，终态见下） | settings-guide/import-export
- 71c2abb5 | feat(settings): 列表直删+统一弹窗 | LLM列表直删，导出/删除自定义弹窗 | settings-guide
- fb87430e | fix(security): 移除导出含Key能力 | ⚠️终态：导出一律不含Key且无确认弹窗 | settings-guide/import-export
- fe1eefb1 | fix: 语义去重+测验链接markdown化 | 测验链接可点击，同义目标不重复建计划 | chat-guide/学习计划
- fc4edbc8 | feat(profile): G1画像可读 | Agent可读并引用画像 | 画像/chat-guide
- 240c9a99 | feat(profile): G2画像可写 | Agent按进展更新画像 | 画像
- 180e6e10 | feat(guided): G3去僵化+计划可变+探测可跳过 | 画像充足跳过摸底，计划中途可改 | 学习计划
- 16671e9a | feat(layout): 左抽屉Dock推挤+TabBar预留+计划手风琴 | 钉住推挤布局，计划卡片手风琴 | welcome/map-guide/学习计划
- d95abf4b | feat: Scheme C按页轮询+工具卡持久与开关 | 工具卡跨会话保留可开关，按页刷新 | chat-guide/page-guide
- ea1f4644 | feat(plan): 计划↔地图双向链接 | 条目📍直链跳地图，删节点解绑 | 学习计划/map-guide
- a8ba6699 | feat(plan): 核心页归拢goal父节点 | 建页归拢目标节点，前置按学科归类 | map-guide/学习计划
- c02f97df | feat: ask_user结构化提问+AskUserCard | 聊天选项卡片提问 | chat-guide
- b3ba9316 | feat: ask_user超时档+Debug会话跟踪页 | 提问卡超时档；侧栏Debug入口（dev向，不入书正文） | chat-guide/faq
- 389f83b4 | feat: 计划extensions+插入节点居中 | 计划向外连接分区，新节点自动居中 | 学习计划/map-guide
- 3740fb77 | fix: 双斜杠LaTeX归一化 | ×/π等公式正确渲染 | chat-guide/page-guide
- ba336607 | language-guard中英文混用检查 | “现实里where用到”类混用被拦截纠正 | page-guide
- 584b2a4b | feat: 预构建S1-S5+评估排队 | 计划确认后批量建页，忙时评估不丢 | 学习计划/chat-guide
- 8e5b9705 | feat: B4旧开关退役Skill常开 | 长程batch_mode开关隐藏 | settings-guide/长程任务
- 9b9ecd0b | feat: 取消选路+嵌套回落 | 说“停止/取消”可取消长程任务 | 长程任务/chat-guide
- ec160f16 | feat: C6开关退役前半 | 引导式开关隐藏 | settings-guide/学习计划
- ab886b27 | feat: Class A路由收敛 | 一句话口语改单页解决，不建完整计划 | 学习计划/chat-guide
- 3085af5f | feat: Phase6平台化 | 旧双开关彻底删除+迁移 | settings-guide
- 228fc0c1 | feat: A项Skill面板进度轮询 | 长程进度聊天面板实时显示 | 长程任务/chat-guide

## 排除72个

docs 25 / test 9 / infra 17 / fix-internal 18 / refactor 3（详见子代理原始消息）

## 终态注意（写手册时以终态为准）

- e94a1eba（导出可选含Key）→ 被 fb87430e 回退：终态导出一律不含Key。
- 35e094c7（引导式开关）→ 被 ec160f16/3085af5f 退役：终态设置页无此开关。
- 8e5b9705/3085af5f：长程 batch_mode 开关终态无。
