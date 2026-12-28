# HTML 校验正式修复与现场回归

## Context

用户要求用接近现场的用例先复现、提出假设、修复和复验。当前 dev/运行环境基线 5e21aed7。81103b04 的视觉修复已经执行，但 HTML 后置校验未接入修复，always 提示词丢失 intent 要求，横幅累积旧错误。此次修改正式业务源码，不使用实验 loader。

## 假设与实验

1. always 页面审核与视觉声明互斥导致生成/校验要求不一致。用相同配置拼装提示词，先红后绿。
2. 后置校验只改已结束的 systemPrompt，不能驱动编辑。通过正常 run1→html-authoring→run2 建页、连续六次编辑以及审核后再次修改，断言修复工具确实执行、Chromium 复验在 done 前通过。
3. 固定 3 秒等待 load 被外部数学脚本拖慢。对真实页面副本测 3/5/10/20/30 秒并记录未完成请求；另用本地延迟脚本构造可重复故障，验证延迟渲染完成后才检查，永不加载时保留诚实超时。
4. 警告按来源/节点/文件替换；成功只清除同来源记录。桌面/移动共用组件均覆盖，HTTP/IPC 共用分发验证。

## 正式改动

- variants.ts：声明要求独立于 always-review，缺省与校验统一按 auto。
- validate-html.ts：按测量调整有界等待、传播取消、区分加载超时；保留真实 DOM/JS 检查。
- 独立 HTML 校验编排与修复器：使用现有 read/edit 工具、观察与 quiz 守卫；最多两轮，内容不变即停，修后真 Chromium 复验；按节点/绑定文件/内容指纹在当前 turn 去重。
- agent-flow.ts：接入正式编排，视觉修改后确认最终 HTML；HTML 成功清理原有 _validation.json，失败保留既有报告格式。
- transport/ChatPanel：透传来源、文件、终态，更新对应警告。

## 端到端验收

| 场景 | 断言与边界 |
| --- | --- |
| 接近现场的无 id SVG 容器 | 初检失败→真实 LLM search/read/edit→Chromium 通过；SVG/标题/head 不变，done 前确定；验证完整 executeAgentFlow，故意注入漏属性保证可重复 |
| 真实 LLM 聊天编辑 | 标题修改走正常工具，缺属性修复在后处理执行，报告 fixed；不靠模型自述判断通过 |
| 同页六次编辑 | 六次写入成功、终态初检一次、修后必要复验一次 |
| 视觉审核再次修改 | 最终内容有变则重检，不能复用旧版本通过结果 |
| 关闭/删除/quiz/取消/浏览器不可用/无变化 | 关闭不强求 intent；删除不重建；quiz 不自动改；取消抛出；浏览器缺失不让 LLM 修；无变化不空转 |
| 延迟/永不完成的脚本 | 能等待实际渲染；超预算诚实失败而不是假通过 |
| UI 来源隔离 | HTML 成功清理 HTML 旧错误，视觉与其他节点保留，无重复横幅；桌面/移动均测 |

## 验证步骤

先运行新增回归并保留失败日志，再改正式实现。Node 固定 v20.19.1；全部长测试输出保存 data/logs/html-validation-fix。完成定向、真实 Chromium、真实 LLM、shared/backend/frontend 编译、smoke/pre-commit。未获提交指令，不 commit/push/同步运行工作树。

## 实际结果

全部实验使用 Node v20.19.1，正式源码直接执行；没有 loader 或进程内替换。截至修复验收结束，原部署仍为 5e21aed7；下面记录的是提交与部署前的实验结果。

| 实验 | 结果与证据 |
| --- | --- |
| 对旧部署运行同一组建页/连续编辑/配置回归 | 3/3 按预期失败，建页实际成功但缺属性未被修复。`data/logs/html-validation-fix/baseline-flow.log` |
| 初始三秒上限 | 本地 async 公式脚本延迟 4.2 秒，旧实现稳定超时；新实现等待后能检查脚本动态插入的无 id SVG 容器。`red-backend.log` / `green-final-30s.log` |
| 第一轮延长至十五秒 | 代码默认值被 guard.config.ini 的三秒覆盖，第一次复测仍红；同步配置后慢脚本通过。真实 CDN 短暂失败引出下一轮依赖重试。 |
| 依赖重试与总预算 | 首次 503→重试。两次各延迟八秒的用例在十五秒预算下失败，三十秒预算下通过，实测 17.43 秒；从中间失败加载产生的 JS 错误不污染成功重载结果。`red-network-budget-15s.log` / `green-final-30s.log` |
| 永久依赖失败/永不结束/取消 | 超预算或依赖仍不可达如实失败，不让模型改页面；取消立即传播。三十秒为总加载预算，重试最多一次，不是每次重试再等三十秒。 |
| 正常建页、六次主编辑、视觉修改终态 | 正式 run1→html-authoring→run2；六次写入成功；主编辑终态检查一次，修后复验一次。视觉再次改坏时另做必要初检/修后复验，共四次 Chromium 检查，最终仅一份 HTML 事件，早于 done。 |
| 真实 LLM 聊天全流程 | 主模型真实编辑标题，夹具保持缺属性故障，真实模型 search_html→edit_html 修复，Chromium 通过，fixed 在 done 前。模型 huanwel-chatgpt / gpt-6.1-sol；录制已保存，最终三十秒版本回放通过。`real-2.log` / `replay-30s.log` |
| 实际页面副本 | gr-metric-coords 原页复制到独立数据，真实模型补声明；SVG 与 head 逐字保持。修复副本最终复验通过（6.964 秒）。原 new-relativity-overview 连续三次通过（3.941/3.782/4.656 秒），一次确实触发依赖重试。原用户页面 hash 前后相同。`actual-recheck-result.json` |
| 前端组件/共享传输 | 72/72 通过；两种布局成功清除本来源旧错误，其他节点、文件、视觉报告保留。 |
| Playwright 真后端真 LLM | 桌面 1.6 分钟通过，手机 2.1 分钟通过。仅向真实聊天 SSE 前置一条旧错误作为夹具；请求、编辑、校验和最终事件均来自正式 Fastify 与真实 LLM。手机第一次选择器误用“聊天”，按产品实际名称“对话”修正后通过；产品代码未因此修改。`ui-e2e-1.log` / `ui-e2e-mobile.log` |
| 编译和回归 | shared/backend/frontend 编译通过；Smoke 全绿（41.7 秒）；Pre-Commit 全绿（284.8 秒）；最终定向后端 38/38 通过。第一次 Pre-Commit 抓到两条锁死旧写法/错误互斥的静态测试，已替换为实际行为覆盖，完整重跑通过。 |

原始日志统一保存在 `data/logs/html-validation-fix/`（gitignored），真实回放在 `packages/backend/src/test-cases/html-validation-repair/recorded-responses.json`。首次真实测试使用旧 test-config 的连接时订阅已过期；改用已配置的 huanwel-chatgpt，通过临时 TEST_REAL_CONFIG_PATH 注入，不改共享测试配置或桌面配置。

### 重现命令

配置 Node v20.19.1、工作正常的 `packages/backend/src/test-cases/test-config.json`（或临时 `TEST_REAL_CONFIG_PATH`），并按 shared→backend→frontend 编译。浏览器运行时使用 vendor/ms-playwright。

```powershell
$env:CODEBUDDY_SAFE_DELETE_ENABLED = '0'
$n20 = "$env:LOCALAPPDATA\nvm\v20.19.1\node.exe"
& $n20 --import tsx --test --test-concurrency=1 packages/backend/src/agents/agent-flow.html-validation.test.ts packages/backend/src/agents/validate-html.test.ts packages/backend/src/agents/html-validation-session.test.ts
$env:TEST_REAL_MODE = 'force-real-and-record'
& $n20 --import tsx --test packages/backend/src/test-real/html-validation-repair-real.test.ts
$env:PLAYWRIGHT_BROWSERS_PATH = "$PWD/vendor/ms-playwright"
# 确保 PATH 首位也是 Node v20.19.1，供 Playwright 启动隔离服务。
$env:PATH = "$env:LOCALAPPDATA\nvm\v20.19.1;$env:PATH"
& $n20 node_modules/@playwright/test/cli.js test --config packages/frontend/e2e/html-validation-playwright.config.ts
```

独立 Playwright 配置会自动创建两位测试用户、启动仅监听 127.0.0.1:7517 的真实后端并服务当前前端构建，结束时停止服务；不访问 5175 或用户生产数据。亦可显式传 KW_HTML_VALIDATION_UI_URL 指向已准备好的隔离服务。该启动夹具已单独启动并以 /api/health 验证。
