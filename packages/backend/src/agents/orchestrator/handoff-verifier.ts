import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import type { HandoffToolEvidence } from "./handoff-tools.js";

const VerificationSchema = z.object({
  tool: z.string().min(1),
  args: z.record(z.unknown()),
});

function forceMatches(force: unknown, approved?: readonly string[]): boolean {
  if (!approved) return force === undefined || force === false;
  return approved.length > 0 && Array.isArray(force) && force.every((id) => typeof id === "string") &&
    force.length === approved.length && new Set(force).size === force.length &&
    [...force].sort().every((id, index) => id === [...approved].sort()[index]);
}

export function hasHandoffVerification(raw: unknown, approved?: readonly string[]): boolean {
  const parsed = VerificationSchema.safeParse(raw);
  if (!parsed.success || parsed.data.tool === "finish_handoff" || Object.keys(parsed.data.args).length === 0) return false;
  const { tool, args } = parsed.data;
  if (tool === "delete_node") return typeof args.node_id === "string" && args.node_id.length > 0 && forceMatches(args.force, approved);
  if (tool === "move_node") return typeof args.node_id === "string" && args.node_id.length > 0 && typeof args.new_parent_id === "string" && args.new_parent_id.length > 0;
  if (tool === "create_link_node") return typeof args.link_id === "string" && args.link_id.length > 0 && typeof args.parent_id === "string" && args.parent_id.length > 0 && typeof args.target_id === "string" && args.target_id.length > 0;
  return true;
}

/** 只可在原删除规格上追加已批准的引用 ID，不接受模型提供的 force。 */
export function withConfirmedReferrers(raw: unknown, nodeId: string, referrers: readonly string[]): unknown {
  const parsed = VerificationSchema.safeParse(raw);
  if (!parsed.success || !hasHandoffVerification(raw) || parsed.data.tool !== "delete_node" || parsed.data.args.node_id !== nodeId) return null;
  return { tool: parsed.data.tool, args: { ...parsed.data.args, force: [...referrers] } };
}

export interface HandoffNodeReader {
  readNode(nodeId: string): Promise<{ readonly parent?: string; readonly link_target?: string | null }>;
}

/** 交接内的写工具只允许 planner 指定的单次操作和完整参数。 */
export function authorizeHandoffTool(raw: unknown, name: string, args: Readonly<Record<string, unknown>>, readOnly: boolean, approved?: readonly string[]): boolean {
  if (readOnly) return true;
  const parsed = VerificationSchema.safeParse(raw);
  if (!parsed.success || !hasHandoffVerification(raw, approved) || name !== parsed.data.tool || !isDeepStrictEqual(args, parsed.data.args)) return false;
  return name !== "delete_node" || forceMatches(args.force, approved);
}

/** 工具成功证据与指定参数一致；地图操作还需核对当前实际状态。 */
export async function verifyHandoffEvidence(
  raw: unknown, evidence: readonly HandoffToolEvidence[], reader: HandoffNodeReader, approved?: readonly string[],
): Promise<boolean> {
  const parsed = VerificationSchema.safeParse(raw);
  if (!parsed.success || !hasHandoffVerification(raw, approved)) return false;
  const { tool, args } = parsed.data;
  if (Object.keys(args).length === 0) return false;
  const match = evidence.some((item) => item.name === tool && item.result.success &&
    Object.entries(args).every(([key, value]) => isDeepStrictEqual(item.args[key], value)) &&
    (tool !== "delete_node" || forceMatches(item.args.force, approved)));
  if (!match) return false;

  if (tool === "move_node") {
    if (typeof args.node_id !== "string" || typeof args.new_parent_id !== "string") return false;
    return (await reader.readNode(args.node_id)).parent === args.new_parent_id;
  }
  if (tool === "create_link_node") {
    if (typeof args.link_id !== "string" || typeof args.parent_id !== "string" || typeof args.target_id !== "string") return false;
    const node = await reader.readNode(args.link_id);
    return node.parent === args.parent_id && node.link_target === args.target_id;
  }
  if (tool === "delete_node") {
    if (typeof args.node_id !== "string") return false;
    try {
      await reader.readNode(args.node_id);
      return false;
    } catch (err) {
      if (err instanceof Error && "code" in err && err.code === "ENOENT") return true;
      throw err;
    }
  }
  return true;
}
