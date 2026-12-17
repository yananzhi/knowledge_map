export interface TransferHtmlRewriteContext {
  readonly userId: string;
  readonly sourceMapId: string;
  readonly targetMapId: string;
  readonly sourceNodeId: string;
  readonly externalRefs: "keep" | "drop";
}

const NODE_ID = "[a-z][a-z0-9]*(?:-[a-z][a-z0-9]*)*";
const EXPLICIT_PAGE_URL = new RegExp(
  `(?:https?://[^\\s\\"'<>\\x60]+)?/api/users/([^/\\s\\"'<>\\x60]+)/maps/([^/\\s\\"'<>\\x60]+)/pages/(${NODE_ID})(/[^?#\\s\\"'<>\\x60]*)?`,
  "g",
);
const LEGACY_PAGE_URL = new RegExp(
  `(?:https?://[^\\s\\"'<>\\x60]+)?/api/pages/([^/\\s\\"'<>\\x60]+)/(${NODE_ID})(/[^?#\\s\\"'<>\\x60]*)?`,
  "g",
);
const RELATIVE_HTML_URL = /(?<![A-Za-z0-9_.:/-])((?:\.{1,2}\/)*[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)*\.html(?:[?#][^"'<>`\s]*)?)/g;
const EXPLICIT_PAGE_PATH = new RegExp(
  `^/api/users/([^/]+)/maps/([^/]+)/pages/(${NODE_ID})(/[^?#]*)?$`,
);

function decodePathPart(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function blankExternalReference(): string {
  return "about:blank#kw-outside-reference";
}

function explicitPageUrl(userId: string, mapId: string, nodeId: string, tail: string): string {
  return `/api/users/${encodeURIComponent(userId)}/maps/${encodeURIComponent(mapId)}/pages/${nodeId}${tail}`;
}

function rewriteExplicitPageUrl(
  match: string,
  userId: string,
  mapId: string,
  nodeId: string,
  tail: string | undefined,
  idMap: ReadonlyMap<string, string>,
  context: TransferHtmlRewriteContext,
): string {
  if (
    decodePathPart(userId) !== context.userId ||
    decodePathPart(mapId) !== context.sourceMapId ||
    !tail
  ) {
    return match;
  }
  const mapped = idMap.get(nodeId);
  if (mapped !== undefined) {
    return explicitPageUrl(context.userId, context.targetMapId, mapped, tail);
  }
  if (context.externalRefs === "drop") return blankExternalReference();
  return explicitPageUrl(context.userId, context.sourceMapId, nodeId, tail);
}

function rewriteLegacyPageUrl(
  match: string,
  scopeId: string,
  nodeId: string,
  tail: string | undefined,
  idMap: ReadonlyMap<string, string>,
  context: TransferHtmlRewriteContext,
): string {
  if (
    (decodePathPart(scopeId) !== context.userId &&
      decodePathPart(scopeId) !== context.sourceMapId) ||
    !tail
  ) {
    return match;
  }
  const mapped = idMap.get(nodeId);
  if (mapped !== undefined) return `/api/pages/${context.targetMapId}/${mapped}${tail}`;
  if (context.externalRefs === "drop") return blankExternalReference();
  return explicitPageUrl(context.userId, context.sourceMapId, nodeId, tail);
}

function rewriteRelativeHtmlUrl(
  reference: string,
  idMap: ReadonlyMap<string, string>,
  context: TransferHtmlRewriteContext,
  filename: string,
): string {
  const base = new URL(
    explicitPageUrl(
      context.userId,
      context.sourceMapId,
      context.sourceNodeId,
      `/${filename.split("/").map(encodeURIComponent).join("/")}`,
    ),
    "https://knowledge-world.invalid",
  );
  let resolved: URL;
  try {
    resolved = new URL(reference, base);
  } catch {
    return reference;
  }
  const match = EXPLICIT_PAGE_PATH.exec(resolved.pathname);
  if (!match) return reference;
  const [, rawUserId, rawMapId, nodeId, tail = ""] = match;
  if (
    rawUserId === undefined ||
    rawMapId === undefined ||
    nodeId === undefined ||
    decodePathPart(rawUserId) !== context.userId ||
    decodePathPart(rawMapId) !== context.sourceMapId
  ) {
    return reference;
  }
  const mapped = idMap.get(nodeId);
  if (mapped === undefined && context.externalRefs === "drop") {
    return blankExternalReference();
  }
  const outputMapId = mapped === undefined ? context.sourceMapId : context.targetMapId;
  const outputNodeId = mapped ?? nodeId;
  return `${explicitPageUrl(context.userId, outputMapId, outputNodeId, tail)}${resolved.search}${resolved.hash}`;
}

/** Rewrite page links while a node subtree moves between map-scoped page routes. */
export function remapTransferHtmlUrls(
  html: string,
  idMap: ReadonlyMap<string, string>,
  context: TransferHtmlRewriteContext,
  filename: string,
): string {
  let result = html.replace(
    EXPLICIT_PAGE_URL,
    (match, userId: string, mapId: string, nodeId: string, tail: string | undefined) =>
      rewriteExplicitPageUrl(match, userId, mapId, nodeId, tail, idMap, context),
  );
  result = result.replace(
    LEGACY_PAGE_URL,
    (match, scopeId: string, nodeId: string, tail: string | undefined) =>
      rewriteLegacyPageUrl(match, scopeId, nodeId, tail, idMap, context),
  );
  return result.replace(RELATIVE_HTML_URL, (reference) =>
    rewriteRelativeHtmlUrl(reference, idMap, context, filename),
  );
}