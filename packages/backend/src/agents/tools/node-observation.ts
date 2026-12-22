/**
 * Helpers for node observation tokens in Agent tools (design §3.2).
 * Reads record the actual semantic domains; writes validate the domains they
 * rely on against a fresh snapshot while holding the map write lock.
 */
import type { ToolContext } from "./context.js";
import type { ToolResult } from "./types.js";
import { logWarn } from "../../services/logger.js";
import { isDomainConcurrencyEnabled } from "../../services/concurrency/mode.js";
import {
  NodeObservationGate,
  type NodeDomainName,
  type NodeObservationSnapshot,
} from "../../services/map/observation-tokens.js";

/** Record an observation snapshot taken inside the tool's own read boundary. */
export function recordNodeObservationSnapshot(
  ctx: ToolContext,
  snapshot: NodeObservationSnapshot,
): void {
  new NodeObservationGate(ctx.nodeObservationTurnStore).observe(snapshot);
}

export async function recordNodeObservation(ctx: ToolContext, nodeId: string): Promise<void> {
  try {
    const snapshot = await ctx.mapService.getNodeObservation(ctx.userId, nodeId);
    new NodeObservationGate(ctx.nodeObservationTurnStore).observe(snapshot);
  } catch (err) {
    logWarn("tools: node observation snapshot skipped", {
      userId: ctx.userId,
      nodeId,
      err: err instanceof Error ? err.message : String(err),
    });
  }
}

/**
 * Validate a previously recorded observation for the given node. In compat
 * mode this is a no-op (legacy behavior preserved); in domain mode a missing
 * or stale observation yields a fail-closed ToolResult.
 */
export async function requireNodeObservation(
  ctx: ToolContext,
  nodeId: string,
  domains: readonly NodeDomainName[],
): Promise<ToolResult | null> {
  if (!isDomainConcurrencyEnabled()) return null;
  let current;
  try {
    current = await ctx.mapService.getNodeObservation(ctx.userId, nodeId);
  } catch (err) {
    return {
      success: false,
      result: "error",
      display: `读取节点「${nodeId}」观察快照失败: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
  const gate = new NodeObservationGate(ctx.nodeObservationTurnStore);
  const check = gate.requireFresh(nodeId, current, domains);
  if (check.ok) return null;
  return {
    success: false,
    result: "error",
    display: `${check.code}（${check.domain}）: ${check.remedy}`,
    data: { code: check.code, domain: check.domain, node_id: nodeId },
  };
}
