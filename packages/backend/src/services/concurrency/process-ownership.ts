/**
 * Cross-process exclusive ownership of one physical DATA_DIR (design §3.1).
 *
 * One owning process per data root: the ownership directory is created with an
 * atomic `mkdir` and holds an `owner.json` with pid + random token. A live
 * holder's directory is never deleted or taken over. A dead holder's directory
 * is reclaimed only via an atomic `rename` of the whole directory to a unique
 * tombstone, so two contenders racing to reclaim resolve to exactly one winner.
 *
 * The OS releases nothing on process exit (a directory has no lock handle), so
 * clean shutdown removes its own directory; a hard kill leaves a stale record
 * whose pid is no longer alive and is reclaimed on the next startup.
 */
import fs from "node:fs";
import fse from "fs-extra";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { AlreadyOwnedError } from "./errors.js";
import { resolveDataRoot } from "./scope-key.js";

export const CONCURRENCY_DIR_NAME = ".kw-concurrency";

export interface OwnerRecord {
  readonly version: 1;
  readonly pid: number;
  readonly token: string;
  readonly hostname: string;
  readonly startedAt: string;
}

export interface OwnershipHandle {
  readonly dataRoot: string;
  readonly ownerDir: string;
  readonly token: string;
  readonly record: OwnerRecord;
  /** True while this handle still owns the directory (not released/stolen). */
  isHeld(): boolean;
  /** Remove our ownership directory if we still own it. Idempotent. */
  release(): Promise<void>;
}

export interface AcquireOwnershipOptions {
  /** Optional custom ownership root (tests); defaults to `<dataRoot>/.kw-concurrency/owner`. */
  ownerDir?: string;
  /** Max retries when reclaiming a dead owner races another contender. */
  maxAttempts?: number;
}

const LIVE_HANDLES = new Map<string, OwnershipHandle>();
const EXIT_HOOKS = new Set<() => void>();
let exitHookInstalled = false;

function installExitHook(): void {
  if (exitHookInstalled) return;
  exitHookInstalled = true;
  process.on("exit", () => {
    for (const hook of EXIT_HOOKS) {
      try {
        hook();
      } catch {
        // Exit cleanup is best-effort; a failed removal is reclaimed via dead pid next start.
      }
    }
  });
}

export function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    // EPERM means the process exists but belongs to another user.
    return code === "EPERM";
  }
}

export function defaultOwnerDir(dataRoot: string): string {
  return path.join(resolveDataRoot(dataRoot), CONCURRENCY_DIR_NAME, "owner");
}

function readOwnerRecord(dir: string): OwnerRecord | null {
  try {
    const raw: unknown = JSON.parse(fs.readFileSync(path.join(dir, "owner.json"), "utf-8"));
    if (typeof raw !== "object" || raw === null) return null;
    const rec = raw as Partial<OwnerRecord>;
    if (
      rec.version !== 1 ||
      typeof rec.pid !== "number" ||
      typeof rec.token !== "string" ||
      typeof rec.hostname !== "string"
    ) {
      return null;
    }
    return rec as OwnerRecord;
  } catch {
    return null;
  }
}

async function sleepMs(ms: number): Promise<void> {
  await new Promise<void>((resolve) => setTimeout(resolve, ms));
}

/**
 * Acquire exclusive ownership of a data root. Throws {@link AlreadyOwnedError}
 * when a live process (including this one) already holds it.
 */
export async function acquireDataRootOwnership(
  dataRoot: string,
  opts: AcquireOwnershipOptions = {},
): Promise<OwnershipHandle> {
  const resolvedRoot = resolveDataRoot(dataRoot);
  const ownerDir = opts.ownerDir ?? defaultOwnerDir(resolvedRoot);
  const ownerKey = path.resolve(ownerDir);
  const existing = LIVE_HANDLES.get(ownerKey);
  if (existing?.isHeld()) {
    throw new AlreadyOwnedError(
      `data root "${resolvedRoot}" is already owned by this process`,
      process.pid,
    );
  }

  const maxAttempts = opts.maxAttempts ?? 8;
  await fse.ensureDir(path.dirname(ownerDir));

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    try {
      await fse.mkdir(ownerDir);
      const token = randomUUID();
      const record: OwnerRecord = {
        version: 1,
        pid: process.pid,
        token,
        hostname: os.hostname(),
        startedAt: new Date().toISOString(),
      };
      const tmpOwner = path.join(ownerDir, `owner.json.tmp-${token}`);
      await fse.writeFile(tmpOwner, JSON.stringify(record), { encoding: "utf-8" });
      await fse.rename(tmpOwner, path.join(ownerDir, "owner.json"));

      let released = false;
      const cleanup = () => {
        if (released) return;
        released = true;
        LIVE_HANDLES.delete(ownerKey);
        EXIT_HOOKS.delete(exitCleanupSync);
        const current = readOwnerRecord(ownerDir);
        if (current?.token === token) {
          fs.rmSync(ownerDir, { recursive: true, force: true });
        }
      };
      const exitCleanupSync = cleanup;
      EXIT_HOOKS.add(exitCleanupSync);
      installExitHook();

      const handle: OwnershipHandle = {
        dataRoot: resolvedRoot,
        ownerDir,
        token,
        record,
        isHeld: () => !released && readOwnerRecord(ownerDir)?.token === token,
        release: async () => {
          if (released) return;
          const current = readOwnerRecord(ownerDir);
          if (current?.token === token) {
            await fse.remove(ownerDir).catch(() => undefined);
          }
          released = true;
          LIVE_HANDLES.delete(ownerKey);
          EXIT_HOOKS.delete(exitCleanupSync);
        },
      };
      LIVE_HANDLES.set(ownerKey, handle);
      return handle;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== "EEXIST") throw err;
    }

    // Someone holds the directory. Give a concurrent publisher a short window to
    // write owner.json before judging it stale.
    let owner: OwnerRecord | null = null;
    for (let spin = 0; spin < 5; spin++) {
      owner = readOwnerRecord(ownerDir);
      if (owner) break;
      await sleepMs(5);
    }
    if (!owner) {
      // Could be a half-created dir from a process killed between mkdir and
      // owner.json; reclaim via atomic rename after a short grace.
      await new Promise((r) => setTimeout(r, 25));
      owner = readOwnerRecord(ownerDir);
    }

    if (owner) {
      const sameHost = owner.hostname === os.hostname();
      if (!sameHost) {
        throw new AlreadyOwnedError(
          `data root "${resolvedRoot}" is owned by another host (${owner.hostname}, pid ${owner.pid})`,
          owner.pid,
        );
      }
      if (isProcessAlive(owner.pid)) {
        throw new AlreadyOwnedError(
          `data root "${resolvedRoot}" is already owned by live pid ${owner.pid}`,
          owner.pid,
        );
      }
    }

    // Owner is dead (or the record never appeared). Reclaim via atomic rename:
    // exactly one contender wins; others see ENOENT and retry the mkdir loop.
    const tombstone = `${ownerDir}.stale-${process.pid}-${randomUUID()}`;
    try {
      await fse.rename(ownerDir, tombstone);
      await fse.remove(tombstone).catch(() => undefined);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== "ENOENT" && code !== "EEXIST" && code !== "EPERM" && code !== "EBUSY") {
        throw err;
      }
    }
  }

  const last = readOwnerRecord(ownerDir);
  throw new AlreadyOwnedError(
    `data root "${resolvedRoot}" ownership could not be acquired after ${maxAttempts} attempts`,
    last?.pid ?? null,
  );
}

/** Release every ownership handle held by this process (tests / graceful shutdown). */
export async function releaseAllOwnership(): Promise<void> {
  const handles = [...LIVE_HANDLES.values()];
  for (const handle of handles) {
    await handle.release().catch(() => undefined);
  }
}
