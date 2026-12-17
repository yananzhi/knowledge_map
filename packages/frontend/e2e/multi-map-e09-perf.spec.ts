import { test, expect } from "@playwright/test";
import fse from "fs-extra";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { CURRENT_DATA_VERSION } from "@knowledge-world/shared";

/**
 * multi-map-e09-perf.spec.ts — E09 大规模读图测量（手动跑，不进默认 e2e）。
 *
 * 样本：A 约 2210 节点（10 学科 × 20 主题 × 10 页面）→ 真迁移 → B 为拆出的
 * subject-0 子树（221 节点，含指纹页）。与 fixtures.ts createPerfSplit 同形，
 * 此处手写 JSON（e2e 不 import 后端源码，惯例）。
 *
 * 测量（同条件 5 次取中位数，数字仅属本样本）：
 *   · 打开 A：首个可见 SVG 节点 id + 耗时 + /api 字节 + 请求数；
 *   · 切换 A→B：到可交互（B 画布可见）耗时；
 *   · 切图后旧图停轮询：8s 窗口内零 A 地址请求；
 *   · 迁移前后对照：V0/V1 节点数与根 children 一致；
 *   · 复制耗时（B 拆出）与 readFullMap API 耗时。
 *
 * 运行：node scripts/perf-multi-map.mjs（自动启停后端，结果落 plan/tmp/perf-e09-*.json）。
 * 主 playwright.config.ts 以 testIgnore 排除本文件（耗时分钟级，不进 release 门禁）。
 */

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATA_ROOT = path.resolve(
  process.env.KW_TRANSFER_DATA_ROOT ?? path.resolve(__dirname, "../../backend/data"),
);
const BACKEND_PORT = process.env.BACKEND_PORT ?? "3001";
const API = `http://127.0.0.1:${BACKEND_PORT}/api`;
const USER = "perfe09";
const FINGERPRINT = "KW_E09_SPLIT";
const FINGERPRINT_NODE = "split-fingerprint";
const ITERATIONS = 5;

const SPACE_DIR = path.join(DATA_ROOT, "_knowledge-maps", USER);
const OUT_PATH =
  process.env.KW_PERF_OUT ??
  path.resolve(__dirname, "../../../plan/tmp", `perf-e09-${Date.now()}.json`);

interface MapsResponse {
  layout: string;
  maps: Array<{ id: string; name: string; status: string }>;
  compat_map_id: string | null;
}

function toLetters(n: number): string {
  let out = "";
  let x = n;
  for (let i = 0; i < 3; i++) {
    out = String.fromCharCode(97 + (x % 26)) + out;
    x = Math.floor(x / 26);
  }
  return out;
}

async function resetUser(): Promise<void> {
  await fse.remove(path.join(DATA_ROOT, USER));
  await fse.remove(SPACE_DIR);
}

async function postJson<T>(url: string, payload: unknown): Promise<{ status: number; body: T }> {
  const res = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload),
  });
  const text = await res.text();
  return { status: res.status, body: (text ? JSON.parse(text) : {}) as T };
}

/** 直写 V0 大地图（与 createPerfSplit 同形）。返回 subject-0 id 与 V0 树摘要。 */
async function seedBigV0(): Promise<{ splitRootId: string; v0NodeCount: number; v0Children: string[] }> {
  const userDir = path.join(DATA_ROOT, USER);
  let counter = 0;
  const nextId = (): string => `n-${toLetters(counter++)}`;
  const children: Array<{ id: string; label: string; ref: string }> = [];
  let splitRootId = "";
  for (let s = 0; s < 10; s++) {
    const subjectId = nextId();
    if (s === 0) splitRootId = subjectId;
    const topicIds: string[] = [];
    for (let t = 0; t < 20; t++) {
      const topicId = nextId();
      topicIds.push(topicId);
      const pageIds: string[] = [];
      for (let p = 0; p < 10; p++) {
        const pageId = s === 0 && t === 0 && p === 0 ? FINGERPRINT_NODE : nextId();
        pageIds.push(pageId);
        const h1 = pageId === FINGERPRINT_NODE ? FINGERPRINT : `节点-${pageId}`;
        await fse.outputJson(path.join(userDir, "nodes", pageId, "node.json"), {
          _version: CURRENT_DATA_VERSION,
          id: pageId,
          label: `页面-${pageId}`,
          parent: topicId,
          status: "unvisited",
          children: [],
          relations: [],
          level: "general",
          tags: [],
          node_type: "page:intro",
          html_files: ["intro.html"],
          guidance: null,
          primary_html_file: "intro.html",
          link_target: null,
        });
        await fse.outputFile(
          path.join(userDir, "nodes", pageId, "intro.html"),
          `<html><body><h1>${h1}</h1></body></html>`,
        );
      }
      await fse.outputJson(path.join(userDir, "nodes", topicId, "node.json"), {
        _version: CURRENT_DATA_VERSION,
        id: topicId,
        label: `主题-${topicId}`,
        parent: subjectId,
        status: "unvisited",
        children: pageIds,
        relations: [],
        level: "general",
        tags: [],
        node_type: "knowledge",
        html_files: ["intro.html"],
        guidance: null,
        primary_html_file: "intro.html",
        link_target: null,
      });
      await fse.outputFile(
        path.join(userDir, "nodes", topicId, "intro.html"),
        `<html><body><h1>节点-${topicId}</h1></body></html>`,
      );
    }
    await fse.outputJson(path.join(userDir, "nodes", subjectId, "node.json"), {
      _version: CURRENT_DATA_VERSION,
      id: subjectId,
      label: `学科-${subjectId}`,
      status: "unvisited",
      children: topicIds,
      relations: [],
      level: "general",
      tags: [],
      node_type: "knowledge",
      html_files: ["intro.html"],
      guidance: null,
      primary_html_file: "intro.html",
      link_target: null,
    });
    await fse.outputFile(
      path.join(userDir, "nodes", subjectId, "intro.html"),
      `<html><body><h1>节点-${subjectId}</h1></body></html>`,
    );
    children.push({ id: subjectId, label: `学科-${subjectId}`, ref: `nodes/${subjectId}/node.json` });
  }
  await fse.outputJson(
    path.join(userDir, "map.json"),
    {
      _version: CURRENT_DATA_VERSION,
      _migration_failed: false,
      id: "root",
      label: "大数学",
      children,
    },
    { spaces: 2 },
  );
  const v0Tree = (await (await fetch(`${API}/map/${USER}`)).json()) as {
    nodes: Record<string, unknown>;
  };
  return {
    splitRootId,
    v0NodeCount: Object.keys(v0Tree.nodes).length,
    v0Children: children.map((c) => c.id),
  };
}

interface Prepared {
  aId: string;
  bId: string;
  splitRootId: string;
  v0NodeCount: number;
  v0Children: string[];
  copyMs: number;
}

async function prepare(): Promise<Prepared> {
  await resetUser();
  const v0 = await seedBigV0();

  const migrated = await postJson<{ layout?: string }>(
    `${API}/users/${USER}/maps/migration/retry`,
    {},
  );
  if (migrated.status !== 200 || migrated.body.layout !== "v1") {
    throw new Error(`layout migration failed: ${migrated.status} ${JSON.stringify(migrated.body)}`);
  }
  const catalog = (await (await fetch(`${API}/users/${USER}/maps`)).json()) as MapsResponse;
  const aId = catalog.compat_map_id;
  if (!aId) throw new Error("compat map id missing after migration");

  const created = await postJson<{ map?: { id: string; name: string } }>(
    `${API}/users/${USER}/maps`,
    { name: "拆出专题" },
  );
  if (created.status !== 201 || !created.body.map?.id) {
    throw new Error(`create B failed: ${created.status} ${JSON.stringify(created.body)}`);
  }
  const bId = created.body.map.id;

  const t0 = Date.now();
  const preview = await postJson<{
    operation?: { operation_id: string };
    preview?: { preview_token: string };
  }>(`${API}/users/${USER}/maps/operations/preview`, {
    type: "copy",
    source_map_id: aId,
    target_map_id: bId,
    parent_id: "root",
    input: { roots: [v0.splitRootId] },
  });
  const opId = preview.body.operation?.operation_id;
  const token = preview.body.preview?.preview_token;
  if (preview.status !== 201 || !opId || !token) {
    throw new Error(`copy preview failed: ${preview.status} ${JSON.stringify(preview.body).slice(0, 300)}`);
  }
  const confirmed = await postJson<{ status?: string }>(
    `${API}/users/${USER}/maps/operations/${opId}/confirm`,
    { preview_token: token },
  );
  if (confirmed.status !== 200 || confirmed.body.status !== "completed") {
    throw new Error(`copy confirm failed: ${confirmed.status} ${JSON.stringify(confirmed.body)}`);
  }
  const copyMs = Date.now() - t0;
  return { aId, bId, copyMs, ...v0 };
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)];
}

interface OpenSample {
  ms: number;
  firstNodeId: string | null;
  apiBytes: number;
  mapBytes: number;
  apiRequests: number;
}

async function measureOpen(
  page: import("@playwright/test").Page,
  mapId: string,
): Promise<OpenSample> {
  let apiBytes = 0;
  let mapBytes = 0;
  let apiRequests = 0;
  const onResponse = async (res: import("@playwright/test").Response): Promise<void> => {
    const url = res.url();
    if (!url.includes("/api/")) return;
    apiRequests++;
    try {
      const body = await res.body();
      apiBytes += body.length;
      if (/\/api\/(map|users\/[^/]+\/maps\/[^/]+\/map)(\?|$)/.test(url)) mapBytes += body.length;
    } catch {
      // 中止/失败的响应按 0 计，不中断测量
    }
  };
  const listener = (res: import("@playwright/test").Response): void => {
    void onResponse(res);
  };
  page.on("response", listener);
  const t0 = Date.now();
  await page.goto(`/?user=${USER}&map=${mapId}`);
  const firstNode = page.locator("svg g[data-node-id]").first();
  await expect(firstNode).toBeVisible({ timeout: 180000 });
  const ms = Date.now() - t0;
  const firstNodeId = await firstNode.getAttribute("data-node-id");
  // 放行在途 body 统计（最多 3s，不阻塞）。
  await page.waitForTimeout(3000);
  page.off("response", listener);
  return { ms, firstNodeId, apiBytes, mapBytes, apiRequests };
}

test.afterAll(async () => {
  await resetUser();
});

test("E09 大规模打开耗时（5 次）+ 迁移前后对照", async ({ page }) => {
  test.setTimeout(600000);
  const { aId, copyMs, v0NodeCount, v0Children } = await prepare();

  // 迁移前后对照：V0/V1 节点数与根 children 一致。
  const v1Tree = (await (
    await fetch(`${API}/users/${USER}/maps/${aId}/map`)
  ).json()) as { nodes: Record<string, unknown>; children?: Array<{ id: string }> };
  expect(Object.keys(v1Tree.nodes).length).toBe(v0NodeCount);
  expect((v1Tree.children ?? []).map((c) => c.id)).toEqual(v0Children);

  const samples: OpenSample[] = [];
  for (let i = 0; i < ITERATIONS; i++) {
    samples.push(await measureOpen(page, aId));
  }
  const result = {
    kind: "open-A",
    iterations: ITERATIONS,
    nodeCount: v0NodeCount,
    samples,
    median: {
      ms: median(samples.map((s) => s.ms)),
      apiBytes: median(samples.map((s) => s.apiBytes)),
      mapBytes: median(samples.map((s) => s.mapBytes)),
      apiRequests: median(samples.map((s) => s.apiRequests)),
    },
    copyMs,
  };
  await fse.outputJson(OUT_PATH, { ...(await readPrior()), openA: result }, { spaces: 2 });
  console.log(`[perf] open-A median: ${JSON.stringify(result.median)} copyMs=${copyMs}`);
  for (const s of samples) {
    expect(s.firstNodeId).toBeTruthy();
    expect(s.ms).toBeLessThan(180000);
  }
});

test("E09 切图耗时（5 次）+ 旧图停轮询", async ({ page }) => {
  test.setTimeout(600000);
  const { aId, bId } = await prepare();
  await page.goto(`/?user=${USER}&map=${aId}`);
  await expect(page.locator("svg g[data-node-id]").first()).toBeVisible({ timeout: 180000 });

  const switchMs: number[] = [];
  for (let i = 0; i < ITERATIONS; i++) {
    // 偶数轮 A→B，奇数轮 B→A，取 A→B 的中位数（双向都测，轮询只看最后一段）。
    const target = i % 2 === 0 ? bId : aId;
    const t0 = Date.now();
    await page.getByTestId("map-selector-select").selectOption(target);
    await page.waitForURL((url) => url.searchParams.get("map") === target, { timeout: 180000 });
    await expect(page.getByTestId("map-selector")).toBeVisible({ timeout: 60000 });
    await expect(page.locator("svg g[data-node-id]").first()).toBeVisible({ timeout: 180000 });
    switchMs.push(Date.now() - t0);
  }
  // 确保最后停在 B，观察旧图（A）是否停轮询。
  if (new URL(page.url()).searchParams.get("map") !== bId) {
    await page.getByTestId("map-selector-select").selectOption(bId);
    await page.waitForURL((url) => url.searchParams.get("map") === bId, { timeout: 180000 });
  }
  let aRequests = 0;
  let bRequests = 0;
  const onRequest = (req: import("@playwright/test").Request): void => {
    const url = req.url();
    if (url.includes(`/maps/${aId}/`)) aRequests++;
    else if (url.includes(`/maps/${bId}/`)) bRequests++;
  };
  page.on("request", onRequest);
  await page.waitForTimeout(8000);
  page.off("request", onRequest);

  const result = {
    kind: "switch",
    iterations: ITERATIONS,
    switchMs,
    medianMs: median(switchMs),
    pollingWindowMs: 8000,
    aRequestsAfterSwitch: aRequests,
    bRequestsAfterSwitch: bRequests,
  };
  await fse.outputJson(OUT_PATH, { ...(await readPrior()), switchAB: result }, { spaces: 2 });
  console.log(`[perf] switch medianMs=${result.medianMs} aReq=${aRequests} bReq=${bRequests}`);
  expect(aRequests).toBe(0);
});

async function readPrior(): Promise<Record<string, unknown>> {
  try {
    return (await fse.readJson(OUT_PATH)) as Record<string, unknown>;
  } catch {
    return {};
  }
}
