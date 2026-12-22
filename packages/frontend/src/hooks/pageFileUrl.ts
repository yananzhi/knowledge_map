export interface PageFileRef {
  nodeId: string;
  /** Path relative to the node dir, e.g. "node-a.html" or "viz/demo.html". */
  file: string;
}

export interface PageMapScope {
  readonly userId: string;
  readonly mapId: string | null;
  readonly compatMapId: string | null;
}

type PageAddress = PageFileRef & { readonly path: string } & (
  | { readonly kind: "legacy"; readonly dirKey: string }
  | { readonly kind: "scoped"; readonly userId: string; readonly mapId: string }
);

export function parsePageAddress(url: string): PageAddress | null {
  let path = url;
  if (/^https?:\/\//i.test(url)) {
    try {
      const parsed = new URL(url);
      path = parsed.pathname + parsed.search + parsed.hash;
    } catch {
      return null;
    }
  }
  const pathname = path.split(/[?#]/, 1)[0];
  const scoped = /^\/api\/users\/([^/]+)\/maps\/([^/]+)\/pages\/([^/]+)\/((?:viz\/)?[^/]+)$/.exec(pathname);
  if (scoped) {
    const [, userId, mapId, nodeId, file] = scoped;
    return { kind: "scoped", path, userId, mapId, nodeId, file };
  }
  const legacy = /^\/api\/pages\/([^/]+)\/([^/]+)\/((?:viz\/)?[^/]+)$/.exec(pathname);
  if (legacy) {
    const [, dirKey, nodeId, file] = legacy;
    return { kind: "legacy", path, dirKey, nodeId, file };
  }
  return null;
}

function mapOfLegacyPage(dirKey: string, scope: PageMapScope): string | null | undefined {
  // Saved tool results used the current map's directory key in place of the user ID.
  if (scope.mapId !== null && dirKey === scope.mapId) return scope.mapId;
  if (dirKey === scope.userId) return scope.compatMapId;
  return undefined;
}

/** Resolve saved links with the map information available in this window. */
export function resolveTabPageUrl(url: string, scope: PageMapScope): string {
  const address = parsePageAddress(url);
  if (!address || address.kind === "scoped") return url;
  const mapId = mapOfLegacyPage(address.dirKey, scope);
  if (!mapId) return url;
  const suffix = address.path.slice(`/api/pages/${address.dirKey}`.length);
  return `/api/users/${encodeURIComponent(scope.userId)}/maps/${encodeURIComponent(mapId)}/pages${suffix}`;
}

/** When a scope is provided, only return files served by its map's versions endpoint. */
export function parsePageFileUrl(url: string, scope?: PageMapScope): PageFileRef | null {
  const address = parsePageAddress(url);
  if (!address) return null;
  if (scope) {
    if (address.kind === "scoped") {
      if (address.userId !== scope.userId || address.mapId !== scope.mapId) return null;
    } else if (mapOfLegacyPage(address.dirKey, scope) !== scope.mapId) {
      return null;
    }
  }
  return { nodeId: address.nodeId, file: address.file };
}

/** Version-map key used by the batch versions endpoint. */
export function pageVersionKey(ref: PageFileRef): string {
  return `${ref.nodeId}/${ref.file}`;
}
