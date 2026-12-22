/**
 * Persistent idempotency receipts (design §5/T15). Receipts live under
 * `<dataRoot>/.kw-concurrency/receipts/<namespace>/<sha256>.json`; domain-mode
 * writers include the receipt in the same journal transaction as the business
 * files so a committed request always has its replay result.
 */
import { createHash } from "node:crypto";
import {
  readJsonIfExists,
} from "./concurrency/fs-atomic.js";
import { resolveInternalPaths } from "./concurrency/internal-paths.js";

export interface IdempotencyReceipt<T = unknown> {
  readonly version: 1;
  readonly namespace: string;
  readonly userId: string;
  readonly idempotencyKey: string;
  readonly requestHash: string;
  readonly response: T;
  readonly createdAt: string;
}

export class IdempotencyKeyReusedError extends Error {
  readonly code = "IDEMPOTENCY_KEY_REUSED" as const;
  constructor() {
    super("idempotency key was already used with different request parameters");
    this.name = "IdempotencyKeyReusedError";
  }
}

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value !== null && typeof value === "object") {
    const source = value as Record<string, unknown>;
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(source).sort()) {
      const entry = source[key];
      if (entry !== undefined) sorted[key] = canonicalize(entry);
    }
    return sorted;
  }
  return value;
}

export function hashIdempotencyRequest(value: unknown): string {
  return createHash("sha256")
    .update(JSON.stringify(canonicalize(value)), "utf8")
    .digest("hex");
}

export function idempotencyReceiptPath(
  dataDir: string,
  namespace: string,
  userId: string,
  idempotencyKey: string,
): string {
  const paths = resolveInternalPaths(dataDir);
  const hash = createHash("sha256")
    .update(`${namespace}\u0000${userId}\u0000${idempotencyKey}`, "utf8")
    .digest("hex");
  return `${paths.receiptsRoot}/${namespace}/${hash}.json`;
}

export async function readIdempotencyReceipt<T>(
  filePath: string,
  expected: { namespace: string; userId: string; idempotencyKey: string },
): Promise<IdempotencyReceipt<T> | null> {
  const raw = await readJsonIfExists(filePath);
  if (raw === undefined) return null;
  if (raw === null || typeof raw !== "object") {
    throw new Error(`idempotency receipt is not an object: ${filePath}`);
  }
  const record = raw as Partial<IdempotencyReceipt<T>>;
  if (
    record.version !== 1 ||
    record.namespace !== expected.namespace ||
    record.userId !== expected.userId ||
    record.idempotencyKey !== expected.idempotencyKey ||
    typeof record.requestHash !== "string" ||
    typeof record.createdAt !== "string"
  ) {
    throw new Error(`idempotency receipt is invalid: ${filePath}`);
  }
  return record as IdempotencyReceipt<T>;
}
