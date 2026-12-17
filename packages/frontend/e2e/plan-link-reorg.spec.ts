import { test, expect } from "@playwright/test";
import { resetViewStateToMap } from "./e2e-view-state.js";
import { ensureUserConfig } from "./reset-user-state.js";
import { resolveUserDataDir } from "./e2e-data-paths.js";
import fse from "fs-extra";
import path from "node:path";

// 2026-10-18：文件级超时 180s。本文件的 beforeAll/afterAll 要经 API 建 4 个节点并读写计划文件，
// 全量并发（workers:3 + 同时有真机 skill 批次在建页）时后端写锁被抢满，60s 不够——实测
// `"beforeAll" hook timeout of 60000ms exceeded` + afterAll 同样超时（隔离跑则 3/3 全过）。
// 用例内自己 test.setTimeout 的仍以后者为准。
test.describe.configure({ timeout: 180_000 });

/**
 * 学习计划链接 E2E：真浏览器里整理节点，计划里的引用是否跟着走。
 *
 * 背景：学习计划条目存 `node_id` 直链指向知识地图节点。整理节点（移动/删除/
 * 改名）后，直链必须不断：移动不断（id 不变）、删除清链（detach）、改名跟随
 * （remap）。读时 `resolvePlanLinks` 兜底，但落盘值必须正确，否则面板刷新、
 * 导出等路径会看到僵尸引用。
 *
 * 数据隔离：不依赖 dev 数据现状（seed 早被改过）。beforeAll 在**专属用户**（见下方 USER）下
 * 自建 4 个 `e2e-plan-*` 节点（三个带页叶子 + 一个移动目标盒）并写盘计划文件；
 * afterAll 全部删掉并恢复原计划文件。唯一假设：根级 `math` 节点存在。
 *
 * 前置：dev 后端 (3001) + 前端 (5173) 已启动。
 */

/**
 * 2026-10-18：改用**专属用户**（原先是 dev 用户 `default`）。
 * 原因（实测）：`default` 有 44MB / 414 文件，每次建节点都要在这棵大树上做 map 写入 + 历史提交；
 * 且历次运行残留的 `e2e-plan-*` 已带页面（后端反复报「节点已有页面但 primary_html_file 仍为 null
 * （半迁移状态）」）。结果：beforeAll 建 4 个节点 **60s 超时 → 抬到 180s 仍超时**，而隔离单跑
 * 该文件 3/3 全过。换成空用户（后端会 bootstrap 出含 math 的种子地图）后建节点是轻量操作，
 * 与 insert-node-rename.spec.ts 用 e2erename 同一做法。
 */
const USER = "e2eplanlink";
const MAP_API = `http://localhost:5173/api/map/${USER}`;
const PLAN_API = `http://localhost:5173/api/learning-plans/${USER}/plan-e2e-reorg`;

const INTRO = "e2e-plan-intro";
const GAME = "e2e-plan-game";
const QUIZ = "e2e-plan-quiz";
const TARGET = "e2e-plan-target";
const RENAMED = "e2eplanlink";

let planBackup: string | null = null;

/** 计划文件实际落点随布局变化（V1 在兼容图目录下），每次读写都重新解析。 */
function planPath(): string {
  return path.join(resolveUserDataDir(USER), "learning-plan.json");
}

function concept(id: string, name: string, nodeId?: string) {
  return {
    id,
    parent_id: null,
    concept: name,
    ...(nodeId ? { node_id: nodeId } : {}),
    tasks: [],
  };
}

function planWithLinks(links: { intro?: string; game?: string; quiz?: string }) {
  const now = new Date().toISOString();
  return {
    plans: [
      {
        _version: 1,
        id: "plan-e2e-reorg",
        goal: "学习整理验证",
        goal_concept: "整理验证",
        status: "active",
        created_at: now,
        updated_at: now,
        overview: { purpose: "E2E 验证计划链接跟随", status: "done" },
        prerequisites: [],
        concepts: [
          concept("c-intro", "整理验证介绍", links.intro),
          concept("c-game", "整理验证游戏", links.game),
          concept("c-quiz", "整理验证测验", links.quiz),
        ],
        applications: [],
        extensions: [],
      },
    ],
  };
}

async function apiCreateNode(id: string, label: string, parentId = "math"): Promise<void> {
  const r = await fetch(`${MAP_API}/nodes`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ parentId, node: { id, label } }),
  });
  if (!r.ok) throw new Error(`create node ${id} failed: ${r.status}`);
  // 带页节点（可开页，直链有效）
  const dir = path.join(resolveUserDataDir(USER), "nodes", id);
  await fse.ensureDir(dir);
  await fse.writeFile(path.join(dir, `${id}.html`), `<h1>${label}</h1>`, "utf-8");
}

async function readRawPlan() {
  return (await fse.readJson(planPath())) as {
    plans: Array<{ id: string; concepts: Array<{ id: string; node_id?: string }> }>;
  };
}

function rawLinkOf(plan: Awaited<ReturnType<typeof readRawPlan>>, conceptId: string) {
  return plan.plans[0].concepts.find((c) => c.id === conceptId)?.node_id;
}

async function fetchResolvedPlan() {
  const r = await fetch(PLAN_API);
  if (!r.ok) throw new Error(`GET plan detail failed: ${r.status}`);
  return (await r.json()) as {
    concepts: Array<{ id: string; node_id?: string }>;
  };
}

function resolvedLinkOf(plan: Awaited<ReturnType<typeof fetchResolvedPlan>>, conceptId: string) {
  return plan.concepts.find((c) => c.id === conceptId)?.node_id;
}

async function fetchMap() {
  return (await (await fetch(MAP_API)).json()) as {
    nodes: Record<string, { parent?: string; children?: string[] }>;
  };
}

/** 聚焦 math，其子节点（含自建节点）可见。 */
async function focusMath(page: import("@playwright/test").Page, visibleId: string): Promise<void> {
  await page.goto(`/?user=${USER}`);
  await page.locator('svg g[data-node-id="math"]').waitFor({ timeout: 40000 });
  await page.waitForTimeout(500);
  await page.evaluate(() => {
    document
      .querySelector('svg g[data-node-id="math"]')
      ?.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
  });
  await page.locator(`svg g[data-node-id="${visibleId}"]`).waitFor({ timeout: 10000 });
}

async function enterEditMode(page: import("@playwright/test").Page): Promise<void> {
  await page.getByRole("button", { name: "编辑模式（批量删除）" }).click();
  await page.waitForTimeout(500);
}

async function clickNode(page: import("@playwright/test").Page, id: string): Promise<void> {
  await page.evaluate((nodeId: string) => {
    document
      .querySelector(`svg g[data-node-id="${nodeId}"]`)
      ?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
  }, id);
  await page.waitForTimeout(400);
}

test.beforeAll(async () => {
  // 2026-10-18：钩子超时必须**在钩子体内**设（顶层 test.describe.configure 对钩子不生效——
  // 实测加了它仍报 `"beforeAll" hook timeout of 60000ms exceeded`）。本钩子要建 4 个节点，
  // 全量并发时后端写锁被抢满，60s 不够（隔离跑则 3/3 全过）。
  test.setTimeout(180_000);
  // 专属新用户没有 config.json → 前端会显示「还没配置 LLM」引导（可能遮住地图交互），先 seed 一份。
  await ensureUserConfig(USER);
  planBackup = (await fse.pathExists(planPath())) ? await fse.readFile(planPath(), "utf-8") : null;
  await apiCreateNode(INTRO, "整理验证介绍");
  await apiCreateNode(GAME, "整理验证游戏");
  await apiCreateNode(QUIZ, "整理验证测验");
  await apiCreateNode(TARGET, "整理验证目标盒");
});

test.afterAll(async () => {
  test.setTimeout(180_000); // 同上：清理 + 恢复计划文件在并发下也会超 60s
  // 删掉自建节点（含改名产物、残留 temp 节点）并恢复计划文件
  const map = await fetchMap().catch(() => null);
  const junk = ["e2e-plan-intro", "e2e-plan-game", "e2e-plan-quiz", "e2e-plan-target", RENAMED];
  if (map) {
    for (const node of Object.values(map.nodes)) {
      for (const c of node.children ?? []) {
        if (c.startsWith("new-node") || c.startsWith("insertednode")) junk.push(c);
      }
    }
  }
  const existing = (map ? Object.keys(map.nodes) : []).filter((id) => junk.includes(id));
  if (existing.length > 0) {
    await fetch(`${MAP_API}/nodes/batch-delete`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ node_ids: existing }),
    }).catch(() => undefined);
  }
  for (const id of [...junk]) {
    await fse.remove(path.join(resolveUserDataDir(USER), "nodes", id)).catch(() => undefined);
  }
  if (planBackup === null) {
    await fse.remove(planPath()).catch(() => undefined);
  } else {
    await fse.writeFile(planPath(), planBackup, "utf-8");
  }
});

test.beforeEach(async () => {
  // 每个用例都从"三链齐全"开始
  await fse.writeJson(planPath(), planWithLinks({ intro: INTRO, game: GAME, quiz: QUIZ }), { spaces: 2 });
  // 视图状态复位：persisted lastPage 会让 App 恢复成页面 tab，地图 display:none，
  // 改名输入框挂了却不可见（见 e2e-view-state.ts）。
  await resetViewStateToMap(USER);
});

test("UI 剪切粘贴移动节点后，计划直链不断（落盘值不变）", async ({ page }) => {
  test.setTimeout(120000);
  page.on("dialog", (d) => void d.dismiss().catch(() => undefined));
  await focusMath(page, INTRO);
  await enterEditMode(page);

  // 选中介绍页 → Ctrl+X 剪切 → 选中目标盒 → Ctrl+V 粘贴
  await clickNode(page, INTRO);
  await page.keyboard.press("ControlOrMeta+x");
  await page.waitForTimeout(400);
  await clickNode(page, TARGET);
  await page.keyboard.press("ControlOrMeta+v");

  // 地图结构确实变了。
  // 2026-10-18 加固：原来「固定等 1500ms → **单次** fetchMap 断言」。全量并发（workers:3 + 同时
  // 有真机 skill 批次在建页）时粘贴落盘更慢，单次读会读到旧 parent ⇒ 本用例在套件里必红、
  // 隔离单跑 3/3 全过（实测）。改为有界轮询直到落盘，消除加载抖动而不放松语义。
  await expect
    .poll(async () => (await fetchMap()).nodes[INTRO]?.parent, { timeout: 15000 })
    .toBe(TARGET);

  // 计划直链：落盘还是旧 id（id 没变），读时解析照样链上
  const raw = await readRawPlan();
  expect(rawLinkOf(raw, "c-intro")).toBe(INTRO);
  const resolved = await fetchResolvedPlan();
  expect(resolvedLinkOf(resolved, "c-intro")).toBe(INTRO);
});

test("UI 删除叶子节点后，计划直链被清理（detach）", async ({ page }) => {
  test.setTimeout(120000);
  page.on("dialog", (d) => void d.dismiss().catch(() => undefined));
  await focusMath(page, GAME);
  await enterEditMode(page);

  // 选中游戏页 → Delete 删除（叶子节点，走批量删除：先弹确认框，点确认）
  await clickNode(page, GAME);
  await page.keyboard.press("Delete");
  // 确认框里的"确认删除"（exact 避开工具栏同名按钮"确认删除🗑"）
  await page.getByRole("button", { name: "确认删除", exact: true }).click();

  // 节点确实没了。加载抖动下删除落盘可能慢于固定等待，改为有界轮询。
  await expect
    .poll(async () => (await fetchMap()).nodes[GAME], { timeout: 15000 })
    .toBeUndefined();

  // 计划直链：落盘被清掉，读时也不再链出（宁缺毋滥，不编造）
  const raw = await readRawPlan();
  expect(rawLinkOf(raw, "c-game")).toBeUndefined();
  const resolved = await fetchResolvedPlan();
  expect(resolvedLinkOf(resolved, "c-game")).toBeUndefined();
  // 没动的链不受影响
  expect(rawLinkOf(raw, "c-intro")).toBe(INTRO);
});

test("UI 插入改名（rename-id）后，计划直链跟到新 id（remap）", async ({ page }) => {
  test.setTimeout(120000);
  page.on("dialog", (d) => void d.dismiss().catch(() => undefined));
  await focusMath(page, QUIZ);
  // 注意：Insert 用单选 selectedNodeId，不进编辑模式（编辑模式的点击只改多选集，
  // 单选不变，Insert 会因无锚点而静默无操作）——与 insert-node-rename.spec 一致
  await clickNode(page, "math");
  await page.keyboard.press("Insert");
  const editInput = page.locator('input[data-testid="node-edit-input"]');
  await expect(editInput).toBeVisible({ timeout: 8000 });
  const map1 = await fetchMap();
  const tempId = (map1.nodes["math"].children ?? []).find((c) => c.startsWith("new-node"));
  expect(tempId).toBeTruthy();

  // 计划链指向这个临时节点（模拟：用户早前链的就是它）
  await fse.writeJson(planPath(), planWithLinks({ intro: INTRO, game: GAME, quiz: tempId }), { spaces: 2 });

  // 改名 → rename-id relink
  await editInput.fill(RENAMED);
  await editInput.press("Enter");
  await expect(page.locator(`svg g[data-node-id="${RENAMED}"]`)).toBeVisible({ timeout: 8000 });

  // 落盘直链跟到新 id（remap 的证据：没接 remap 的话这里还是死掉的 temp id）。
  // 读时解析则按名自愈到了同知识节点（概念名"整理验证测验"精确命中测验页节点）——
  // 两层各司其职：落盘值证明改名接线 fired，读时值证明面板永远有链可点。
  const raw = await readRawPlan();
  expect(rawLinkOf(raw, "c-quiz")).toBe(RENAMED);
  const resolved = await fetchResolvedPlan();
  expect(resolvedLinkOf(resolved, "c-quiz")).toBe(QUIZ);
});
