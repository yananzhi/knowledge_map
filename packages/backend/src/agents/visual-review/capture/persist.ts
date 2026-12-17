/**
 * persist.ts — 截图落盘（S1.10）。
 *
 * ⚠️ **本模块只做一件事：把截图写进内容寻址的 `attachments/`。**
 * 它**绝不**把图片挂到任何会话消息上——那是本功能的**第一条硬约束**
 * （主设计 §5.3）：一旦图片进了 `chat-sessions/**` 的消息 `images`，
 * `chat-service.toModelMessage()` 会在**之后每一轮**把它重新读盘、重新发给模型，
 * 且图片完全不计入上下文预算 ⇒ 上下文静默膨胀、账单不可见。
 *
 * 复用 `services/attachment-service.ts`（内容寻址 `att_<sha256前16>`、同字节去重、
 * 魔数校验、永不自动删除），一行不改。
 */

import { saveImages, type ImageUploadInput } from "../../../services/attachment-service.js";
import { CHAT_MESSAGE_MAX_IMAGES, type ChatImage } from "@knowledge-world/shared";

/** 一张待落盘的截图。 */
export interface ScreenshotToPersist {
  /** 展示名（仅用于人肉定位，不参与路径解析）。 */
  readonly name: string;
  readonly png: Buffer;
}

/**
 * 生成截图展示名。命名要**能一眼看出是哪个节点/容器/第几帧**，
 * 因为审核 artifacts 只留 attachment id，人排查时得靠名字认。
 */
export function screenshotName(
  nodeId: string,
  targetId: string,
  kind: "full" | "static" | "frame" | "step" | "strip",
  index?: number,
): string {
  const suffix = index === undefined ? "" : `-${index}`;
  return `${nodeId}__${targetId}__${kind}${suffix}.png`;
}

/** 落盘结果：与输入**同序**的元信息。 */
export type PersistedScreenshot = ChatImage;

/**
 * 把输入按 `saveImages` 的单批上限切块。
 *
 * ⚠️ **为什么必须切块**：`saveImages` 复用聊天图片的 `CHAT_MESSAGE_MAX_IMAGES`（= 8）
 * 作为单批上限，且**整批原子拒绝**。而一次页面采集很容易超过 8 张
 * （实测：整页 1 + 4 容器 × 4 帧 = 17 张），不切块会**整批落盘失败**。
 *
 * 该上限本是为"一条聊天消息带几张图"设计的，对"截图批次"语义上并不适用；
 * 但 `saveImages` 是经过校验（魔数、尺寸、内容寻址去重）的既有入口，
 * 切块复用它比另写一套落盘更稳妥。
 */
export function chunkForPersist<T>(items: readonly T[], batchSize: number = CHAT_MESSAGE_MAX_IMAGES): T[][] {
  const size = Math.max(1, Math.floor(batchSize));
  const chunks: T[][] = [];
  for (let i = 0; i < items.length; i += size) chunks.push(items.slice(i, i + size));
  return chunks;
}

/**
 * 批量落盘截图。
 *
 * 超过单批上限时**自动切块**（见 `chunkForPersist`），因此本函数不限制总张数。
 * 单块内仍保持 `saveImages` 的原子语义：某块内有非法图片则该块整批拒绝并抛出。
 */
export async function persistScreenshots(
  dataDir: string,
  userId: string,
  items: readonly ScreenshotToPersist[],
): Promise<PersistedScreenshot[]> {
  if (items.length === 0) return [];
  const out: PersistedScreenshot[] = [];
  for (const chunk of chunkForPersist(items)) {
    const uploads: ImageUploadInput[] = chunk.map((it) => ({
      mediaType: "image/png" as const,
      data: new Uint8Array(it.png),
      name: it.name,
    }));
    out.push(...(await saveImages(dataDir, userId, uploads)));
  }
  return out;
}
