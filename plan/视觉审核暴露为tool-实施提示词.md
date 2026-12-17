# 视觉审核暴露为 LLM Tool —— 实施提示词（将来用）

> 使用方法：将来要做时，把「提示词正文」整段贴给 Agent（新开 session 也行，自带全部上下文）。
> 生成于 2026-10-10。开工前先对一下文件路径有没有漂移（以仓库现状为准）。

---

## 提示词正文

# 任务：把截图视觉审核暴露为 LLM 可调用的 Tool

## 1. 背景

- 截图视觉审核（Visual Review）目前是**代码编排的后置钩子**，不是 tool：页面生成/改写完成后由后端自动触发，LLM 手里没有这个工具，用户在聊天框说"检查一下 XX 页面"时模型只能回答"没有这个工具"。
- 设计文档 `plan/tmp/2026-10-05-截图视觉审核-实现设计方案.md` §17 曾明确**否决工具形态**，理由两条：
  1. **触发不可控**：模型可能每轮自发调用；
  2. **成本不可控**：每次调用 = N 张截图 + 一次视觉 LLM（critic）调用。
- 本任务就是要在**正面解决这两条否决理由**的前提下，把审核暴露为 tool。解决不了 → 停下来汇报，不要硬上。

## 2. 目标

用户在聊天框说"检查/审核一下 XX 页面"，模型能调用新 tool（暂定名 `review_page_visual`）对指定页面跑一次视觉审核，并把文本结论返回给用户。**不改页面也能触发**（与后置钩子互补：钩子管"写完自动审"，tool 管"用户点名审"）。

## 3. 非目标

- 不做"页面查看器上的审核按钮"（那是方案 B，另一件事）。
- 不改截图管线（`capture/*`）和 critic prompt，只复用。
- 不改后置钩子的现有行为（它继续自动跑）。

## 4. 前置阅读（动手前必须读完）

1. `plan/tmp/2026-10-05-截图视觉审核-实现设计方案.md` 的 §5（管线）、§8（critic）、§17（工具形态否决讨论全文）。
2. `packages/backend/src/agents/visual-review/pipeline/run-visual-review.ts`（管线唯一入口，复用它，不要复制截图逻辑）。
3. `packages/backend/src/agents/visual-review/pipeline/hook.ts`（决策函数 + 文案）、`build-hook.ts`（组装逻辑）、`../browser-availability.ts`（两层失败分类）。
4. `packages/backend/src/agents/visual-review/critic/critic-llm.ts`（能力门：`vision === true` 才跑，fail-closed）。
5. 现有 tool 写法范例：`packages/backend/src/agents/tools/html-tools.ts`（注册形态）、`tools/index.ts`（注册表）、`tools/context.ts`（tool 上下文里能拿到什么：userId / dataDir / configService）。
6. `packages/backend/src/agents/tools/tool-order-snapshot.test.ts`（加 tool 必炸这个快照，预期内，评审 diff 后更新）。

## 5. 功能需求

### 5.1 工具契约

- Tool 名：`review_page_visual`（暂定，可改，见 §8 决策 1）。
- description 必须写死触发场景："**仅当用户明确要求检查/审核/看页面渲染效果时调用；禁止每轮自发调用；禁止对未写盘的页面调用**"。
- inputSchema：`{ nodeId: string（必填）, focus?: string（用户关心的侧重，如"公式有没有渲染"） }`。
- 输出（tool result，纯文本，不含图片）：
  - `verdict`：`pass | issues-found | skipped | degraded`
  - `findings`：结论列表（只给文本，**严禁回传 base64/图片**——见 §6.2）
  - `reportPath`：`_visual_review.json` 落盘路径（相对 dataDir）
  - skipped / degraded 时必须带中文原因 + 修复指引（复用现有文案，不要重写一套）。

### 5.2 回应"触发不可控"（否决理由 1）

1. **三层门禁**（设计文档原话，之前因非工具形态没做，现在补回来）：
   - `visual_review_mode === "off"` 时：tool **不装载**（模型在 tool list 里看不到它）；
   - 提示词无痕：off 时 system prompt 里不得出现该 tool 的任何字样（写单测锁死）；
   - 不启 chromium：off 时任何调用路径不得触发浏览器（browser 探针不跑）。
2. **冷却/去重**：同一 nodeId 在 N 分钟（默认 10，可配，见 §8 决策 2）内重复调用 → 直接返回已落盘的 `_visual_review.json` 结论，不重跑截图；后置钩子刚跑过的页面同样命中此缓存（与钩子互斥，杜绝一次改动审两遍）。
3. description 约束见 §5.1（一次调用只审一页；nodeId 不在当前地图里 → 返回明确错误让模型先跟用户确认，不要猜）。

### 5.3 回应"成本不可控"（否决理由 2）

1. 全量复用现有能力门：critic 模型 `vision !== true` → fail-closed 跳过并说明原因（绝不静默"通过"）。
2. 单次调用截图/拼图上限沿用管线现有上限，不得为 tool 开大口子。
3. **Tool 只审不修**：返回结论后，修的动作由模型用现有 `edit_html` 自行完成（职责干净；修完后置钩子还会自动审一遍，形成闭环）。
4. description 里要求模型"修完不要反复调 tool 复查，最多复查 1 次"（每会话硬上限见 §8 决策 3，默认不做）。

### 5.4 可观测与落盘

- 每次真实执行（非缓存命中）走现有 `runVisualReview` 全链路：截图 → critic → 落盘 `_visual_review.json` → 写 trace。
- 缓存命中也要写 trace（标记 cache-hit），方便排查"为什么没重审"。

## 6. 架构约束（红线）

1. **只复用、不复制**：tool handler 是薄封装，核心逻辑必须调现有 `runVisualReview`；复制截图/critic 代码一律不接受。
2. **上下文隔离不回归**：现有硬约束——截图走独立 critic 调用的 user message，不得挂到 chat-sessions 消息上（`context-isolation.test.ts` 锁死）；tool result 只回文本结论，图片永不进主上下文。
3. **双模式不可互伤**：`tools/` 是 desktop / server 共享层，改完双模式验证（见 CLAUDE.md「双模式不可互伤」与「编码红线」）。
4. 类型安全：无 `any`；中文双引号禁在双引号字符串里；其余遵守 CLAUDE.md 编码规范。

## 7. 测试要求（TDD，先红后绿）

1. 单测（mock，不启真浏览器，用现有 fake/注入点）：
   - off 时 tool 不装载 + 提示词无痕（仿现有门禁测试写法）；
   - 冷却命中：第二次调用不触发截图，返回缓存结论；
   - 与钩子互斥：钩子刚写过报告 → tool 直接读缓存；
   - fail-closed：critic 无 vision / 无浏览器 → verdict 落到 skipped/degraded 且带中文原因，绝不 pass；
   - 非法 nodeId → 明确错误。
2. `test-cases` mock 用例：用户说"检查一下 XX 页面" → transcript 里出现 tool 调用 → result 结构断言。
3. **`test-real` 真机用例（必须）**：按 CLAUDE.md「Agent 改动的端到端验证」——新增 tool 必须有真实 LLM 用例证明模型真会调、调得对；跑 `test:real:record` 生成录制。
4. 更新 `tool-order-snapshot` 快照（先确认 diff 只有新增项）。
5. 回归：`node scripts/test.mjs smoke` 全绿（改共享层/多文件则跑 pre-commit）；本机用 Node v20.19.1 跑（见 CLAUDE.md「开发环境与生产环境版本要求」，不要信 PATH 默认的 node）。

## 8. 开放问题（动手前先定，拿不准就问用户）

1. Tool 名终定（`review_page_visual` vs `check_page_visual`…）。
2. 冷却时长 N（默认 10 分钟）放不放到 config.json 可配？
3. 每会话调用次数上限要不要（默认不要）？
4. `review_animation_mode === "off"` 时 tool 装不装载？（后置钩子是连带停用；tool 侧建议：只审不修所以不受影响——待拍板）

## 9. 验收标准

- [ ] 聊天框"检查一下 XX 页面" → 模型调 tool → 返回 verdict + findings；页面无改动也触发。
- [ ] `visual_review_mode = off` → tool list 里无此 tool，提示词里无字样。
- [ ] 10 分钟内复调 → cache-hit，无新截图（看 trace / 落盘时间戳）。
- [ ] 无 vision 模型 / 无浏览器 → 中文原因 + 指引，不报 pass。
- [ ] tool result 里无 base64/图片；context-isolation 用例全绿。
- [ ] smoke（或 pre-commit）全绿 + test-real 新用例有录制。

## 10. 交付

- 代码 + 测试 + 录制；设计文档 §17 追加"工具形态二期"小节（本次决策 + 与一期否决的对应关系）；commit message 按仓库规范带测试标签。
