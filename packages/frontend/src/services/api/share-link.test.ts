import { describe, it, expect, vi } from "vitest";
import {
  apiExportSubtree,
  apiExportFullMap,
  apiPreviewExportSubtree,
  apiPreviewExportFullMap,
} from "./share.js";
import type { Transport } from "../transport.js";

function blobTransport(): { transport: Transport; requestBlob: ReturnType<typeof vi.fn> } {
  const requestBlob = vi.fn().mockResolvedValue(new Blob(["zip"]));
  return { transport: { requestBlob } as unknown as Transport, requestBlob };
}

describe("apiExport linkMode 透传", () => {
  it("缺省不带 query（keep 零回归）", async () => {
    const { transport, requestBlob } = blobTransport();
    await apiExportSubtree("u1", "pressure", transport);
    expect(requestBlob).toHaveBeenCalledOnce();
    const params = requestBlob.mock.calls[0][1] as { _url: string };
    expect(params._url).toBe("/api/share/u1/export/pressure");
  });

  it("materialize/skeleton 拼 ?link_mode=", async () => {
    const { transport, requestBlob } = blobTransport();
    await apiExportSubtree("u1", "pressure", transport, "materialize");
    expect((requestBlob.mock.calls[0][1] as { _url: string })._url).toBe(
      "/api/share/u1/export/pressure?link_mode=materialize",
    );
    await apiExportFullMap("u1", transport, "skeleton");
    const last = requestBlob.mock.calls[requestBlob.mock.calls.length - 1][1] as { _url: string };
    expect(last._url).toBe("/api/share/u1/export-full?link_mode=skeleton");
  });

  it("keep 显式传也不拼 query", async () => {
    const { transport, requestBlob } = blobTransport();
    await apiExportFullMap("u1", transport, "keep");
    expect((requestBlob.mock.calls[0][1] as { _url: string })._url).toBe("/api/share/u1/export-full");
  });

  it("passes expected_digest to subtree/full export requests", async () => {
    const digest = "a".repeat(64);
    const { transport, requestBlob } = blobTransport();
    await apiExportSubtree("u1", "pressure", transport, undefined, digest);
    expect((requestBlob.mock.calls[0][1] as { _url: string })._url).toBe(
      `/api/share/u1/export/pressure?expected_digest=${digest}`,
    );
    await apiExportFullMap("u1", transport, undefined, digest);
    expect((requestBlob.mock.calls[1][1] as { _url: string })._url).toBe(
      `/api/share/u1/export-full?expected_digest=${digest}`,
    );
  });

  it("requests read-only export preview with its stats and digest", async () => {
    const preview = {
      root_id: "pressure",
      link_mode: "keep" as const,
      package_digest: "b".repeat(64),
      node_count: 1,
      html_count: 0,
      note_count: 1,
      note_asset_count: 2,
      missing_note_assets: 1,
      external_note_images: 3,
      link_count: 0,
      materialized_count: 0,
      skeleton_count: 0,
      entry_count: 4,
      total_bytes: 123,
    };
    const request = vi.fn().mockResolvedValue(preview);
    const transport = { request } as unknown as Transport;
    const result = await apiPreviewExportSubtree("u1", "pressure", transport);
    expect(result).toEqual(preview);
    expect(request).toHaveBeenCalledWith("share:exportPreviewSubtree", {
      _url: "/api/share/u1/export-preview/pressure",
      userId: "u1",
      nodeId: "pressure",
    });
    await apiPreviewExportFullMap("u1", transport, "materialize");
    expect((request.mock.calls[1]![1] as { _url: string })._url).toBe(
      "/api/share/u1/export-preview/root?link_mode=materialize",
    );
  });
});
