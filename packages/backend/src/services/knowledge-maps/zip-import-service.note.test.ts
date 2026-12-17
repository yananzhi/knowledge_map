import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { removeDirWithRetry } from "../../_test-utils.js";
import { resolveDataSpace, resolveLayout } from "./paths.js";
import { createZipImportPreview } from "./zip-import-service.js";

const TEST_DIR = path.join(process.cwd(), "data-test-zip-import-note-preview");

describe("zip import preview note counts", () => {
  beforeEach(async () => {
    await removeDirWithRetry(TEST_DIR);
  });

  afterEach(async () => {
    await removeDirWithRetry(TEST_DIR);
  });

  it("adds note effects, missing/external warnings, and summary counts", async () => {
    const space = resolveDataSpace(resolveLayout(TEST_DIR), "default");
    const { preview } = await createZipImportPreview({
      space,
      mapId: "map-a",
      mapName: "Map A",
      parentId: "root",
      packageDigest: "a".repeat(64),
      targetDigest: "b".repeat(64),
      preview: {
        root_id: "root",
        root_label: "root",
        node_count: 2,
        html_count: 0,
        conflicts: [],
        proposed_id_map: { a: "a", b: "b" },
        note_count: 2,
        note_asset_count: 3,
        missing_note_assets: 1,
        external_note_images: 2,
      },
    });
    assert.match(preview.summary, /2 篇笔记/);
    const labels = preview.effects.map((effect) => effect.label);
    assert.ok(labels.includes("导入 2 篇笔记"));
    assert.ok(labels.includes("包含 3 张笔记图片"));
    assert.ok(preview.warnings.some((warning) => warning.includes("缺失图片引用 1 个")));
    assert.ok(preview.warnings.some((warning) => warning.includes("外链图片 2 个")));
  });
});
