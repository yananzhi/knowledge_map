/**
 * prepare-images.ts — 把 S1 采到的原始 PNG 转成"能发模型"的 JPEG 素材（S3）。
 *
 * 为什么单独一步：S1 的 `capturePage` 产出的是**无损 PNG**（留档/复验用），
 * 而 critic 需要的是**压过的 JPEG**（成本）。两者的转换需要浏览器
 * （`image-encode` 用 canvas、`montage` 用独立 page 排版），
 * 所以这里开**一个短命会话**专门做图像处理，用完立刻关。
 *
 * ⚠️ **绝不复用采集会话**：采集会话在 `capturePage` 里已经关掉了；
 * 而拼图必须用**独立 page**（否则会把被采集的页面导航走，S1 已验证过）。
 */

import { openBrowserSession } from "../capture/browser.js";
import { encodeForModel } from "../image-encode.js";
import { buildFilmstrip, stepLabel, timeLabel } from "../capture/montage.js";
import { logWarn } from "../../../services/logger.js";
import type { CaptureOk, CriticStrip } from "../critic/prompt.js";

/** 编码后的素材。 */
export interface PreparedImages {
  readonly fullPageJpeg: Buffer | null;
  readonly strips: readonly CriticStrip[];
  readonly notes: readonly string[];
}

/** 单帧送模型时的字节预算（超出则降质量档）。 */
export const FRAME_MAX_BYTES = 400_000;
/** 拼图送模型时的字节预算。 */
export const STRIP_MAX_BYTES = 800_000;

/**
 * 生产实现：开一个会话，编码整页 + 逐容器拼图，然后关闭。
 *
 * 任何单张图失败都**只降级不抛出**（少一张图不该让整次审核失败）。
 */
export async function prepareImages(capture: CaptureOk, signal?: AbortSignal): Promise<PreparedImages> {
  const notes: string[] = [];
  const session = await openBrowserSession(signal ? { signal } : {});
  try {
    const page = session.page;

    // 整页：长边 1568 缩到 340px 宽也行——它只用来发现"版面重叠/错位"
    let full: Awaited<ReturnType<typeof encodeForModel>> = null;
    try {
      full = await encodeForModel(page, capture.fullPage);
    } catch (err) {
      // 禁止空吞：编码失败必须留痕（项目规范：每个错误都必须可搜索）
      logWarn("visual-review: 整页编码抛错", {
        err: err instanceof Error ? err.message : String(err),
      });
    }
    if (full === null) notes.push("整页编码失败，未送模型");

    const strips: CriticStrip[] = [];
    for (const c of capture.targets) {
      signal?.throwIfAborted();
      if (c.target.skip || c.failed) continue; // 未审的不进图

      let staticJpeg: Buffer | null = null;
      if (c.staticFrames.length > 0) {
        staticJpeg = await stripOf(
          session,
          c.staticFrames.map((f) => ({
            label: timeLabel(f.atMs, f.index, c.staticFrames.length),
            png: f.png,
          })),
          notes,
          `${c.target.id} 静态`,
        );
      }

      let stepsJpeg: Buffer | null = null;
      if (c.steps.length > 0) {
        stepsJpeg = await stripOf(
          session,
          c.steps.map((s) => ({
            label: stepLabel(s.index, c.steps.length, s.label),
            png: s.png,
          })),
          notes,
          `${c.target.id} 交互`,
        );
      }

      if (staticJpeg !== null || stepsJpeg !== null) {
        strips.push({ targetId: c.target.id, staticJpeg, stepsJpeg });
      }
    }

    return {
      fullPageJpeg: full === null ? null : dataUrlToBuffer(full.dataUrl),
      strips,
      notes,
    };
  } finally {
    await session.close();
  }
}

/**
 * 把若干帧编码后拼成一张 filmstrip；任一步失败返回 null（记 note）。
 *
 * @throws 取消（AbortError）——**必须原样抛出**，否则"用户取消"会被吞成
 *   "少了一张图"，随后还可能带着已取消的 signal 去改写用户页面。
 */
async function stripOf(
  session: Awaited<ReturnType<typeof openBrowserSession>>,
  frames: readonly { label: string; png: Buffer }[],
  notes: string[],
  what: string,
): Promise<Buffer | null> {
  try {
    const encoded: { label: string; dataUrl: string }[] = [];
    for (const f of frames) {
      const enc = await encodeForModel(session.page, f.png, { maxBytes: FRAME_MAX_BYTES });
      if (enc === null) {
        notes.push(`${what}：有帧编码失败，该帧已略去`);
        continue;
      }
      encoded.push({ label: f.label, dataUrl: enc.dataUrl });
    }
    if (encoded.length === 0) return null;

    const strip = await buildFilmstrip(session.context, encoded, { width: 1_000 });
    if (strip === null) {
      notes.push(`${what}：拼图构建失败`);
      return null;
    }
    const out = await encodeForModel(session.page, strip, { maxBytes: STRIP_MAX_BYTES });
    if (out === null) {
      notes.push(`${what}：拼图编码失败`);
      return null;
    }
    return dataUrlToBuffer(out.dataUrl);
  } catch (err) {
    // 取消必须穿出去
    if (err instanceof Error && err.name === "AbortError") throw err;
    const detail = err instanceof Error ? err.message : String(err);
    // 分流记录：编码失败与拼图失败混成一句会让排查无从下手
    const stage = /encode|canvas|image/i.test(detail) ? "编码" : "拼图";
    logWarn("visual-review: 图像处理失败", { what, stage, err: detail });
    notes.push(`${what}：${stage}异常（${detail}）`);
    return null;
  }
}

/**
 * `data:image/jpeg;base64,...` → Buffer。
 *
 * ⚠️ 必须**校验前缀**：无前缀时把整串当 base64 解会**静默产出垃圾字节**，
 * 再被贴上 `image/jpeg` 送给模型（审查发现）。
 */
function dataUrlToBuffer(dataUrl: string): Buffer {
  const comma = dataUrl.indexOf(",");
  if (comma < 0 || !/^data:image\/[a-z+]+;base64$/i.test(dataUrl.slice(0, comma))) {
    throw new Error(`不是合法的 base64 图片 dataURL（前 40 字符：${dataUrl.slice(0, 40)}）`);
  }
  const buf = Buffer.from(dataUrl.slice(comma + 1), "base64");
  if (buf.length === 0) throw new Error("解码后的图片为空");
  return buf;
}
