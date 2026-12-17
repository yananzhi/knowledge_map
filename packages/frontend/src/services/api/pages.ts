import type { Transport } from "../transport.js";
import { defaultTransport } from "./transport.js";
import type { PageFileRef } from "../../hooks/pageFileUrl.js";
import { pageVersionKey } from "../../hooks/pageFileUrl.js";

// ---------------------------------------------------------------------------
// Pages batch versions (Scheme C: central single-poller per-page freshness)
// ---------------------------------------------------------------------------

export type PageVersions = Record<string, string | null>;

/**
 * Fetch content versions for a batch of page files in one request.
 * One central poller tick = one request no matter how many tabs are open.
 */
export async function apiGetPageVersions(
  userId: string,
  files: PageFileRef[],
  transport: Transport = defaultTransport(),
): Promise<PageVersions> {
  if (files.length === 0) return {};
  const res = await transport.request("pages:batchVersions", {
    _url: `/api/pages/${userId}/versions`,
    _method: "POST",
    userId,
    files: files.map((f) => ({ nodeId: f.nodeId, file: f.file })),
  }) as { versions: PageVersions };
  const versions = res.versions ?? {};
  // Fill gaps for entries the server skipped (malformed items): treat as changed.
  for (const f of files) {
    const key = pageVersionKey(f);
    if (!(key in versions)) versions[key] = null;
  }
  return versions;
}
