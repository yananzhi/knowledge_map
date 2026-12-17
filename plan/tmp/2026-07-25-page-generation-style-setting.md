# 页面生成风格设置 + 提示词条件化

## Context

消融实验确认第 5 项「内容要充实（3倍以上）」和第 1 项「互动可视化」是 output_tokens 爆炸的主因。优化实验（A/B/C/D 四版）确认 B 版性价比最优：-17% 生成时间、-9.3% output_tokens，质量基本不变。

用户决定：
1. 在 Settings 中新增「页面生成风格」选项，让用户选择示意图为主（默认）或动图为主
2. 两种风格对应不同的 item 1 和 item 5 提示词
3. **「3倍以上」永久移除**——不管选哪种风格，item 5 都不再要求 3 倍内容
4. 动图为主模式 item 5 配「互动元素」（不是「示意图」），与 item 1 的动画风格一致
5. UI 中动图为主选项需提示「生成时间较长」

## 提示词文本（精确）

### 示意图为主（diagram）— 默认，对应 B 版

```
1. **示意图**：用 SVG 或 CSS 绘制示意图来展示概念，静态图即可。使用 CSS 类名：animation-container 包裹示意图区域。

5. **内容简洁易懂**：每个章节用 2-3 段文字把概念讲清楚，配一个 example 或示意图。
```

### 动图为主（animation）— 对应原文 item 1 + 新 item 5

```
1. **互动可视化**：尽量加入图形界面、动图或可互动的动画来直观展示概念。优先使用纯 CSS 动画（@keyframes）、SVG 图形或简单的内联 JavaScript 交互。注意：动画可能有 bug，在页面上添加反馈提示，告诉用户"如果动画显示异常，可以在聊天框告诉我，我会修复"。使用 CSS 类名：animation-container 包裹动画区域，interactive 标记可互动元素。

5. **内容简洁易懂**：每个章节用 2-3 段文字把概念讲清楚，配一个 example 或互动元素。
```

### 不变的 item 2-4（两种风格共用）

```
2. **现实问题联系**：每个知识点都必须说明它解决现实中的什么问题，或者举出日常生活中人们常见的事物作为例子。把知识与用户能感知的现实场景联系起来——这是最好的学习方法。使用 <div class="real-world"> 包裹现实联系的段落。

3. **前置概念**：纯理论概念一定有需要先掌握的前置知识，必须列出"学习本节前，你需要先了解："，然后用 <ul class="prerequisites"> 列出前置概念。每个前置概念用简短的一句话说明它和当前知识的关系。

4. **反直觉之处**：如果知识点存在与日常直觉不符的地方，**必须**用 <div class="counter-intuitive"> 单独列出，并详细解释**为什么**反直觉。不能省略或一笔带过。
```

## 改动清单

### 1. Schema：`packages/shared/src/schemas/config.ts`

在 `ContentGenConfigSchema` 中新增字段：

```ts
export const ContentGenConfigSchema = z.object({
  intro_generation_mode: z.enum(["simple", "single-file"]).default("simple"),
  review_animation_mode: z.enum(["off", "auto", "always"]).default("auto"),
  page_generation_style: z.enum(["diagram", "animation"]).default("diagram"),  // 新增
});
```

### 2. 迁移：`packages/backend/src/services/migration/pure.ts`

在 `upgradeSingleConfigData` 中添加懒迁移（不需要递增 `CURRENT_DATA_VERSION`，因为 Zod `.default("diagram")` 已处理新用户，只需处理旧用户缺少该字段的情况）：

```ts
// Add page_generation_style if missing
const contentGen = result.content_gen as Record<string, unknown> | undefined;
if (contentGen && contentGen.page_generation_style === undefined) {
  contentGen.page_generation_style = "diagram";
}
```

注意：现有代码已有 `contentGen` 变量（line 147），需合并到同一处。

### 3. 提示词常量：`packages/backend/src/agents/context-prompts.ts`

将 BASE_SYSTEM_PROMPT 中 item 1 和 item 5 的硬编码文本替换为占位符，并新增两套条件文本：

**方案**：在 `context-prompts.ts` 中导出两套 item 1 + item 5 常量，BASE_SYSTEM_PROMPT 中 item 1 和 item 5 改为占位符 `{{PAGE_GEN_ITEM1}}` 和 `{{PAGE_GEN_ITEM5}}`，由 `buildSystemPrompt()` 在运行时替换。

具体改动：
- 新增导出常量 `INTRO_ITEMS_DIAGRAM`（示意图为主版 item 1 + item 5）
- 新增导出常量 `INTRO_ITEMS_ANIMATION`（动图为主版 item 1 + item 5）
- BASE_SYSTEM_PROMPT 中 item 1 改为 `{{PAGE_GEN_ITEM1}}`，item 5 改为 `{{PAGE_GEN_ITEM5}}`
- `buildSystemPrompt()` 中根据 `pageGenerationStyle` 参数做字符串替换

### 4. buildSystemPrompt 签名：`packages/backend/src/agents/context.ts`

扩展函数签名：

```ts
export function buildSystemPrompt(
  context: AgentContext,
  introGenerationMode?: "simple" | "single-file",
  reviewAnimationMode?: "off" | "auto" | "always",
  pageGenerationStyle?: "diagram" | "animation",  // 新增
): string {
```

在函数体中，组装 prompt 后做占位符替换：

```ts
const items = pageGenerationStyle === "animation"
  ? INTRO_ITEMS_ANIMATION
  : INTRO_ITEMS_DIAGRAM;  // 默认 diagram
prompt = prompt.replace("{{PAGE_GEN_ITEM1}}", items.item1);
prompt = prompt.replace("{{PAGE_GEN_ITEM5}}", items.item5);
```

### 5. AgentFlowInput：`packages/backend/src/agents/agent-flow.ts`

在 `AgentFlowInput` 接口中新增字段：

```ts
pageGenerationStyle?: "diagram" | "animation";
```

在 `runAgentFlow` 中传递给 `buildSystemPrompt`（line 236 和 line 336 两处）。

### 6. 路由解析：`packages/backend/src/routes/chat-send-routes.ts`

新增 resolver 函数：

```ts
async function resolvePageGenerationStyle(userId: string): Promise<"diagram" | "animation"> {
  try {
    const userConfig = await configService.readConfig(userId);
    return userConfig.content_gen?.page_generation_style ?? "diagram";
  } catch {
    return "diagram";
  }
}
```

在构建 `AgentFlowInput` 处（line 85-86 附近）传入：

```ts
pageGenerationStyle: await resolvePageGenerationStyle(userId),
```

### 7. 前端 API 类型：`packages/frontend/src/services/api/config.ts`

更新 `apiUpdateContentGen` 的参数类型，新增 `page_generation_style`。

### 8. Settings UI：`packages/frontend/src/components/SettingsPanel/SettingsPanel.tsx`

- 新增 state：`const [pageGenStyle, setPageGenStyle] = useState<"diagram" | "animation">("diagram");`
- 新增 handler：`handleSetPageGenStyle`
- 加载配置时读取 `content_gen.page_generation_style`
- 保存时同步：现有 `handleSetIntroMode` 和 `handleSetReviewMode` 的 `apiUpdateContentGen` 调用中需加入 `page_generation_style: pageGenStyle`
- UI 渲染：在 introGenMode 和 pageReview 之间新增按钮组，样式与现有按钮组一致

### 9. i18n：三个语言文件

**zh-CN**：
```json
"pageGenStyle": "页面生成风格",
"diagramStyle": "示意图为主",
"diagramStyleHint": "静态示意图 + 简洁内容，生成速度快",
"animationStyle": "动图为主",
"animationStyleHint": "互动动画 + 丰富交互，生成时间较长"
```

**zh-TW**：
```json
"pageGenStyle": "頁面生成風格",
"diagramStyle": "示意圖為主",
"diagramStyleHint": "靜態示意圖 + 簡潔內容，生成速度快",
"animationStyle": "動圖為主",
"animationStyleHint": "互動動畫 + 豐富交互，生成時間較長"
```

**en-US**：
```json
"pageGenStyle": "Page Generation Style",
"diagramStyle": "Diagram-focused",
"diagramStyleHint": "Static diagrams + concise content, faster generation",
"animationStyle": "Animation-focused",
"animationStyleHint": "Interactive animations + rich interactions, longer generation time"
```

### 10. 默认配置：`packages/backend/data/default/config.json`

在 `content_gen` 中新增 `"page_generation_style": "diagram"`。

## 不需要改的

- **不需要递增 CURRENT_DATA_VERSION（Zod default + 懒迁移足够）
- transport/api 路由（现有 PUT endpoint 已用 ContentGenConfigSchema 校验）
- config-service（updateContentGen 已用 safeParse）

## 验证步骤

1. 编译：shared → backend → frontend
2. smoke 测试：`node scripts/test.mjs smoke`
3. 手动验证：设置页显示新选项、切换风格后生成页面内容符合预期、两种模式均无「3倍以上」
4. 配置持久化：刷新后设置保留
5. 旧配置兼容：删除 page_generation_style 字段后重启，默认回退 diagram
