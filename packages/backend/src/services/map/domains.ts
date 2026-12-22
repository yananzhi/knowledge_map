/**
 * Semantic domain tokens (design §3.2): v1c (content), v1s (structure),
 * v1rs (root order), v1f (single file bytes).
 *
 * Digests are computed from raw JSON projections with stably sorted object
 * keys, preserved array order and UTF-8 serialization. Field omission is by
 * exact projection (not schema output), so unknown content fields participate.
 */
import { createHash } from "node:crypto";
import fse from "fs-extra";
import path from "node:path";

export class DomainDataError extends Error {
  readonly code = "DOMAIN_DATA_ERROR" as const;
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "DomainDataError";
  }
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function canonicalValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map((entry) => canonicalValue(entry));
  if (isPlainRecord(value)) {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value).sort()) {
      const current = value[key];
      if (current === undefined) continue;
      const normalized = canonicalValue(current);
      if (normalized !== undefined) out[key] = normalized;
    }
    return out;
  }
  if (typeof value === "bigint") return String(value);
  if (typeof value === "function" || typeof value === "symbol") return undefined;
  return value;
}

/** Stable JSON: sorted object keys, array order preserved. */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(canonicalValue(value)) ?? "null";
}

export function sha256Hex(value: string | Buffer): string {
  return createHash("sha256").update(value).digest("hex");
}

function digestProjection(value: unknown): string {
  return sha256Hex(Buffer.from(canonicalJson(value), "utf-8"));
}

function omitKeys(value: Record<string, unknown>, keys: readonly string[]): Record<string, unknown> {
  const omitted = new Set(keys);
  const out: Record<string, unknown> = {};
  for (const [key, field] of Object.entries(value)) {
    if (!omitted.has(key)) out[key] = field;
  }
  return out;
}

const CONTENT_NODE_OMIT = ["parent", "children", "link_target", "_version", "_migration_failed"] as const;
const VERSION_META_OMIT = ["_version", "_migration_failed"] as const;

/**
 * C(X): `v1c:` digest over `{node: omit(...), mastery: omit(...)}`.
 * `rawMastery` absent (null/undefined) projects as `{}`; malformed mastery is
 * a data error and must not be treated as empty.
 */
export function computeContentToken(
  rawNode: Record<string, unknown>,
  rawMastery: Record<string, unknown> | null | undefined,
): string {
  let mastery: Record<string, unknown> = {};
  if (rawMastery !== null && rawMastery !== undefined) {
    if (!isPlainRecord(rawMastery)) {
      throw new DomainDataError("content token: mastery must be a JSON object");
    }
    mastery = omitKeys(rawMastery, VERSION_META_OMIT);
  }
  const node = omitKeys(rawNode, CONTENT_NODE_OMIT);
  return `v1c:${digestProjection({ node, mastery })}`;
}

/** S(X): `v1s:` digest over `{parent: normalizedParent, children, link_target: normalizedLink}`. */
export function computeStructureToken(rawNode: Record<string, unknown>): string {
  const rawParent = rawNode.parent;
  const parent =
    typeof rawParent === "string" && rawParent !== "" && rawParent !== "root" ? rawParent : null;
  const rawLink = rawNode.link_target;
  const linkTarget = typeof rawLink === "string" && rawLink !== "" ? rawLink : null;
  let children: string[];
  if (rawNode.children === undefined || rawNode.children === null) {
    children = [];
  } else if (Array.isArray(rawNode.children)) {
    if (rawNode.children.some((entry) => typeof entry !== "string")) {
      throw new DomainDataError("structure token: children must be strings");
    }
    children = [...(rawNode.children as string[])];
  } else {
    throw new DomainDataError("structure token: children must be an array");
  }
  return `v1s:${digestProjection({ parent, children, link_target: linkTarget })}`;
}

/** RS: `v1rs:` digest over ordered root entries `{id, ref}` (missing ref normalized). */
export function computeRootOrderToken(rawMap: Record<string, unknown>): string {
  if (!Array.isArray(rawMap.children)) {
    throw new DomainDataError("root order token: map.children must be an array");
  }
  const entries: Array<{ id: string; ref: string }> = [];
  for (const entry of rawMap.children) {
    if (!isPlainRecord(entry) || typeof entry.id !== "string") {
      throw new DomainDataError("root order token: invalid map.children entry");
    }
    const ref =
      typeof entry.ref === "string" && entry.ref.length > 0
        ? entry.ref
        : `nodes/${entry.id}/node.json`;
    entries.push({ id: entry.id, ref });
  }
  return `v1rs:${digestProjection(entries)}`;
}

/** Single-file bytes token: `v1f:` + SHA-256 of the exact bytes (UTF-8 for strings). */
export function computeFileToken(bytes: string | Buffer): string {
  const buf = typeof bytes === "string" ? Buffer.from(bytes, "utf-8") : bytes;
  return `v1f:${sha256Hex(buf)}`;
}

export interface RawNodePair {
  readonly rawNode: Record<string, unknown>;
  readonly rawMastery: Record<string, unknown> | null;
}

/** Read raw node.json + mastery.json from disk, failing loudly on bad JSON. */
export async function readRawNodePair(nodeDir: string): Promise<RawNodePair> {
  const nodePath = path.join(nodeDir, "node.json");
  let nodeText: string;
  try {
    nodeText = await fse.readFile(nodePath, "utf-8");
  } catch (err) {
    throw new DomainDataError(`raw node unreadable: ${nodePath}`, { cause: err });
  }
  let rawNode: unknown;
  try {
    rawNode = JSON.parse(nodeText) as unknown;
  } catch (err) {
    throw new DomainDataError(`raw node JSON invalid: ${nodePath}`, { cause: err });
  }
  if (!isPlainRecord(rawNode)) {
    throw new DomainDataError(`raw node is not an object: ${nodePath}`);
  }

  const masteryPath = path.join(nodeDir, "mastery.json");
  let masteryText: string;
  try {
    masteryText = await fse.readFile(masteryPath, "utf-8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      return { rawNode, rawMastery: null };
    }
    throw new DomainDataError(`raw mastery unreadable: ${masteryPath}`, { cause: err });
  }
  let rawMastery: unknown;
  try {
    rawMastery = JSON.parse(masteryText) as unknown;
  } catch (err) {
    throw new DomainDataError(`raw mastery JSON invalid: ${masteryPath}`, { cause: err });
  }
  if (!isPlainRecord(rawMastery)) {
    throw new DomainDataError(`raw mastery is not an object: ${masteryPath}`);
  }
  return { rawNode, rawMastery };
}

export interface NodeDomainTokens {
  readonly content: string;
  readonly structure: string;
  readonly rawNode: Record<string, unknown>;
  readonly rawMastery: Record<string, unknown> | null;
}

export async function computeNodeDomainsFromDisk(nodeDir: string): Promise<NodeDomainTokens> {
  const { rawNode, rawMastery } = await readRawNodePair(nodeDir);
  return {
    content: computeContentToken(rawNode, rawMastery),
    structure: computeStructureToken(rawNode),
    rawNode,
    rawMastery,
  };
}

export async function computeRootOrderFromDisk(mapDir: string): Promise<string> {
  const mapPath = path.join(mapDir, "map.json");
  let raw: unknown;
  try {
    raw = JSON.parse(await fse.readFile(mapPath, "utf-8")) as unknown;
  } catch (err) {
    throw new DomainDataError(`raw map unreadable/invalid: ${mapPath}`, { cause: err });
  }
  if (!isPlainRecord(raw)) {
    throw new DomainDataError(`raw map is not an object: ${mapPath}`);
  }
  return computeRootOrderToken(raw);
}
