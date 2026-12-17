/**
 * Cross-Functional Test M1 — Binary ZIP parity across transport layer.
 *
 * Guarded invariant: INV-8 (dual-mode equivalence: the same operation behaves
 * identically under desktop IPC and server HTTP transport).
 * Layer: I (transport layer)  |  Priority: P1
 *
 * ---------------------------------------------------------------------------
 * IMPORTANT FINDING from code investigation (must be read alongside this file):
 * ---------------------------------------------------------------------------
 * `ElectronTransport` (ipc-transport.ts) is marked `@deprecated` and does NOT
 * implement `requestBlob` or `sendBlob`. Desktop mode now boots a fork'd
 * backend HTTP server and connects to it via `HttpTransport` with
 * `baseUrl = "http://localhost:3001"`. Binary ZIP transfer therefore does NOT
 * flow through the IPC transport at all — both desktop and server modes use
 * `HttpTransport`.
 *
 * Because of this, M1 cannot perform a literal "IPC vs HTTP byte-for-byte
 * comparison" for binary payloads: the IPC path does not carry binary. M1 is
 * thus scoped to:
 *
 *   1. HttpTransport binary integrity (export direction via requestBlob,
 *      import direction via sendBlob) — bytes are not corrupted by the
 *      fetch → Blob → fetch round-trip. This single transport serves both
 *      desktop (baseUrl=localhost:3001) and server (relative URL) modes, so
 *      byte parity between the two deployment modes reduces to "HttpTransport
 *      preserves bytes regardless of baseUrl".
 *   2. ElectronTransport does NOT advertise binary methods — guards the
 *      architectural decision that desktop never routes ZIP through IPC. If
 *      someone adds a buggy `requestBlob`/`sendBlob` to ElectronTransport,
 *      this test fails and forces a conscious review.
 *   3. api.ts guards — `apiExportSubtree` / `apiImportSubtree` etc. must
 *      throw a clear error when handed a transport without binary methods,
 *      rather than silently corrupting data.
 *
 * If the architecture changes and ElectronTransport regains binary methods,
 * extend this file with a true cross-transport byte comparison at that time.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { HttpTransport } from "./http-transport.js";
import { ElectronTransport } from "./ipc-transport.js";
import type { Transport } from "./transport.js";
import {
  apiExportSubtree,
  apiExportFullMap,
  apiPreviewImport,
  apiImportSubtree,
} from "./api/index.js";

// ---------------------------------------------------------------------------
// Test ZIP payload — realistic-ish binary content covering edge-case bytes.
// Real ZIP files start with PK\x03\x04 and contain arbitrary byte values.
// We deliberately include 0x00, 0xFF, and a multibyte run to catch any
// encoding/decoding corruption (base64 round-trip, UTF-8 mangling, etc.).
// ---------------------------------------------------------------------------

const ZIP_MAGIC = [0x50, 0x4b, 0x03, 0x04] as const; // "PK\x03\x04"

function makeZipBytes(): Uint8Array {
  const bytes = new Uint8Array([
    ...ZIP_MAGIC,
    0x00, // NUL byte — dangerous if any layer treats body as text/C-string
    0xff, // high byte — dangerous under Latin-1 / UTF-8 misinterpretation
    0x0a, // LF — dangerous if any layer normalizes newlines
    0x0d, // CR — dangerous if any layer normalizes newlines
    0x22, // double-quote — dangerous in JSON string embedding
    0x5c, // backslash — dangerous in JSON / string escaping
    0xe4, 0xbd, 0xa0, // UTF-8 "你" — multibyte, catches truncation
    0xf0, 0x9f, 0x97, 0x84, // UTF-8 "🗂" 4-byte emoji — catches 4-byte truncation
    ...Array.from({ length: 256 }, (_, i) => i), // full 0x00-0xFF cycle
  ]);
  return bytes;
}

/**
 * Extract bytes from a Blob.
 *
 * Multiple Blob implementations coexist in the jsdom test environment:
 *   - undici Blob (returned by global `Response.blob()` / `new Response(bytes)`)
 *   - jsdom Blob (the global `Blob` constructor in jsdom)
 *
 * jsdom's Blob lacks `arrayBuffer()`, and `new Response(blob).arrayBuffer()`
 * is ALSO unsafe in jsdom — it decodes the Blob as UTF-8 text and re-encodes
 * it, corrupting non-UTF-8 byte sequences (e.g. a 17-byte ZIP header becomes
 * 13 bytes). `FileReader.readAsArrayBuffer` works for jsdom Blobs but throws
 * "parameter 1 is not of type 'Blob'" when handed an undici Blob (Node v20
 * with undici's stricter brand check).
 *
 * Strategy: try `blob.arrayBuffer()` first (undici Blob supports it and returns
 * raw bytes), then fall back to `FileReader.readAsArrayBuffer` (jsdom Blob).
 */
async function blobBytes(blob: Blob): Promise<Uint8Array> {
  // undici Blob has arrayBuffer() that returns raw bytes verbatim.
  if (typeof (blob as Blob & { arrayBuffer?: () => Promise<ArrayBuffer> }).arrayBuffer === "function") {
    const buf = await (blob as Blob & { arrayBuffer: () => Promise<ArrayBuffer> }).arrayBuffer();
    return new Uint8Array(buf);
  }
  // jsdom Blob — use FileReader, the one jsdom-supported path for raw bytes.
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(new Uint8Array(reader.result as ArrayBuffer));
    reader.onerror = () => reject(reader.error);
    reader.readAsArrayBuffer(blob);
  });
}

/** Compare two byte sources for exact equality. */
function bytesEqual(a: ArrayBuffer | Uint8Array, b: ArrayBuffer | Uint8Array): boolean {
  const va = a instanceof Uint8Array ? a : new Uint8Array(a);
  const vb = b instanceof Uint8Array ? b : new Uint8Array(b);
  if (va.length !== vb.length) return false;
  for (let i = 0; i < va.length; i++) {
    if (va[i] !== vb[i]) return false;
  }
  return true;
}

// ---------------------------------------------------------------------------
// 1. HttpTransport.requestBlob — export direction byte integrity
// ---------------------------------------------------------------------------

describe("M1: HttpTransport.requestBlob preserves binary bytes (export direction)", () => {
  let originalZip: Uint8Array;

  beforeEach(() => {
    originalZip = makeZipBytes();
  });

  it("returns a Blob whose bytes exactly match the backend response body", async () => {
    const mockFetch = vi.fn().mockResolvedValue(
      new Response(originalZip, {
        status: 200,
        headers: { "Content-Type": "application/zip" },
      }),
    );
    const transport = new HttpTransport({ fetchFn: mockFetch });

    const blob = await transport.requestBlob("share:exportSubtree", {
      _url: "/api/share/user1/export/root",
      userId: "user1",
      nodeId: "root",
    });

    // Node v20 + jsdom: `Response.blob()` returns an undici Blob, while the
    // global `Blob` is jsdom's. They are different classes, so instanceof is
    // unreliable. Assert the Blob contract by duck-typing (size + arrayBuffer
    // or slice), which holds for both implementations.
    expect(typeof blob.size).toBe("number");
    expect(typeof (blob as Blob & { arrayBuffer?: unknown }).arrayBuffer === "function" ||
      typeof (blob as Blob & { slice?: unknown }).slice === "function").toBe(true);
    expect(blob.size).toBe(originalZip.length);

    const returned = await blobBytes(blob);
    expect(bytesEqual(returned, originalZip)).toBe(true);
  });

  it("preserves bytes identically with baseUrl set (desktop mode) and without (server mode)", async () => {
    // Same backend payload, two transport configs representing desktop vs server.
    const desktopFetch = vi.fn().mockResolvedValue(
      new Response(originalZip, { status: 200, headers: { "Content-Type": "application/zip" } }),
    );
    const serverFetch = vi.fn().mockResolvedValue(
      new Response(originalZip, { status: 200, headers: { "Content-Type": "application/zip" } }),
    );
    const desktopTransport = new HttpTransport({
      baseUrl: "http://localhost:3001",
      fetchFn: desktopFetch,
    });
    const serverTransport = new HttpTransport({ fetchFn: serverFetch });

    const desktopBlob = await desktopTransport.requestBlob("share:exportSubtree", {
      _url: "/api/share/user1/export/root",
      userId: "user1",
      nodeId: "root",
    });
    const serverBlob = await serverTransport.requestBlob("share:exportSubtree", {
      _url: "/api/share/user1/export/root",
      userId: "user1",
      nodeId: "root",
    });

    // Desktop request must target the fork'd backend origin.
    const desktopUrl = (desktopFetch.mock.calls[0] as [string, RequestInit])[0];
    const serverUrl = (serverFetch.mock.calls[0] as [string, RequestInit])[0];
    expect(desktopUrl).toBe("http://localhost:3001/api/share/user1/export/root");
    expect(serverUrl).toBe("/api/share/user1/export/root");

    // INV-8: bytes identical across the two deployment modes.
    const desktopBytes = await blobBytes(desktopBlob);
    const serverBytes = await blobBytes(serverBlob);
    expect(desktopBytes.length).toBe(serverBytes.length);
    expect(bytesEqual(desktopBytes, serverBytes)).toBe(true);
    expect(bytesEqual(desktopBytes, originalZip)).toBe(true);
    expect(bytesEqual(serverBytes, originalZip)).toBe(true);
  });

  it("throws on non-ok response without returning corrupted data", async () => {
    const mockFetch = vi.fn().mockResolvedValue(new Response("boom", { status: 500 }));
    const transport = new HttpTransport({ fetchFn: mockFetch });

    await expect(
      transport.requestBlob("share:exportSubtree", {
        _url: "/api/share/user1/export/root",
        userId: "user1",
      }),
    ).rejects.toThrow("Request failed: 500");
  });
});

// ---------------------------------------------------------------------------
// 2. HttpTransport.sendBlob — import direction byte integrity
// ---------------------------------------------------------------------------

describe("M1: HttpTransport.sendBlob transmits binary bytes verbatim (import direction)", () => {
  let originalZip: Uint8Array;

  beforeEach(() => {
    originalZip = makeZipBytes();
  });

  it("sends the Blob as the fetch body with application/zip Content-Type", async () => {
    const mockFetch = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    );
    const transport = new HttpTransport({ fetchFn: mockFetch });
    const zipBlob = new Blob([originalZip], { type: "application/zip" });

    await transport.sendBlob(
      "share:previewImport",
      { _url: "/api/share/user1/preview", _method: "POST", userId: "user1" },
      zipBlob,
    );

    const [url, init] = mockFetch.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("/api/share/user1/preview");
    expect(init.method).toBe("POST");
    expect(init.headers).toEqual({ "Content-Type": "application/zip" });

    // The Blob must be passed straight through as the body — not stringified,
    // not base64-encoded, not JSON-wrapped.
    expect(init.body).toBe(zipBlob);
  });

  it("delivers bytes to the backend that exactly match the frontend Blob (server mode)", async () => {
    const mockFetch = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ ok: true }), { status: 200 }),
    );
    const transport = new HttpTransport({ fetchFn: mockFetch });
    const zipBlob = new Blob([originalZip], { type: "application/zip" });

    await transport.sendBlob(
      "share:importSubtree",
      {
        _url: "/api/share/user1/import?parent_id=root",
        _method: "POST",
        userId: "user1",
      },
      zipBlob,
    );

    const init = (mockFetch.mock.calls[0] as [string, RequestInit])[1];
    const sentBlob = init.body as Blob;
    const sentBytes = await blobBytes(sentBlob);
    expect(bytesEqual(sentBytes, originalZip)).toBe(true);
  });

  it("delivers identical bytes with baseUrl set (desktop mode) and without (server mode)", async () => {
    const desktopFetch = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ ok: true }), { status: 200 }),
    );
    const serverFetch = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ ok: true }), { status: 200 }),
    );
    const desktopTransport = new HttpTransport({
      baseUrl: "http://localhost:3001",
      fetchFn: desktopFetch,
    });
    const serverTransport = new HttpTransport({ fetchFn: serverFetch });

    const blob = new Blob([originalZip], { type: "application/zip" });

    await desktopTransport.sendBlob(
      "share:importSubtree",
      { _url: "/api/share/u/import?parent_id=root", _method: "POST", userId: "u" },
      blob,
    );
    await serverTransport.sendBlob(
      "share:importSubtree",
      { _url: "/api/share/u/import?parent_id=root", _method: "POST", userId: "u" },
      blob,
    );

    const desktopInit = (desktopFetch.mock.calls[0] as [string, RequestInit])[1];
    const serverInit = (serverFetch.mock.calls[0] as [string, RequestInit])[1];

    const desktopUrl = (desktopFetch.mock.calls[0] as [string, RequestInit])[0];
    expect(desktopUrl).toBe("http://localhost:3001/api/share/u/import?parent_id=root");

    const desktopBytes = await blobBytes(desktopInit.body as Blob);
    const serverBytes = await blobBytes(serverInit.body as Blob);
    expect(bytesEqual(desktopBytes, serverBytes)).toBe(true);
    expect(bytesEqual(desktopBytes, originalZip)).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// 3. Round-trip: export then import — bytes survive the full cycle
// ---------------------------------------------------------------------------

describe("M1: export → import round-trip preserves bytes", () => {
  it("bytes received via requestBlob, when re-sent via sendBlob, arrive unchanged", async () => {
    const originalZip = makeZipBytes();

    // Step 1: export — backend returns the ZIP, HttpTransport gives us a Blob.
    const exportFetch = vi.fn().mockResolvedValue(
      new Response(originalZip, {
        status: 200,
        headers: { "Content-Type": "application/zip" },
      }),
    );
    const transport = new HttpTransport({ fetchFn: exportFetch });
    const exportedBlob = await transport.requestBlob("share:exportSubtree", {
      _url: "/api/share/u/export/root",
      userId: "u",
      nodeId: "root",
    });

    // Step 2: import — send that same Blob back. Capture what fetch receives.
    const importFetch = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ ok: true }), { status: 200 }),
    );
    const importTransport = new HttpTransport({ fetchFn: importFetch });
    await importTransport.sendBlob(
      "share:importSubtree",
      { _url: "/api/share/u/import?parent_id=root", _method: "POST", userId: "u" },
      exportedBlob,
    );

    const sentBody = (importFetch.mock.calls[0] as [string, RequestInit])[1].body as Blob;
    const sentBytes = await blobBytes(sentBody);
    expect(bytesEqual(sentBytes, originalZip)).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// 4. ElectronTransport — does NOT implement binary methods (architectural guard)
// ---------------------------------------------------------------------------

describe("M1: ElectronTransport does not route binary through IPC (architectural guard)", () => {
  let mockElectronAPI: {
    invoke: ReturnType<typeof vi.fn>;
    onStream: ReturnType<typeof vi.fn>;
    deploymentMode: string;
  };

  beforeEach(() => {
    mockElectronAPI = {
      invoke: vi.fn(),
      onStream: vi.fn(),
      deploymentMode: "desktop",
    };
    (window as unknown as { electronAPI: unknown }).electronAPI = mockElectronAPI;
  });

  afterEach(() => {
    delete (window as unknown as { electronAPI?: unknown }).electronAPI;
  });

  it("does not advertise requestBlob", () => {
    const transport = new ElectronTransport();
    expect(transport.requestBlob).toBeUndefined();
  });

  it("does not advertise sendBlob", () => {
    const transport = new ElectronTransport();
    expect(transport.sendBlob).toBeUndefined();
  });

  it("satisfies the Transport interface using only request + stream (no binary path)", () => {
    const t: Transport = new ElectronTransport();
    expect(typeof t.request).toBe("function");
    expect(typeof t.stream).toBe("function");
    // Binary methods intentionally absent — desktop uses HttpTransport for ZIP.
  });
});

// ---------------------------------------------------------------------------
// 5. api.ts binary guards — fail loudly when transport lacks binary methods
// ---------------------------------------------------------------------------

describe("M1: api.ts throws when transport lacks binary methods (no silent corruption)", () => {
  // A JSON-only transport, mimicking what ElectronTransport currently is.
  const jsonOnlyTransport: Transport = {
    request: vi.fn().mockResolvedValue({}),
    stream: vi.fn().mockResolvedValue(undefined),
    // requestBlob / sendBlob deliberately omitted
  };

  it("apiExportSubtree throws a clear error", async () => {
    await expect(
      apiExportSubtree("u", "root", jsonOnlyTransport),
    ).rejects.toThrow("transport does not support binary requests (requestBlob)");
  });

  it("apiExportFullMap throws a clear error", async () => {
    await expect(
      apiExportFullMap("u", jsonOnlyTransport),
    ).rejects.toThrow("transport does not support binary requests (requestBlob)");
  });

  it("apiPreviewImport throws a clear error", async () => {
    const blob = new Blob([makeZipBytes()], { type: "application/zip" });
    await expect(
      apiPreviewImport("u", blob, jsonOnlyTransport),
    ).rejects.toThrow("transport does not support binary uploads (sendBlob)");
  });

  it("apiImportSubtree throws a clear error", async () => {
    const blob = new Blob([makeZipBytes()], { type: "application/zip" });
    await expect(
      apiImportSubtree("u", "root", blob, undefined, jsonOnlyTransport),
    ).rejects.toThrow("transport does not support binary uploads (sendBlob)");
  });
});

// ---------------------------------------------------------------------------
// 6. api.ts — happy path through HttpTransport preserves bytes end to end
// ---------------------------------------------------------------------------

describe("M1: api.ts binary functions preserve bytes through HttpTransport", () => {
  let originalZip: Uint8Array;

  beforeEach(() => {
    originalZip = makeZipBytes();
  });

  it("apiExportSubtree returns a Blob whose bytes match the backend response", async () => {
    const mockFetch = vi.fn().mockResolvedValue(
      new Response(originalZip, {
        status: 200,
        headers: { "Content-Type": "application/zip" },
      }),
    );
    const transport = new HttpTransport({ fetchFn: mockFetch });

    const blob = await apiExportSubtree("u", "math-fraction", transport);

    expect(mockFetch).toHaveBeenCalledWith(
      "/api/share/u/export/math-fraction",
      expect.objectContaining({ method: "GET" }),
    );
    const bytes = await blobBytes(blob);
    expect(bytesEqual(bytes, originalZip)).toBe(true);
  });

  it("apiPreviewImport sends the Blob verbatim as the fetch body", async () => {
    const mockFetch = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ conflicts: [], idMap: {} }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    );
    const transport = new HttpTransport({ fetchFn: mockFetch });
    const blob = new Blob([originalZip], { type: "application/zip" });

    await apiPreviewImport("u", blob, transport);

    const [url, init] = mockFetch.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("/api/share/u/preview");
    expect(init.method).toBe("POST");
    expect(init.body).toBe(blob);
    expect(init.headers).toEqual({ "Content-Type": "application/zip" });
  });

  it("apiImportSubtree builds the correct query string and sends the Blob verbatim", async () => {
    const mockFetch = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ newNodes: [] }), { status: 200 }),
    );
    const transport = new HttpTransport({ fetchFn: mockFetch });
    const blob = new Blob([originalZip], { type: "application/zip" });

    await apiImportSubtree("u", "root", blob, "copy-1", transport);

    const [url, init] = mockFetch.mock.calls[0] as [string, RequestInit];
    expect(url).toBe(
      "/api/share/u/import?parent_id=root&id_prefix=copy-1",
    );
    expect(init.method).toBe("POST");
    expect(init.body).toBe(blob);

    // Bytes the backend receives match the original.
    const sentBytes = await blobBytes(init.body as Blob);
    expect(bytesEqual(sentBytes, originalZip)).toBe(true);
  });
});
