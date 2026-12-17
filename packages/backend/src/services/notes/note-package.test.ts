import assert from "node:assert/strict";
import fse from "fs-extra";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import {
  NotePackageError,
  collectNotePackage,
  computeNotePackageDigest,
  writeNotePackageToDirectory,
  type NotePackage,
  type NotePackageErrorKind,
} from "./note-package.js";
import {
  noteManagedAssetPath,
  sha256Hex,
} from "./note-assets.js";
import { removeDirWithRetry } from "../../_test-utils.js";

const TEST_DIR = path.join(process.cwd(), "data-test-note-package-isolated");
const RED_IMAGE = new URL("../../../../frontend/e2e/fixtures/notes/math/assets/triangle.png", import.meta.url);
const BLUE_IMAGE = new URL("../../../../frontend/e2e/fixtures/notes/review/assets/triangle.png", import.meta.url);

async function makeNote(
  redBytes: Buffer,
  markdown?: string,
): Promise<{ nodeDir: string; assetPath: string; markdown: string }> {
  const nodeDir = path.join(TEST_DIR, "nodes", "package-note");
  const sha256 = sha256Hex(redBytes);
  const assetPath = noteManagedAssetPath(sha256, "image/png");
  await fse.ensureDir(path.join(nodeDir, "assets"));
  await fse.writeFile(path.join(nodeDir, "assets", `${sha256}.png`), redBytes);
  const missingPath = `./assets/${"b".repeat(64)}.png`;
  const noteMarkdown = markdown ?? [
    "# Package note",
    "",
    "Body with a picture.",
    "",
    `![red](${assetPath})`,
    `![red again](${assetPath})`,
    `![missing](${missingPath})`,
    "![remote](https://example.org/remote.png)",
    "",
  ].join("\n");
  await fse.writeFile(path.join(nodeDir, "note.md"), noteMarkdown, "utf8");
  return { nodeDir, assetPath, markdown: noteMarkdown };
}

function assertPackageError(error: unknown, kind: NotePackageErrorKind): void {
  assert.ok(error instanceof NotePackageError, `expected NotePackageError, got ${String(error)}`);
  assert.equal(error.kind, kind);
}

void describe("note package", () => {
  afterEach(async () => removeDirWithRetry(TEST_DIR));

  void it("collects markdown, unique local assets, missing references, external references, and writes an independent copy", async () => {
    const redBytes = await fse.readFile(RED_IMAGE);
    const { nodeDir, assetPath, markdown } = await makeNote(redBytes);
    const notePackage = await collectNotePackage(nodeDir);

    assert.equal(notePackage.markdown, markdown);
    assert.equal(notePackage.markdownBytes, Buffer.byteLength(markdown, "utf8"));
    assert.equal(notePackage.markdownSha256, sha256Hex(Buffer.from(markdown, "utf8")));
    assert.equal(notePackage.externalImageCount, 1);
    assert.equal(notePackage.missingAssetCount, 1);
    assert.equal(notePackage.assets.length, 2);
    const present = notePackage.assets.find((entry) => entry.asset.path === assetPath);
    assert.ok(present);
    assert.equal(present.asset.missing, false);
    assert.equal(present.asset.sha256, sha256Hex(redBytes));
    assert.equal(present.asset.byteLength, redBytes.byteLength);
    assert.deepEqual(present.bytes, redBytes);
    const missing = notePackage.assets.find((entry) => entry.asset.missing);
    assert.ok(missing);
    assert.equal(missing.bytes, null);
    assert.equal(missing.asset.byteLength, 0);

    const destination = path.join(TEST_DIR, "staging", "copied-note");
    await writeNotePackageToDirectory(notePackage, destination);
    assert.equal(await fse.readFile(path.join(destination, "note.md"), "utf8"), markdown);
    assert.deepEqual(await fse.readFile(path.join(destination, assetPath.replace(/^\.\//, ""))), redBytes);
    assert.equal(await fse.pathExists(path.join(destination, "assets", `${"b".repeat(64)}.png`)), false);

    const digest = computeNotePackageDigest(notePackage);
    const blueBytes = await fse.readFile(BLUE_IMAGE);
    const blueSha = sha256Hex(blueBytes);
    const changed = await collectNotePackage(nodeDir);
    const changedAssets = changed.assets.map((entry) => entry.asset.sha256 === sha256Hex(redBytes)
      ? { ...entry, asset: { ...entry.asset, sha256: blueSha }, bytes: blueBytes }
      : entry);
    assert.notEqual(computeNotePackageDigest({ ...changed, assets: changedAssets }), digest);
  });

  void it("rejects a tampered manifest before writing any destination file", async () => {
    const redBytes = await fse.readFile(RED_IMAGE);
    const { nodeDir } = await makeNote(redBytes);
    const notePackage = await collectNotePackage(nodeDir);
    const presentIndex = notePackage.assets.findIndex((entry) => entry.bytes !== null);
    assert.ok(presentIndex >= 0);
    const tampered: NotePackage = {
      ...notePackage,
      assets: notePackage.assets.map((entry, index) => index === presentIndex && entry.bytes
        ? { ...entry, bytes: Buffer.from([...entry.bytes].map((value, byteIndex) => byteIndex === 0 ? value ^ 0xff : value)) }
        : entry),
    };
    const destination = path.join(TEST_DIR, "staging", "tampered");
    await assert.rejects(
      writeNotePackageToDirectory(tampered, destination),
      (error: unknown) => {
        assertPackageError(error, "package-mismatch");
        return true;
      },
    );
    assert.equal(await fse.pathExists(path.join(destination, "note.md")), false);
    assert.equal(await fse.pathExists(path.join(destination, "assets")), false);
  });

  void it("rejects references missing from the package asset list", async () => {
    const redBytes = await fse.readFile(RED_IMAGE);
    const { nodeDir } = await makeNote(redBytes);
    const notePackage = await collectNotePackage(nodeDir);
    const omitted: NotePackage = {
      ...notePackage,
      assets: notePackage.assets.filter((entry) => !entry.asset.missing),
    };
    await assert.rejects(
      writeNotePackageToDirectory(omitted, path.join(TEST_DIR, "staging", "omitted")),
      (error: unknown) => {
        assertPackageError(error, "package-mismatch");
        return true;
      },
    );
  });

  void it("distinguishes missing body, invalid UTF-8, oversize markdown, corrupt managed assets, and invalid paths", async () => {
    const redBytes = await fse.readFile(RED_IMAGE);
    const missingDir = path.join(TEST_DIR, "nodes", "missing-body");
    await fse.ensureDir(missingDir);
    await assert.rejects(collectNotePackage(missingDir), (error: unknown) => {
      assertPackageError(error, "missing-body");
      return true;
    });

    const invalidDir = path.join(TEST_DIR, "nodes", "invalid-utf8");
    await fse.ensureDir(invalidDir);
    await fse.writeFile(path.join(invalidDir, "note.md"), Buffer.from([0xff, 0xfe, 0xfd]));
    await assert.rejects(collectNotePackage(invalidDir), (error: unknown) => {
      assertPackageError(error, "invalid-utf8");
      return true;
    });

    const { nodeDir } = await makeNote(redBytes);
    await assert.rejects(collectNotePackage(nodeDir, { maxMarkdownBytes: 8 }), (error: unknown) => {
      assertPackageError(error, "body-too-large");
      return true;
    });

    const corruptDir = path.join(TEST_DIR, "nodes", "corrupt-managed");
    await fse.ensureDir(path.join(corruptDir, "assets"));
    const wrongPath = `./assets/${"c".repeat(64)}.png`;
    await fse.writeFile(path.join(corruptDir, "note.md"), `![wrong](${wrongPath})\n`);
    await fse.writeFile(path.join(corruptDir, "assets", `${"c".repeat(64)}.png`), redBytes);
    await assert.rejects(collectNotePackage(corruptDir), (error: unknown) => {
      assertPackageError(error, "corrupt-asset");
      return true;
    });

    const traversalDir = path.join(TEST_DIR, "nodes", "traversal");
    await fse.ensureDir(traversalDir);
    await fse.writeFile(path.join(traversalDir, "note.md"), "![bad](../outside.png)\n");
    await assert.rejects(collectNotePackage(traversalDir), (error: unknown) => {
      assertPackageError(error, "invalid-path");
      return true;
    });
  });
});
