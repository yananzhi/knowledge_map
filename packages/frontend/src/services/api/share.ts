import {
  ShareExportPreviewSchema,
  type PlanForkResult,
  type PlanImportPreview,
  type LinkExportMode,
  type ShareExportPreview,
} from "@knowledge-world/shared";
import type { Transport } from "../transport.js";
import { defaultTransport } from "./transport.js";

// ---------------------------------------------------------------------------
// Share / export-import (ZIP transport)
// ---------------------------------------------------------------------------

/** Export a subtree (or the full map when nodeId === "root") as a ZIP Blob.
 *  V15 linkMode（默认 keep）：materialize 展开为实体，skeleton 去页成空节点。 */
export async function apiExportSubtree(
  userId: string,
  nodeId: string,
  transport: Transport = defaultTransport(),
  linkMode?: LinkExportMode,
  expectedDigest?: string,
): Promise<Blob> {
  if (!transport.requestBlob) {
    throw new Error("transport does not support binary requests (requestBlob)");
  }
  const query = new URLSearchParams();
  if (linkMode && linkMode !== "keep") query.set("link_mode", linkMode);
  if (expectedDigest) query.set("expected_digest", expectedDigest);
  const qs = query.size > 0 ? `?${query.toString()}` : "";
  return transport.requestBlob("share:exportSubtree", {
    _url: `/api/share/${userId}/export/${encodeURIComponent(nodeId)}${qs}`,
    userId,
    nodeId,
  });
}

/** Export the full knowledge map as a ZIP Blob. */
export async function apiExportFullMap(
  userId: string,
  transport: Transport = defaultTransport(),
  linkMode?: LinkExportMode,
  expectedDigest?: string,
): Promise<Blob> {
  if (!transport.requestBlob) {
    throw new Error("transport does not support binary requests (requestBlob)");
  }
  const query = new URLSearchParams();
  if (linkMode && linkMode !== "keep") query.set("link_mode", linkMode);
  if (expectedDigest) query.set("expected_digest", expectedDigest);
  const qs = query.size > 0 ? `?${query.toString()}` : "";
  return transport.requestBlob("share:exportFull", {
    _url: `/api/share/${userId}/export-full${qs}`,
    userId,
  });
}

export async function apiPreviewExportSubtree(
  userId: string,
  nodeId: string,
  transport: Transport = defaultTransport(),
  linkMode?: LinkExportMode,
): Promise<ShareExportPreview> {
  const query = new URLSearchParams();
  if (linkMode && linkMode !== "keep") query.set("link_mode", linkMode);
  const qs = query.size > 0 ? `?${query.toString()}` : "";
  const raw = await transport.request("share:exportPreviewSubtree", {
    _url: `/api/share/${userId}/export-preview/${encodeURIComponent(nodeId)}${qs}`,
    userId,
    nodeId,
  });
  return ShareExportPreviewSchema.parse(raw);
}

export async function apiPreviewExportFullMap(
  userId: string,
  transport: Transport = defaultTransport(),
  linkMode?: LinkExportMode,
): Promise<ShareExportPreview> {
  return apiPreviewExportSubtree(userId, "root", transport, linkMode);
}

/**
 * Preview a ZIP import — returns conflict/id-map metadata.
 *
 * 返回类型用 `PlanImportPreview`（`ImportPreview` 的超集）：服务端只在计划包里带
 * `kind` 等计划字段，子树包响应沿用老契约不带 ⇒ 那些字段在类型上是 optional，
 * 消费端把缺省当 `subtree`（设计 §4.3，零回归）。
 */
export interface PreviewImportOpts {
  id_prefix?: string;
  parent_id?: string;
}

export async function apiPreviewImport(
  userId: string,
  zipBlob: Blob,
  idPrefixOrTransport?: string | Transport | PreviewImportOpts,
  maybeTransport?: Transport,
): Promise<PlanImportPreview> {
  // 兼容老调用 apiPreviewImport(u, blob, transport)：第三参可能是 Transport。
  const isTransportLike = (v: unknown): v is Transport =>
    typeof v === "object" && v !== null && ("sendBlob" in v || "request" in v);
  const opts: PreviewImportOpts =
    typeof idPrefixOrTransport === "string"
      ? { id_prefix: idPrefixOrTransport }
      : isTransportLike(idPrefixOrTransport)
        ? {}
        : (idPrefixOrTransport ?? {});
  const transport = isTransportLike(idPrefixOrTransport)
    ? idPrefixOrTransport
    : (maybeTransport ?? defaultTransport());
  if (!transport.sendBlob) {
    throw new Error("transport does not support binary uploads (sendBlob)");
  }
  const query = new URLSearchParams();
  if (opts.id_prefix) query.set("id_prefix", opts.id_prefix);
  if (opts.parent_id) query.set("parent_id", opts.parent_id);
  const suffix = query.size > 0 ? `?${query.toString()}` : "";
  return transport.sendBlob("share:previewImport", {
    _url: `/api/share/${userId}/preview${suffix}`,
    _method: "POST",
    userId,
  }, zipBlob) as Promise<PlanImportPreview>;
}

/**
 * Import a ZIP package under parentId.
 *
 * 返回 `ForkResult` 的超集：计划包会多带 `kind` / `plan_id` / 计数等字段，
 * 子树包仍是老形状（因此那些字段 optional）。
 */
export interface ImportBindingOpts {
  operation_id?: string;
  preview_token?: string;
}

function isTransportLike(value: unknown): value is Transport {
  return typeof value === "object" && value !== null && ("sendBlob" in value || "request" in value);
}

export async function apiImportSubtree(
  userId: string,
  parentId: string,
  zipBlob: Blob,
  idPrefix?: string,
  bindingOrTransport?: ImportBindingOpts | Transport,
  maybeTransport?: Transport,
): Promise<PlanForkResult> {
  const binding = isTransportLike(bindingOrTransport) ? {} : (bindingOrTransport ?? {});
  const transport = isTransportLike(bindingOrTransport)
    ? bindingOrTransport
    : (maybeTransport ?? defaultTransport());
  if (!transport.sendBlob) {
    throw new Error("transport does not support binary uploads (sendBlob)");
  }
  const query = new URLSearchParams();
  query.set("parent_id", parentId);
  if (idPrefix) query.set("id_prefix", idPrefix);
  if (binding.operation_id) query.set("operation_id", binding.operation_id);
  if (binding.preview_token) query.set("preview_token", binding.preview_token);
  return transport.sendBlob("share:importSubtree", {
    _url: `/api/share/${userId}/import?${query.toString()}`,
    _method: "POST",
    userId,
  }, zipBlob) as Promise<PlanForkResult>;
}
