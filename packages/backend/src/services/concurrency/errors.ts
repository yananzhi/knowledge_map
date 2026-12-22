/** Concurrency error taxonomy shared by coordinator, locks, journal and adapters. */

export type MapBusyReason = "queue_timeout" | "aborted";

/** Queue/acquire budget exhausted (interactive 10s, maintenance 60s) or aborted. */
export class MapBusyError extends Error {
  readonly code = "MAP_BUSY" as const;
  readonly retryable = true;
  readonly reason: MapBusyReason;
  readonly resource: string | null;
  readonly waitedMs: number;

  constructor(reason: MapBusyReason, message: string, opts: { resource?: string | null; waitedMs?: number } = {}) {
    super(message);
    this.name = "MapBusyError";
    this.reason = reason;
    this.resource = opts.resource ?? null;
    this.waitedMs = opts.waitedMs ?? 0;
  }
}

/** A context attempted to take a lock it did not declare up-front (dynamic locking). */
export class DynamicLockError extends Error {
  readonly code = "DYNAMIC_LOCK_FORBIDDEN" as const;
  constructor(message: string) {
    super(message);
    this.name = "DynamicLockError";
  }
}

/** A transaction context was reused after its callback returned (or in a child async resource). */
export class DeadContextError extends Error {
  readonly code = "TX_CONTEXT_DEAD" as const;
  constructor(message: string) {
    super(message);
    this.name = "DeadContextError";
  }
}

/** A map is isolated because a committed transaction could not be published/recovered cleanly. */
export class MapIsolatedError extends Error {
  readonly code = "MAP_ISOLATED" as const;
  readonly operationId: string | null;

  constructor(message: string, opts: { operationId?: string | null } = {}) {
    super(message);
    this.name = "MapIsolatedError";
    this.operationId = opts.operationId ?? null;
  }
}

/** A committed transaction's publication is unconfirmed; retry is forbidden until recovery decides. */
export class MapRecoveryPendingError extends Error {
  readonly code = "MAP_RECOVERY_PENDING" as const;
  readonly operationId: string | null;

  constructor(message: string, opts: { operationId?: string | null } = {}) {
    super(message);
    this.name = "MapRecoveryPendingError";
    this.operationId = opts.operationId ?? null;
  }
}

/** A publication step found a state that is neither the recorded before nor after image. */
export class ThirdStateError extends Error {
  readonly code = "TX_THIRD_STATE" as const;
  readonly stepIndex: number;
  readonly target: string;

  constructor(message: string, stepIndex: number, target: string) {
    super(message);
    this.name = "ThirdStateError";
    this.stepIndex = stepIndex;
    this.target = target;
  }
}

/** Journal/log content cannot be understood to a point where startup may safely continue. */
export class RecoveryUnresolvedError extends Error {
  readonly code = "RECOVERY_UNRESOLVED" as const;
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "RecoveryUnresolvedError";
  }
}

/** Data-root ownership is already held by another live process (or by this process). */
export class AlreadyOwnedError extends Error {
  readonly code = "DATA_ROOT_ALREADY_OWNED" as const;
  readonly ownerPid: number | null;
  constructor(message: string, ownerPid: number | null) {
    super(message);
    this.name = "AlreadyOwnedError";
    this.ownerPid = ownerPid;
  }
}
