# LaTeX 双斜杠 (`\\times`/`\\pi`) 渲染修复

## Context
2026-09-07 聊天框出现未渲染公式（复制得 `C=2timespitimesr`）。
根因：LLM 在非 JSON 上下文（聊天正文、HTML 入参解析后）输出 JSON 转义风格的
双斜杠 `\\times`/`\\pi`，KaTeX 把 `\\` 当换行，命令失效。
证据：`packages/backend/data/default/llm-raw-logs/s_20260907_105714_980_0002-系统学习圆：四站通关计划.log:5124,5126`
（`$C = 2 \\times \\pi \\times r$`，纯文本日志，所见即原文）；
落盘会话 `chat-sessions/s_20260907_105714_980_0002.json:258` 一致。
旧修复（`\(...\)` 归一化 / HTML KaTeX auto-render / 错题本感知渲染）均未覆盖本 case。

## 改动清单（2 新增 + 5 修改，未提交）
- 新增 `packages/shared/src/latex.ts`：`collapseDoubleBackslashLatex`，白名单正则
  只收敛 `\\` + 已知命令（times/pi/div/cdot/frac/sqrt/pm/leq/geq/neq/infty/approx/
  cdots/Delta/Sigma/theta/alpha/beta/gamma），真换行（`\\` + 空格）与 `\n` 不动；
  终止条件用 `(?![A-Za-z])`（review 指出 `\b` 会放过 `\\pi2` 类，已修正）。
- `packages/shared/src/index.ts`：导出 latex。
- `packages/frontend/src/components/ChatPanel/MessageContent.tsx`：code-stash 之后
  归一化（代码块不受影响）；存量坏消息发版后自动显示正常。
- `packages/backend/src/agents/html-templates.ts`：`buildHtmlDocument` /
  `buildVizHtmlDocument` 入口归一化（覆盖全部新页面写入路径，含完整文档透传）。
- 测试：`shared/src/latex.test.ts`（7）、`MessageContent.latex-delims.test.tsx`（+3）、
  `agents/html-utils.test.ts`（+4，含 viz 路径）。

## 验证
- TDD：前端失败测试复现出与用户粘贴逐字节一致的 `C=2timespitimesr` /
  `2times3.14times2=12.56`，修后转绿；`BUG:` 前缀已按惯例翻为期望命名。
- 全量编译 shared→backend→frontend 通过；`node scripts/test.mjs smoke` 全绿（100s）。
- 隔离子 agent review：PASS（1 major 已修：`\b`→`(?![A-Za-z])`；4 minor 接受/记录：
  后端 `<pre>`/`<code>` 无 stash、body 内 `<script>` 极端序列、title 不归一化、
  viz/行间覆盖已补测试）。

## 有意不做的
- 提示词加行：确定性修复已保证渲染正确；改 BASE 会使全部 recorded-responses
  hash 失效 + hash 守护测试需更新，收益仅为“源头少写双斜杠”，延期。
- 存量坏面积页落盘数据：展示层（聊天）自动修好；页面 HTML 存量需数据修复，
  另起活。
- WrongbookViewer 同类归一化：超出本次范围（聊天框+新页面），后续一行接入即可。

## 附：2026-09-07 `test.mjs all` 事故记录
- `all` = smoke + backend real（mixed-cache-test）。结果：smoke 系全 PASS，
  backend:real 47 fail / 15 pass / 2 skip。
- 47 fail 与本次改动无关：失败用例平均 <1s、无真实 LLM roundtrip（trace 全是
  `mock-model` 空回放）；且本次改动不在 hash 输入内（prompt/tools/guard/
  loopbreaker 均未动，hash 守护测试全程绿色），clean tree 下行为一致。
- 真因是 HEAD 录制即已过期：如 02 用例录制 hash 为 2026-07 的 `1004e72b`，
  当前为 `4311730a`，故全部走 live-LLM 路径；而本环境 live 端点返回空/
  退化输出，测试速败。
- **破坏性发现**：`all` 运行把 54 个 `recorded-responses.json` 好录制覆盖为空
  rounds 占位（`57 files changed, 5389 deletions`，mtime 12:38 = 本次运行），
  与文档“fail/error 时不保存”矛盾——断言失败（未抛错）仍会保存 gutted 录制，
  且 mixed-cache 下次会永远回放该空占位（自 perpetuating）。
  已用 `git checkout -- packages/backend/src/test-cases/` 恢复 54 个文件，
  并删除运行顺手新建的 2 个未验证录制
 （ask-user-choice、ask-user-quiz-no-timeout）。终态 `git status` 仅剩本次
  7 个文件。
- 教训：在 live 端点不可靠时**不要跑 `all` / `backend:real`**（会破坏录制）；
  如需重录，用 `test:real:record` 定点单用例 + 事前确认端点健康。
