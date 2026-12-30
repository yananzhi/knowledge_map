import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fse from "fs-extra";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { CHAT_IMAGE_MAX_BYTES, type ChatImageMediaType, type NoteTarget } from "@knowledge-world/shared";
import { NoteAssets, NoteAssetsError, collectMarkdownImageReferences } from "./note-assets.js";
import { removeDirWithRetry } from "../../_test-utils.js";

const TEST_DIR = path.join(process.cwd(), "data-test-note-assets-isolated");
const IMAGE_FIXTURE = new URL("../../../../frontend/e2e/fixtures/notes/math/assets/triangle.png", import.meta.url);
const BLUE_IMAGE_FIXTURE = new URL("../../../../frontend/e2e/fixtures/notes/review/assets/triangle.png", import.meta.url);
const UID = "67ed3562-4cc8-47fe-8c7a-7a6b44c87ced";
const target: NoteTarget = { userId: "note-assets-test", mapId: null, nodeId: "image-note", noteUid: UID };

void describe("note image resources", () => {
  afterEach(async () => removeDirWithRetry(TEST_DIR));

  void it("G12 parses inline and reference images while skipping code and external URLs", () => {
    const references = collectMarkdownImageReferences([
      "![inline](./images/A%20B.png)",
      "![reference][red]",
      "[red]: ./图%201.png",
      "`![inline code](ignored.png)`",
      "```md",
      "![code block](ignored-too.png)",
      "```",
      "![remote](https://example.org/image.png)",
    ].join("\n\n"));
    assert.deepEqual(references, [
      { kind: "relative", path: "./images/A B.png" },
      { kind: "relative", path: "./图 1.png" },
      { kind: "external" },
    ]);
  });

  void it("G12 returns no references without parsing when the markdown has no image syntax", () => {
    assert.deepEqual(
      collectMarkdownImageReferences("## 标题\n\n正文含普通链接 [link](./a.png) 与行内代码 `x`\n"),
      [],
    );
    assert.deepEqual(collectMarkdownImageReferences(""), []);
  });

  void it("G12 rejects encoded traversal, drive paths, backslashes, invalid encoding, and non-HTTP protocols", () => {
    for (const markdown of [
      "![x](%2e%2e/outside.png)",
      "![x](C%3A/secret.png)",
      "![x](folder%5Csecret.png)",
      "![x](bad%ZZ.png)",
      "![x](file%3A///secret.png)",
    ]) {
      assert.throws(() => collectMarkdownImageReferences(markdown), NoteAssetsError);
    }
  });

  void it("G11 stages verified PNG bytes, publishes them by digest, and reads only referenced assets", async () => {
    const mapDir = path.join(TEST_DIR, "isolated-map");
    const nodeDir = path.join(mapDir, "nodes", target.nodeId);
    await fse.ensureDir(nodeDir);
    const bytes = await fse.readFile(IMAGE_FIXTURE);
    const assets = new NoteAssets({ dataDir: TEST_DIR, dirKey: "isolated-map", scope: { userId: target.userId, mapId: target.mapId } });
    const upload = await assets.stage(target, {
      requestId: randomUUID(), noteUid: UID, fileName: "triangle.png", mediaType: "image/png", base64: bytes.toString("base64"),
    });
    const markdown = `![课堂截图](${upload.path})`;
    const resolved = await assets.publish(target, markdown, [upload.uploadId], [], async () => {
      await fse.writeFile(path.join(nodeDir, "note.md"), markdown, "utf8");
    });
    assert.deepEqual(resolved, [{ path: upload.path, sha256: upload.sha256, mediaType: "image/png", byteLength: bytes.byteLength, missing: false }]);
    assert.deepEqual(await fse.readFile(path.join(nodeDir, "assets", path.basename(upload.path))), bytes);
    assert.deepEqual(await assets.readReferencedAsset(target, markdown, path.basename(upload.path)), { bytes, mediaType: "image/png" });
    assert.deepEqual(await assets.readAssets(target, `${markdown}\n\n![external](https://example.org/x.png)`), resolved);
    assert.equal(await fse.pathExists(path.join(mapDir, ".kw-notes", "staging", target.nodeId, UID, `${upload.uploadId}.bin`)), false);
  });

  void it("G11 preserves same-name red and blue images as distinct immutable assets", async () => {
    const mapDir = path.join(TEST_DIR, "isolated-map");
    const nodeDir = path.join(mapDir, "nodes", target.nodeId);
    await fse.ensureDir(nodeDir);
    const redBytes = await fse.readFile(IMAGE_FIXTURE);
    const blueBytes = await fse.readFile(BLUE_IMAGE_FIXTURE);
    const assets = new NoteAssets({ dataDir: TEST_DIR, dirKey: "isolated-map", scope: { userId: target.userId, mapId: target.mapId } });
    const [redUpload, blueUpload] = await Promise.all([redBytes, blueBytes].map((bytes) => assets.stage(target, {
      requestId: randomUUID(), noteUid: UID, fileName: "triangle.png", mediaType: "image/png", base64: bytes.toString("base64"),
    })));
    assert.notEqual(redUpload.path, blueUpload.path);
    const markdown = [
      `![red](${redUpload.path})`,
      `![red duplicate](${redUpload.path})`,
      `![blue](${blueUpload.path})`,
    ].join("\n\n");
    await assets.publish(target, markdown, [redUpload.uploadId, blueUpload.uploadId], [], async () => {
      await fse.writeFile(path.join(nodeDir, "note.md"), markdown, "utf8");
    });
    assert.equal((await assets.readAssets(target, markdown)).length, 2);
    const [readRed, readBlue] = await Promise.all([
      assets.readReferencedAsset(target, markdown, path.basename(redUpload.path)),
      assets.readReferencedAsset(target, markdown, path.basename(blueUpload.path)),
    ]);
    assert.deepEqual(readRed.bytes, redBytes);
    assert.deepEqual(readBlue.bytes, blueBytes);
    assert.notDeepEqual(readRed.bytes, readBlue.bytes);

    const oneRedReference = `![red](${redUpload.path})`;
    await assets.publish(target, oneRedReference, [], [], async () => {
      await fse.writeFile(path.join(nodeDir, "note.md"), oneRedReference, "utf8");
    });
    assert.equal((await assets.readAssets(target, oneRedReference)).length, 1);
    assert.deepEqual(
      (await assets.readReferencedAsset(target, oneRedReference, path.basename(redUpload.path))).bytes,
      redBytes,
    );
  });

  void it("G11 rejects a declared MIME type that disagrees with the file signature", async () => {
    const assets = new NoteAssets({ dataDir: TEST_DIR, dirKey: "isolated-map", scope: { userId: target.userId, mapId: target.mapId } });
    const pngBytes = await fse.readFile(IMAGE_FIXTURE);
    await assert.rejects(assets.stage(target, {
      requestId: randomUUID(), noteUid: UID, fileName: "triangle.jpg", mediaType: "image/jpeg",
      base64: pngBytes.toString("base64"),
    }), (error: unknown) => error instanceof NoteAssetsError && error.kind === "unsupported");
  });

  void it("G11 verifies PNG, JPEG, WebP, and GIF signatures before staging", async () => {
    const assets = new NoteAssets({ dataDir: TEST_DIR, dirKey: "isolated-map", scope: { userId: target.userId, mapId: target.mapId } });
    const samples: Array<{ readonly fileName: string; readonly mediaType: ChatImageMediaType; readonly bytes: Buffer }> = [
      { fileName: "sample.png", mediaType: "image/png", bytes: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]) },
      { fileName: "sample.jpg", mediaType: "image/jpeg", bytes: Buffer.from([0xff, 0xd8, 0xff]) },
      { fileName: "sample.webp", mediaType: "image/webp", bytes: Buffer.from("RIFF0000WEBP", "ascii") },
      { fileName: "sample.gif", mediaType: "image/gif", bytes: Buffer.from("GIF89a", "ascii") },
    ];
    const uploads = await Promise.all(samples.map((sample) => assets.stage(target, {
      requestId: randomUUID(), noteUid: UID, fileName: sample.fileName, mediaType: sample.mediaType,
      base64: sample.bytes.toString("base64"),
    })));
    assert.deepEqual(uploads.map((upload) => upload.path.split(".").at(-1)), ["png", "jpg", "webp", "gif"]);
    assert.deepEqual(uploads.map((upload) => upload.byteLength), samples.map((sample) => sample.bytes.byteLength));
  });

  void it("G11 accepts an image at 20 MiB and rejects one byte over the limit", async () => {
    const assets = new NoteAssets({ dataDir: TEST_DIR, dirKey: "isolated-map", scope: { userId: target.userId, mapId: target.mapId } });
    const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const exactLimit = Buffer.alloc(CHAT_IMAGE_MAX_BYTES);
    signature.copy(exactLimit);
    const accepted = await assets.stage(target, {
      requestId: randomUUID(), noteUid: UID, fileName: "limit.png", mediaType: "image/png",
      base64: exactLimit.toString("base64"),
    });
    assert.equal(accepted.byteLength, CHAT_IMAGE_MAX_BYTES);

    const tooLarge = Buffer.alloc(CHAT_IMAGE_MAX_BYTES + 1);
    signature.copy(tooLarge);
    await assert.rejects(assets.stage(target, {
      requestId: randomUUID(), noteUid: UID, fileName: "too-large.png", mediaType: "image/png",
      base64: tooLarge.toString("base64"),
    }), (error: unknown) => error instanceof NoteAssetsError && error.kind === "unsupported");
  });
  void it("allows an explicitly retained missing image but refuses to read it as a file", async () => {
    const mapDir = path.join(TEST_DIR, "isolated-map");
    await fse.ensureDir(path.join(mapDir, "nodes", target.nodeId));
    const assets = new NoteAssets({ dataDir: TEST_DIR, dirKey: "isolated-map", scope: { userId: target.userId, mapId: target.mapId } });
    const markdown = "![not yet restored](./assets/missing.png)";
    await assert.rejects(assets.publish(target, markdown, [], [], async () => undefined), (error: unknown) => error instanceof NoteAssetsError && error.kind === "missing");
    const assetList = await assets.readAssets(target, markdown);
    assert.equal(assetList[0]?.missing, true);
  });

  void it("can cancel the same staged upload repeatedly without publishing it", async () => {
    const mapDir = path.join(TEST_DIR, "isolated-map");
    await fse.ensureDir(path.join(mapDir, "nodes", target.nodeId));
    const bytes = await fse.readFile(IMAGE_FIXTURE);
    const assets = new NoteAssets({ dataDir: TEST_DIR, dirKey: "isolated-map", scope: { userId: target.userId, mapId: target.mapId } });
    const upload = await assets.stage(target, {
      requestId: randomUUID(), noteUid: UID, fileName: "triangle.png", mediaType: "image/png", base64: bytes.toString("base64"),
    });
    await assets.cancel(target, upload.uploadId);
    await assets.cancel(target, upload.uploadId);
    assert.equal(await fse.pathExists(path.join(mapDir, "nodes", target.nodeId, "assets", path.basename(upload.path))), false);
  });
});