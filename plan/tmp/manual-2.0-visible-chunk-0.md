# chunk-0 用户可见提交（1–107，最早，子代理判定，35项）

- 6a846a2e | fix(llm): 讯飞503透明重试 | 讯飞繁忙自动重试，少报错中断 | chat-guide
- 7733f0bb | feat: commit ID注入+关于区 | 设置页“关于”区显示版本/commit/构建时间 | settings-guide
- 78fc7fb0 | feat(search): 正文内容搜索 | 搜索从标题扩展到正文 | map-guide
- 4e367eb7 | feat(i18n): 前端国际化+seed多语言 | 中/英/繁语言切换 | settings-guide
- 554c1382 | fix(i18n): seed随语言切换+说明书三语言 | 未编辑数据随语言换seed；说明书三语言 | settings-guide
- 81d29152 | feat(concurrency): 方案B并发控制 | 并发时“排队中”，锁超时友好提示 | chat-guide
- 8340981c | fix(concurrency): BUG-BB终止事件 | 修聊天卡死、排队状态不消失 | chat-guide
- 5349a675 | fix(build-info): 网页版真实版本信息 | 关于区真实版本，构建时间本地化 | settings-guide
- 1131dfca | feat(map): Insert插入+双击原地编辑 | Insert插子节点，双击改名 | map-guide
- caa824fe | 插入子节点初版（有bug，后续修） | （与1131dfca合并记一次） | map-guide
- f6f1620e | fix(map): 插入编辑被覆盖/双击冲突/闪烁 | 插入改名稳定性修复 | map-guide
- 1595f078 | fix(concurrency): 死后端提示 | 后端失联显示“无法连接服务器” | chat-guide
- d2a0d96d | fix(map): 编辑模式label选中 | 点文字区可选中 | map-guide
- 6f8c5f53 | feat: 关于三连击开Debug页 | （dev向，正文不写，FAQ可一笔） | settings-guide
- 5150f0d0 | feat: 页面生成风格设置两档 | （⚠️后被0c8e7cf3三档取代，终态为准） | settings-guide
- 3151c24b | feat: S11c BatchProgressPanel双布局 | 长程可视化进度面板（双端） | 长程任务
- 097d719a | feat: S11d移动端进度面板修复 | 移动端进度显示修复 | 长程任务
- ba42330e | fix: 长程节点位置乱+风格不一 | 批量建页落位/风格修复 | 长程任务
- 012cf75f | feat: 进度下沉消息流+长程模式开关 | 面板嵌聊天流；设置长程开关（⚠️开关后被B4/Phase6退役，面板保留） | 长程任务
- 149dd007 | feat: LLM错误容忍+修批次卡死 | 批次不因单次失败卡死 | 长程任务
- 09fddc4e | fix: parentId=null批次不收敛 | 修永远“执行中” | 长程任务
- 49caec28 | fix(page-gen): 禁跨节点hash链接按钮 | 页面无点不开的跳转按钮 | 长程任务
- 0f52872f | fix(page-gen): 禁自造跳转函数 | 页面无自造坏按钮 | 长程任务
- f29a0705 | 右键菜单进入页面选项 | 右键“打开页面/错题本” | map-guide
- ff89fd3f | fix: 换行节点📄打不开 | 多行标签点📄修复 | map-guide
- c7f809a9 | feat(chat): 应用层abort中止 | 中止按钮后端必停 | chat-guide
- ccabeeba | feat(quiz-page): 答题持久化+清除 | 进度自动保存，一键清除重答 | page-guide
- a0f1ce19 | feat(chat): 多页面消息一致性 | 多标签同步，刷新不丢 | chat-guide
- 295e7640 | feat(profile): 画像全链路+ProfilePanel | “我的画像”面板（双端入口） | 画像
- ce553f90 | feat(llm): Gemini适配+代理链路 | Gemini/代理地址配置 | settings-guide
- 11cca55b | initial（实为模型列表拉取） | 模型改为API拉取下拉列表 | settings-guide
- af66233c | fix(llm): proxy_url三协议透传 | 代理对三协议生效 | settings-guide
- f696fe74 | feat(profile): 画像可编辑+AI推断 | 自我描述编辑，AI推断特征 | 画像
- 383551fb | fix(WrongbookViewer): LaTeX渲染 | 错题本公式正常渲染 | page-guide
- f7abbd3c | feat(settings): 模型自定义下拉 | 可搜索排序不匹配过滤 | settings-guide

## 排除72个

test/录制/e2e 11 / refactor审计 4 / docs设计 16 / infra后端内部打包脚本debug页 41

## 终态注意

- 5150f0d0 两档风格 → 被 0c8e7cf3 三档取代：手册写三档。
- 012cf75f 长程模式开关 → 被 8e5b9705/3085af5f 退役：手册不写该开关，写常开行为。
- 6f8c5f53 三连击Debug：dev向，不入正文。
