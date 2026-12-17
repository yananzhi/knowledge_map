# 长程任务端到端测试框架

跑 20 个真实长程任务（知识地图生成），用真实 LLM 跑完整全链路，自动评估任务异常 + 结果质量，数据目录保留供人工评审。

## 用法

```bash
# 列出所有用例
node scripts/long-task-e2e/runner.mjs list

# 跑全部（串行，可能数小时）
node scripts/long-task-e2e/runner.mjs run

# 跑指定用例
node scripts/long-task-e2e/runner.mjs run --only lt-01,lt-02

# 跑某类（basic / hierarchy / complex）
node scripts/long-task-e2e/runner.mjs run --category basic

# 查看上次汇总报告
node scripts/long-task-e2e/runner.mjs report

# 详细后端日志（排错用）
LT_E2E_VERBOSE=1 node scripts/long-task-e2e/runner.mjs run --only lt-01
```

## 前置条件

- Node v20.19.1（与 Electron 内置 Node 一致）
- `packages/shared` 已编译（`npm run build -w @knowledge-world/shared`）
- `packages/backend/src/test-cases/test-config.json` 配了 `real_llm`（讯飞 xopglm51）
- `packages/backend/guard.config.ini` 的 `llm_retry_max_attempts = 200`（扛 LLM 限流）

## 用例分类

| 类别 | 范围 | 考验点 |
|---|---|---|
| basic | lt-01~lt-07 | 基础多页生成 + 收敛 + 页面质量 |
| hierarchy | lt-08~lt-13 | planner parentId/拆分/嵌套层级逻辑 |
| complex | lt-14~lt-20 | dispatch_child 动画 / page:quiz 测验 / LaTeX 公式 |

## 单用例流程

每用例：起独立后端实例（DATA_DIR 隔离 + 动态端口 + 不配 auth）→ 造初始数据（map.json + config.json 含 batch_mode=true）→ POST /api/chat 发提示词 → 解析 SSE 批次事件 → SSE 断连自动转轮询 batch.json 兜底 → 四层评估 → 保留数据目录。

## 四层评估

1. **硬错误**：batch.status / planner 未 dispatch / stall break / review 不收敛 / finish_reason=other|length
2. **结构性**：节点数 / ID 合法性 / parent-child 一致 / 子任务状态分布 / styleSpec 透传
3. **内容性**：HTML 非空 / 含关键词 / （可选）Playwright 校验
4. **质量性**：人工评审（自动标注，不影响 pass/fail）

## 人工评审

跑完后数据目录保留在 `results/<caseId>/<userId>/`（map.json / nodes/ / tasks/ / traces/ / sessions/）。指向某用例数据目录启动服务看实际页面：

```bash
DATA_DIR=scripts/long-task-e2e/results/lt-01 PORT=3101 npx tsx packages/backend/src/index.ts
# 浏览器开 http://localhost:3101 ，userId 填 lt-01
```

汇总报告在 `results/INDEX.md`。

## 注意

- 真实 LLM 跑，每用例约 20-30 分钟（讯飞 429/502 限流重试拖慢）
- 20 个全量跑约 3-6 小时
- 录制回放不可行（长程任务跑几百轮、树状并发、每次不同），只能真实 LLM 跑
- 不破坏双模式：框架只在 server 模式（HTTP）跑
