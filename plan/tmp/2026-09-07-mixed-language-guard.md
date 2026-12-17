# 中英文混用治理：System Prompt 语言守则 + Guard 两级检查 + Review 清单

## Context
- 现象：生成页面出现"现实里 where 用到？"类叙述文本中英文混用。dev 无任何中英文混检逻辑（已 grep 确认）。
- 用户决策：语言守则正反例写进 **System Prompt**（接受代价：prompt hash 变化 → 54 录制 + 7 fixture 全量重录）。
- 复用既有两级模式：程序检查（通过即放行）→ 可疑则 LLM 终判（fail-open），同 domain-mismatch Tier2。

## 改动清单
1. `src/agents/language-guard.ts`（新建，<300 行）：
   - `stripNonNarrative(html)`：去 script/style/标签/LaTeX（$..$/$$..$$/\(..\)/\[..\]）/URL/code-pre 内容。
   - `findMixedLangSpans(text)`：`[A-Za-z]{2,}` token 且 ±12 字含 CJK → 可疑 span（单字母变量、`Q1` 类天然豁免），上限 10 个。
   - `checkMixedLanguageNarrative(html, {subjectId})`：english 学科直接 allow；无 span → allow；有 span → uncertain。
   - `judgeMixedLanguageWithLLM(spans, excerpt, llmConfig, modelOverride?)`：用户版严格规则 + few-shot，streamText（代理兼容），JSON `{has_issue}`，任何异常/解析失败 → allow。复用 `relevanceCheckMaxOutputTokens`（不新增 config 项，免迁移）。
2. `src/agents/guard.ts`：`guardMixedLanguage(html, subjectId, ctx)` helper（uncertain→judge，无 llmConfig 降级 allow）；接入 `guardCreateNode/guardUpdateNode/guardEditHtml/guardMergeNodes/guardAddIntermediateNode`（math 检查之后）。subject：create 取 parent_id/node_id 首段，edit/update 取 node_id 首段（复用 `extractSubjectFromNodeId`）。
3. `src/agents/context-prompts.ts`：HTML 内容规范后新增 `### 语言守则`（原则 + 例外 + 坏/好示例各 3 组，含用户原例）。
4. 工具描述各加一行指向语言守则（create_node/edit_html/update_node，hash-safe）。
5. `src/agents/sub-agent/review-spec.ts`：full-page + quiz 分支加语言审核清单（用户版严格规则浓缩）。
6. `src/agents/guided-learning-hash.test.ts`：更新 `HISTORICAL_ON_STATE_HASH` + 注释条目。
7. 测试：`src/agents/language-guard.test.ts`（TDD：BUG 复现→修复）；`84-language-mixed-review` mock case + `84-...-real.test.ts` 真机用例并录制。

## 关键文件
- prompt hash：`recording-model.ts:207`（systemPrompt 全文参与 → 必变）
- guard 上下文：`wrapTool.ts:122`（llmConfig/modelOverride 已透传，judge 录制/回放兼容）
- review prompt 不进 hash（可自由改）

## 验证步骤
1. `npx tsc --noEmit` + 新单测 + `node scripts/test.mjs smoke`
2. 隔离子 agent 复审（SSE/hash/打包/node-id）
3. `84` 真机录制通过
4. 后台重录 54 + 7 fixture → mixed-cache 全量 58 suites 全绿
