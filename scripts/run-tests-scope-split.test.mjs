/**
 * run-tests-scope-split.test.mjs — 真机 scope 分流（replay / live）与「跳过已重锚」的逻辑锁。
 *
 * 背景（2026-10-16 实测）：
 *  · `--scope real` 混装两类文件：用录制框架的（回放，refresh 只重锚 sidecar，0 token）
 *    与直连真机的（`resolveRealLLMConfig()`，**无视 realMode**，真打 LLM）。后者的
 *    `l4-*` 单文件可吃 20 分钟~2 小时，把「0 token 刷新」拖成数小时并撞上高峰期。
 *  · runner 每次从文件列表第一个开始，被截断时永远停在同一点 ⇒ 尾巴（`prereq-sample-*`
 *    40 个 case）两轮都没跑到。
 *
 * 本测试锁两件事：
 *  1. classifyRealTestFiles —— **按实际调用**分流，不受注释里出现 "runRealCase" 误导
 *     （真实踩坑：m0-cache-probe 的注释提到 runRealCase，人肉 grep 把它误当回放型并真打了 2 次 LLM）。
 *  2. selectStaleReplayFiles —— 只保留「还有 case 没重锚」的文件，实现断点续跑。
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(__dirname, "..");
const BACKEND = path.join(ROOT, "packages/backend");
const NODE = process.execPath;

/** 在 tsx 下 import run-tests.ts 并调用其导出（项目既有约定，见 run-tests-chunking.test.mjs）。 */
function callTs(fn, args) {
  const modUrl = pathToFileURL(path.join(BACKEND, "scripts/run-tests.ts")).href;
  const code = [
    `import(${JSON.stringify(modUrl)}).then((m) => {`,
    `  try { console.log("__R__" + JSON.stringify(m.${fn}(...${JSON.stringify(args)}))); }`,
    `  catch (e) { console.log("__E__" + (e && e.message)); process.exitCode = 1; }`,
    `});`,
  ].join("\n");
  const out = execFileSync(NODE, ["--import", "tsx", "-e", code], { cwd: BACKEND, encoding: "utf8" });
  const line = out.trim().split("\n").filter((l) => l.startsWith("__R__") || l.startsWith("__E__")).pop() ?? "";
  if (line.startsWith("__E__")) throw new Error(line.slice(5));
  return JSON.parse(line.slice(5));
}

const MULTILINE_IMPORT = [
  'import {',
  '  runRealCaseAndSaveOnPass,',
  '  getUserDir,',
  '  type RealMode,',
  '} from "./_helpers.js";',
  'it("x", async () => { await runRealCaseAndSaveOnPass("case-a", {}, async () => {}); });',
].join("\n");

describe("classifyRealTestFiles：按实际调用分流 replay / live", () => {
  it("多行 import 录制框架 → replay", () => {
    const r = callTs("classifyRealTestFiles", [[{ path: "a-real.test.ts", text: MULTILINE_IMPORT }]]);
    assert.deepEqual(r.replay, ["a-real.test.ts"]);
    assert.deepEqual(r.live, []);
  });

  it("只用变量 id 调 runRealCaseAndSaveOnPass（无字面量 import） → 仍判 replay", () => {
    const text = [
      'import { runRealCaseAndSaveOnPass } from "./_helpers.js";',
      "for (const s of specs) await runRealCaseAndSaveOnPass(s.id, { realMode }, async () => {});",
    ].join("\n");
    const r = callTs("classifyRealTestFiles", [[{ path: "prereq-sample-real.test.ts", text }]]);
    assert.deepEqual(r.replay, ["prereq-sample-real.test.ts"]);
  });

  it("**回归坑**：只在注释里提到 runRealCase（m0 探针） → live，不得误判 replay", () => {
    const text = [
      "// （2026-09-21 S27 决策：本探针直连 DEV config，不走 runRealCase/data-test 隔离；结论已出）",
      'import { resolveRealLLMConfig } from "./_helpers.js";',
      "const cfg = await resolveRealLLMConfig();",
    ].join("\n");
    const r = callTs("classifyRealTestFiles", [[{ path: "m0-cache-probe-real.test.ts", text }]]);
    assert.deepEqual(r.live, ["m0-cache-probe-real.test.ts"]);
    assert.deepEqual(r.replay, [], "注释里的 runRealCase 不得让它进 replay");
  });

  it("块注释里的 runRealCase 同样不算（/* ... */）", () => {
    const text = ['/* runRealCase( 的说明 */', 'import { resolveRealLLMConfig } from "./_helpers.js";'].join("\n");
    const r = callTs("classifyRealTestFiles", [[{ path: "b-real.test.ts", text }]]);
    assert.deepEqual(r.live, ["b-real.test.ts"]);
  });
});

describe("selectStaleReplayFiles：断点续跑（跳过已重锚）", () => {
  const files = [
    { path: "fresh-real.test.ts", caseIds: ["case-fresh"] },
    { path: "stale-real.test.ts", caseIds: ["case-stale"] },
    { path: "mixed-real.test.ts", caseIds: ["case-fresh", "case-stale"] },
    { path: "no-literal-id-real.test.ts", caseIds: [] },
  ];
  const mtimes = { "case-fresh": 2000, "case-stale": 500 };

  it("全部 case 都已重锚（sidecar 比源码新）→ 跳过该文件", () => {
    const r = callTs("selectStaleReplayFiles", [files, mtimes, 1000]);
    assert.ok(!r.includes("fresh-real.test.ts"), "全新鲜的不该再跑");
  });

  it("有 case 未重锚（sidecar 更旧）→ 保留该文件", () => {
    const r = callTs("selectStaleReplayFiles", [files, mtimes, 1000]);
    assert.ok(r.includes("stale-real.test.ts"));
  });

  it("部分新鲜部分陈旧 → 保留（要治那个陈旧的）", () => {
    const r = callTs("selectStaleReplayFiles", [files, mtimes, 1000]);
    assert.ok(r.includes("mixed-real.test.ts"));
  });

  it("解析不出 case id（无字面量）→ 保守保留，不静默跳过", () => {
    const r = callTs("selectStaleReplayFiles", [files, mtimes, 1000]);
    assert.ok(r.includes("no-literal-id-real.test.ts"));
  });

  it("sidecar 缺失（null）→ 保留；mtime 与源码相同 → 保留（严格新于才算新鲜）", () => {
    const r = callTs("selectStaleReplayFiles", [
      [{ path: "missing-real.test.ts", caseIds: ["case-missing"] }, { path: "equal-real.test.ts", caseIds: ["case-equal"] }],
      { "case-missing": null, "case-equal": 1000 },
      1000,
    ]);
    assert.deepEqual(r, ["missing-real.test.ts", "equal-real.test.ts"]);
  });
});

describe("对真实仓库的漂移守卫（防注释/命名变化让分流失真）", () => {
  const read = (f) => fs.readFileSync(path.join(BACKEND, "src/test-real", f), "utf8");

  it("m0-cache-probe 判 live、prereq-sample 判 replay（真实文件）", () => {
    const r = callTs("classifyRealTestFiles", [[
      { path: "m0-cache-probe-real.test.ts", text: read("m0-cache-probe-real.test.ts") },
      { path: "prereq-sample-real.test.ts", text: read("prereq-sample-real.test.ts") },
      { path: "skill-author-real.test.ts", text: read("skill-author-real.test.ts") },
    ]]);
    assert.deepEqual(r.live.sort(), ["m0-cache-probe-real.test.ts", "skill-author-real.test.ts"]);
    assert.deepEqual(r.replay, ["prereq-sample-real.test.ts"]);
  });

  it("真实仓库里 replay 与 live 都不是空集（分流确实有区分度）", () => {
    // 注意：不能把全部文件内容当参数传（Windows 命令行 32k 上限 → ENAMETOOLONG），
    // 让子进程自己读目录，只回传计数。
    const modUrl = pathToFileURL(path.join(BACKEND, "scripts/run-tests.ts")).href;
    const dir = path.join(BACKEND, "src/test-real");
    const code = [
      `import(${JSON.stringify(modUrl)}).then(async (m) => {`,
      `  const fs = await import("node:fs"); const p = await import("node:path");`,
      `  const d = ${JSON.stringify(dir)};`,
      `  const entries = fs.readdirSync(d).filter((f) => f.endsWith("-real.test.ts"))`,
      `    .map((f) => ({ path: f, text: fs.readFileSync(p.join(d, f), "utf8") }));`,
      `  const r = m.classifyRealTestFiles(entries);`,
      `  console.log("__R__" + JSON.stringify({ replay: r.replay.length, live: r.live.length, total: entries.length,`,
      `    liveNames: r.live.slice(0, 30) }));`,
      `}).catch((e) => { console.log("__E__" + (e && e.message)); process.exitCode = 1; });`,
    ].join("\n");
    const out = execFileSync(NODE, ["--import", "tsx", "-e", code], { cwd: BACKEND, encoding: "utf8" });
    const line = out.trim().split("\n").filter((l) => l.startsWith("__R__") || l.startsWith("__E__")).pop() ?? "";
    assert.ok(line.startsWith("__R__"), `子进程失败: ${line}`);
    const { replay, live, total, liveNames } = JSON.parse(line.slice(5));

    assert.equal(replay + live, total, "必须二分无遗漏");
    assert.ok(replay >= 50, `replay 应 >=50，实际 ${replay}（live 例：${liveNames.join(", ")}）`);
    assert.ok(live >= 5, `live 应 >=5，实际 ${live}（total ${total}）`);
  });
});
