/**
 * image-encode.ts — 把 PNG 截图压成"发模型用"的 JPEG（S1.8）。
 *
 * 为什么需要：整页截图实测可达 **393 KB / 1280×5895**，直接发模型既贵又可能超限。
 * DSH 用 `sharp` 做"缩放 + 质量阶梯 + 变体缓存"；我们**没装 sharp**，
 * 但**已经有一个浏览器** —— 用它当图像处理库，零新依赖。
 *
 * 规则（镜像 DSH 口径，见主设计 §2.3 / §6.4）：
 *  · 长边缩到目标值，**只缩不放**（小图不动）
 *  · 质量阶梯 `[85, 75, 60]`，取第一个塞进字节预算的；全超限则取最小的
 *  · 截图不透明 ⇒ 一律 JPEG（DSH 的规则是"有 alpha → WebP，否则 JPEG"）
 *  · 截图 PNG 本身**另存无损**（留档/复验），本模块只产出"发模型的那一份"
 */

import type { Page } from "playwright";

/** 默认长边上限：Anthropic 推荐的视觉输入上限；对 OpenAI/Gemini 也够用。 */
export const DEFAULT_LONG_EDGE = 1_568;
/** 默认字节预算（发模型的那一份）。 */
export const DEFAULT_MAX_BYTES = 1_500_000;
/** 质量阶梯（镜像 DSH 的 `IMAGE_ENCODING_QUALITIES`）。 */
export const DEFAULT_QUALITIES: readonly number[] = [85, 75, 60];

export interface EncodeTarget {
  readonly longEdge?: number;
  readonly maxBytes?: number;
  readonly qualities?: readonly number[];
}

export interface EncodedImage {
  /** `data:image/jpeg;base64,...` */
  readonly dataUrl: string;
  /** 估算的字节数（由 base64 长度反推）。 */
  readonly bytes: number;
  readonly width: number;
  readonly height: number;
  readonly quality: number;
  /** true = 所有质量档都超预算，已退化为"取最小"。 */
  readonly exhausted: boolean;
}

/**
 * 纯函数：按长边上限算目标尺寸，**只缩不放**，且每边至少 1px。
 *
 * 与 DSH 的 `longEdgeDimensions` 同义（`attachment/request-projection.ts:53-62`）。
 */
export function targetDimensions(
  width: number,
  height: number,
  longEdge: number,
): { width: number; height: number } {
  const longest = Math.max(width, height);
  if (longEdge >= longest || longest <= 0) return { width, height };
  return width >= height
    ? { width: Math.max(1, longEdge), height: Math.max(1, Math.round((longEdge * height) / width)) }
    : { width: Math.max(1, Math.round((longEdge * width) / height)), height: Math.max(1, longEdge) };
}

/** 由 base64 dataURL 估算字节数。 */
export function estimateBytesFromDataUrl(dataUrl: string): number {
  const comma = dataUrl.indexOf(",");
  const b64 = comma >= 0 ? dataUrl.slice(comma + 1) : dataUrl;
  return Math.floor((b64.length * 3) / 4);
}

/** 页内编码脚本：canvas 缩放 + 质量阶梯（自调用表达式）。 */
const ENCODE_PROBE_BODY = `async (args) => {
  const img = new Image();
  img.src = args.dataUrl;
  await img.decode();
  const scale = Math.min(1, args.longEdge / Math.max(img.width, img.height));
  const w = Math.max(1, Math.round(img.width * scale));
  const h = Math.max(1, Math.round(img.height * scale));
  const cv = document.createElement("canvas");
  cv.width = w; cv.height = h;
  const ctx = cv.getContext("2d");
  if (!ctx) return null;
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = "high";
  ctx.drawImage(img, 0, 0, w, h);

  const estimate = (s) => Math.floor((s.length * 3) / 4);
  let smallest = null;
  for (const q of args.qualities) {
    const out = cv.toDataURL("image/jpeg", q / 100);
    const candidate = { dataUrl: out, bytes: estimate(out), width: w, height: h, quality: q };
    if (candidate.bytes <= args.maxBytes) return { ok: candidate, exhausted: false };
    if (smallest === null || candidate.bytes < smallest.bytes) smallest = candidate;
  }
  return { ok: smallest, exhausted: true };
}`;

/**
 * 把 PNG 截图编码成"发模型用"的 JPEG。
 *
 * @param page 任一可用页面（复用会话里的，或另开一个；本函数不改动其 DOM 之外的导航状态）
 * @returns 编码结果；极端情况下（无法解码等）返回 null，由调用方决定降级
 */
export async function encodeForModel(
  page: Page,
  png: Buffer,
  target: EncodeTarget = {},
): Promise<EncodedImage | null> {
  const longEdge = target.longEdge ?? DEFAULT_LONG_EDGE;
  const maxBytes = target.maxBytes ?? DEFAULT_MAX_BYTES;
  const qualities = target.qualities ?? DEFAULT_QUALITIES;

  const dataUrl = `data:image/png;base64,${png.toString("base64")}`;
  const raw = (await page.evaluate(
    `(${ENCODE_PROBE_BODY})(${JSON.stringify({ dataUrl, longEdge, maxBytes, qualities })})`,
  )) as { ok: EncodedImage | null; exhausted: boolean } | null;

  if (raw === null || raw.ok === null) return null;
  return { ...raw.ok, exhausted: raw.exhausted };
}
