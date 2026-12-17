/**
 * Node ID utilities — re-exported from @knowledge-world/shared.
 *
 * The implementation lives in packages/shared/src/schemas/node-id.ts so the frontend
 * can reuse it (inline-edit's id derivation) without duplicating logic. This file keeps
 * the original `./node-id-utils.js` import path working for all backend callers
 * (path-guard, map-service, share-service).
 */
export {
  NODE_ID_RE,
  resolveIdConflicts,
  sanitizeId,
  TEMP_NODE_ID_PREFIX,
  isTempNodeId,
  tryDeriveSemanticId,
} from "@knowledge-world/shared";
