/**
 * montage.ts — 把多帧拼成一张 filmstrip（S1.9）。
 *
 * 为什么拼图而不是发多张（主设计 §7.4）：
 *  · 1 张图 = 1 份图片 token（N 张独立图要 N 份）
 *  · 模型能**并排对比**帧间差异——判断"动没动、怎么动"的最优形态
 *
 * 零依赖实现：我们已经有浏览器，拿它当图像处理库。把各帧以 dataURL 塞进一个
 * CSS grid，整体截一张图即可（不引入 sharp/jimp/pngjs）。
 *
 * ⚠️ **必须标注每帧的时间/步序**（`t = 240ms` / `step 2/4`）：critic 靠它判断
 * 时序与节奏；没有标注的话，多帧只是一堆无法排序的图片。
 */

import type { BrowserContext, Page } from "playwright";

/** 单帧（已编码成 dataURL，便于塞进页面）。 */
export interface MontageFrame {
  /** 帧标注，如 `t = 500ms` 或 `step 2/4`。**不可为空**。 */
  readonly label: string;
  readonly dataUrl: string;
}

export interface MontageOptions {
  /** 目标网格宽度（px）。 */
  readonly width?: number;
  /** 背景色。 */
  readonly background?: string;
}

export const DEFAULT_MONTAGE_WIDTH = 1_200;

/**
 * 纯函数：n 帧排成几列最合适。
 *
 * 规则：≤2 帧一行放完；3~4 帧排 2 列（2×2）；更多则每行最多 3 列。
 * 目的是让每帧仍保有足够像素（列数越多单帧越小）。
 */
export function montageColumns(frameCount: number): number {
  const n = Math.max(1, Math.floor(frameCount));
  if (n <= 2) return n;
  if (n <= 4) return 2;
  return 3;
}

const escapeHtml = (s: string): string =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/**
 * 把多帧拼成一张 filmstrip PNG。
 *
 * 会**新建一个临时 page** 再关闭——绝不复用目标页面，否则会把被采集的页面导航走。
 *
 * @returns PNG 字节；无帧时返回 null（不抛）
 */
export async function buildFilmstrip(
  context: BrowserContext,
  frames: readonly MontageFrame[],
  opts: MontageOptions = {},
): Promise<Buffer | null> {
  if (frames.length === 0) return null;

  const width = opts.width ?? DEFAULT_MONTAGE_WIDTH;
  const background = opts.background ?? "#ffffff";
  const cols = montageColumns(frames.length);

  // 1 帧时不加网格间距，避免多余留白影响判断
  const gap = frames.length > 1 ? 8 : 0;

  const html = `<!DOCTYPE html><html><head><meta charset="utf-8"><style>
    html, body { margin: 0; padding: 0; background: ${background}; }
    #strip {
      display: grid;
      grid-template-columns: repeat(${cols}, 1fr);
      gap: ${gap}px;
      padding: ${gap}px;
      box-sizing: border-box;
      width: ${width}px;
      font: 12px/1.4 -apple-system, "Segoe UI", sans-serif;
    }
    figure { margin: 0; }
    img { display: block; width: 100%; border: 1px solid #cccccc; box-sizing: border-box; }
    figcaption { padding: 2px 0 4px; color: #333333; text-align: center; }
  </style></head><body>
    <div id="strip">
      ${frames
        .map(
          (f) => `<figure>
        <img src="${f.dataUrl}" alt="">
        <figcaption>${escapeHtml(f.label)}</figcaption>
      </figure>`,
        )
        .join("\n      ")}
    </div>
  </body></html>`;

  let page: Page | null = null;
  try {
    page = await context.newPage();
    await page.setViewportSize({ width, height: 800 });
    await page.setContent(html, { waitUntil: "load" });
    // 等图片解码完成，否则可能截到空白
    await page.evaluate(
      () =>
        Promise.all(
          Array.from(document.images).map((img) => (img.complete ? undefined : img.decode())),
        ),
    );
    const strip = page.locator("#strip");
    return await strip.screenshot();
  } catch {
    // 拼图失败不该让整轮采集失败——调用方可退回"发多张原图"
    return null;
  } finally {
    await page?.close().catch(() => undefined);
  }
}

/**
 * 生成时间轴帧标注（静止态多帧用）。
 * @param atMs 帧的时间点
 */
export function timeLabel(atMs: number, index: number, total: number): string {
  return `t = ${atMs}ms (${index + 1}/${total})`;
}

/** 生成步序帧标注（交互采集用）。 */
export function stepLabel(index: number, total: number, action: string): string {
  return `step ${index + 1}/${total}: ${action}`;
}
