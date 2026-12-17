/**
 * prompt.test.ts — S2.1：critic 提示词构造（输入构成）。
 *
 * 覆盖 D3（11 个取值）与 D6（3 个取值）。全部纯函数，零依赖、极快。
 * 可进 smoke manifest。
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { CaptureOk } from "./prompt.js";
import { CRITIC_SYSTEM_PROMPT, DEFAULT_MAX_CRITIC_IMAGES, buildCriticPrompt } from "./prompt.js";
import type { VizTarget } from "../capture/targets.js";

/** 造一个容器。 */
function target(over: Partial<VizTarget> & { id: string }): VizTarget {
  return {
    intent: null,
    kind: null,
    width: 800,
    height: 200,
    animations: [],
    buttons: [],
    hasVizIframe: false,
    skip: false,
    skipReason: null,
    ...over,
  };
}

/** 造一个采集成功能到的结果。 */
function capture(over: Partial<CaptureOk> = {}): CaptureOk {
  return {
    ok: true,
    fullPage: Buffer.from("full"),
    targets: [],
    mathState: "none",
    blocked: [],
    warnings: [],
    ...over,
  };
}

/** 造一个已采集的容器。 */
function captured(over: {
  target: VizTarget;
  codeHtml?: string | null;
  staticFrames?: { index: number; atMs: number }[];
  steps?: { index: number; label: string }[];
  interactionFailures?: { selector: string; label: string; error: string }[];
  skippedButtons?: number;
  failed?: boolean;
  failureReason?: string | null;
}): CaptureOk["targets"][number] {
  const codeHtml = over.codeHtml === undefined ? "<div>code</div>" : over.codeHtml;
  return {
    target: over.target,
    code: codeHtml === null ? null : { targetId: over.target.id, html: codeHtml, chars: codeHtml.length },
    staticFrames: (over.staticFrames ?? [{ index: 0, atMs: 0 }]).map((f) => ({
      index: f.index,
      atMs: f.atMs,
      png: Buffer.from(`f${f.index}`),
    })),
    steps: (over.steps ?? []).map((s) => ({
      index: s.index,
      selector: "#x",
      label: s.label,
      png: Buffer.from(`s${s.index}`),
    })),
    interactionFailures: over.interactionFailures ?? [],
    skippedButtons: over.skippedButtons ?? 0,
    failed: over.failed ?? false,
    failureReason: over.failureReason ?? null,
  };
}

const png = (n: number): Buffer => Buffer.from(`png${n}`);

/**
 * 测试用包装：默认注入一张"已编码的整页 JPEG"。
 *
 * `fullPageJpeg` 是**必填**的——S3 接线时发现 S2 曾把 `capture.fullPage`（PNG）
 * 当 `image/jpeg` 发出去（标签与字节不符）。类型上强制调用方提供编码后的字节，
 * 就不会再出现这种"标签说是 JPEG、其实是 PNG"的错配。
 */
function buildPrompt(o: {
  nodeId: string;
  capture: CaptureOk;
  strips?: readonly import("./prompt.js").CriticStrip[];
  maxImages?: number;
  fullPageJpeg?: Buffer | null;
}) {
  return buildCriticPrompt({
    nodeId: o.nodeId,
    capture: o.capture,
    strips: o.strips ?? [],
    fullPageJpeg: o.fullPageJpeg === undefined ? Buffer.from("full") : o.fullPageJpeg,
    ...(o.maxImages !== undefined ? { maxImages: o.maxImages } : {}),
  });
}

describe("prompt / D3 输入构成", () => {
  it("system 含输出格式契约与检查清单", () => {
    assert.match(CRITIC_SYSTEM_PROMPT, /"verdict"/);
    assert.match(CRITIC_SYSTEM_PROMPT, /"findings"/);
    assert.match(CRITIC_SYSTEM_PROMPT, /几何\/图形/);
    assert.match(CRITIC_SYSTEM_PROMPT, /没审到/);
    assert.match(CRITIC_SYSTEM_PROMPT, /没问题/);
  });

  it("① 带 data-viz-intent → 意图进入 prompt（作为判据）", () => {
    const p = buildPrompt({
      nodeId: "n1",
      capture: capture({
        targets: [captured({ target: target({ id: "anim-a", intent: "折射角小于入射角" }) })],
      }),
      strips: [],
    });
    assert.match(p.userText, /意图：「折射角小于入射角」/);
  });

  it("② 无意图声明（当前所有真实页面的形态）→ 不崩，显式标注未声明", () => {
    const p = buildPrompt({
      nodeId: "n1",
      capture: capture({ targets: [captured({ target: target({ id: "anim-a" }) })] }),
      strips: [],
    });
    assert.match(p.userText, /未声明意图/);
  });

  it("③ 有代码 → 代码进入 prompt，且**带体积标注**", () => {
    const p = buildPrompt({
      nodeId: "n1",
      capture: capture({
        targets: [captured({ target: target({ id: "anim-a" }), codeHtml: "<div>abcdefgh</div>" })],
      }),
      strips: [],
    });
    assert.match(p.userText, /代码（19 字符/);
    assert.match(p.userText, /<div>abcdefgh<\/div>/);
  });

  it("④ 代码缺失（code=null）→ 标注未取到，不崩", () => {
    const p = buildPrompt({
      nodeId: "n1",
      capture: capture({ targets: [captured({ target: target({ id: "anim-a" }), codeHtml: null })] }),
      strips: [],
    });
    assert.match(p.userText, /未取到代码/);
  });

  it("⑤⑥ 静止多帧与交互步都标注了帧数/时间点/步标签", () => {
    const p = buildPrompt({
      nodeId: "n1",
      capture: capture({
        targets: [
          captured({
            target: target({ id: "anim-a" }),
            staticFrames: [
              { index: 0, atMs: 0 },
              { index: 1, atMs: 500 },
              { index: 2, atMs: 1000 },
            ],
            steps: [
              { index: 0, label: "加一" },
              { index: 1, label: "重置" },
            ],
          }),
        ],
      }),
      strips: [],
    });
    assert.match(p.userText, /静止帧：3 帧，时间点 0 → 1000ms/);
    assert.match(p.userText, /交互步：2 步（加一 \/ 重置）/);
  });

  it("⑦【关键】文本锚点先于图片：图片清单在前，images 与编号同序", () => {
    const p = buildPrompt({
      nodeId: "n1",
      capture: capture({
        targets: [captured({ target: target({ id: "anim-a" }) })],
      }),
      strips: [{ targetId: "anim-a", staticJpeg: png(1), stepsJpeg: png(2) }],
    });
    // 图 1 = 整页，图 2 = 静态拼图，图 3 = 交互拼图
    assert.match(p.userText, /图 1：整页总览/);
    assert.match(p.userText, /图 2：容器 anim-a 的静止态多帧拼图/);
    assert.match(p.userText, /图 3：容器 anim-a 的交互逐步拼图/);
    assert.equal(p.images.length, 3);
    assert.deepEqual(p.images.map((i) => i.data.toString()), ["full", "png1", "png2"]);
    assert.ok(p.images.every((i) => i.mediaType === "image/jpeg"));
  });

  it("⑧【关键】iframe 型容器必须显式声明「内部未做帧级审核」", () => {
    const p = buildPrompt({
      nodeId: "n1",
      capture: capture({
        targets: [captured({ target: target({ id: "anim-viz", hasVizIframe: true }) })],
      }),
      strips: [],
    });
    assert.match(p.userText, /iframe 内部未做帧级审核/);
    assert.match(p.userText, /不要据此判定/);
  });

  it("⑨【关键】采集失败的容器必须标注「未审核」，不得当作已审", () => {
    const p = buildPrompt({
      nodeId: "n1",
      capture: capture({
        targets: [
          captured({ target: target({ id: "anim-bad" }), codeHtml: null, staticFrames: [], failed: true, failureReason: "重载失败" }),
        ],
      }),
      strips: [],
    });
    assert.match(p.userText, /采集失败，未审核/);
    assert.match(p.userText, /重载失败/);
    assert.match(p.userText, /不要据此判定它没问题/);
    // 不应出现"代码"段（那是"审过了"的形态）
    assert.ok(!p.userText.includes("代码（"), "失败容器不应被当成已审对象");
  });

  it("⑩ 被跳过的容器（skip）标注未审核 + 原因", () => {
    const p = buildPrompt({
      nodeId: "n1",
      capture: capture({
        targets: [
          captured({ target: target({ id: "anim-zero", skip: true, skipReason: "容器尺寸退化（0×0）" }) }),
        ],
      }),
      strips: [],
    });
    assert.match(p.userText, /anim-zero：\*\*未审核\*\*/);
    assert.match(p.userText, /0×0/);
  });

  it("⑪ 无可视化容器（纯文字页）→ 明确说这是合法形态，不要因此报问题", () => {
    const p = buildPrompt({ nodeId: "n1", capture: capture({ targets: [] }), strips: [] });
    assert.match(p.userText, /没有可视化容器/);
    assert.match(p.userText, /合法形态/);
  });

  it("交互失败与被跳过按钮都进入 prompt（不静默）", () => {
    const p = buildPrompt({
      nodeId: "n1",
      capture: capture({
        targets: [
          captured({
            target: target({ id: "anim-a" }),
            interactionFailures: [{ selector: "#b", label: "跳转", error: "导航走了" }],
            skippedButtons: 2,
          }),
        ],
      }),
      strips: [],
    });
    assert.match(p.userText, /交互失败：跳转\(导航走了\)/);
    assert.match(p.userText, /另有 2 个按钮未采集/);
  });

  it("公式可能未渲染（mathState=pending）→ 提醒不要当成页面缺陷", () => {
    const p = buildPrompt({
      nodeId: "n1",
      capture: capture({ mathState: "pending" }),
      strips: [],
    });
    assert.match(p.userText, /公式可能未渲染/);
  });

  it("被拦外链 → 提醒「缺样式可能是安全策略」而非页面缺陷", () => {
    const p = buildPrompt({
      nodeId: "n1",
      capture: capture({ blocked: [{ url: "https://evil.example/x.png", resourceType: "image" }] }),
      strips: [],
    });
    assert.match(p.userText, /被拦截的外部请求/);
    assert.match(p.userText, /不要报成页面缺陷/);
  });

  it("采集告警进入 prompt（可见）", () => {
    const p = buildPrompt({
      nodeId: "n1",
      capture: capture({ warnings: ["等待公式渲染超时"] }),
      strips: [],
    });
    assert.match(p.userText, /【采集告警】等待公式渲染超时/);
  });

  it("代码里的 ``` 不破坏围栏结构（审查修复 A10：动态加长围栏，**不改写代码**）", () => {
    const p = buildPrompt({
      nodeId: "n1",
      capture: capture({
        targets: [captured({ target: target({ id: "anim-a" }), codeHtml: "<div>```</div>" })],
      }),
      strips: [],
    });
    assert.ok(p.userText.includes("<div>```</div>"), "代码原文必须原样保留（改写会变语义）");
    assert.match(p.userText, /````html/, "围栏应长于内容里的最长反引号");
  });
});

describe("prompt / D6 成本上限", () => {
  it("图片总数超上限 → 截断 + **显式说明**（不静默丢弃）", () => {
    const p = buildPrompt({
      nodeId: "n1",
      capture: capture({
        targets: [
          captured({ target: target({ id: "a" }) }),
          captured({ target: target({ id: "b" }) }),
          captured({ target: target({ id: "c" }) }),
        ],
      }),
      strips: [
        { targetId: "a", staticJpeg: png(1), stepsJpeg: png(2) },
        { targetId: "b", staticJpeg: png(3), stepsJpeg: png(4) },
        { targetId: "c", staticJpeg: png(5), stepsJpeg: png(6) },
      ],
      maxImages: 4,
    });
    assert.equal(p.images.length, 4);
    assert.ok(p.notes.some((n) => n.includes("超出上限") && n.includes("3 张未送")));
    assert.match(p.userText, /另有 3 张因超出上限未送/);
  });

  it("默认上限为 8", () => {
    assert.equal(DEFAULT_MAX_CRITIC_IMAGES, 8);
  });

  it("【边界】maxImages=0 → 不送任何图，但仍产出文本（不崩）", () => {
    const p = buildPrompt({
      nodeId: "n1",
      capture: capture({ targets: [captured({ target: target({ id: "a" }) })] }),
      strips: [],
      maxImages: 0,
    });
    assert.equal(p.images.length, 0);
    assert.match(p.userText, /共 0 张/);
    assert.ok(p.notes.some((n) => n.includes("超出上限")));
  });

  it("strips 为 null 的分支被跳过（不产生空图）", () => {
    const p = buildPrompt({
      nodeId: "n1",
      capture: capture({ targets: [captured({ target: target({ id: "a" }) })] }),
      strips: [{ targetId: "a", staticJpeg: null, stepsJpeg: null }],
    });
    assert.equal(p.images.length, 1, "只应有整页那一张");
  });

  it("【防御】strips 字段名写错/漏传（undefined）时不得把 undefined 当成一张图", () => {
    // `undefined !== null` 为真——早先的守卫会因此把 undefined 塞进图片清单，
    // 到下游才炸。改用 Buffer.isBuffer 后这里应当只保留整页那张。
    const p = buildPrompt({
      nodeId: "n1",
      capture: capture({ targets: [captured({ target: target({ id: "a" }) })] }),
      strips: [{ targetId: "a" } as unknown as import("./prompt.js").CriticStrip],
    });
    assert.equal(p.images.length, 1, "undefined 不得被当成图");
    assert.ok(p.images.every((i) => Buffer.isBuffer(i.data)));
  });
});
