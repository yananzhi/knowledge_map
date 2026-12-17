import type { Transport } from "../transport.js";
import { defaultTransport } from "./transport.js";
import type { FullMapData } from "./types.js";
import { rewriteLegacyApiUrlForMap } from "../map-scope.js";

// ---------------------------------------------------------------------------
// History / version management
// ---------------------------------------------------------------------------

export interface CommitInfo {
  hash: string;
  fullHash: string;
  message: string;
  userMessage: string;
  timestamp: string;
  isCurrentHead: boolean;
}

// ---------------------------------------------------------------------------
// Git status
// ---------------------------------------------------------------------------

export async function apiCheckGitStatus(
  transport: Transport = defaultTransport(),
): Promise<{ gitAvailable: boolean }> {
  return transport.request("git:status", {
    _url: "/api/git-status",
  }) as Promise<{ gitAvailable: boolean }>;
}

export interface ListCommitsResponse {
  commits: CommitInfo[];
  total: number;
}

export async function apiListCommits(
  userId: string,
  offset: number = 0,
  limit: number = 20,
  transport: Transport = defaultTransport(),
): Promise<ListCommitsResponse> {
  return transport.request("history:listCommits", {
    _url: `/api/history/${userId}/commits?offset=${offset}&limit=${limit}`,
    userId,
    offset,
    limit,
  }) as Promise<ListCommitsResponse>;
}

export interface RevertResult {
  success: boolean;
  newCommit: { hash: string; message: string; timestamp: string };
  revertedCommitCount: number;
  warnings: string[];
}

export async function apiRevertToCommit(
  userId: string,
  commitHash: string,
  reason?: string,
  transport: Transport = defaultTransport(),
): Promise<RevertResult> {
  return transport.request("history:revert", {
    _url: `/api/history/${userId}/revert-to`,
    _method: "POST",
    userId,
    commitHash,
    reason,
  }) as Promise<RevertResult>;
}

export async function apiPreviewCommit(
  userId: string,
  commitHash: string,
  transport: Transport = defaultTransport(),
): Promise<FullMapData> {
  return transport.request("history:previewCommit", {
    _url: `/api/history/${userId}/preview/${encodeURIComponent(commitHash)}`,
    userId,
    commitHash,
  }) as Promise<FullMapData>;
}

/** Build a URL for a historical file at a specific commit (served by PageViewer via iframe) */
export function buildHistoryFileUrl(
  userId: string,
  commitHash: string,
  filePath: string,
): string {
  return rewriteLegacyApiUrlForMap(`/api/history/${userId}/file/${commitHash}/${filePath}`);
}
