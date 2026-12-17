import { createHash } from "node:crypto";
import type { NoteAsset, NoteTarget } from "@knowledge-world/shared";

export interface NoteRevisionInput {
  readonly target: NoteTarget;
  readonly markdown: string;
  readonly assets: readonly NoteAsset[];
  readonly generation: string;
}

/** Normalize only line endings; code whitespace and the final newline remain significant. */
export function normalizeNoteMarkdown(markdown: string): string {
  return markdown.replace(/\r\n?/g, "\n");
}

export function computeNoteMarkdownHash(markdown: string): string {
  return createHash("sha256").update(markdown, "utf8").digest("hex");
}

/** Hashes the canonical body, referenced asset facts, immutable target, and restore generation. */
export function computeNoteRevision(input: NoteRevisionInput): string {
  const bodyHash = createHash("sha256").update(input.markdown, "utf8").digest("hex");
  const assets = [...input.assets]
    .map((asset) => [asset.path, asset.sha256, asset.byteLength, asset.mediaType, asset.missing] as const)
    .sort(([leftPath], [rightPath]) => leftPath.localeCompare(rightPath));
  const canonical = JSON.stringify([
    input.target.userId,
    input.target.mapId,
    input.target.nodeId,
    input.target.noteUid,
    input.generation,
    bodyHash,
    assets,
  ]);
  const hash = createHash("sha256").update(canonical, "utf8").digest("hex");
  return `sha256:${hash}`;
}

/** A stable request fingerprint for per-map idempotency records. */
export function computeNoteRequestHash(value: readonly unknown[]): string {
  const canonical = JSON.stringify(value);
  return createHash("sha256").update(canonical, "utf8").digest("hex");
}