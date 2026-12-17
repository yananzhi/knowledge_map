# chunk-3 用户可见提交（322–428，最新107个，子代理判定，去重34项）

- 91306397 | fix: 中途报错不再无声停止 | 任务中途报错落盘+聊天框可处理文案 | chat-guide/faq
- 29bd1c91 | feat: 轮次完成提示音 | done/error/ask_user WebAudio合成音，默认开可关 | settings-guide
- 4f4e0225 | feat: HTML链接报告 | 回复末尾确定性追加新建页面链接附录 | chat-guide
- f5f39cae | feat(skill): B6-mock续学回落 | 纯进度追问无计划时直接回复，不自动建计划 | chat-guide
- c45ae5c1 | feat: 跨端视图状态同步+刷新恢复 | 选中/折叠/会话/最后一页同步，刷新恢复居中 | map-guide
- 965b08e3 | fix: 前置概念放页首、学习计划降级链路 | 介绍页前置固定页首；复合目标降级更稳 | page-guide
- c3fbeb7e | feat: 会话batch下拉恢复 | 历史会话后台批次可下拉恢复 | history-guide
- 9a1621fc | fix: 聊天框窄宽度终止按钮被挤出 | 窄宽度下终止按钮可见性修复 | chat-guide
- 0c8e7cf3 | feat: 页面生成风格三档 | 显式意图/内容自选三档 | page-guide
- ae263f1f | feat: 聊天框白提任务后台化B方案 | per-message内联状态条+终态提示音 | 长程任务/chat-guide
- 2a3de98f | feat(plan-export-import): 学习计划导出导入 | 计划导出/导入+冲突处理 | import-export/学习计划
- b249fd76 | fix(batch): 自依赖死锁planning假死 | planning不再假死 | 长程任务/faq
- d809deed | feat: 聊天框图片支持 | 图片发送+附件+vision声明 | chat-guide/settings-guide
- 50ffcc72 | feat: 内置依赖树目标一 | 依赖图编辑页+YAML+Git快照+新入口 | 依赖图
- 0395d88c | feat: 依赖图编辑体验 | 方向反转+Insert+右键切类型+锚点拖拽 | 依赖图
- 72d9c4b7 | feat(dep-graph): 编辑器交互完善+多文件+独立页面 | 缩放/撤销/聚焦/目录树/独立页/四学科YAML | 依赖图
- 1ec301fa | （与72d9c4b7重复，cherry-pick双提交，只记一次） | — | 依赖图
- e98c7bb0 | feat(dep-graph): 上传依赖文件 | 工具栏上传YAML，重名加学科前缀 | 依赖图
- 5b64b4f1 | （与e98c7bb0重复，cherry-pick双提交，只记一次） | — | 依赖图
- 88026f7e | feat(knowledge): 依赖随包发布+前置查询工具 | 前置必查内置树禁推测，数学218/295重建 | 学习计划
- 66d6ece5 | fix(knowledge): 修前置工具模型不调用 | 前置问答1/8→8/8生效 | 学习计划
- be2f67ab | feat(依赖树): 编辑器默认打开seed知识图 | 默认打开内置seed而非空图 | 依赖图
- 42de876a | feat(ui): 依赖图节点搜索+标签页浏览器打开 | 搜索居中闪烁；标签页浏览器打开 | 依赖图/page-guide
- 4e9ad70d | feat(dep-graph): experience节点类型 | 新增experience类型 | 依赖图
- 91e89c9a | feat(dep-graph): 前端方案B跨学科引用 | 跨学科引用可视化与编辑 | 依赖图
- f4c12a21 | fix(dep-graph): 跨文件引用过校验 | 物理图可打开 | 依赖图
- 43bbb07b | fix(frontend): Debug按钮只开一个标签 | 不再残留空白页 | settings-guide
- 00cbdae5 | feat(learning): 依赖图×前置探测 | 图里有按图、没有LLM自推 | 学习计划
- 16285068 | fix(prebuild): 批量建页归属/顺序/层级 | 落位/顺序/层级修复 | 学习计划/map-guide
- 406f77c7 | feat(quiz): 出题难度阶梯 | 题页四档唯一真相源；缺难度先问用户 | 学习计划
- 18cd0fd1 | fix(prebuild): 去练习页、测验页内四档 | 不再建练习页，测验页内四档梯度 | 学习计划
- 21242944 | feat(notify-sound): 提示音长连响10s | 10秒连响+交互打断 | settings-guide
- 4f8ff7eb | feat(visual-review): 截图视觉审核S0~S7 | 自动截图+视觉审核修复；设置页开关与模型选择（⚠️与SettingsPanel.tsx:55注释“尚无UI开关”矛盾，待核实） | settings-guide/视觉审核
- eeebb127 | feat(visual-review): 回路E2E+红色横幅 | 校验/审核警告红色累积横幅 | chat-guide/faq
- b23c1422 | feat(plan-link): 计划引用跟随结构变更 | 改名/合并/删除后引用不断链 | 学习计划
- 9198e3f0 | fix(llm): API Key中文字符可操作错误 | 中文Key报可操作错误 | settings-guide/faq

## 排除71个

- test/录制/框架 14、docs/设计 23、chore/脚本 7、data-fix 依赖数据修正 13、
  refactor/infra 内部 10、merge 2、dev-debug 1、dev-skill 1
  （详见子代理原始消息）

## 边界说明

- f5f39cae/66d6ece5/00cbdae5 无UI但流程可察觉 → 计入可见
- 014cffd5（recap silent工具+缓存）、c10d5f8e（跨学科后端enabler）、
  6442de19（仅Debug按钮+agent内部） → 排除
- 修复组A–E/P1–P12纯YAML数据修正 → 排除
