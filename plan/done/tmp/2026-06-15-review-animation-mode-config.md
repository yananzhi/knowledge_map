# Phase 2: review_animation_mode 配置项实现

> 日期：2026-06-15
> 基于：[设计文档 Phase 2](../../../plan/tmp/2026-06-15-review-sub-agent-impl.md#L761-L1052)

## Context

Phase 1 已实现核心子 Agent + 工具注册，但 `review_animation` 工具始终注册、无条件控制。用户无法关闭审核功能，也无法强制每次生成后自动审核。Phase 2 补上 `review_animation_mode` 配置项（off / auto / always），让用户可以控制审核行为。

**审核范围扩展**：配置项 UI 名称改为「页面审核」，默认 review_type 改为 `full-page`（审核整个页面包括动画+文本+测验），而非仅 animation。工具名 `review_animation` 保持不变（避免破坏已有录制和 API）。

## 改动清单

### 1. Schema + 数据版本

**`packages/shared/src/schemas/config.ts`** — ContentGenConfigSchema 新增字段：
```ts
review_animation_mode: z.enum(["off", "auto", "always"]).default("auto"),
```

**`packages/shared/src/schemas/map.ts`** — CURRENT_DATA_VERSION 3→4，SUPPORTED_DATA_VERSIONS 加入 4

### 2. V3→V4 迁移器

**`packages/backend/src/services/data-migrators.ts`** — 新增 `migrateV3ToV4`：
- config.json：为 content_gen 添加 `review_animation_mode: "auto"`
- map.json：`_version` 更新为 4
- 注册到 migrators 表

**`packages/backend/src/services/data-migrators.test.ts`** — 新增 V3→V4 迁移测试

### 3. 后端配置解析

**`packages/backend/src/routes/chat.ts`** — 新增 `resolveReviewAnimationMode()`，在 agentInput 中传入

**`packages/electron/src/ipc-handlers.ts`** — 同样新增 reviewAnimationMode 解析，传入 agentInput

**`packages/backend/src/agents/agent-flow.ts`** — AgentFlowInput 新增 `reviewAnimationMode` 字段，传给 createAgentTools 和 buildSystemPrompt

### 4. 条件注册工具

**`packages/backend/src/agents/tools.ts`** — createAgentTools 新增 `reviewAnimationMode` 参数：
- `"off"` 时不注册 review_animation 工具
- `"auto"` / `"always"` 时注册

### 5. "always" 模式系统提示词

**`packages/backend/src/agents/context.ts`** — buildSystemPrompt 新增 `reviewAnimationMode` 参数：
- `"always"` + `"single-file"` 时追加强制审核指令（使用 `full-page` review_type）

### 6. 默认 review_type 改为 full-page

**`packages/backend/src/agents/tools.ts`** — review_animation 工具的 execute 中，默认 review_type 从 `"animation"` 改为 `"full-page"`

**`packages/backend/src/agents/review-animation-agent.ts`** — ReviewAnimationAgentInput 的 reviewType 默认值从 `"animation"` 改为 `"full-page"`

### 7. 前端 UI

**`packages/frontend/src/components/SettingsPanel/SettingsPanel.tsx`** — 新增「页面审核」按钮组：
- 关闭（off）：不自动审核，生成更快
- 智能（auto）：复杂页面自动审核（推荐）
- 始终（always）：每次生成页面后都审核，可能增加生成时间，但可以提升页面质量

**`packages/frontend/src/services/api.ts`** — apiUpdateContentGen 类型新增 `review_animation_mode`

## 关键文件

| 操作 | 文件 |
|------|------|
| 修改 | `packages/shared/src/schemas/config.ts` |
| 修改 | `packages/shared/src/schemas/map.ts` |
| 修改 | `packages/backend/src/services/data-migrators.ts` |
| 修改 | `packages/backend/src/services/data-migrators.test.ts` |
| 修改 | `packages/backend/src/routes/chat.ts` |
| 修改 | `packages/electron/src/ipc-handlers.ts` |
| 修改 | `packages/backend/src/agents/agent-flow.ts` |
| 修改 | `packages/backend/src/agents/tools.ts` |
| 修改 | `packages/backend/src/agents/context.ts` |
| 修改 | `packages/backend/src/agents/review-animation-agent.ts` |
| 修改 | `packages/frontend/src/components/SettingsPanel/SettingsPanel.tsx` |
| 修改 | `packages/frontend/src/services/api.ts` |

## 实施顺序

1. Schema + 数据版本（config.ts, map.ts）
2. 迁移器 + 测试（data-migrators.ts, data-migrators.test.ts）
3. 后端配置解析（chat.ts, ipc-handlers.ts, agent-flow.ts）
4. 条件注册工具 + 默认 review_type 改 full-page（tools.ts, review-animation-agent.ts）
5. "always" 模式提示词（context.ts）
6. 前端 UI（SettingsPanel.tsx, api.ts）
7. 全量编译 + 测试

## 验证

1. `npm run build` 全量编译通过
2. `cd packages/backend && npm test` mock 测试通过（含迁移测试）
3. `cd packages/backend && npm run test:all` 全量通过
4. 手动验证：SettingsPanel 切换审核模式 → 保存 → 重新加载 → 状态正确
5. "off" 模式：review_animation 工具不可见
6. "always" 模式：生成介绍页后系统提示词包含强制审核指令
