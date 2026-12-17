# 画像“可操作对象”可行性计划（衔接学习计划工具化）

> 目标：`profile.json` 从“派生视图（mastery/quiz/wrongbook 的只读汇总）”升级为“可操作对象”——Agent 有一套画像工具，按提示词原则“每学会一点就评估是否更新画像”按需调用；用户仍可点画像面板自助改。
> 关联：`packages/shared/src/schemas/profile.ts:9`、`services/profile-service.ts:97`、`routes/profile.ts:20`、`agents/context.ts:46`、`components/ProfilePanel/ProfilePanel.tsx:23`

---

## 1. 画像现状（为什么不可操作）

### 1.1 数据模型：三级树 + 证据窗口

`profile.ts:50 KnowledgePointNode { mastery, overridden, evidence[≤8], override{ttl}, source:map|history|probe }`  
`SubjectRecord { stats{node_count/learned/weak/quizzes}, knowledge_tree }`  
`UserProfile { student{level,grade,preferred_difficulty,self_description,effective_explanations,struggle_topics,common_mistakes}, inferred_student, subjects[], reconcile_at }`

- L1 `student`：用户可编辑（`patchStudent`），`inferred_student` 是启发式推断（`profile-service.ts:891 deriveInferredStudent` 不调 LLM，TTL 7天）。
- L2 `SubjectRecord.stats`：`reconcile` 时从 `map.json` 统计；L3 `knowledge_tree`：`buildFreshProfile` 镜像 map 子树 + `collectEvidenceFromNode` 三源（`mastery.json`/`quiz-evaluation.json:recent_results[5]`/`wrongbook.json`）→ `mergeProfile` additive 保留历史/override → `recomputeProfile: deriveMastery+applyOverride`。

### 1.2 写链路：只有一条 Agent 可达

| 写入口 | 服务方法 | Agent 可调？ | 说明 |
|---|---|---|---|
| `patchStudent` | `profile-service.ts:539` | ❌ 无工具 | 前端 `PATCH /api/profile/:userId/student` 直连 |
| `setOverride/clearOverride` | `profile-service.ts:589/612` | ❌ 无工具 | 前端 `PUT/DELETE /override`，Panel 未实现叶子点击改掌握度（`ProfilePanel.tsx:108 renderNode` 仅徽标） |
| `recordProbeEvidence` | `profile-service.ts:637` | ✅ 唯一 | 经 `assess_probe_answers` 间接（`tools/learning-tools.ts:489`）写入 `source:probe` |
| `reconcileProfile` | `profile-service.ts:170` | 间接 | `create_node/update_status/evaluate_quiz_answers` 触发后台 `reconcile`，Agent 不直接调 |

结果：Agent 读画像只有 `context.ts:204 buildAgentContext` 注入的 L1 摘要（`profile_summary: student + subjects[].stats`，`context.ts:274 projectProfileSummary` 已裁到 5 条 + 去 `knowledge_tree`），看不到 L3 `evidence/overridden/source`；写画像只有问卷一条路，教完一个概念无法直接记“已掌握”。

### 1.3 读链路：已做 depth 投影但未暴露给 Agent

`profile-service.ts:495 getProfile({depth:1|2|3, scope:{subject,topic}})` + `projectProfile: toDepth1(空树)/toDepth2(去 evidence)/projectTopic(聚焦子树)` 已就绪，路由 `GET /api/profile/:userId?depth=&subject=&topic=` 可用，但 `tools/index.ts:58 createAgentTools` 未注册任何画像工具，`guidedLearning` 7 工具里无 `get_profile`。

### 1.4 前端可点但能力残

`ProfilePanel.tsx:23`：`open → apiGetProfile(depth:2)`，展示 L1 表单（level/grade/difficulty/self_description 500字）`handleSave → apiPatchStudent`；L2/L3 仅 `renderNode` 徽标 `mastered#2e7d32/learning#1976d2/weak#e65100`，无 override 弹窗、无 evidence 抽屉、无 `source:history/probe` 区分（设计 `docs/profile/05 §3.2-3.4` 待实现）。

---

## 2. 目标：画像即对象

### 2.1 隐喻

```
Before: 画像是派生报表（证据→reconcile→只读摘要），Agent 只能“考完试等后台汇总”
After:  画像是可操作对象
  Profile = { student: L1, subjects: L2→L3树 }
  读：get_profile(depth/scope) 按需取 L1/L2/L3
  写：
    update_student_profile { level?,grade?,preferred_difficulty?,self_description?,effective_explanations?,struggle_topics?,common_mistakes? }
    set_concept_mastery { subject, path:"分数.通分", mastery: mastered|learning|weak, reason?, ttlSeconds? }
    clear_concept_mastery { subject, path }
  原则（提示词隐含，非强制流程）：每完成一次有实质进展的教学/测验/对话后，评估是否需更新画像，有则调对应写工具；无进展不调。
  用户：点 ProfilePanel 自助改 L1，点叶子徽标改掌握度（复用同一服务，互不干扰）
```

### 2.2 与学习计划工具化的关系

两者同属“对象化 + 原则驱动”：

- 学习计划对象化解决“每次必走 3 步”僵化（见 `plan/tmp/2026-09-01-guided-learning-toolify-feasibility.md` 已分析）。
- 画像对象化解决“学完不记、想记记不了”——计划推进（`task_done`）与画像更新解耦但可在同一轮按需各调一个。
- 两者工具正交：`update_learning_plan` 改计划结构/进度，`update_student_profile/set_concept_mastery` 改人/知识点画像；可同轮出现，也可只改其一。

### 2.3 提示词（隐含，不写死步骤）

`context-prompts.ts:366 GUIDED_LEARNING_CRITERIA_PROMPT` 重写时补一段 `## 画像维护原则`（与 `## 学习请求处理准则` 并列，均由 `withGuidedLearningCriteria` 注入，`guidedLearning=true` 才可见）：

> **你可通过画像工具读写学习画像**：`get_profile`按需查画像（默认上下文已含 L1 摘要，需细节再查 L2/L3）；`update_student_profile`改学生信息/`set_concept_mastery`改知识点掌握度。
> **何时更新**：每完成一次有实质进展的教学/练习/测验/对话后，评估是否需更新画像——如发现学生年级/偏好与实际不符、某概念已掌握/仍薄弱、有效解释方式/卡点变化，有则调用对应工具，无进展不调用。不要每轮都更新，也不要把同一结论反复写入。
> **约束**：`set_concept_mastery` 需给出 `reason`（一句话证据），`mastery` 仅 `mastered/learning/weak`；用户说“我已会 X”可直接标记 `mastered`。

不在提示词里写“教完第 3 步必须调 update_student_profile”，而写“有实质进展就评估是否更新”。

### 2.4 工具清单（最小新增 3 个）

| 工具 | 语义 | 服务映射 | 读/写 |
|---|---|---|---|
| `get_profile` | `depth 1|2|3 + scope{subject,topic}` 按需取画像 | `profileService.getProfile`（`profile-service.ts:495`） | `readOnly,silent` |
| `update_student_profile` | PATCH L1：level/grade/preferred_difficulty/self_description/effective_explanations/struggle_topics/common_mistakes（均可选，空串归一由服务处理） | `profileService.patchStudent`（`profile-service.ts:539`，已做 `StudentSchema.partial` 校验 + 500字限） | write |
| `set_concept_mastery` | 弱覆盖：`subject + path("A.B.C") + mastery + reason? + ttlSeconds?` | `profileService.setOverride`（`profile-service.ts:589`，先 `reconcile` 再写，TTL 默认 30d） | write |
| `clear_concept_mastery` | 清覆盖回派生值 | `profileService.clearOverride`（`profile-service.ts:612`） | write |

> 可先做 3 个（`get/update_student/set_concept`），`clear` 作为 `set` 的反向由同一工具 `clear_concept_mastery` 承载；或把 `set/clear` 合为 `update_concept_profile {action:set|clear}`。推荐拆 3+1，描述更精确利于 LLM 选型。

现有 `assess_probe_answers → recordProbeEvidence` 保留——问卷证据仍走 probe 链路，`set_concept_mastery` 用于教学后的主观判定/用户自述，两条写链路互补不冲突（前者 `source:probe`，后者 `override` 弱覆盖）。

---

## 3. 具象回放（前后对比）

### 3.1 现状：教完不记，下轮仍当新人

```
User: "分数通分我已经会了"
Agent: （无画像写工具）→ 只能口头说“好的”，profile 仍 weak
下轮 User: "学分数加减" → decompose 前置含"通分" → probe 又问通分
```

### 3.2 目标：对话中按需画像更新

```
User: "分数通分我已经会了"
Agent: get_profile(depth=2) // 见数学.分数.通分=weak（若上下文 L1 不够细）
      → set_concept_mastery({subject:"数学", path:"分数.通分", mastery:"mastered", reason:"用户自述已掌握"})
      → 回复"已更新画像，下次跳过通分探测"
下轮 "学分数加减" → probe_concept_mastery 见通分=mastered → 知画像充足跳过探测（衔接学习计划 Step1 原则）
```

### 3.3 每学会一点记一点

```
Agent: create_node(分数加减介绍) → 用户做练习 `evaluate_quiz_answers` 得 4/5 且薄弱点"约分"
  → 评估有实质进展 → update_student_profile({struggle_topics:["约分"], common_mistakes:["约分漏约"]})
  // 或 set_concept_mastery 标记"约分=weak"
  // 下次生成内容时 context.ts:560 注入的画像含该卡点，HTML 例子会多给约分提示
```

### 3.4 用户自助与 Agent 互不干扰

用户点 `ProfilePanel → 编辑 → 保存` 调 `PATCH /student`；Agent 同轮调 `set_concept_mastery` 走 `runExclusive` 串行（`profile-service.ts:190` 已做 per-user 写队列），后写者读到先写者落盘结果，不丢更新。

---

## 4. 要改哪些文件

| 文件 | 改动 | 风险 |
|---|---|---|
| `agents/tools/profile-tools.ts` **新建** | 4 工具 `makeProfileTools(ctx): get_profile/update_student_profile/set_concept_mastery/clear_concept_mastery`，thin wrap `ProfileService` | 新增文件，零侵入 |
| `agents/tools/index.ts:58` | `...makeProfileTools(ctx)` 并入 `createAgentTools`（跟 `guidedLearning` 开关或常驻——建议常驻，画像读写与引导式开关正交） | 1 行 |
| `agents/context.ts:560` | 提示词中 L1 画像段后补“如需细节用 get_profile(depth=2/3)”引导语 | 显示不变 |
| `agents/context-prompts.ts:366` | 新增 `PROFILE_MAINTENANCE_PROMPT` 段，与 `GUIDED_LEARNING_CRITERIA_PROMPT` 并列注入 | hash 需重录 |
| `routes/profile.ts:20` | **不改**（已有 GET/PATCH/PUT/DELETE） | 0 |
| `services/profile-service.ts` | **不改**（`patchStudent/setOverride/clearOverride/getProfile` 已就绪） | 0 |
| `shared/schemas/profile.ts` | **不改** | 0 |
| `frontend/ProfilePanel.tsx` | 可选：叶子点击改掌握度（`apiSetOverride/apiClearOverride`，`frontend/services/api/profile.ts:90` 已有）——与 Agent 工具无关，分开迭代 | UI 单独发 |

---

## 5. 小步可行性计划

> 与 `plan/tmp/2026-09-01-guided-learning-toolify-feasibility.md` 的 5 步可并行；每步 `dev-with-tdd-review`：失败测试→实现→smoke→子 agent review。

### Step P1 — 画像读工具 `get_profile`（1 天，风险最低）

**实现**：`tools/profile-tools.ts: get_profile {depth, subject?, topic?}` → `profileService.getProfile`，`readOnly:true, silent:true`，`description` 强调“上下文已含 L1，需 L2/L3 细节再调”。

**验证**：
- 单测：`profile-tools.test.ts` 覆盖 `depth=1/2/3 + scope` 投影与非法 `depth` 容错。
- 真实 LLM：`get-profile-detail-real.test.ts` 预置 `profile: 数学.分数.通分=weak`，发“通分掌握得怎么样？”，断言 Agent 调 `get_profile(depth=3, subject=数学, topic=通分)` 而非臆测。
- 回归：`node scripts/test.mjs smoke`，`context.ts` 注入仍含 L1。

**产出**：Agent 能按需看细，不再盲猜。

### Step P2 — 画像写工具 `update_student_profile + set_concept_mastery`（2 天）

**实现**：`update_student_profile` 透传 `patchStudent`（空 patch 不写盘，`profile-service.ts:556` 已处理）；`set_concept_mastery` 透传 `setOverride`（先 `reconcile`，`ConceptOverrideSchema` 校验，TTL 默认 30d）。

**验证**：
- 单测：`profile-tools.test.ts` 覆盖 `level/grade/self_description` 500字限、`subject/path` 必填、`mastery` 枚举、`reason/ttl` 可选；`path` 未命中 404 转 `ToolResult.success=false`。
- 集成：`profile-service.test.ts` 已有 override TTL/过期回归，复用。
- 真实 LLM：`update-profile-after-teaching-real.test.ts`，教完“分数加减”后发“通分已会”，断言 Agent 调 `set_concept_mastery(mastered)` 且 `get_profile(depth=2)` 见 `overridden=true`。
- 并发：`runExclusive` 已保证 `recordProbeEvidence` 与 `setOverride` 串行，补一并发单测。

**产出**：Agent 能“每学会一点就记”。

### Step P3 — 提示词原则化（0.5 天，衔接学习计划 Step1）

**实现**：`context-prompts.ts` 新增 `PROFILE_MAINTENANCE_PROMPT` 3 行原则（何时更新/何时不更新/需 reason），`withProfileMaintenance` 注入点与 `withGuidedLearningCriteria` 并列。

**验证**：
- 单测：`buildSystemPrompt` 含“每完成一次有实质进展…评估是否需更新”且不含“每轮必须更新”。
- 真实 LLM：同一“教完分数”场景，对比“无进展闲聊”不调画像写工具 vs “有进展”调，阈值可控。
- 录制：`npm run test:real:record` 更新 hash（与学习计划 Step1 合并一次重录）。

**产出**：画像更新从“强制流程”变为“按需原则”。

### Step P4 — 前端可点画像补齐（1-2 天，可选后置）

**实现**：`ProfilePanel.tsx:108 renderNode` 叶子行加“标记掌握/薄弱”下拉 → `apiSetOverride/apiClearOverride`；evidence 抽屉（depth=3 返回的 `evidence[]`）展示 `source_label/at/signal/note`。

**验证**：
- 组件单测：`ProfilePanel.test.tsx` 覆盖 override 写后徽标变 `overridden` + TTL 文案。
- 手工：点叶子改 `mastered→weak` 后 `get_profile(depth=2)` 见 `weak_count+1`，`clear` 后回派生。

**产出**：用户自助与 Agent 互补，符合“用户还是可以自己点一下画像”。

---

## 6. 风险与回退

| 风险 | 缓解 |
|---|---|
| Agent 滥调画像写工具（每轮都 `update_student_profile`） | `description` 加“有实质进展才调，无进展不调”；服务层空 patch 不写盘（`profile-service.ts:556`） |
| `set_concept_mastery` 路径 `path` 找不到叶子 | 工具返回 `success:false, error: override target not found`，LLM 可 `get_profile(depth=2)` 先查再调 |
| L3 `get_profile(depth=3)` token 大 | `description` 强调“按 scope 聚焦单学科/单主题”，默认仍用上下文 L1 |
| hash 失效 | 与学习计划 Step1 合并一次 `test:real:record` |
| 与学习计划工具并发写 | `profile-service.ts:190 runExclusive` 已 per-user 串行，不丢更新 |

**回退**：画像工具独立文件，`tools/index.ts` 一行移除即回退到“仅后台 reconcile”。

---

## 7. 验收

1. Agent 能在对话有实质进展时按需调 `update_student_profile/set_concept_mastery`，闲聊不调。
2. `get_profile(depth=2/3)` 能查到 `mastery/overridden/evidence/source` 细节并据此个性化下一次教学（如 `context.ts:560` 注入的卡点参与 HTML 生成）。
3. 用户点 `ProfilePanel` 自助改与 Agent 写互不覆盖（`runExclusive`）。
4. 学习计划工具化（另文 5 步）与画像工具化正交可同轮出现。
