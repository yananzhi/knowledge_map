import { createHash } from "node:crypto";
import fse from "fs-extra";
import path from "node:path";
import {
  CHAT_IMAGE_MAX_BYTES,
  CHAT_MESSAGE_MAX_IMAGES,
  type ChatImage,
  type ChatImageMediaType,
} from "@knowledge-world/shared";
import { logWarn } from "./logger.js";

/**
 * 聊天图片附件存储（PR1）。
 *
 * - 内容寻址：`id = att_<sha256hex前16>`，同字节去重，重启不丢，永不自动删除。
 * - 落盘：`{dataDir}/{userId}/attachments/<id>.<ext>`；session JSON 只存
 *   ChatImage 元信息（见 shared/schemas/chat.ts），永不存 base64。
 * - 只收光栅四格式；声明 mediaType 必须与魔数一致；PNG 从 IHDR 解析宽高。
 */

export interface ImageUploadInput {
  mediaType: ChatImageMediaType;
  data: Uint8Array;
  /** 显示名（剥路径，仅展示，不作路径解释）。 */
  name?: string;
}

const EXT_BY_MEDIA_TYPE: Record<ChatImageMediaType, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/webp": "webp",
  "image/gif": "gif",
};

export function attachmentsDir(dataDir: string, userId: string): string {
  return path.join(dataDir, userId, "attachments");
}

export function attachmentFilePath(
  dataDir: string,
  userId: string,
  id: string,
  mediaType: ChatImageMediaType,
): string {
  return path.join(attachmentsDir(dataDir, userId), `${id}.${EXT_BY_MEDIA_TYPE[mediaType]}`);
}

/** 剥 dataURL 前缀（`data:image/png;base64,…`）并 base64 解码。 */
export function decodeUploadData(data: string): Uint8Array {
  const comma = data.indexOf(",");
  const b64 = data.startsWith("data:") && comma >= 0 ? data.slice(comma + 1) : data;
  return new Uint8Array(Buffer.from(b64, "base64"));
}

function magicMediaType(data: Uint8Array): ChatImageMediaType | null {
  if (
    data.length >= 8 &&
    data[0] === 0x89 && data[1] === 0x50 && data[2] === 0x4e && data[3] === 0x47 &&
    data[4] === 0x0d && data[5] === 0x0a && data[6] === 0x1a && data[7] === 0x0a
  ) {
    return "image/png";
  }
  if (data.length >= 3 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) {
    return "image/jpeg";
  }
  if (
    data.length >= 12 &&
    data[0] === 0x52 && data[1] === 0x49 && data[2] === 0x46 && data[3] === 0x46 &&
    data[8] === 0x57 && data[9] === 0x45 && data[10] === 0x42 && data[11] === 0x50
  ) {
    return "image/webp";
  }
  if (
    data.length >= 6 &&
    data[0] === 0x47 && data[1] === 0x49 && data[2] === 0x46 &&
    data[3] === 0x38 && (data[4] === 0x37 || data[4] === 0x39) && data[5] === 0x61
  ) {
    return "image/gif";
  }
  return null;
}

/** PNG IHDR（偏移 16 起大端宽高）；非 PNG 返回 undefined。 */
function pngDimensions(data: Uint8Array): { width: number; height: number } | undefined {
  if (data.length < 24) return undefined;
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const width = view.getUint32(16);
  const height = view.getUint32(20);
  if (width < 1 || height < 1 || width > 100000 || height > 100000) return undefined;
  return { width, height };
}

function sanitizeName(name: string | undefined): string | undefined {
  if (!name) return undefined;
  const base = name.split(/[\\/]/).pop()?.trim() ?? "";
  if (!base) return undefined;
  return base.slice(0, 100);
}

/**
 * 校验并持久化一批上传图片（原子语义：任一张非法则整批拒绝，不落盘）。
 * @returns 与输入同序的 ChatImage 元信息。
 */
export async function saveImages(
  dataDir: string,
  userId: string,
  uploads: ImageUploadInput[],
): Promise<ChatImage[]> {
  if (uploads.length === 0) return [];
  if (uploads.length > CHAT_MESSAGE_MAX_IMAGES) {
    throw new Error(`一次最多发送 ${CHAT_MESSAGE_MAX_IMAGES} 张图片（收到 ${uploads.length} 张）`);
  }
  // 先全量校验，再落盘（整批原子拒绝）。
  const prepared = uploads.map((u) => {
    if (u.data.length === 0) {
      throw new Error("图片数据为空，无法保存");
    }
    if (u.data.length > CHAT_IMAGE_MAX_BYTES) {
      throw new Error(`单张图片不能超过 ${CHAT_IMAGE_MAX_BYTES / 1024 / 1024}MB`);
    }
    const actual = magicMediaType(u.data);
    if (actual === null) {
      throw new Error("上传的不是有效的图片（仅支持 PNG / JPEG / WebP / GIF）");
    }
    if (actual !== u.mediaType) {
      throw new Error(`图片声明的类型不符：声明 ${u.mediaType}，实际 ${actual}`);
    }
    const id = `att_${createHash("sha256").update(u.data).digest("hex").slice(0, 16)}`;
    return { input: u, id };
  });

  const dir = attachmentsDir(dataDir, userId);
  await fse.ensureDir(dir);
  const result: ChatImage[] = [];
  for (const { input, id } of prepared) {
    const filePath = attachmentFilePath(dataDir, userId, id, input.mediaType);
    try {
      await fse.access(filePath);
    } catch {
      await fse.writeFile(filePath, Buffer.from(input.data));
    }
    const dims = input.mediaType === "image/png" ? pngDimensions(input.data) : undefined;
    result.push({
      id,
      mediaType: input.mediaType,
      bytes: input.data.length,
      ...(dims ? { width: dims.width, height: dims.height } : {}),
      ...(sanitizeName(input.name) ? { name: sanitizeName(input.name) } : {}),
    });
  }
  return result;
}

/** 按 id 读回图片字节（遍历四种扩展名；不存在返回 null）。 */
export async function readImageBytes(
  dataDir: string,
  userId: string,
  id: string,
): Promise<{ data: Uint8Array; mediaType: ChatImageMediaType } | null> {
  if (!/^att_[0-9a-f]{16}$/.test(id)) {
    logWarn("attachment-service: readImageBytes rejected malformed id", { userId, id });
    return null;
  }
  const mediaTypes = Object.keys(EXT_BY_MEDIA_TYPE) as ChatImageMediaType[];
  for (const mediaType of mediaTypes) {
    const filePath = attachmentFilePath(dataDir, userId, id, mediaType);
    try {
      const buf = await fse.readFile(filePath);
      return { data: new Uint8Array(buf), mediaType };
    } catch {
      // 换下一个扩展名试
    }
  }
  return null;
}
