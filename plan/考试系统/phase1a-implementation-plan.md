# Phase 1a 实现计划：最小考试闭环

## Context

考试系统设计文档已完成重构（全局文件→按节点存储 + 聊天驱动评估）。现在需要将 Phase 1a 落地为代码。

**当前断路**：用户在考试页面做完题点"提交" → `postMessage` 被 `PageViewer` 接收但被丢弃（`Layout` 未传 `onSubmitAnswers`）→ 后端无评估能力 → mastery 无结构化数据。

**目标闭环**：做题 → "提交并评估" → 答案注入聊天框 → Agent 内部工具执行 LLM 评估 → quiz-evaluation.json + mastery.json 更新 → 聊天流展示结果。

---

## Step 1：共享 Schema — V3 类型定义

**可独立验证**：编译通过 + schema 解析测试

### 改动

1. **新建** `packages/shared/src/schemas/quiz-evaluation.ts`
   - `QuestionResultSchema`、`KnowledgePointDiagnosisSchema`、`QuizEvaluationDataSchema`、`QuizEvaluationFileSchema`
   - 参照设计文档 §8a.4

2. **改** `packages/shared/src/schemas/map.ts`
   - `NodeTypeSchema` 新增 `"page:wrongbook"`（enum 扩展，旧值仍合法）
   - 新增 `ConceptMasteryRecordSchema`（concept, status, note, last_assessed_at, source_exam_node）
   - 新增 `MasteryV3Schema`（MasterySchema + quiz_count, last_quiz_at, concepts, _version=3）
   - 新增 `resolveMasterySchema(version)`：V1/V2 返回 MasterySchema，V3+ 返回 MasteryV3Schema
   - `CURRENT_DATA_VERSION = 3`，`SUPPORTED_DATA_VERSIONS = [1, 2, 3]`

3. **改** `packages/shared/src/schemas/index.ts`
   - `export * from "./quiz-evaluation.js"`

### 验证

- `npm run build` 全量编译通过
- 新增测试：`MasteryV3Schema.safeParse({ mastery: "test" })` → 默认值填充（quiz_count=0, concepts=[]）
- 新增测试：`QuizEvaluationFileSchema.safeParse(validData)` 通过
- 现有 shared schema 测试通过

---

## Step 2：V2→V3 数据迁移

**可独立验证**：迁移测试通过 + 旧数据兼容

### 改动

1. **改** `packages/backend/src/services/data-migrators.ts`
   - 新增 `migrateV2ToV3(userId, dataDir)`：
     - 递归遍历 nodes/（含 `_trash/`），对每个 `mastery.json` 补 `quiz_count: 0`、`concepts: []`、`_version: 3`
     - `last_quiz_at` 是 optional，不设默认
     - 用 `MasteryV3Schema.safeParse()` 验证后写入
     - `map.json _version = 3`
   - 注册 `2: migrateV2ToV3`

2. **改** `packages/backend/src/services/map-service.ts`
   - `readNode` 中 mastery 解析改用 `resolveMasterySchema(this.effectiveDataVersion)`
   - `writeNode` 中 mastery 写入改用 `resolveMasterySchema(this.effectiveDataVersion)`
   - 新增 `readQuizEvaluation(userId, nodeId)` 和 `writeQuizEvaluation(userId, nodeId, data)` 方法
   - 遵循现有 `withWriteLock` 模式

### 验证

- 新增迁移测试：V2 mastery.json → V3（补字段，_version=3）
- 幂等性测试：已迁移数据再跑无变化
- `map.json _version` 2→3 测试
- `MapService.readNode` 在 V3 数据上正确返回 concepts 字段
- `readQuizEvaluation` / `writeQuizEvaluation` 往返测试
- 现有迁移测试通过

---

## Step 3：HTML 模板 + System Prompt — 考试格式规范

**可独立验证**：生成的 HTML 包含 getAnswers() + 占位符替换

### 改动

1. **改** `packages/backend/src/agents/tools.ts` — `buildHtmlDocument()`
   - `<script>` 块新增标准 `getAnswers()` 实现（遍历 `[data-q-id]`，收集 radio/checkbox/text/select/textarea）
   - 修改 `submitAnswers`：`postToHost("submit_answers", { answers, nodeId: "{NODE_ID}", htmlFile: "{HTML_FILE}" })`
   - `create_node` 的 `execute` 中：`buildHtmlDocument()` 返回后做 `.replace('{NODE_ID}', nodeId).replace('{HTML_FILE}', filename)`
   - `update_node` / `generate_page` 中同样替换

2. **改** `packages/backend/src/agents/context.ts` — `BASE_SYSTEM_PROMPT`
   - 新增考试/练习页面内容规范段落：
     - `data-q-id="Q1"` 题号标识
     - `data-concepts` 知识点标注
     - 表单控件 name 与题号一致
     - 框架提供 `getAnswers()`，LLM 不需自己写
     - 提交按钮：`<button class="submit-btn" onclick="submitAnswers(getAnswers())">提交并评估</button>`
     - 题量/题型/难度递进指导

### 验证

- 新增测试：`buildHtmlDocument` 输出含 `getAnswers()` 定义
- 新增测试：`submitAnswers` 含 `nodeId: "{NODE_ID}"` 占位符
- 新增测试：`create_node(node_type: "page:quiz")` 后 HTML 文件中占位符已替换
- 旧测试用例（21-learn-fractions-quiz 等）通过（无 data-q-id 时 getAnswers() 返回空对象，无害）
- 全量编译通过

---

## Step 4：前端布线 — PageViewer 到 ChatPanel

**可独立验证**：手动测试点"提交并评估"后消息出现在聊天框

### 改动

1. **改** `packages/frontend/src/components/PageViewer/PageViewer.tsx`
   - `onSubmitAnswers` 类型更新为 `(payload: { answers: Record<string, string | string[]>; nodeId: string; htmlFile: string }) => void`

2. **改** `packages/frontend/src/components/ChatPanel/ChatPanel.tsx`
   - 改为 `React.forwardRef`
   - 定义 `ChatPanelHandle = { sendMessage: (text: string) => void }`
   - `useImperativeHandle(ref, () => ({ sendMessage: handleSendWithMessage }))`
   - `sendMessage` 实现：调用现有 `handleSendWithMessage(text)` 逻辑

3. **改** `packages/frontend/src/components/Layout/Layout.tsx`
   - `chatPanelRef = useRef<ChatPanelHandle>(null)`
   - 桌面 ChatPanel + 移动 ChatPanel 均传 `ref={chatPanelRef}`
   - 实现 `handleSubmitAnswers(payload)`：
     - 组装消息文本：`请评估我的考试答案：\n来源节点：${payload.nodeId}\n页面文件：${payload.htmlFile}\n我的答案：${JSON.stringify(payload.answers, null, 2)}`
     - 调用 `chatPanelRef.current?.sendMessage(messageText)`
   - 桌面 PageViewer（~549 行）+ 移动 PageViewer（~743 行）均传 `onSubmitAnswers={handleSubmitAnswers}`

### 验证

- 手动测试：打开 quiz 页面 → 点"提交并评估" → 聊天框出现用户消息 + Agent 开始回复
- 新增测试：PageViewer 收到 submit_answers 时以正确 payload 调用 onSubmitAnswers
- 新增测试：ChatPanel.sendMessage 设置 streaming 状态并调用 apiSendMessage
- 流式输出时 textarea 自动 disabled（现有 streaming 机制）
- 全量编译通过

---

## Step 5：Agent 评估工具 — `evaluate_quiz_answers`

**可独立验证**：mock 测试用例通过

### 改动

1. **新建** `packages/backend/src/agents/quiz-evaluate.ts`
   - `QUIZ_EVALUATE_PROMPT`：评估 prompt（骨架见设计文档 §5a）
   - `buildQuizEvaluateInput(quizHtml, userAnswers, knowledgeContext, existingMastery)`：组装 LLM 输入
   - `executeQuizEvaluation(params, mapService, model)`：
     - 读考试 HTML + 父节点 mastery（existing concepts）
     - 调 LLM（structured output）→ 产出 `QuizEvaluationResult` + `ConceptMasteryRecord[]` + `mastery` 自然语言
     - 合并已有 `quiz-evaluation.json`（累加 correct_count/wrong_count, ++attempt_count, 覆盖最新字段）
     - 写 `quiz-evaluation.json`（通过 mapService.writeQuizEvaluation）
     - 更新父节点 `mastery.json`（concepts 数组 + quiz_count + last_quiz_at + mastery 自然语言）
     - 返回 display 文本（分数 + 总结 + 逐题解析 + 薄弱点）

2. **改** `packages/backend/src/agents/tools.ts`
   - `createAgentTools()` 中注册 `evaluate_quiz_answers` 工具：
     - 参数：`node_id` (string), `html_file` (string), `user_answers` (Record<string, string | string[]>)
     - `execute`：调用 `executeQuizEvaluation()`
   - 工具需要 `llmConfig`（已在 createAgentTools 参数中可用）

3. **改** `packages/backend/src/agents/agent-flow.ts`
   - `MAP_DIRTY_TOOLS` 新增 `"evaluate_quiz_answers"`（它修改 mastery + quiz-evaluation）

4. **改** `packages/backend/src/agents/context.ts`
   - BASE_SYSTEM_PROMPT 新增 `evaluate_quiz_answers` 工具描述：
     - 当用户提交考试答案或说"评估我的答案"时使用
     - 参数说明

### 验证

- 新增 mock 测试用例 `test-cases/66-quiz-evaluation/`
- 新增 real 测试 `test-real/66-quiz-evaluation-real.test.ts`
- 新增单元测试：executeQuizEvaluation（mock LLM）→ quiz-evaluation.json 写入 + mastery.json 更新
- 新增单元测试：已有 quiz-evaluation.json 累加逻辑（attempt_count++, correct_count/wrong_count 累加）
- `npm test` 通过

---

## Step 6：集成测试 + Prompt 调优

**可独立验证**：`npm run test:all` 通过

### 改动

1. 新增测试用例 `test-cases/66-quiz-evaluation/`
2. 新增 real 测试用例 `test-real/66-quiz-evaluation-real.test.ts`
3. 根据 real 测试结果调优 `QUIZ_EVALUATE_PROMPT`
4. 新增 V2→V3 迁移测试到 `data-migrators.test.ts`
5. 更新版本历史：`docs/数据schema设计/数据格式 兼容升级方案.md`

### 验证

- `npm run test:all` 通过
- 提交前全量测试 + commit message 标注 `[test-all:passed]`

---

## 依赖关系

```
Step 1 (schema)
    ↓
Step 2 (migration)
    ↓
Step 3 (HTML/prompt)  ← 可与 Step 4 并行
Step 4 (frontend)     ← 可与 Step 3 并行
    ↓
Step 5 (agent tool)  ← 依赖 Step 1-4 全部完成
    ↓
Step 6 (integration) ← 依赖 Step 5
```

## 关键文件清单

| 文件 | 改动步骤 |
|------|---------|
| `packages/shared/src/schemas/quiz-evaluation.ts` | Step 1（新建） |
| `packages/shared/src/schemas/map.ts` | Step 1 |
| `packages/shared/src/schemas/index.ts` | Step 1 |
| `packages/backend/src/services/data-migrators.ts` | Step 2 |
| `packages/backend/src/services/map-service.ts` | Step 2 |
| `packages/backend/src/agents/tools.ts` | Step 3, 5 |
| `packages/backend/src/agents/context.ts` | Step 3, 5 |
| `packages/frontend/src/components/PageViewer/PageViewer.tsx` | Step 4 |
| `packages/frontend/src/components/ChatPanel/ChatPanel.tsx` | Step 4 |
| `packages/frontend/src/components/Layout/Layout.tsx` | Step 4 |
| `packages/backend/src/agents/quiz-evaluate.ts` | Step 5（新建） |
| `packages/backend/src/agents/agent-flow.ts` | Step 5 |
