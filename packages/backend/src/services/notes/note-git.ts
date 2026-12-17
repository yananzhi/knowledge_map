import {
  NoteHistorySourceSchema,
  type NoteAsset,
  type NoteHistorySource,
  type NoteTarget,
} from "@knowledge-world/shared";
import { isValidNodeId } from "../../agents/path-guard.js";

export interface NoteCommitMetadataInput {
  readonly source: NoteHistorySource;
  readonly noteUid: string;
  readonly summary: string;
  readonly requestId?: string;
  readonly previousCommit?: string | null;
  readonly changeCount?: number;
}

export interface NoteCommitMetadata {
  readonly source: NoteHistorySource;
  readonly noteUid: string | null;
  readonly requestId: string | null;
  readonly previousCommit: string | null;
  readonly changeCount: number | null;
  readonly summary: string;
}

export function noteRepositoryPaths(nodeId: string, assets: readonly NoteAsset[]): string[] {
  if (!isValidNodeId(nodeId)) throw new Error("note-git: invalid note node id");
  const base = `nodes/${nodeId}`;
  const paths = new Set([`${base}/node.json`, `${base}/note.md`]);
  for (const asset of assets) {
    if (asset.missing) continue;
    const relative = asset.path.startsWith("./") ? asset.path.slice(2) : asset.path;
    if (!relative || relative.split("/").some((segment) => !segment || segment === "." || segment === "..")) {
      throw new Error("note-git: invalid note asset path");
    }
    paths.add(`${base}/${relative}`);
  }
  return [...paths].sort();
}

export function formatNoteCommitMessage(input: NoteCommitMetadataInput): string {
  const summary = input.summary.replace(/[\r\n\t]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 120) || "笔记版本";
  const prefix = input.source === "ai" ? "note-ai" : "note-history";
  const trailers = [
    `Note-Source: ${input.source}`,
    `Note-Uid: ${input.noteUid}`,
    ...(input.requestId ? [`Note-Operation: ${input.requestId}`] : []),
    ...(input.previousCommit ? [`Note-Previous: ${input.previousCommit}`] : []),
    ...(input.changeCount === undefined ? [] : [`Note-Changes: ${input.changeCount}`]),
  ];
  return `${prefix}: ${summary}\n\n${trailers.join("\n")}`;
}

export function parseNoteCommitMessage(message: string): NoteCommitMetadata {
  const lines = message.split(/\r?\n/);
  const headline = lines[0] ?? "";
  const summary = headline.replace(/^note-(?:history|ai):\s*/i, "").trim() || headline.trim();
  const trailer = (name: string): string | null => {
    const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const match = lines.map((line) => new RegExp(`^${escaped}:\\s*(.*?)\\s*$`, "i").exec(line)).find(Boolean);
    return match?.[1] ?? null;
  };
  const parsedSource = NoteHistorySourceSchema.safeParse(trailer("Note-Source"));
  const rawChangeCount = trailer("Note-Changes");
  const changeCount = rawChangeCount !== null && /^\d+$/.test(rawChangeCount) ? Number(rawChangeCount) : null;
  return {
    source: parsedSource.success ? parsedSource.data : "manual",
    noteUid: trailer("Note-Uid"),
    requestId: trailer("Note-Operation"),
    previousCommit: trailer("Note-Previous"),
    changeCount,
    summary,
  };
}

export function noteTargetKey(target: NoteTarget): string {
  return `${target.userId}\0${target.mapId ?? ""}\0${target.noteUid}`;
}