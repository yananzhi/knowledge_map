export interface PageFileRef {
  nodeId: string;
  /** Path relative to the node dir, e.g. "node-a.html" or "viz/demo.html". */
  file: string;
}

/**
 * Parse a tab URL into a page file reference.
 * Accepts only /api/pages/{userId}/{nodeId}/{file} and .../viz/{file}.
 * Returns null for manual/history/relative/unknown URLs.
 */
export function parsePageFileUrl(url: string): PageFileRef | null {
  // Strip query string / hash fragment (cache-busters, anchor links) so the
  // file ref stays a plain node-relative path the backend regex accepts.
  const clean = url.split(/[?#]/, 1)[0];
  const m = clean.match(/\/api\/pages\/[^/]+\/([^/]+)\/(?:viz\/)?([^/]+)$/);
  if (!m) return null;
  const viz = clean.includes(`/${m[1]}/viz/`);
  return { nodeId: m[1], file: viz ? `viz/${m[2]}` : m[2] };
}

/** Version-map key used by the batch versions endpoint. */
export function pageVersionKey(ref: PageFileRef): string {
  return `${ref.nodeId}/${ref.file}`;
}
