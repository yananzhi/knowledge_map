/**
 * P0-4：真实 LLM 的**写盘模式**默认串行。
 *
 * 背景（见 plan/tmp/2026-09-21-llm-record-replay-reform.md §1.4）：`npm run test:real:record`
 * 走 `node --test` 默认并发，M13 实测 8 个回放失败里 7 个是并发录制污染——同一用例/相邻用例
 * 同时打真机并写盘时录制不保真，必须串行。
 *
 * 哪些模式写盘：只有 `force-real-and-record`（覆盖录制）与 `refresh`（更新 prompt_hash/sidecar）。
 * `mixed-cache-test` 自 P0-1 起不写盘、`only-cached`/`force-real` 也不写盘 ⇒ 它们无需串行。
 *
 * 显式传了 `--test-concurrency` 就尊重用户选择（逃生门，便于排障）。
 */
export function resolveEffectiveConcurrency(
  scope: string,
  realMode: string | undefined,
  requestedConcurrency: number | undefined,
): number | undefined {
  if (requestedConcurrency !== undefined) return requestedConcurrency;
  const isWritingMode = realMode === "force-real-and-record" || realMode === "refresh";
  // 真机分流 scope（real:replay / real:live）与 real 同源，写盘保护必须一并生效——
  // 只认 "real" 会让 `--scope real:replay --real-mode refresh` 丢掉串行 → 并发写录制不保真。
  const isRealScope = scope === "real" || scope === "real:replay" || scope === "real:live";
  return isRealScope && isWritingMode ? 1 : undefined;
}
