/**
 * Bounded exclusive gate for operations that read or mutate a Git working tree
 * (design §6: gate → Git commit lock). Different repositories do not contend;
 * the same repository is serialized with a bounded wait so a stuck snapshot or
 * revert cannot block chat turns forever.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import path from "node:path";
import { SessionTurnRegistry } from "./session-turn-registry.js";

export const GIT_WORKSPACE_GATE_TIMEOUT_MS = 30_000;

const gateRegistry = new SessionTurnRegistry();
/** Reentrant per async flow: callbacks under a held gate (e.g. revert's
 *  beforeRevert note protection) may call another gated Git helper. */
const heldGateKeys = new AsyncLocalStorage<ReadonlySet<string>>();

function repositoryKey(repositoryDir: string): string {
  const resolved = path.resolve(repositoryDir);
  return process.platform === "win32" ? resolved.toLocaleLowerCase("en-US") : resolved;
}

export interface GitGateOptions {
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
}

export async function withGitWorkspaceGate<T>(
  repositoryDir: string,
  fn: () => Promise<T>,
  opts?: GitGateOptions,
): Promise<T> {
  const key = repositoryKey(repositoryDir);
  const held = heldGateKeys.getStore();
  if (held?.has(key)) return fn();
  const lease = await gateRegistry.acquire({
    userId: "git-workspace",
    sessionId: key,
    timeoutMs: opts?.timeoutMs ?? GIT_WORKSPACE_GATE_TIMEOUT_MS,
    ...(opts?.signal ? { signal: opts.signal } : {}),
  });
  try {
    const next = new Set(held ?? []);
    next.add(key);
    return await heldGateKeys.run(next, fn);
  } finally {
    lease.release();
  }
}

/** Test/diagnostic view: is the repository gate currently held? */
export function gitWorkspaceGateState(repositoryDir: string): {
  readonly held: boolean;
  readonly queueLength: number;
} {
  const state = gateRegistry.state("git-workspace", repositoryKey(repositoryDir));
  return { held: state.holder !== null, queueLength: state.queueLength };
}
