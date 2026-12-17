# Test Baseline — 2026-07-05

## 整体结果

```
shared                 PASS       1.0s
backend                PASS       400.8s
frontend               PASS       86.9s
electron               PASS       1.3s
TOTAL                  PASS       490.0s
```

## 基线状态

- ✅ PASS: 全部 smoke 用例（shared / backend mock / frontend / electron 均全绿）
- ❌ FAIL: 0 个用例
- ⚠️ FLAKY: 0 个用例

## 说明

- 基线通过 `npm run build -w packages/shared && -w packages/backend && -w packages/frontend` 全量编译 + `node scripts/test.mjs smoke` 建立
- 由于全部 PASS，任何后续增量验证中出现的 FAIL 均视为回归，必须回退
- smoke 不含 real LLM 测试和 e2e 测试

## 增量验证对照

每次修复 10 个文件后跑 `node scripts/test.mjs smoke`，与上表对比。任何 FAIL = 回归。
