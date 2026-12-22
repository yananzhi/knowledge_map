/**
 * Concurrency mode switch (design §6 dual-track, §8 stages).
 *
 * "domain" (default after stage 4) enables the per-domain coordinator path and
 * startup disk normalization. "compat" is the explicit rollback switch:
 * set `KW_CONCURRENCY_MODE=compat` to retain legacy outer write-lock and
 * process-fallback semantics.
 */
export type ConcurrencyMode = "compat" | "domain";

const rootsRequiringCompatibility = new Set<string>();

/** The legacy global lock and domain locks must not be mixed in one backend process. */
export function setStartupCompatibility(rootKey: string, required: boolean): void {
  if (required) rootsRequiringCompatibility.add(rootKey);
  else rootsRequiringCompatibility.delete(rootKey);
}

export function getConcurrencyMode(): ConcurrencyMode {
  return process.env.KW_CONCURRENCY_MODE === "compat" || rootsRequiringCompatibility.size > 0 ? "compat" : "domain";
}

export function isDomainConcurrencyEnabled(): boolean {
  return getConcurrencyMode() === "domain";
}
