#!/usr/bin/env node
/**
 * build.mjs — 把 knowledge/*.yaml 编译成可独立发布的「前置依赖地图」。
 *
 * 做四件事：
 *   1. 读 YAML（目录下 <subject>/<file>.yaml，或单个文件）
 *   2. 校验并规整成 `dep-map/v1` JSON（方向契约：from = 前置，to = 目标）
 *   3. 写 dep-map/data/graph.json（规范数据，供网页 / API / AI 共用）
 *   4. 组装 dep-map/dist/（发布目录：index.html + graph.json + 资源）
 *
 * 用法：
 *   node dep-map/scripts/build.mjs                       # 全学科 → dist/
 *   node dep-map/scripts/build.mjs --subject mathematics # 只打数学
 *   node dep-map/scripts/build.mjs --input knowledge/mathematics/mathematics.yaml
 *   node dep-map/scripts/build.mjs --single-file         # 额外产出单文件 HTML
 *   node dep-map/scripts/build.mjs --out ../my-map       # 自定义发布目录
 *
 * 退出码：0 = 成功（允许有警告）；1 = 硬错误（数据非法/读不到）。
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { execFileSync } from "node:child_process";
import { parse as parseYaml } from "yaml";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "../..");
const DEP_MAP_ROOT = path.resolve(__dirname, "..");
const require = createRequire(import.meta.url);
const core = require(path.join(DEP_MAP_ROOT, "viewer/core/depmap-core.js"));

// ---------------------------------------------------------------------------
// 参数
// ---------------------------------------------------------------------------

function parseArgs(argv) {
  const args = {
    input: path.join(REPO_ROOT, "knowledge"),
    out: path.join(DEP_MAP_ROOT, "dist"),
    data: path.join(DEP_MAP_ROOT, "data/graph.json"),
    title: "前置依赖地图分析",
    subject: "",
    singleFile: false,
    quiet: false,
    outExplicit: false,
    dataExplicit: false,
    inputExplicit: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--input") { args.input = path.resolve(argv[++i] ?? ""); args.inputExplicit = true; }
    else if (a === "--out") { args.out = path.resolve(argv[++i] ?? ""); args.outExplicit = true; }
    else if (a === "--data") { args.data = path.resolve(argv[++i] ?? ""); args.dataExplicit = true; }
    else if (a === "--title") args.title = argv[++i] ?? args.title;
    else if (a === "--subject") args.subject = argv[++i] ?? "";
    else if (a === "--single-file") args.singleFile = true;
    else if (a === "--quiet") args.quiet = true;
    else if (a === "--help" || a === "-h") {
      console.log(
        [
          "用法: node dep-map/scripts/build.mjs [选项]",
          "",
          "  --input <path>    知识库目录或单个 yaml（默认 knowledge/）",
          "  --out <dir>       发布目录（默认 dep-map/dist）",
          "  --data <file>     规范数据输出路径（默认 dep-map/data/graph.json）",
          "  --subject <name>  只打包某个学科目录",
          "  --title <text>    页面标题",
          "  --single-file     额外生成自包含的单文件 HTML",
          "  --quiet           只输出错误",
        ].join("\n"),
      );
      process.exit(0);
    } else {
      console.error(`未知参数: ${a}`);
      process.exit(1);
    }
  }
  return args;
}

const args = parseArgs(process.argv.slice(2));

// 只打单学科 / 单个文件时，默认不再覆盖全量产物：换一个独立目录，
// 避免「想发一张小图，结果把 dist 和 data/graph.json 都换掉了」。
if ((args.subject || args.inputExplicit) && !args.outExplicit) {
  const tag = args.subject || path.basename(path.dirname(args.input)) || "custom";
  args.out = path.join(DEP_MAP_ROOT, `dist-${tag}`);
}
if (args.subject || args.inputExplicit) {
  if (args.dataExplicit && !args.outExplicit) {
    // 用户显式指定了数据位置：尊重；否则让数据跟着发布目录走
  } else if (!args.dataExplicit) {
    args.data = path.join(args.out, "graph.json");
  }
}

const log = (...m) => { if (!args.quiet) console.log(...m); };
const warn = (...m) => console.warn("⚠️ ", ...m);

// ---------------------------------------------------------------------------
// 读取与规整
// ---------------------------------------------------------------------------

const SUBJECT_NAMES = {
  mathematics: "数学",
  physics: "物理",
  chemistry: "化学",
  biology: "生物",
  chinese: "语文",
  english: "英语",
  history: "历史",
  geography: "地理",
  science: "科学",
  "computer-science": "信息技术",
};

/** 收集待读文件：{ abs, subject, rel }。 */
function collectFiles(input, onlySubject) {
  const stat = fs.statSync(input);
  if (stat.isFile()) {
    const subject = path.basename(path.dirname(input));
    return [{ abs: input, subject, rel: path.basename(input) }];
  }
  const out = [];
  for (const dir of fs.readdirSync(input).sort()) {
    if (onlySubject && dir !== onlySubject) continue;
    const subjectDir = path.join(input, dir);
    if (!fs.statSync(subjectDir).isDirectory()) continue;
    for (const name of fs.readdirSync(subjectDir).sort()) {
      if (!/\.ya?ml$/i.test(name)) continue;
      out.push({ abs: path.join(subjectDir, name), subject: dir, rel: `${dir}/${name}` });
    }
  }
  return out;
}

function asText(v) {
  return typeof v === "string" ? v.trim() : "";
}

/** 单文件解析 → { nodes, edges, notes }。 */
function readKnowledgeFile(file) {
  const raw = fs.readFileSync(file.abs, "utf8");
  let doc;
  try {
    doc = parseYaml(raw);
  } catch (err) {
    throw new Error(`${file.rel} 不是合法 YAML：${err.message}`);
  }
  const notes = [];
  const nodes = [];
  const seen = new Set();

  for (const n of Array.isArray(doc?.nodes) ? doc.nodes : []) {
    if (!n || typeof n.id !== "string" || !n.id.trim()) {
      notes.push({ code: "NODE_INVALID", message: `${file.rel}: 跳过缺少 id 的节点` });
      continue;
    }
    const id = n.id.trim();
    if (seen.has(id)) {
      notes.push({ code: "NODE_DUPLICATE", message: `${file.rel}: 跳过重复节点 ${id}` });
      continue;
    }
    seen.add(id);
    const type = asText(n.type) || "concept";
    nodes.push({
      id,
      name: asText(n.name) || id,
      type: ["concept", "skill", "experience"].includes(type) ? type : "concept",
      // subject 按「文件所属学科目录」归属，而不是 node.domain：
      // 历史数据里 bio/chem 文件存在 domain 误填 mathematics 的节点。
      subject: file.subject,
      level: asText(n.level) || "unknown",
      description: asText(n.description),
    });
  }

  const edges = [];
  for (const e of Array.isArray(doc?.edges) ? doc.edges : []) {
    if (!e || typeof e.from !== "string" || typeof e.to !== "string") {
      notes.push({ code: "EDGE_INVALID", message: `${file.rel}: 跳过缺少 from/to 的边` });
      continue;
    }
    const from = e.from.trim();
    const to = e.to.trim();
    if (!from || !to) {
      notes.push({ code: "EDGE_INVALID", message: `${file.rel}: 跳过空 from/to 的边` });
      continue;
    }
    // 悬空判定必须等所有文件合并完再做：跨学科边的另一端可能定义在别的学科文件里。
    edges.push({
      from,
      to,
      type: asText(e.type) === "helpful" ? "helpful" : "required",
      required_level: asText(e.required_level) || null,
      file: file.rel,
    });
  }

  return { nodes, edges, notes };
}

// ---------------------------------------------------------------------------
// 构建
// ---------------------------------------------------------------------------

function build() {
  if (!fs.existsSync(args.input)) {
    throw new Error(`输入路径不存在: ${args.input}`);
  }
  const files = collectFiles(args.input, args.subject);
  if (files.length === 0) {
    throw new Error(`没有找到 yaml 文件: ${args.input}`);
  }

  const nodes = [];
  const rawEdges = [];
  const issues = [];
  const sources = [];
  const nodeOwner = new Map();

  for (const file of files) {
    const parsed = readKnowledgeFile(file);
    issues.push(...parsed.notes);
    for (const n of parsed.nodes) {
      if (nodeOwner.has(n.id)) {
        issues.push({
          code: "NODE_DUPLICATE_CROSS_FILE",
          message: `节点 ${n.id} 同时出现在 ${nodeOwner.get(n.id)} 与 ${file.rel}，保留前者`,
        });
        continue;
      }
      nodeOwner.set(n.id, file.rel);
      nodes.push(n);
    }
    rawEdges.push(...parsed.edges);
    sources.push({
      file: file.rel,
      subject: file.subject,
      nodeCount: parsed.nodes.length,
      edgeCount: parsed.edges.length,
    });
  }

  // 悬空 / 自环 / 重复边必须在**全局合并后**判定，否则跨学科边会被误杀。
  const nodeIds = new Set(nodes.map((n) => n.id));
  const edges = [];
  const seenEdge = new Set();
  for (const e of rawEdges) {
    if (!nodeIds.has(e.from) || !nodeIds.has(e.to)) {
      issues.push({ code: "EDGE_DANGLING", message: `${e.file}: 丢弃悬空边 ${e.from} → ${e.to}` });
      continue;
    }
    if (e.from === e.to) {
      issues.push({ code: "EDGE_SELF_LOOP", message: `${e.file}: 丢弃自环 ${e.from}` });
      continue;
    }
    const key = `${e.from}|${e.to}`;
    if (seenEdge.has(key)) {
      issues.push({ code: "EDGE_DUPLICATE", message: `${e.file}: 丢弃重复边 ${e.from} → ${e.to}` });
      continue;
    }
    seenEdge.add(key);
    edges.push({ from: e.from, to: e.to, type: e.type, required_level: e.required_level });
  }

  const graph = {
    schema: core.SCHEMA,
    title: args.title,
    generatedAt: new Date().toISOString(),
    source: {
      generator: "dep-map/scripts/build.mjs",
      files: sources,
    },
    labels: {
      nodeTypes: core.NODE_TYPE_LABELS,
      edgeTypes: core.EDGE_TYPE_LABELS,
      levels: core.LEVEL_LABELS,
      mastery: core.MASTERY_LABELS,
    },
    subjects: [],
    nodes,
    edges,
    stats: {},
    issues,
  };

  const dep = core.createDepMap(graph);
  const validation = dep.validate();
  const realErrors = validation.issues.filter((i) => i.code === "CYCLE" || i.code === "NODE_INVALID" || i.code === "EDGE_INVALID");
  if (realErrors.length > 0) {
    console.error("❌ 数据存在硬错误，已中止：");
    realErrors.slice(0, 20).forEach((i) => console.error("   -", i.message));
    process.exit(1);
  }
  issues.push(...validation.issues);

  // 学科汇总
  const subjectMap = new Map();
  for (const n of nodes) {
    if (!subjectMap.has(n.subject)) {
      subjectMap.set(n.subject, {
        id: n.subject,
        name: SUBJECT_NAMES[n.subject] || n.subject,
        nodeCount: 0,
        edgeCount: 0,
        levels: [],
      });
    }
    const s = subjectMap.get(n.subject);
    s.nodeCount++;
    if (!s.levels.includes(n.level)) s.levels.push(n.level);
  }
  for (const e of edges) {
    const owner = nodeOwner.get(e.from);
    const subject = owner ? owner.split("/")[0] : "";
    if (subjectMap.has(subject)) subjectMap.get(subject).edgeCount++;
  }
  graph.subjects = [...subjectMap.values()]
    .map((s) => ({ ...s, levels: s.levels.sort() }))
    .sort((a, b) => a.id.localeCompare(b.id));

  graph.stats = dep.stats();

  // 版本信息（有 git 就带上，便于追溯数据快照）
  try {
    graph.source.commit = execFileSync("git", ["rev-parse", "--short", "HEAD"], {
      cwd: REPO_ROOT,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    /* 非 git 环境：忽略 */
  }

  fs.mkdirSync(path.dirname(args.data), { recursive: true });
  writeJson(args.data, graph);

  // 发布目录：构建会先清空 out，必须挡住「误删源码 / 删到盘根」这类操作。
  assertSafeOutputDir(args.out);
  fs.rmSync(args.out, { recursive: true, force: true });
  fs.mkdirSync(args.out, { recursive: true });
  copyDir(path.join(DEP_MAP_ROOT, "viewer"), args.out, {
    skip: new Set(["data.js"]),
  });
  writeJson(path.join(args.out, "graph.json"), graph);
  fs.writeFileSync(
    path.join(args.out, "graph.js"),
    "/* 由 build.mjs 生成：数据内联，保证 file:// 直接打开可用。 */\n" +
      "globalThis.DEP_MAP_DATA = " +
      JSON.stringify(graph) +
      ";\n",
    "utf8",
  );

  let singleFile = null;
  if (args.singleFile) {
    singleFile = path.join(args.out, "dep-map.single.html");
    fs.writeFileSync(singleFile, inlineSingleFile(args.out, graph), "utf8");
  }

  report(graph, args.out, singleFile);
}

/** 拒绝把 out 指到源码目录、仓库根、盘根等危险位置（构建会递归删除 out）。 */
function assertSafeOutputDir(dir) {
  const resolved = path.resolve(dir);
  const guarded = new Set([
    path.resolve(REPO_ROOT),
    path.resolve(DEP_MAP_ROOT),
    path.resolve(DEP_MAP_ROOT, "viewer"),
    path.resolve(DEP_MAP_ROOT, "scripts"),
    path.resolve(DEP_MAP_ROOT, "data"),
    path.resolve(REPO_ROOT, "knowledge"),
  ]);
  if (guarded.has(resolved)) {
    throw new Error(`拒绝写入受保护目录：${resolved}（--out 必须是一个独立的发布目录）`);
  }
  const parts = resolved.split(path.sep).filter(Boolean);
  if (parts.length < 2) {
    throw new Error(`拒绝写入过浅的目录：${resolved}`);
  }
}

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value, null, 2) + "\n", "utf8");
}

function copyDir(from, to, opts) {
  const skip = opts?.skip ?? new Set();
  fs.mkdirSync(to, { recursive: true });
  for (const entry of fs.readdirSync(from, { withFileTypes: true })) {
    if (skip.has(entry.name)) continue;
    const src = path.join(from, entry.name);
    const dst = path.join(to, entry.name);
    if (entry.isDirectory()) copyDir(src, dst, opts);
    else fs.copyFileSync(src, dst);
  }
}

/** 把 CSS / 三份 JS 内联进 index.html，产出一个可单独发送的 HTML。 */
function inlineSingleFile(distDir, graph) {
  let html = fs.readFileSync(path.join(distDir, "index.html"), "utf8");
  const css = fs.readFileSync(path.join(distDir, "styles.css"), "utf8");
  const yamlJs = fs.readFileSync(path.join(distDir, "vendor/yaml.js"), "utf8");
  const coreJs = fs.readFileSync(path.join(distDir, "core/depmap-core.js"), "utf8");
  const storeJs = fs.readFileSync(path.join(distDir, "core/graph-store.js"), "utf8");
  const appJs = fs.readFileSync(path.join(distDir, "app.js"), "utf8");
  const safe = (js) => js.replace(/<\/script>/gi, "<\\/script>");
  const dataJs = "globalThis.DEP_MAP_DATA = " + JSON.stringify(graph) + ";\n";

  // 用函数式 replacement：内联代码里可能含 $& / $1 等序列，
  // 字符串式 replacement 会把它们当成替换模式，导致产物被污染。
  html = html.replace(/<link[^>]+href="\.?\/?styles\.css"[^>]*>/i, () => `<style>\n${css}\n</style>`);
  html = html.replace(/<script[^>]+src="\.?\/?vendor\/yaml\.js"[^>]*><\/script>/i, () => `<script>\n${safe(yamlJs)}\n</script>`);
  html = html.replace(/<script[^>]+src="\.?\/?core\/depmap-core\.js"[^>]*><\/script>/i, () => `<script>\n${safe(coreJs)}\n</script>`);
  html = html.replace(/<script[^>]+src="\.?\/?core\/graph-store\.js"[^>]*><\/script>/i, () => `<script>\n${safe(storeJs)}\n</script>`);
  html = html.replace(/<script[^>]+src="\.?\/?graph\.js"[^>]*><\/script>/i, () => `<script>\n${dataJs}\n</script>`);
  html = html.replace(/<script[^>]+src="\.?\/?app\.js"[^>]*><\/script>/i, () => `<script>\n${safe(appJs)}\n</script>`);
  const leftovers = ["./styles.css", "./app.js", "./core/depmap-core.js", "./core/graph-store.js", "./vendor/yaml.js", "./graph.js"].filter((ref) =>
    html.includes(ref),
  );
  if (leftovers.length > 0) {
    throw new Error(`单文件内联失败，仍引用外部资源：${leftovers.join(", ")}`);
  }
  return html;
}

function report(graph, outDir, singleFile) {
  const s = graph.stats;
  log("");
  log("✅ 前置依赖地图构建完成");
  log(`   节点 ${s.nodeCount} ｜ 依赖边 ${s.edgeCount}（必需 ${s.requiredCount} / 建议 ${s.helpfulCount}）`);
  log(`   学科 ${s.subjectCount} ｜ 根节点 ${s.rootCount} ｜ 末端节点 ${s.leafCount} ｜ 最大深度 ${s.maxDepth}`);
  log(`   跨学科边 ${s.crossSubjectCount} ｜ 环 ${s.cycleCount} ｜ 孤立节点 ${s.isolatedCount}`);
  log(`   数据：${path.relative(REPO_ROOT, args.data)}`);
  log(`   发布：${path.relative(REPO_ROOT, outDir)}`);
  if (singleFile) log(`   单文件：${path.relative(REPO_ROOT, singleFile)}`);
  const warnings = graph.issues.filter((i) => /DUPLICATE|DANGLING|SELF_LOOP|INVALID|NO_NAME|NO_TYPE/.test(i.code));
  if (warnings.length > 0) {
    warn(`有 ${warnings.length} 条数据规整提示：`);
    warnings.slice(0, 10).forEach((i) => console.warn("   -", i.message));
    if (warnings.length > 10) console.warn(`   ... 其余 ${warnings.length - 10} 条见 graph.json 的 issues`);
  }
}

try {
  build();
} catch (err) {
  console.error("❌ 构建失败：" + (err instanceof Error ? err.message : String(err)));
  process.exit(1);
}
