import { before, after } from "node:test";

/**
 * Pin a legacy unit-test file to compat concurrency semantics. Used by old
 * raw tool/subagent mock tests that assert pre-domain behavior without an
 * Agent turn observation context; domain behavior is covered by stage2/E2/E4
 * tests. Restores the environment after the file's tests complete.
 */
export function pinCompatConcurrencyMode(): void {
  const previous = process.env.KW_CONCURRENCY_MODE;
  before(() => {
    process.env.KW_CONCURRENCY_MODE = "compat";
  });
  after(() => {
    if (previous === undefined) delete process.env.KW_CONCURRENCY_MODE;
    else process.env.KW_CONCURRENCY_MODE = previous;
  });
}
