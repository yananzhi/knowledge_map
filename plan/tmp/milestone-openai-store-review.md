# Milestone Smoke — openai-responses 无状态模式(openai_store) + LearningPlanPanel 崩溃修复

日期:2026-08-24
任务:openai_store=false 注入装饰器(修 MUSE Spark Responses 协议多轮工具调用 400)+ 顺手修 smoke 阻塞的 LearningPlanPanel uncaught exception

## Smoke 结果(最终轮,plan/tmp/milestone-smoke-2.log)

```
执行时间:2026-08-24 ~17:40,总时长 522.0s
shared    PASS    1.4s
backend   PASS  416.5s
frontend  PASS  102.9s
electron  PASS  990ms
audit     PASS   186ms
TOTAL     PASS
```

新增测试用例(19 backend + 4 shared schema + 2 map version + 2 migrator + 9 frontend = 本任务净增约 21 例,全绿):

- backend provider-options-decorator.test.ts:9 例(store=false 注入/doGenerate/合并 anthropic.thinking/不覆盖已有 store/不可变/属性透传/返回值透传/无状态多次注入/真实 SDK model provider 不丢失)
- backend llm.test.ts:+6 例(responses+false 包装/缺省不包装/true 不包装/chat 不包装/anthropic+google 不包装)
- backend data-migrators.test.ts:+3 例(V11→V12 戳章/config 内容不动/idempotent)
- shared config.test.ts:+4 例(openai_store 缺省/接受 bool/拒绝非法/kw-llm round-trip)
- shared map.test.ts:版本断言 11→12 更新
- frontend SettingsPanel.openai-store.test.tsx:9 例(F1a/b/c 条件渲染/F2a/b/c payload/F3 回填/F4 连通性/F5 残留防护)
- frontend LearningPlanPanel.test.tsx:+1 例(undefined 详情不崩)

## Code Review 记录

⚠️ 说明:隔离 sub-agent 审查因工具环境故障连续两次返回空结果(ses_fccef257affe / ses_fccee81dcffe),
降级为主 agent 系统性自审。已覆盖 6 类风险,发现并修复 2 个真 bug:

| # | 类别 | 怀疑点 | TDD 结论 |
|---|---|---|---|
| 1 | 边界/一致性 | 装饰器 {...inner} spread 丢失真实 SDK model 的原型级属性(provider → undefined) | **真 bug 已修**:改为逐项显式透传 + satisfies 类型校验;新增真实 SDK 实例回归用例 |
| 2 | 状态转换 | enterAddFromPreset 绕过 handleProtocolChange,statelessMode 残留泄漏到 google/anthropic 配置 | **真 bug 已修**:preset 路径显式重置 + handleSave/handleTest 双协议守卫;新增 F5 回归用例 |
| 3 | 并发竞态 | (本任务外)LearningPlanPanel setDetail(undefined) 绕过 null 守卫致渲染崩溃,阻塞 smoke | **真 bug 已修**:?? null 源头防御 + == null 渲染守卫;BUG 用例红→绿后去前缀 |
| 4 | 异常路径 | zod 对非法 openai_store 类型(string/number)的拒绝 | 非 bug 缺口→已补测试(config.test.ts 拒绝用例) |
| 5 | 类型安全 | satisfies 后内联 brand 字段触发 excess property check | 已处理:Object.assign 挂 brand,tsc 通过 |
| 6 | 一致性 | CURRENT_DATA_VERSION bump 的全仓引用核对(list-models/.kw-llm/debug-routes/cross-func) | 非 bug:全部走常量或动态断言,无硬编码遗漏 |

## Flaky 记录

- ChatPanel "polling is cancelled when user switches to a different session":
  smoke 编排下偶发(基线第 2 次 smoke 失败一次),单独跑稳定通过(49/49)。
  证据:plan/tmp/baseline-smoke-2026-08-24.log vs `npx vitest run src/components/ChatPanel/ChatPanel.test.tsx`。
  按 skill 规则豁免全绿门槛并记录。最终轮 smoke 未复现。
- LearningPlanPanel uncaught exception:smoke 重负载下 2/3 复现,已按 bug 修复(见上表 #3),不再 flaky。

## 基线记录

首轮基线 smoke(TOTAL FAIL,frontend):失败项即上表 #3 的既有 bug + ChatPanel flaky,
均与本次改动无关(改动前已存在)。单独跑 frontend 63 files / 772 tests 全绿。

## 遗留事项

- ⚠️ 功能改动需手动验证:设置面板为 opengo(muse-spark-1.2-contributor, openai-responses)勾选
  「无状态模式」保存后,MUSE 多轮工具调用应不再报
  "No function call found for function call output"。
