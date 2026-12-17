import { describe, it, expect, vi, beforeEach } from "vitest";
import {
  apiListDependencyGraphFiles,
  apiGetDependencyGraphFile,
  apiSaveDependencyGraphFile,
  apiListDependencyGraphRoots,
  apiBrowseDependencyGraphRoot,
  apiUploadDependencyGraph,
  type DependencyGraph,
} from "./dependency-graph.js";
import { HttpTransport } from "../http-transport.js";
import type { Transport } from "../transport.js";

function mockTransport(fn: typeof fetch): Transport {
  return new HttpTransport({ fetchFn: fn });
}

function okJson(body: unknown) {
  return new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });
}

const TINY: DependencyGraph = { version: 1, nodes: [], edges: [] };

describe("dependency-graph 多文件 api", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it("list → GET /api/dependency-graph/:userId/files", async () => {
    const mockFetch = vi.fn().mockResolvedValue(okJson({ files: ["graph.yaml"] }));
    const files = await apiListDependencyGraphFiles("u1", mockTransport(mockFetch));
    expect(files).toEqual(["graph.yaml"]);
    const [url, init] = mockFetch.mock.calls[0];
    expect(url).toBe("/api/dependency-graph/u1/files");
    expect(init.method).toBe("GET");
  });

  it("getFile → GET …/file?path=<encode>&root=", async () => {
    const mockFetch = vi.fn().mockResolvedValue(okJson(TINY));
    await apiGetDependencyGraphFile("u1", "mathematics/a.yaml", "data", mockTransport(mockFetch));
    const [url, init] = mockFetch.mock.calls[0];
    expect(url).toBe("/api/dependency-graph/u1/file?path=mathematics%2Fa.yaml&root=data");
    expect(init.method).toBe("GET");
  });

  it("saveFile → PUT …/file，path/root 进 JSON body", async () => {
    const mockFetch = vi.fn().mockResolvedValue(okJson({ ok: true, commit_hash: null }));
    const res = await apiSaveDependencyGraphFile("u1", "sub/x.yaml", TINY, "project", mockTransport(mockFetch));
    expect(res.ok).toBe(true);
    const [url, init] = mockFetch.mock.calls[0];
    expect(url).toBe("/api/dependency-graph/u1/file");
    expect(init.method).toBe("PUT");
    const body = JSON.parse(init.body as string) as Record<string, unknown>;
    expect(body.path).toBe("sub/x.yaml");
    expect(body.root).toBe("project");
    expect(body.version).toBe(1);
  });

  it("roots → GET …/roots", async () => {
    const mockFetch = vi.fn().mockResolvedValue(okJson({ roots: [{ id: "data", label: "d", path: "/x" }] }));
    const roots = await apiListDependencyGraphRoots("u1", mockTransport(mockFetch));
    expect(roots[0]?.id).toBe("data");
    const [url] = mockFetch.mock.calls[0];
    expect(url).toBe("/api/dependency-graph/u1/roots");
  });

  it("browse → GET …/browse?root=&dir=", async () => {
    const mockFetch = vi.fn().mockResolvedValue(okJson({ dirs: [], files: [], dir: "a", root: { id: "data", label: "d", path: "/x" } }));
    await apiBrowseDependencyGraphRoot("u1", "project", "a/b", mockTransport(mockFetch));
    const [url] = mockFetch.mock.calls[0];
    expect(url).toBe("/api/dependency-graph/u1/browse?root=project&dir=a%2Fb");
  });

  it("upload → POST …/upload，filename/content 进 JSON body", async () => {
    const mockFetch = vi.fn().mockResolvedValue(okJson({ ok: true, path: "mathematics-a.yaml", commit_hash: null }));
    const res = await apiUploadDependencyGraph("u1", "a.yaml", "version: 1\nnodes: []\nedges: []\n", mockTransport(mockFetch));
    expect(res.path).toBe("mathematics-a.yaml");
    const [url, init] = mockFetch.mock.calls[0];
    expect(url).toBe("/api/dependency-graph/u1/upload");
    expect(init.method).toBe("POST");
    const body = JSON.parse(init.body as string) as Record<string, unknown>;
    expect(body.filename).toBe("a.yaml");
    expect(body.content).toContain("version: 1");
  });

  it("upload 失败时抛出后端的中文错误文案（不暴露 Request failed 外壳）", async () => {
    const mockFetch = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ error: "存在循环依赖（a → b → a）", code: "CYCLE" }), {
        status: 400,
        headers: { "Content-Type": "application/json" },
      }),
    );
    await expect(
      apiUploadDependencyGraph("u1", "a.yaml", "bad", mockTransport(mockFetch)),
    ).rejects.toThrow("存在循环依赖（a → b → a）");
  });
});
