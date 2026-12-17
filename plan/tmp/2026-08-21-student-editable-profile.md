# 2026-08-21 学生画像可编辑 + AI推断 + 上下文/HTML联动 正交设计

## 背景
方案A：在 Profile L1 student 上开放编辑，新增 `self_description` 自由文本（覆盖年级/成绩/排名/哪科好），未填时由 AI 推断填充推断结果，每次考试复核是否更新；学生基本信息需写入 Agent 上下文，HTML 生成（create_node/update_node）时 LLM 需感知学生信息以个性化内容。

现有状态：`StudentSchema { level, grade, preferred_difficulty, effective_explanations, struggle_topics, common_mistakes }` 已有但前端只读；`ProfileService.patchStudent` 已支持偏量合并；`context.ts:155 readProfileSummary` 与 `buildSystemPrompt:383` 仅注入 level/grade/preferred_difficulty，缺 self_description 等。

## 正交维度

### D1 Schema 变更（shared）
- 维度1: 新增字段 `self_description?: string` (max 500, trim 后判空→undefined，含敏感词不额外校验)
- 维度2: 新增 `inferred_student?: { level?, grade?, preferred_difficulty?, self_description?, inferred_at: datetime, reason?: string }`（与 student 解耦，user 权威 > inferred）
- 维度3: 向后兼容：旧 profile.json 无两字段 → Zod default/optional 解析通过，不触发 CURRENT_DATA_VERSION 迁移（新文件/可选字段，见 兼容升级方案.md）
- 维度4: 校验边界：超长 501、空串、非法枚举、非字符串

### D2 持久化与合并（ProfileService）
- D2-1 patchStudent：部分更新合并、空串不覆盖、超长拒绝、原子写
- D2-2 reconcile 保留：mergeProfile 保持 `student` 与 `inferred_student` 都不被 fresh 覆盖（用户权威）
- D2-3 inferred 写路径：`upsertInferredStudent(patch, reason)` 仅当对应 student 字段为空时才在上下文中被优先展示？实际策略：UI 展示 `student ?? inferred_student` 融合视图；写入时 inferred 仅更新自身，不污染 student
- D2-4 并发：inferred 更新与 reconcile 单飞锁（inflight）不冲突
- D2-5 失败不阻断：inferred 推断失败 logWarn 不抛

### D3 推断触发（AI 推断）
- D3-1 触发点：quiz 评估完成（quiz-tools evaluate_quiz_answers 末尾）后台 fire-and-forget 检查
- D3-2 触发条件：仅当 student 核心字段全空（level/grade/self_description 均缺）或 inferred 不存在/过期（>7天）时触发；用户已填则不覆盖 student，仅可刷新 inferred 作为参考
- D3-3 推断输入：profile L1/L2 统计 + 最近错题/测验信号 + 自我描述（若有）
- D3-4 推断输出：轻量启发式（MVP 不调 LLM）：根据 weak_count/level 分布推 inferred_level/grade/self_description；reason 标注 "heuristic: quiz signals"
- D3-5 幂等：同输入多次触发结果一致

### D4 上下文注入（context.ts）
- D4-1 readProfileSummary 投影：新增 self_description、effective_explanations/struggle_topics/common_mistakes（截断防 token 爆炸，每类最多 5 条）
- D4-2 融合策略：`displayStudent = { ...inferred_student, ...student }` 形式？实际：student 字段优先，缺的用 inferred 补位，并标注 (AI推断)
- D4-3 buildSystemPrompt：新增「学生画像」段落含年级/学段/偏好难度/自我描述（或 inferred 标注）+ 薄弱/常错；空时不输出该行
- D4-4 刷新：refreshAgentContext 在 mapDirty 时重读 profile_summary（含新字段）
- D4-5 失败兜底：readProfileSummary 失败返回 null，不阻塞 agent 启动

### D5 HTML 生成联动
- D5-1 create_node/update_node 的 LLM 生成已通过 systemPrompt 感知学生信息，无需改工具参数；仅需保证 prompt 注入生效即满足"出口 HTML 考虑基本信息"
- D5-2 校验：生成后 HTML 不直接断言内容，但可断言 prompt 含学生信息字符串

### D6 API 层（routes/profile.ts）
- D6-1 PATCH /api/profile/:userId/student 接受 self_description，非法时 400
- D6-2 新增 PATCH /api/profile/:userId/student/inferred? 或复用 patchStudent 另加 inferred 字段？决策：新增 PUT /api/profile/:userId/student/inferred 供后台/测试写入，校验同 Student 子集
- D6-3 userId 非法、ZodError、profile 缺失时惰性 reconcile

### D7 前端（ProfilePanel + 编辑态）
- D7-1 展示：学生信息区显示 level/grade/preferred_difficulty/self_description，缺的显示 inferred 补位并打 "AI推断" 徽章
- D7-2 编辑：点击"编辑"进表单（level 下拉、grade 输入、preferred_difficulty 下拉、self_description textarea 500 字计数），保存调 PATCH
- D7-3 校验：前端 maxlength 500，空串提交转 undefined
- D7-4 双布局：DesktopLayout 与 MobileLayout 均挂载 ProfilePanel，共用同一编辑态
- D7-5 i18n：zh-CN/zh-TW/en-US 补文案

### D8 异常与边界
- 空 profile、旧版本 profile、超长 self_description、非法 level、并发 patch、reconcile 期间 patch、inferred 过期

## 用例覆盖映射（维度→用例）
- D1: schema 单测 4 用例
- D2: profile-service 单测 6 用例
- D3: inferred 服务单测 4 用例 + quiz 触发集成 1 用例
- D4: context 单测 5 用例
- D5: prompt 含学生信息断言 1 用例
- D6: routes 单测 5 用例
- D7: ProfilePanel 组件单测 6 用例
总数 ~32，随实现自适应增减，硬门槛：每维度至少 1 用例，高危维度含非法/空/幂等边界。
