# 错题本显示原题 — 实现方案

## Context

当前错题本只显示题号、用户答案、正确答案和解析，**缺少原题内容**（题干+选项），导致用户回顾错题时不知道题目在问什么。

**根因**：`WrongRecord` schema 设计时没存原题。原题数据在评估流程中已经提取出来（`ExtractedQuestion` 含 `question_text`、`options` 等），但在聚合到错题本时被丢弃了。

**用户决策**：将原题内容**直接存入** `WrongRecord`，而非 API 层动态读取。理由：
1. 降低节点间引用耦合——错题本自包含，不依赖考试 HTML 是否存在
2. 考试全做对后可能被删除，但错题本仍需保留原题以支撑将来再出题
3. 错题本自身就是原题的持久化载体

## 方案：修改 WrongRecord schema，新增 question_text + options 字段

### 数据层变更

**文件**: `packages/shared/src/schemas/wrongbook.ts`

`WrongRecordSchema` 新增两个可选字段（optional，兼容旧数据）：

```typescript
export const WrongRecordSchema = z.object({
  exam_node_id: z.string(),
  question_ref: z.string(),
  user_answer: z.union([z.string(), z.array(z.string())]),
  correct_answer: z.union([z.string(), z.array(z.string())]),
  analysis: z.string(),
  wrong_at: z.string().datetime(),
  // ---- 新增 ----
  /** Question stem text (题干), extracted from exam HTML at write time */
  question_text: z.string().optional().default(""),
  /** Option labels for choice questions (e.g. ["A. 2/5", "B. 5/6"]) */
  options: z.array(z.string()).optional().default([]),
});
```

**设计决策**：
- 字段设为 `optional().default(...)` 而非必填——兼容已存在的 wrongbook.json（V1 数据没有这两个字段）
- **不需要递增 CURRENT_DATA_VERSION**——新字段有默认值，旧数据 parse 时自动补 `""` 和 `[]`，无需迁移。WrongBookFileSchema 自身有 `_version: 1`，但这是 wrongbook 文件的内部版本号，与全局数据版本 `CURRENT_DATA_VERSION=3` 是独立体系
- 验证：WrongBookFileSchema.parse() 对旧数据会自动补全缺失的 optional 字段，无破坏性

### 写入层变更

**文件**: `packages/backend/src/agents/quiz-evaluate.ts`

`aggregateWrongbook` 函数在构建 `wrongRecord` 时，从已提取的 `ExtractedQuestion` 中获取原题数据：

当前流程（[quiz-evaluate.ts:302-307](../../../packages/backend/src/agents/quiz-evaluate.ts#L302-L307)）已经在 `executeQuizEvaluation` 中调用了 `extractQuizQuestions(quizHtml)` 做 answer-key 交叉验证。需要将提取的 `ExtractedQuestion[]` 传递到 `aggregateWrongbook` 中。

具体改动：
1. `aggregateWrongbook` 新增参数 `extractedQuestions: ExtractedQuestion[]`
2. 构建映射 `Map<question_ref, ExtractedQuestion>`
3. 构建 `wrongRecord` 时从映射中查找对应的 `question_text` 和 `options`
4. `executeQuizEvaluation` 调用 `aggregateWrongbook` 时传入 `extractedQuestions`

```typescript
// quiz-evaluate.ts — aggregateWrongbook 改动
export async function aggregateWrongbook(
  userId: string,
  examNodeId: string,
  parentNodeId: string,
  evaluationData: QuizEvaluationData,
  knowledgeNodeLabel: string,
  now: string,
  mapService: MapService,
  extractedQuestions: ExtractedQuestion[] = [],  // 新增参数
): Promise<string[]> {
  // ...
  const questionMap = new Map(extractedQuestions.map(q => [q.question_ref, q]));
  // ...
  const wrongRecord: WrongRecord = {
    exam_node_id: examNodeId,
    question_ref: wq.question_ref,
    user_answer: wq.user_answer,
    correct_answer: wq.correct_answer,
    analysis: wq.analysis,
    wrong_at: now,
    question_text: questionMap.get(wq.question_ref)?.question_text ?? "",
    options: questionMap.get(wq.question_ref)?.options ?? [],
  };
```

```typescript
// quiz-evaluate.ts — executeQuizEvaluation 调用处改动
wrongbookUpdatedNodes = await aggregateWrongbook(
  userId, nodeId, parentNodeId, evaluationData, parentLabel ?? examNode.label, now, mapService,
  extractedQuestions,  // 新增：传入已提取的题目
);
```

### 后端路由层：无需改动

**文件**: `packages/backend/src/routes/wrongbook.ts` — 不变

wrongbook route 已经原样返回 wrongbook 数据（含 `wrong_records`），新增字段会自然透传到前端。

### 前端 API 类型：同步更新

**文件**: `packages/frontend/src/services/api.ts`

`WrongBookEntryWithCorrectCount` 的 `wrong_records` 数组元素新增：

```typescript
wrong_records: Array<{
  exam_node_id: string;
  question_ref: string;
  user_answer: string | string[];
  correct_answer: string | string[];
  analysis: string;
  wrong_at: string;
  question_text?: string;  // 新增
  options?: string[];       // 新增
}>;
```

### 前端 UI：渲染原题

**文件**: `packages/frontend/src/components/WrongbookViewer/WrongbookViewer.tsx`

`EntryCard` 组件展开内容中，每条 wrong_record 改动：

**现状**（[WrongbookViewer.tsx:266-277](../../../packages/frontend/src/components/WrongbookViewer/WrongbookViewer.tsx#L266-L277)）：
- 显示 `question_ref`（题号）
- 显示 `user_answer` / `correct_answer`
- 显示 `analysis`

**新增**：
1. **题干**：在题号后显示 `question_text`，如有 LaTeX 需调 `renderMath()`
2. **选项列表**：如有 `options`，在题干下方显示；用户选的选项标红色（❌），正确答案标绿色（✅）
3. **旧数据降级**：`question_text` 为空时显示 `(原题不可用)`

```
Q1. 1/2 + 1/3 = ?
  ❌ A. 2/5   ← 你选的
  ✅ B. 5/6   ← 正确答案
    C. 3/5

你答 A → 正确 B
💡 解析：...
```

## 关键文件

| 文件 | 改动类型 |
|---|---|
| `packages/shared/src/schemas/wrongbook.ts` | WrongRecordSchema 新增 question_text + options |
| `packages/backend/src/agents/quiz-evaluate.ts` | aggregateWrongbook 传入 extractedQuestions，写入新字段 |
| `packages/frontend/src/services/api.ts` | wrong_records 类型同步 |
| `packages/frontend/src/components/WrongbookViewer/WrongbookViewer.tsx` | 渲染题干+选项，选项标注 |

**不需要改的**：
- `data-migrators.ts` — 新字段 optional + default，旧数据自动兼容
- `CURRENT_DATA_VERSION` — 不递增
- `wrongbook.ts` (routes) — 透传，无需改动
- `map-service.ts` — readWrongbook/writeWrongbook 已用 Zod schema，新字段有默认值自动补全

## 验证步骤

1. `npm run build` — 全量编译通过
2. `cd packages/backend && npm test` — 后端 mock 测试通过（含已有 67-wrongbook-aggregation 测试）
3. `cd packages/backend && npm run test:all` — 全量测试通过
4. 手动验证：启动应用 → 做测验答错 → 打开错题本 → 确认能看到原题题干和选项
5. 旧数据验证：手动创建一个不含 question_text 的 wrongbook.json → 打开错题本 → 确认不报错，显示 `(原题不可用)`
