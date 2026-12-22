import { isDomainConcurrencyEnabled } from "../concurrency/mode.js";

/**
 * Node observation tokens (design §3.2): an observation records the semantic
 * domains C (content) and S (structure) plus map/node identity generations at
 * read time; a write validates the exact domains the model actually relied on
 * against a fresh snapshot under the write lock.
 */
export type NodeDomainName = "C" | "S";

export interface NodeObservationSnapshot {
  readonly mapKey: string;
  readonly nodeId: string;
  readonly mapIncarnation: number;
  readonly nodeIncarnation: number;
  readonly content: string;
  readonly structure: string;
}

export type NodeObservationRecord = NodeObservationSnapshot;

export type NodeObservationCheck =
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly code: "NOT_OBSERVED" | "STALE_VERSION";
      readonly domain: "IDENTITY" | NodeDomainName;
      readonly remedy: string;
    };

const REMEDY_NOT_OBSERVED =
  "请先用 get_node 读取该节点（确认 label/内容/父边）后再修改；未先读不得写入。";
const REMEDY_STALE_IDENTITY =
  "节点身份已变化（删除/恢复/改 ID/重建/图代次变化），请重新读取节点后再提交。";
const REMEDY_STALE_CONTENT =
  "节点内容已变化（可能被其他写入修改），请重新读取节点确认最新内容后再提交。";
const REMEDY_STALE_STRUCTURE =
  "节点结构已变化（父边或子列表被修改），请重新读取节点确认最新拓扑后再提交。";

export function recordNodeObservation(snapshot: NodeObservationSnapshot): NodeObservationRecord {
  return { ...snapshot };
}

function identityEqual(a: NodeObservationSnapshot, b: NodeObservationSnapshot): boolean {
  return (
    a.mapKey === b.mapKey &&
    a.nodeId === b.nodeId &&
    a.mapIncarnation === b.mapIncarnation &&
    a.nodeIncarnation === b.nodeIncarnation
  );
}

/**
 * Compare a previously recorded observation with the current snapshot for the
 * domains the write relies on. A missing record is NOT_OBSERVED; identity
 * changes are always treated as stale regardless of which domain was needed.
 */
export function checkNodeObservation(
  recorded: NodeObservationRecord | null | undefined,
  current: NodeObservationSnapshot,
  requiredDomains: readonly NodeDomainName[],
): NodeObservationCheck {
  if (!recorded) {
    return { ok: false, code: "NOT_OBSERVED", domain: "IDENTITY", remedy: REMEDY_NOT_OBSERVED };
  }
  if (!identityEqual(recorded, current)) {
    return {
      ok: false,
      code: "STALE_VERSION",
      domain: "IDENTITY",
      remedy: REMEDY_STALE_IDENTITY,
    };
  }
  if (requiredDomains.includes("C") && recorded.content !== current.content) {
    return { ok: false, code: "STALE_VERSION", domain: "C", remedy: REMEDY_STALE_CONTENT };
  }
  if (requiredDomains.includes("S") && recorded.structure !== current.structure) {
    return {
      ok: false,
      code: "STALE_VERSION",
      domain: "S",
      remedy: REMEDY_STALE_STRUCTURE,
    };
  }
  return { ok: true };
}

/**
 * Per-turn / per-process observation store keyed by node id. The caller owns
 * the turn-vs-process layering (same pattern as HtmlObservationGate).
 */
export class NodeObservationStore {
  private readonly records = new Map<string, NodeObservationRecord>();

  get size(): number {
    return this.records.size;
  }

  get(nodeId: string): NodeObservationRecord | undefined {
    return this.records.get(nodeId);
  }

  observe(snapshot: NodeObservationSnapshot): void {
    this.records.set(snapshot.nodeId, recordNodeObservation(snapshot));
  }

  forget(nodeId: string): void {
    this.records.delete(nodeId);
  }

  clear(): void {
    this.records.clear();
  }
}

export interface NodeObservationGateOptions {
  /** Allow missing observations (compat mode / explicit rollback switch). */
  readonly lenientNoRecord?: boolean;
}

export class NodeObservationGate {
  static readonly processStore = new NodeObservationStore();

  constructor(
    private readonly turnStore: NodeObservationStore | undefined,
    private readonly options: NodeObservationGateOptions = {},
  ) {}

  observe(snapshot: NodeObservationSnapshot): void {
    this.turnStore?.observe(snapshot);
    // Domain mode: never publish to the process-wide fallback; a turn (child
    // agent included) must observe the node itself before writing.
    if (!isDomainConcurrencyEnabled()) {
      NodeObservationGate.processStore.observe(snapshot);
    }
  }

  requireFresh(
    nodeId: string,
    current: NodeObservationSnapshot,
    requiredDomains: readonly NodeDomainName[],
  ): NodeObservationCheck {
    const turnRecorded = this.turnStore?.get(nodeId);
    if (turnRecorded) {
      return checkNodeObservation(turnRecorded, current, requiredDomains);
    }
    if (isDomainConcurrencyEnabled()) {
      if (this.options.lenientNoRecord) return { ok: true };
      return checkNodeObservation(null, current, requiredDomains);
    }
    const recorded = NodeObservationGate.processStore.get(nodeId);
    if (!recorded) {
      if (this.options.lenientNoRecord) return { ok: true };
      return checkNodeObservation(null, current, requiredDomains);
    }
    return checkNodeObservation(recorded, current, requiredDomains);
  }
}
