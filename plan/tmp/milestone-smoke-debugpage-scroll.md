# Milestone Smoke Log — DebugPage 滚动容器修复

- 执行时间：2026-08-14 09:13（Node v20.19.1）
- 命令：`node scripts/test.mjs smoke`
- 结果：**全绿 PASS**（shared 1.9s / backend 426.8s / frontend 101.2s / electron 1.4s / audit 413ms，总计 531.7s）

## 本任务变更

- `packages/frontend/src/pages/DebugPage.tsx` — `Shell` 根 div 样式由 `minHeight: "100vh"`
  改为 `boxSizing: "border-box", height: "100vh", overflowY: "auto"`。
  根因：`index.css:1` 全局 `html,body,#root{height:100%;overflow:hidden}`，DebugPage 独立于
  主 Layout 直接渲染进 `#root`，原 Shell 无滚动容器导致高内容被裁。
- `packages/frontend/src/pages/DebugPage.test.tsx` — 新增（8 用例）。

## 子 agent 代码复查（隔离子上下文）

怀疑点数：13（覆盖 6 个高风险类别各 ≥1）

| # | 类别 | 结论 |
|---|---|---|
| S1 | 边界（box-sizing+padding） | 非 bug → 转回归用例 |
| S2 | 边界（移动端 100vh vs safe-area） | 既有问题，非本次引入，jsdom 无法 TDD，建议后续 100dvh 加固 |
| S3 | 边界（20 个 turn 高内容） | 非 bug → 转回归用例 |
| S4 | 异常（poll 全失败） | 非 bug → 转回归用例 |
| S5 | 异常（llmConfig 失败被吞） | 非 bug → 转回归用例 |
| S6 | 异常（无 token） | 非 bug → 转回归用例 |
| S7 | 类型安全 | 无问题（纯 CSSProperties） |
| S8 | 类型安全/可维护（RTL 选择器） | 非产品 bug，仅风格提示 |
| S9 | 状态迁移（poll+now 定时器生命周期/卸载清理） | 非 bug → 转回归用例 |
| S10 | 并发（异步 poll 竞态） | 既有问题（DebugPage.tsx:102-125），超出本修复范围，未动 |
| S11 | 并发（StrictMode 双效应） | 非 bug（React 清理正常） |
| S12 | 一致性（mock 模式/内联样式） | 非 bug |
| S13 | 一致性（测试结构真实坑） | **真实修复（测试侧）**：hoist beforeEach + `mockReset()` 清遗留 once-队列 |

结论：`DebugPage.tsx` 修复正确，无需改动；子 agent 将测试文件重构为 8 用例并修复 S13 测试结构问题。

## 最终验证

- `DebugPage.test.tsx`：8/8 通过
- 全量 smoke：5/5 suite PASS（frontend 53 文件 662 用例通过）
- 无 flaky 用例

## 手动验证建议

打开 `/debug?token=...`，使批次/运行中 turn 增多后，页面应可垂直滚动到底部。
