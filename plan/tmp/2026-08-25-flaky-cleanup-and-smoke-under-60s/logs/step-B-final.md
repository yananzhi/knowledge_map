# Step B-Final — Smoke ≤60s Acceptance

- 时间：2026-08-27
- 分支：refactor/smoke-tests

## 交付物

| 文件 | 说明 |
|---|---|
| `scripts/smoke.manifest.json` | Smoke 圈清单（backend 134 文件 + frontend 27 文件） |
| `scripts/test.mjs` | 支持 `smoke` / `smoke-slow` / `pre-commit` / `backend:manifest` / `frontend:manifest` 等 target |
| `packages/backend/scripts/run-tests.ts` | 新增 `--scope manifest` 和 `--scope mock-slow` |
| `scripts/measure-test-times.mjs` | 串行计时脚本（3 轮/文件，输出 timing.csv） |
| `scripts/flaky-detect.mjs` | Flaky 检测脚本（支持断点续跑） |
| `plan/.../artifacts/timing.csv` | 232 个测试文件的串行计时数据 |

## 验收结果

### Smoke 5 连发（并发 2）

| Run | shared | backend:manifest | frontend:manifest | electron | audit | TOTAL |
|---|---|---|---|---|---|---|
| 1 | 0.94s | 39.4s | 9.5s | 0.40s | 0.03s | **50.3s** PASS |
| 2 | 0.97s | 39.5s | 9.4s | 0.41s | 0.03s | **50.3s** PASS |
| 3 | 0.92s | 38.9s | 9.7s | 0.42s | 0.03s | **49.9s** PASS |
| 4 | 0.94s | 39.6s | 9.7s | 0.42s | 0.03s | **50.7s** PASS |
| 5 | 0.93s | 39.4s | 9.6s | 0.41s | 0.03s | **50.5s** PASS |

- 5/5 PASS，wall time ∈ [49.9, 50.7]s，全部在 [50, 60]s 范围内
- 比原 smoke（~90s）提速约 44%

### 合集恒等式

- Backend: 134 (manifest) + 31 (slow) = 165 (全量) ✓
- Frontend: 27 (manifest) + 40 (slow) = 67 (全量) ✓
- Manifest 条目全部命中磁盘文件，0 未命中

### Mutation 测试

- 注入 `throw new Error("MUTATION")` 到 `guard-config.test.ts`
- `node scripts/test.mjs smoke` → FAIL（backend:manifest 失败）
- 恢复后 → PASS

### 三套件关系

- `Smoke` = manifest 内快用例（~50s，开发时快速反馈）
- `Smoke Slow` = 全量 − manifest（~40s，慢用例）
- `Pre-Commit` = Smoke ∪ Smoke Slow = 全量 mock 用例（~90s，提交前全量验证）

## 额外修复

在 B5 验收过程中发现并修复了一个额外的 flaky 测试：

- `packages/shared/src/schemas/chat.ts` — `generateMessageId()` 仅用毫秒精度时间戳，在快速连续追加 100 条消息时 ID 碰撞导致 `appendOrUpdateMessage` 替换而非新增。追加进程级计数器保证唯一。

## 结论

Phase B 验收通过。任务完成。
