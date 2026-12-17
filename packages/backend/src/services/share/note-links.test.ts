import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  remapExplicitPageNodeId,
  remapNotePackageLinks,
  rewriteMarkdownNodeLinks,
  scanMarkdownNodeLinks,
} from "./note-links.js";

describe("Markdown note node links", () => {
  it("scans explicit/legacy/relative/definition links and skips code, images, anchors, and external URLs", () => {
    const markdown = [
      "[explicit](/api/users/u1/maps/m1/pages/fn-a/note.md#sec)",
      "[legacy](/api/pages/u1/fn-b?x=1)",
      "[direct](./fn-c)",
      "[unknown-direct](./not-a-node)",
      "[external](https://example.com/fn-a)",
      "[anchor](#heading)",
      "![image](./fn-a/assets/a.png)",
      "`[code](/api/pages/u1/fn-code)`",
      "```md",
      "[fenced](/api/pages/u1/fn-fenced)",
      "```",
      "[ref][ref-id]",
      "",
      "[ref-id]: /api/pages/u1/fn-d",
      "[unused]: /api/pages/u1/fn-unused",
    ].join("\n");
    const scan = scanMarkdownNodeLinks(markdown, new Set(["fn-c", "fn-a"]));
    assert.deepEqual(scan.targetIds, ["fn-a", "fn-b", "fn-c", "fn-d"]);
  });

  it("rewrites link destinations and definitions without touching code, images, anchors, or external URLs", () => {
    const markdown = [
      "[explicit](/api/users/u1/maps/m1/pages/fn-a/note.md?x=1#h)",
      "[legacy](/api/pages/u1/fn-b/intro.html?y=2)",
      "[direct](./fn-c#anchor)",
      "[external](https://example.com/fn-a)",
      "[anchor](#fn-a)",
      "![image](./fn-a/assets/a.png)",
      "`[code](/api/pages/u1/fn-a)`",
      "[ref][r]",
      "",
      '[r]: /api/pages/u1/fn-d "title"',
    ].join("\n");
    const idMap = new Map([
      ["fn-a", "fn-a-2"],
      ["fn-b", "fn-b-2"],
      ["fn-c", "fn-c-2"],
      ["fn-d", "fn-d-2"],
    ]);
    const result = rewriteMarkdownNodeLinks(markdown, idMap);
    assert.equal(result.changed, true);
    assert.match(result.markdown, /\[explicit\]\(\/api\/users\/u1\/maps\/m1\/pages\/fn-a-2\/note\.md\?x=1#h\)/);
    assert.match(result.markdown, /\[legacy\]\(\/api\/pages\/u1\/fn-b-2\/intro\.html\?y=2\)/);
    assert.match(result.markdown, /\[direct\]\(\.\/fn-c-2#anchor\)/);
    assert.match(result.markdown, /\[external\]\(https:\/\/example\.com\/fn-a\)/);
    assert.match(result.markdown, /\[anchor\]\(#fn-a\)/);
    assert.match(result.markdown, /!\[image\]\(\.\/fn-a\/assets\/a\.png\)/);
    assert.match(result.markdown, /`\[code\]\(\/api\/pages\/u1\/fn-a\)`/);
    assert.match(result.markdown, /\[r\]: \/api\/pages\/u1\/fn-d-2 "title"/);
  });

  it("supports host-specific URL callbacks and explicit path node remapping", () => {
    const url = "https://site.test/api/users/u1/maps/m1/pages/fn-a/note.md?x=1";
    const idMap = new Map([["fn-a", "fn-a-2"]]);
    assert.equal(
      remapExplicitPageNodeId(url, idMap),
      "https://site.test/api/users/u1/maps/m1/pages/fn-a-2/note.md?x=1",
    );
    const markdown = "[explicit](/api/users/u1/maps/m1/pages/fn-a/note.md) [legacy](/api/pages/u1/fn-a)";
    const result = rewriteMarkdownNodeLinks(markdown, idMap, {
      rewriteUrl: (value) => value.replace("/api/pages/u1/", "/api/pages/u9/"),
    });
    // Callback owns absolute page URLs; relative direct links are still remapped.
    assert.match(result.markdown, /\/api\/users\/u1\/maps\/m1\/pages\/fn-a\/note\.md/);
    assert.match(result.markdown, /\/api\/pages\/u9\/fn-a/);
    const relative = rewriteMarkdownNodeLinks("[x](fn-a)", idMap, {
      rewriteUrl: (value) => value,
    });
    assert.equal(relative.markdown, "[x](fn-a-2)");
  });

  it("updates a note package's Markdown digest after rewriting links", () => {
    const markdown = "[other](/api/pages/u1/fn-b)";
    const bytes = Buffer.from(markdown, "utf8");
    const notePackage = {
      markdown,
      markdownSha256: "a".repeat(64),
      markdownBytes: bytes.byteLength,
      assets: [],
      missingAssetCount: 0,
      externalImageCount: 0,
    };
    const result = remapNotePackageLinks(notePackage, new Map([["fn-b", "fn-b-2"]]));
    assert.equal(result.changed, true);
    assert.equal(result.notePackage.markdown, "[other](/api/pages/u1/fn-b-2)");
    assert.notEqual(result.notePackage.markdownSha256, "a".repeat(64));
    assert.equal(
      result.notePackage.markdownBytes,
      Buffer.byteLength(result.notePackage.markdown, "utf8"),
    );
    assert.deepEqual(result.notePackage.assets, []);
  });
});
