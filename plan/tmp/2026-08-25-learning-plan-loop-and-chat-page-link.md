# 修复：学习计划更新报错循环 + 聊天链接浏览器新标签打开

日期：2026-08-25

## Context

用户报两个 bug（dev 环境 http://localhost:5173/debug?token=test123，userId=default）：

### Bug 1：更新学习计划时反复报错（"死循环 error"，最终能成功）

Trace 实锤（`packages/backend/data/default/traces/t_1787653807220_n7rkb4.jsonl` 等 3 个 trace 同模式）：

```
create_learning_plan → error "创建学习_plan失败: c.depends_on is not iterable"
create_learning_plan → error "创建学习计划失败: [zod issues... concepts[].parent_id Required]"
create_node ×2 → success
advance_learning_plan → success
```

根因链：
1. LLM 传给 `create_learning_plan` 的 concepts 条目缺 `depends_on` → `sanitizeConcepts`
   （learning-plan-service.ts:361）在 zod parse **之前**遍历 `c.depends_on` → TypeError。
2. 条目缺 `parent_id`（shared schema 该字段 required 无 default）→ `LearningPlanSchema.parse`
   失败，整坨 zod issues JSON 进 display。
3. 错误回喂 LLM → 改参数重试（LoopBreaker 因 args 变化不拦）→ 连续报错几轮后才成功。
   即用户看到的"死循环 error 但最终搞定"。

### Bug 2：聊天里两个链接之一在浏览器新标签打开

AI 正文 markdown 从 tool result JSON 复制了 `/api/pages/...` URL（如
`[光的反射与平面镜成像 - 互动学习页](/api/pages/default/xxx/xxx.html)`）。
`MessageContent.tsx:104` 的 `components.a` 白名单只有 `#kw-settings`/`#kw-manual--*`，
其余一律 `<a target="_blank">` 兜底 → 浏览器新标签（Electron 下还会 shell.openExternal
跳出系统浏览器）。另一个链接正常是因为它来自 ToolResultCard（有 onLinkClick → openPageTab）。

## 改动清单

Bug 1（三层防御）：
- `packages/backend/src/agents/tools/learning-tools.ts` `normalizeConceptEntries`：
  对象条目也兜底 `depends_on`（非数组→[]）、`parent_id`（缺→null）
- `packages/backend/src/services/learning-plan-service.ts` `sanitizeConcepts`：
  非可迭代 `depends_on` 容错为空数组（符合其"降级不报错"契约，覆盖 updatePlan 路径）
- `packages/shared/src/schemas/learning-plan.ts`：`parent_id` 加 `.default(null)`
  （放宽解析、写盘格式不变，无兼容性风险）

Bug 2：
- `packages/frontend/src/components/ChatPanel/MessageContent.tsx`：新增 `onOpenPage` prop，
  `a` 渲染器拦截 `/api/pages/` 链接（相对路径或绝对 URL 的 pathname 匹配），
  命中则 span+onClick 走应用内打开；未提供 onOpenPage 或非页面链接维持原兜底
- `packages/frontend/src/components/ChatPanel/ChatPanel.tsx` ~1287：传 `onOpenPage`

## TDD 步骤

1. 先写失败测试：
   - backend `learning-plan-service.test.ts`：createPlan/updatePlan 缺 depends_on / parent_id 场景
   - backend `learning-tools.test.ts`：create_learning_plan 传残缺骨架 → success
   - frontend 新建 `MessageContent.page-link.test.tsx`：页面链接点击 → onOpenPage；
     外部链接仍 _blank；无 onOpenPage 回归
2. 确认红 → 修 → 绿。
3. 回归：全量编译 + `node scripts/test.mjs smoke`。

## 验证

```bash
cd packages/backend && node --test --import tsx src/services/learning-plan-service.test.ts src/agents/learning-tools.test.ts
cd packages/frontend && npx vitest run src/components/ChatPanel/MessageContent.page-link.test.tsx
node scripts/test.mjs smoke
```
