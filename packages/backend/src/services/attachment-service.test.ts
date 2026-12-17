import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { removeDirWithRetry } from "../_test-utils.js";
import {
  saveImages,
  readImageBytes,
  decodeUploadData,
  attachmentFilePath,
} from "./attachment-service.js";

/** 1x1 PNG（67 字节），宽高应解析为 1x1。 */
const PNG_1X1_B64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

const TEST_DIR = path.join(process.cwd(), "data-test-attachments");

describe("attachment-service", () => {
  beforeEach(async () => {
    await removeDirWithRetry(TEST_DIR);
  });

  afterEach(async () => {
    await removeDirWithRetry(TEST_DIR);
  });

  it("saves a PNG and reads it back with identical bytes + 1x1 dims", async () => {
    const data = decodeUploadData(PNG_1X1_B64);
    const [saved] = await saveImages(TEST_DIR, "u1", [
      { mediaType: "image/png", data, name: "dot.png" },
    ]);
    assert.match(saved.id, /^att_[0-9a-f]{16}$/);
    assert.equal(saved.mediaType, "image/png");
    assert.equal(saved.bytes, data.length);
    assert.equal(saved.width, 1);
    assert.equal(saved.height, 1);
    assert.equal(saved.name, "dot.png");

    const back = await readImageBytes(TEST_DIR, "u1", saved.id);
    assert.ok(back);
    assert.equal(back.mediaType, "image/png");
    assert.deepEqual(Buffer.from(back.data), Buffer.from(data));
  });

  it("dedups identical bytes to one file", async () => {
    const data = decodeUploadData(PNG_1X1_B64);
    const [a] = await saveImages(TEST_DIR, "u1", [{ mediaType: "image/png", data }]);
    const [b] = await saveImages(TEST_DIR, "u1", [{ mediaType: "image/png", data }]);
    assert.equal(a.id, b.id);
    assert.equal(attachmentFilePath(TEST_DIR, "u1", a.id, "image/png"), attachmentFilePath(TEST_DIR, "u1", b.id, "image/png"));
  });

  it("strips dataURL prefix before decode", async () => {
    const data = decodeUploadData(`data:image/png;base64,${PNG_1X1_B64}`);
    assert.deepEqual(Buffer.from(data), Buffer.from(decodeUploadData(PNG_1X1_B64)));
  });

  it("rejects non-image bytes", async () => {
    await assert.rejects(
      saveImages(TEST_DIR, "u1", [
        { mediaType: "image/png", data: new TextEncoder().encode("hello, world") },
      ]),
      /不是有效的图片/,
    );
  });

  it("rejects mediaType/bytes mismatch (png bytes declared as jpeg)", async () => {
    await assert.rejects(
      saveImages(TEST_DIR, "u1", [
        { mediaType: "image/jpeg", data: decodeUploadData(PNG_1X1_B64) },
      ]),
      /声明的类型不符/,
    );
  });

  it("rejects more than 8 images per message", async () => {
    const data = decodeUploadData(PNG_1X1_B64);
    const uploads = Array.from({ length: 9 }, () => ({ mediaType: "image/png" as const, data }));
    await assert.rejects(saveImages(TEST_DIR, "u1", uploads), /最多/);
  });

  it("readImageBytes returns null for unknown id", async () => {
    assert.equal(await readImageBytes(TEST_DIR, "u1", "att_0000000000000000"), null);
  });
});
