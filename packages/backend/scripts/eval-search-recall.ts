/**
 * 召回实验脚本（search_content 工具形状冻结用，见
 * plan/tmp/2026-09-23-search-content-llm-tool-design.md §5）。
 *
 * 非测试套件：手动跑 `node --import tsx scripts/eval-search-recall.ts`，
 * 输出每个预设查询的 TopN + score + 耗时，供人判断：
 * mode 是否暴露给 LLM、limit 取几、snippet 半径是否够、fuzzy/prefix 是否要调。
 */
import fse from "fs-extra";
import path from "node:path";
import { MapService } from "../src/services/map-service.js";
import {
  ContentSearchService,
  clearSearchIndexCache,
  type SearchMode,
} from "../src/services/content-search-service.js";
import { removeDirWithRetry } from "../src/_test-utils.js";

const TEST_DIR = path.join(process.cwd(), "data-eval-search-recall");
const DATA_DIR = path.join(TEST_DIR, "data");
const USER = "default";

async function writeNode(nodeId: string, label: string, html: string, parent = "root"): Promise<void> {
  const nodeDir = path.join(DATA_DIR, USER, "nodes", nodeId);
  await fse.ensureDir(nodeDir);
  await fse.writeFile(path.join(nodeDir, `${nodeId}.html`), html, "utf-8");
  await fse.writeJSON(path.join(nodeDir, "node.json"), {
    id: nodeId,
    label,
    parent: parent === "root" ? undefined : parent,
    status: "unvisited",
    children: [],
    relations: [],
    level: "general",
    tags: [],
    node_type: "knowledge",
    html_files: [`${nodeId}.html`],
  });
}

const QUERIES: Array<{ q: string; mode: SearchMode; expect: string }> = [
  { q: "分数", mode: "all", expect: "标题命中排首；正文提及的也应命中" },
  { q: "通分", mode: "all", expect: "只命中讲通分的页" },
  { q: "分数 运算", mode: "all", expect: "AND：同时含两词的页" },
  { q: "分数运算", mode: "all", expect: "整句在 all 下的表现" },
  { q: "分", mode: "all", expect: "前缀单字：能否命中分数" },
  { q: "粉数", mode: "all", expect: "typo：fuzzy 是否硬凑" },
  { q: "reflection", mode: "all", expect: "英文词命中混排页" },
  { q: "折射", mode: "all", expect: "混排页中文词" },
  { q: "古诗", mode: "all", expect: "对照组：只命中一页" },
  { q: "不存在的词xyz", mode: "all", expect: "空结果" },
  { q: "测验", mode: "all", expect: "标题 vs 题干" },
  { q: "约分", mode: "all", expect: "具体术语定位" },
  { q: "小数", mode: "all", expect: "标题命中" },
  { q: "光", mode: "all", expect: "单字歧义：光 vs 含光的词" },
  // mode 对比（是否暴露 mode 给 LLM 的决策依据）
  { q: "分数 运算", mode: "any", expect: "OR 对比：是否噪音大增" },
  { q: "分数运算", mode: "exact", expect: "exact 对比：是否过严" },
];

async function main(): Promise<void> {
  await removeDirWithRetry(TEST_DIR);
  await fse.ensureDir(DATA_DIR);
  clearSearchIndexCache();

  await writeNode("math-fraction", "分数",
    "<html><head><title>分数</title></head><body><h1>分数入门</h1><p>分数运算入门：先学通分与约分，再做加减法。</p></body></html>");
  await writeNode("math-decimal", "小数",
    "<html><head><title>小数</title></head><body><p>小数的意义与读写。学完本节后，我有一道关于分数的题目需要解答，它涉及到通分和约分的方法，同学们可以把小数和分数互相转换来验算。</p></body></html>");
  await writeNode("chinese-poetry", "古诗",
    "<html><head><title>古诗</title></head><body><p>唐诗鉴赏：举头望明月，低头思故乡。</p></body></html>");
  await writeNode("math-word-problem", "应用题",
    "<html><head><title>应用题</title></head><body><p>分数应用题综合练习：分数运算在购物找零、分蛋糕等场景中的运用，多做运算练习才能熟练。</p></body></html>");
  await writeNode("science-light", "光",
    "<html><head><title>光</title></head><body><p>光的 reflection 反射与 refraction 折射：镜面反射遵循反射定律，折射时光路可逆。</p></body></html>");
  await writeNode("math-quiz", "分数测验",
    '<html><head><title>分数测验</title></head><body><div data-q-id="q1"><p>题干：下列哪个是分数运算的正确结果？1/2 + 1/3 = ?</p></div></body></html>');
  await writeNode("art-animation", "动画",
    "<html><head><title>动画</title></head><body><p>逐帧动画原理介绍，与本学期数学内容无关。</p></body></html>");
  await fse.ensureDir(path.join(DATA_DIR, USER));
  const kids = ["math-fraction", "math-decimal", "chinese-poetry", "math-word-problem", "science-light", "math-quiz", "art-animation"];
  await fse.writeJSON(path.join(DATA_DIR, USER, "map.json"), {
    id: "root", label: "root",
    children: kids.map((id) => ({ id, label: id, ref: `nodes/${id}/node.json` })),
    relations: [],
  });

  const mapService = new MapService(DATA_DIR);
  const svc = new ContentSearchService(mapService, DATA_DIR);

  console.log(`# 召回实验（7 节点 fixture）\n`);
  for (const { q, mode, expect } of QUERIES) {
    const t0 = Date.now();
    const results = await svc.search(USER, q, mode);
    const ms = Date.now() - t0;
    console.log(`## q=${JSON.stringify(q)} mode=${mode}（${ms}ms，${results.length} 命中）`);
    console.log(`预期：${expect}`);
    for (const r of results.slice(0, 5)) {
      const snip = r.snippet.replace(/\{\{\/?hit\}\}/g, "**").slice(0, 60);
      console.log(`- ${r.nodeId} score=${r.score.toFixed(3)} 面包屑=${r.breadcrumb} 片段=${snip}`);
    }
    if (results.length === 0) console.log("- （空）");
    console.log("");
  }

  // 缓存命中耗时对比
  const t1 = Date.now();
  await svc.search(USER, "分数", "all");
  console.log(`缓存命中耗时：${Date.now() - t1}ms（上方首个"分数"为重建耗时）`);

  await removeDirWithRetry(TEST_DIR);
}

await main();
