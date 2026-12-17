# 修复：simple 模式下动画占位符提示词泄漏

## Context

用户选择 `simple`（单步生成）模式时，生成的 HTML 页面有时会出现空白动画框。根因是 `BASE_SYSTEM_PROMPT` 中包含两处与多步模式相关的提示词，在 `simple` 模式下也会被加载：

1. **CSS 类描述**（context.ts:230）：`.animation-container — 可视化占位符，<div class="animation-container"></div> 会被框架替换为 iframe 嵌入的可视化` + 后续的 `可视化 iframe 会被自动嵌入到 .animation-container 中……你不需要写 iframe 代码，只需用空 div 占位` — 告诉 LLM "用空 div 占位，框架会替换"，但 simple 模式下框架不会替换
2. **介绍页动画指引**（context.ts:242）：`使用 CSS 类名：animation-container 包裹动画区域` — 引导 LLM 生成占位 div，但 simple 模式下应直接内联动画

## 修改方案

在 `buildSystemPrompt()` 中，当 `introGenerationMode === "simple"` 时，追加一段 `SIMPLE_INTRO_PROMPT` 覆盖说明，明确 simple 模式下的动画行为。这与现有的 `SINGLE_FILE_INTRO_PROMPT` 模式一致。

### 修改文件

**1. `packages/backend/src/agents/context.ts`**

- 新增 `SIMPLE_INTRO_PROMPT` 常量，内容：
  - 明确说明 simple 模式下**不要使用 `.animation-container` 空占位符**
  - 所有动画必须直接内联实现（CSS @keyframes / SVG / JS）
  - 禁止生成 `<div class="animation-container"></div>` 空占位（框架不会自动填充）
  - 介绍页的互动可视化应直接写在 HTML 中

- 修改 `buildSystemPrompt()` 函数：
  ```typescript
  if (introGenerationMode === "single-file") {
    prompt += SINGLE_FILE_INTRO_PROMPT;
  } else {
    prompt += SIMPLE_INTRO_PROMPT;
  }
  ```
  即：无 mode 参数或 `"simple"` 时都追加 `SIMPLE_INTRO_PROMPT`；`"single-file"` 时追加 `SINGLE_FILE_INTRO_PROMPT`。二者互斥。

**2. `packages/backend/src/agents/context.test.ts`**

- 新增测试：验证 `simple` 模式下系统提示词包含 `SIMPLE_INTRO_PROMPT` 的关键内容（如"不要使用 .animation-container 空占位符"）
- 新增测试：验证 `single-file` 模式下系统提示词包含 `SINGLE_FILE_INTRO_PROMPT` 的关键内容
- 新增测试：验证默认（无 mode 参数）行为等同于 simple 模式（包含 SIMPLE_INTRO_PROMPT 内容）

## 验证步骤

1. `cd packages/backend && npm test` — 确保 context 测试通过
2. `npm run build` — 全量编译
3. `cd packages/backend && npm run test:all` — 全量测试
