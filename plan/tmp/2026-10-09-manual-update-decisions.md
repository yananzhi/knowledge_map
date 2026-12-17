# 使用说明书 2.0 更新 —— 决策清单（通宵执行，明早 review）

> 约定：执行中遇到“要不要写/怎么写”的决策，**不停下问**，直接按推荐方案执行，
> 并记入本档。明早用户逐条确认：✅ 接受 / ❌ 推翻重做 / 💬 再议。

## D0. 前置确认（用户已定，2026-10-09 晚）

- [x] D0-1 基线：`release1.0.0`（=1eb8434a，经核实与 `pre_release1.0.0` 同一提交；
  若选 r1.0.0 则是 526 提交。现按 **428 提交**统计）。✅ 用户选定
- [x] D0-2 语言范围：**三语言全量更新**（zh-CN/zh-TW/en-US）。✅ 用户选定
- [x] D0-3 交付物：**HTML 直接可预览 + 本决策清单**；截图用主工作树 DEV 的 seed
  示例数据起服务。✅ 用户选定
- [ ] D0-4 代码更新：kw_tmp 已 `reset --hard pre_release2.0`（8d7b9255），原 HEAD
  备份在分支 `kw_tmp_backup_20261009`（ff929547，与 9198e3f0 内容完全相同，
  diff 为空，无丢失）。2 个未跟踪文件**原地保留**（reset 不碰 untracked）：
  - `SettingsPanel.visual-review-mode.test.tsx`（4.7KB，visual_review_mode 防抹掉回归测试）
  - `plan/tmp/2026-10-03-跨学科依赖补全-提示词.md`（11.8KB，依赖图补全 DEV 提示词）
  ⏳ 待用户明早确认（默认保留；如需删除/纳入提交再说）

## D1. 待执行中决策（边做边记）

### 入书边界

- [ ] D1-1 纯后端重构/测试/打包/性能优化是否入书？（推荐：不入，只在功能清单中标记“用户无感知”）
- [ ] D1-2 Debug 页/开发者功能是否入书？（推荐：不入正文，只在 FAQ 加一条“开发者调试页”指向）
- [ ] D1-3 移动端/桌面端差异写到多细？（推荐：mobile-guide 单独成章讲差异，其余章节以桌面端为主、差异处一句带过）
- [ ] D1-4 章节结构：保留现有 10 章并新增？（候选新增：长程任务/批量建页、学习画像、
  Skill 管理、依赖图编辑器、聊天图片、学习计划导入导出。推荐：新功能独立成章，
  不硬塞旧章）

### 截图与图片

- [ ] D1-5 截图三语言是否各截一套？（推荐：先截 zh-CN 一套共用；若明早确认要分语言，再补截。
  现状 img/ 是 16 张三语言共用）
- [ ] D1-6 “图大小适中”标准：（推荐：显示宽度 ≤800px 容器不溢出；文件 ≤300KB 优先，
  超大图压缩或改 50% 显示；文字截图保证 100% 下可读）
- [ ] D1-7 旧图去留：16 张旧图逐张验证，过时重截、仍有效保留（推荐）

### lookup_manual 工具链

- [x] D1-8 `manual-index-data.ts` 必须同步（文件头硬性要求）。✅ 已定：同步
- [ ] D1-9 `meta-tools.ts` description 典型场景是否增补新功能？（推荐：增补，但会触发
  sidecar hash 失效，需跑 `test:real:refresh` 0-token 重锚；影响几十个录制文件，
  明早 review 时确认是否合入）
- [ ] D1-10 `context-prompts.ts` 速查是否同步？（推荐：同步，同上需 refresh）

## D2. 不确定项全清单（立项时列出，逐项闭环）

- [x] U-01 1.0.0 基线是哪个分支？→ 已定 release1.0.0（=pre_release1.0.0，428 提交）
- [x] U-02 重复提交 ff929547 vs 9198e3f0 是否内容相同？→ 已验证 diff 为空，可安全 reset
- [x] U-03 未跟踪 2 文件是什么？→ 见 D0-4（测试 + 提示词文档，均保留）
- [x] U-04 真实 LLM 配置是否可用？→ test-config.json 已有 muse-spark-1.3-contributor，
  代理 18889 监听通；`x-opencode-session` 由 llm.ts 自动生成，无需手填
- [ ] U-05 “之前那次讨论”指哪一次？（候选：2026-06-21 user-manual 计划占位 / 2026-08-25
  预设调整 / 口头未落文档。执行中若发现相关残留计划会合并；明早请用户指认）
- [ ] U-06 交付目标分支：tmp 树成果只能 cherry-pick 回 dev，但任务目标是 pre_release2.0。
  明早确认交付路径（推荐：先合入 dev 再随 dev→pre_release2.0，或用户指定）
- [ ] U-07 用户可感知判定边界 → 见 D1-1/D1-2/D1-3，执行中按推荐方案先行
- [ ] U-08 截图数据源：seed 示例数据是否足够覆盖新功能？（不足时用真实 LLM 现场生成，
  走 OpenCode Go + Spark 1.3）
- [ ] U-09 三语言翻译质量：en-US/zh-TW 是人工校对还是 LLM 翻译+人工抽查？
  （推荐：zh-CN 定稿后 LLM 翻译 + 关键章节人工抽查，明早确认）
- [ ] U-10 图片体积与加载：是否需要压缩管线？（推荐：先保证显示正确，体积后优化）

## D3. 执行日志（按时间追加）

- 2026-10-09 晚：立项。基线 release1.0.0→pre_release2.0（428 提交）；代码对齐完成；
  计划与决策档落盘；开始 Phase1 功能清单提取。
- Phase1 完成：4 子代理并行判定 428 提交→可见 124（去重 121，终态归并约 110 文档点），
  排除 304。交付 `manual-2.0-feature-list.md`。
- Phase2 完成：15 章 + welcome（10 旧章全改 + 5 新增独立章：
  learning-plan/batch-tasks/user-profile/skill-manage/dep-graph；引导式并入学习计划）。
  交付 `manual-2.0-toc.md`。
- Phase3 完成：本树 DEV（3002/5174）启动，Playwright 实拍 37 张可用截图
  （`plan/tmp/manual-shots/out/`），一次真实 LLM turn（我想学分数→完整学习计划链路，
  含 ask_user 超时自续、probe 卷、计划创建、工具卡、统计条）。D1-5~D1-7、D1-11、D1-12 决议见下。

## D4. Phase3 决议与实测发现（截图验证结论）

- [x] D1-4 章节结构：5 新增独立成章（见 Phase2 TOC）。✅ 已定
- [x] D1-5 截图语言：三语言**共用一套**（zh-CN 实拍；现状 img/ 即共用）。✅ 已定
- [x] D1-6 图大小标准：容器内容宽约 704px；抽屉类 400px 图按 55-60% 显示≈1:1；
  全景 1600px 按 100%（缩 2.3x，以文字可读为准）；单文件≤200KB 优先；
  高度>900px 必须裁剪/拆分（不再有 page-quiz 式超长整图）。✅ 已定
- [x] D1-7 旧图 16 张：**全部替换**（UI 大变：预设/表单/菜单术语/面板），
  新 HTML 定稿并确认无引用后删除旧文件。✅ 已定
- [x] D1-11 错题本查看器截图：9 次自动化尝试失败（SVG hit 圈 bbox 不可测 +
  深树节点需展开链），转**文字描述 + 116 地图定位图**；明早可人工补截。⏳ 待确认
- [x] D1-12 红色横幅/图片发送实拍：放弃（需构造警告态/发图 turn，省 token）→
  文字 + 设置 vision 勾选图（41）。⏳ 待确认
- [x] F1 右键菜单术语（截图+代码双验证）：导出全部/导出子树/导入子树、
  设为焦点/插入子节点/导入HTML/在浏览器中打开/点击查看学习页面·错题本。✅ 已定
- [x] F2 预设 5 家：DeepSeek/火山方舟（GLM-5.2）/OpenCode Go/Command Go/Google Gemini
  + 自定义配置（无阿里/智谱独立卡）。✅ 已定
- [x] F3 页面风格 UI=2 按钮（示意图/动图），“三档”是行为（显式意图优先/按内容自选）。✅ 已定
- [x] F4~F12（导出永不含 Key/退役开关/统计条/会话重命名/ask 超时自续/我不会选项/
  更多新入口/视觉-动画联动/4 协议）以代码+i18n+截图为准写手册。✅ 已定

## D5. Phase4/5 决议与纠错（写手册中新发现）

- [x] F13 对话框引导词 chips 在 2.0 已禁用（`SESSION_GUIDANCE_ENABLED=false`，
  Bug1 会话隔离待修，有单测锁定不渲染）。2.0 引导入口是地图节点旁 💡 图标 →
  GuidancePopover 浮窗。三语言 chat-guide/quick-start/map-guide 及
  manual-index-data.ts 已按 💡 重写，原 v2-chat-guidance.png 已删除。✅ 已定
- [x] F14 术语纠错（以 zh-CN.json 为准）：待复习→**需复习**、暗黑→**高对比度**。
  三语言 + manual-index-data.ts 已同步；繁体另按 zh-TW.json 用 未造訪/回復。
  回退（zh-CN revert=回退）保持不变。✅ 已定
- [x] D1-9 终决：meta-tools.ts description 增补 5 个新域触发场景（计划/长程/
  画像/Skill/依赖图），跑 `test:real:refresh` 0-token 重锚 sidecar（约百级文件，
  机械变更）。✅ 已定（refresh 执行中）
- [x] D1-10 终决：context-prompts.ts 速查**不碰**（5 域走 lookup 工具覆盖，
  不污染常驻 system prompt）。✅ 已定
- [x] D1-13 错题本查看器截图：9 次自动化失败后放弃，文字描述 + 地图定位图；
  💡 浮窗截图同样放弃（需深树展开链 + SVG 点击），文字描述。明早可人工补截（各 2 分钟）。⏳ 待确认
- [x] 旧图 16 张零引用已删除；新图 v2-* 33 张。三语言 45 页验证：加载全过、
  无溢出；仅 1 处轻微放大（dep-panel 55%→50% 已修）。✅ 已定
- [x] 后端 tsc --noEmit 全绿；manual-index-data searchManualEntries 补回后，
  14 查询全部精确命中对应章节。✅ 已定
- [x] refresh 全量跑完（3.9h）：187 tests / 176 pass / 9 fail / 2 skip。
  慢因查明：refresh 并非 0-token——每 case 的图外子调用（guidance 等）走真实 LLM，
  单 case 常 2-10 分钟（P2-10 缺口的活证据）。✅ 已定
- [x] l1-learning-trigger 卡住：干净树（stash 我的改动后）重跑同样 12 分钟卡死 →
  **前置/环境问题，与本次改动无关**。l1 无 test-cases 目录，不影响 sidecar。
  明早 triage（可能网络/模型侧等待）。✅ 已定（job pwsh-708/712）
- [x] 11 个 stale case 逐个重跑（job pwsh-707）：10 个通过（全是全量跑时的抖动），
  m6 初次重跑失败、再跑一次通过（抖动），sidecar 已自愈。未迁移用例的 stale
  sidecar 按设计无害（refresh 不写盘、该路径不比对）。✅ 已定
- [x] smoke 初跑：仅 2 处金标锁红（M9 canary + 工具序锁），均为 description 改动的
  预期 toolsHash 漂移。用 dump 机制重 bake（逐键 diff 核对：system/keys/counts 全同，
  仅 tools/prefix 变，交叉自洽保持），smoke 重跑全绿。✅ 已定
- [x] backend:slow 初跑红一次，重跑全绿（842s）——抖动，与本次改动无关
  （mock 侧无其它描述金标：m6-infras 用相对比较，assembly-hash 用合成工具）。
  最终：smoke 全绿 + backend:slow 全绿 + tsc 全绿。✅ 已定
- [x] DEV 保持运行供明早预览：http://localhost:5174/manual/zh-CN/index.html
  （本树 3002/5174，不影响主树）。✅ 已定
