# 2.0 feat 主干速览（155 个 feat 提交的主题归纳，主代理手工核对）

> 来源：plan/tmp/manual-2.0-commits-feat.txt 全读。4 个子代理正在逐提交判定
> 用户可感知（含非 feat 的 UI-fix），本档是 Phase2 章节映射的骨架输入。

## 新增大功能（候选独立成章）

1. **长程任务/批量建页**：S0-S12（TaskBatch/Orchestrator/并发池/resume）、
   BatchProgressPanel（聊天消息流内嵌+标题下拉popover+双布局）、长程模式开关、
   白提后台化（per-message状态条+终态提示音）、M8终态通知闭环、验证Loop。
2. **学习画像 Profile**：Phase0数据层→全链路（考试提交触发reconcile）、
   ProfilePanel（桌面左侧栏/移动端更多入口）、可读（get_profile）可写
   （update_student_profile/set+clear_concept_mastery）、自描述+AI推断。
3. **学习计划 Learning Plan**：09增量1-6（probe证据→goal_scope→PlanService→
   七工具→准则注入→双端面板）、计划↔地图双向链接、预构建链路S1-S5、
   导出导入（plan-export-import）、结构变更引用跟随（plan-link）。
4. **引导式学习 Guided Learning**：系统学习开关（三区分点）、probe摸底卷
   （选择题自动建page:quiz含“我不会”）、G3去僵化、前置探测×内置依赖图。
5. **Skill 系统（用户可见部分）**：聊天框创建用户Skill（skill-author）、
   Skill管理独立左侧栏面板、M10用户Skill可管理（设置面板，下一轮生效）。
   （M0-M9/B0-B7/C0-C6等多为内部架构，用户无感知，不入书。）
6. **依赖图/依赖树编辑器**：编辑页+YAML持久化+Git快照、方案B跨学科引用
   可视化与编辑、节点搜索居中闪烁、上传依赖文件、内置随包发布+seed默认打开。
7. **聊天增强**：图片支持（4协议+附件+vision）、应用层abort中止、ask_user
   结构化提问+选项卡片（含超时档）、多页面消息一致性、当前活跃页面注入
   上下文、HTML链接报告（聊天页面链接应用内打开）。

## 现有章节的大改点

8. **学习页面与考试**：答题状态持久化+清除按钮、出题难度阶梯（D1）、
   题页内容规范单一真相源、页面归档机制、页面生成风格三档、
   visual-review截图视觉审核（红色累积横幅）、review_animation可观测。
9. **搜索**：节点正文内容搜索（search_content工具+mtime索引缓存）、
   点击正文命中直接打开文件。
10. **设置**：OpenCode Go预设（替掉火狸/讯飞）+Command Go预设、LLM表单
    重排中文化+高级折叠、模型自定义下拉、Gemini适配+proxy_url代理入口、
    LLM配置导出可选含Key、列表直删+统一弹窗、关于三连击开Debug页。
11. **提示音**：轮次完成音（done/error/ask_user，默认开可关）、长连响10s+
    用户交互打断。
12. **地图操作**：Insert插入子节点+双击原地编辑、右键菜单（进入页面/
    浏览器打开）、标签页浏览器打开、跨端视图状态同步+刷新恢复居中。
13. **i18n**：前端三语言+seed多语言（说明书本身已三语言化，需同步内容）。
14. **移动端**：BatchProgressPanel/ProfilePanel/学习计划面板的移动端挂载、
    更多动作表新入口。

## 明确不入书（内部架构，用户无感知）

- SubAgentRunner S0-S4收编、Orchestrator内部（状态机/并发池/写锁/嵌套
  dispatch_child）、Skill化B/C系列（BASE瘦身/选路/懒加载/开关退役）、
  M1-M9基础设施（plumbing/定序锁/loader/rank/热加载/harness，零行为变化）、
  trace/span、turn耗时度量、obfuscation混淆、commit-id注入、并发方案B内部。
- fix类：仅修崩溃/ flaky/文案错字且行为回到预期内的，不单独成节；
  改变用户可见行为的fix（如中文Key可操作报错、model-list）并入相关章节/FAQ。
