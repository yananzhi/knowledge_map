# Automatic Compact real acceptance

This fixture drives the production automatic compaction path using actual provider requests. The backend test covers automatic summary publication, immutable raw history, reopening and recall of four facts, and a successful normal response after disabling the setting. The UI test covers authenticated HTTP, the settings checkbox, a normal AgentFlow chat request, checkpoint persistence after refresh, and disabling the setting while a long history remains.

The configured local context window is deliberately set to 220,000 to exercise conservative byte pressure with a short, repetitive fixture. It is a test admission limit, not a statement about the provider's actual context window. The SDK still calls the selected real model. Credentials are read without migration writes from `KW_AUTO_COMPACT_CONFIG_SOURCE`, or the current user's installed application settings, selecting `OpenCode Go deepseek`. No key is stored in tracked files or printed. Each run creates a new temporary data root; the UI uses dedicated ports 3338 and 5338 and the project vendor Chromium runtime.

From `packages/backend`, with Node v20.19.1 and `CODEBUDDY_SAFE_DELETE_ENABLED=0`:

```powershell
$env:KW_AUTO_COMPACT_REAL='1'
node --import tsx --test src/test-real/session-auto-compact-real.test.ts
```

From `packages/frontend`, with the same Node and environment:

```powershell
node ../../node_modules/@playwright/test/cli.js test --config e2e/playwright-auto-compaction.config.ts
```

The default frontend Playwright config skips this test unless its isolated fixture environment is present. This case deliberately has no `recorded-responses.json`: the current `runRealCase` harness does not own automatic summary requests and session leases. Do not present these direct actual-provider executions as replay recordings. Mock tests remain supplemental; these tests do not cover every provider tokenizer, concurrent publication race, Electron packaging, or every mobile layout.

Run logs belong in `data/logs/`. Playwright emits a unique run directory there and closes its dedicated servers. Temporary data is retained as local diagnostic evidence and may contain the copied test connection; do not publish that directory.
