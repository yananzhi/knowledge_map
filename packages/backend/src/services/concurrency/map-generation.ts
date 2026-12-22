/**
 * Turn-scoped map generation guard (design §6). A turn captures the map
 * incarnation when it starts; after a whole-map revert bumps the incarnation,
 * any old turn that attempts a write is rejected even without a per-node CAS.
 * Reads remain allowed (the session can still view the reverted map).
 */
import { AsyncLocalStorage } from "node:async_hooks";

export interface MapTurnGenerationContext {
  readonly userId: string;
  readonly expectedMapIncarnation: number;
}

export class MapGenerationStaleError extends Error {
  readonly code = "MAP_GENERATION_STALE";
  readonly expected: number;
  readonly current: number;
  constructor(userId: string, expected: number, current: number) {
    super(
      `map generation changed for ${userId} (expected ${expected}, current ${current}); restart the turn before writing`,
    );
    this.name = "MapGenerationStaleError";
    this.expected = expected;
    this.current = current;
  }
}

const turnGenerationStore = new AsyncLocalStorage<MapTurnGenerationContext>();

export function runWithMapTurnGeneration<T>(
  context: MapTurnGenerationContext,
  fn: () => Promise<T>,
): Promise<T> {
  return turnGenerationStore.run(context, fn);
}

export function getMapTurnGenerationContext(): MapTurnGenerationContext | undefined {
  return turnGenerationStore.getStore();
}

/** Called inside the map writer critical section with the current incarnation. */
export function assertTurnMapGenerationCurrent(
  userId: string,
  currentIncarnation: number,
): void {
  const context = turnGenerationStore.getStore();
  if (!context || context.userId !== userId) return;
  if (context.expectedMapIncarnation !== currentIncarnation) {
    throw new MapGenerationStaleError(
      userId,
      context.expectedMapIncarnation,
      currentIncarnation,
    );
  }
}
