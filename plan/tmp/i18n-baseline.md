# i18n Migration Test Baseline

**Date**: 2026-07-11
**Node version**: v20.20.2

## Build Status

- `packages/shared`: PASS (tsc)
- `packages/backend`: PASS (tsc)
- `packages/frontend`: PASS (tsc + vite build, 999KB bundle)

## Test Results

### shared (`node scripts/test.mjs shared`)
- Test suites: 30
- Tests: 100
- Pass: 100
- Fail: 0
- Duration: ~1s

### frontend (`node scripts/test.mjs frontend`)
- Test files: 39
- Tests: 571 (569 passed, 2 skipped)
- Fail: 0
- Duration: ~75s

### backend — data-migrators (`node --import tsx --test src/services/data-migrators.test.ts`)
- Test suites: 16
- Tests: 56
- Pass: 56
- Fail: 0
- Duration: ~4.3s

## Changes Already Applied

1. `CURRENT_DATA_VERSION`: 7 → 8
2. `UserConfigSchema.language`: added `z.enum(["zh-CN", "zh-TW", "en-US"]).default("zh-CN")`
3. i18next + react-i18next installed in frontend
4. i18n infrastructure created at `packages/frontend/src/i18n/`
5. i18n import wired into `packages/frontend/src/index.tsx`
6. V7→V8 migrator added (adds language to config.json, stamps node _version to 8)
7. Lazy migration for language field added in `upgradeSingleConfigData`
