import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fse from "fs-extra";
import os from "node:os";
import path from "node:path";
import { removeDirWithRetry } from "../../_test-utils.js";
import {
  DomainDataError,
  canonicalJson,
  computeContentToken,
  computeFileToken,
  computeNodeDomainsFromDisk,
  computeRootOrderToken,
  computeStructureToken,
  readRawNodePair,
} from "./domains.js";

const baseNode = {
  id: "x",
  label: "节点",
  parent: "math",
  children: ["c1"],
  relations: ["y"],
  node_type: "knowledge",
  status: "unvisited",
  link_target: null,
  guidance: null,
  _version: 17,
  custom_node_field: { a: 1, b: "keep" },
};
const baseMastery = { mastery: "基础", last_topic: "主题", _version: 17, custom_m: true };

describe("design §3.2 semantic domain tokens", () => {
  let dir: string;

  beforeEach(async () => {
    dir = await fse.mkdtemp(path.join(os.tmpdir(), "kw-domains-"));
  });

  afterEach(async () => {
    await removeDirWithRetry(dir);
  });

  it("canonicalJson sorts object keys recursively but preserves array order", () => {
    assert.equal(
      canonicalJson({ b: 1, a: { d: 2, c: [3, { y: 1, x: 2 }] } }),
      '{"a":{"c":[3,{"x":2,"y":1}],"d":2},"b":1}',
    );
    assert.notEqual(canonicalJson([1, 2]), canonicalJson([2, 1]));
  });

  it("C(X) ignores topology/version fields but includes unknown content fields and mastery", () => {
    const c1 = computeContentToken(baseNode, baseMastery);
    assert.ok(c1.startsWith("v1c:"));
    assert.equal(c1, computeContentToken({ ...baseNode }, { ...baseMastery }));

    // Topology / version metadata changes do not affect C.
    assert.equal(
      c1,
      computeContentToken(
        { ...baseNode, parent: "other", children: ["c2"], link_target: "z", _version: 99, _migration_failed: true },
        { ...baseMastery, _version: 1, _migration_failed: true },
      ),
    );
    // Omitted mastery projects as {} and equals explicit {}.
    assert.equal(computeContentToken(baseNode, null), computeContentToken(baseNode, {}));
    assert.equal(computeContentToken(baseNode, undefined), computeContentToken(baseNode, {}));

    // Unknown content fields participate in the digest.
    assert.notEqual(c1, computeContentToken({ ...baseNode, custom_node_field: { a: 2 } }, baseMastery));
    assert.notEqual(c1, computeContentToken({ ...baseNode, label: "改名" }, baseMastery));
    assert.notEqual(c1, computeContentToken(baseNode, { ...baseMastery, custom_m: false }));
    assert.notEqual(c1, computeContentToken(baseNode, { ...baseMastery, mastery: "掌握" }));
  });

  it("C(X) rejects malformed mastery instead of treating it as empty", () => {
    assert.throws(
      () => computeContentToken(baseNode, "not-an-object" as unknown as Record<string, unknown>),
      (err: unknown) => err instanceof DomainDataError,
    );
  });

  it("S(X) normalizes root sentinels and tracks children/link_target", () => {
    const base = computeStructureToken({ children: ["a"], parent: undefined, link_target: null });
    assert.ok(base.startsWith("v1s:"));
    for (const sentinel of [null, "", "root"]) {
      assert.equal(
        computeStructureToken({ children: ["a"], parent: sentinel, link_target: null }),
        base,
      );
    }
    assert.notEqual(base, computeStructureToken({ children: ["a", "b"], parent: null, link_target: null }));
    assert.notEqual(base, computeStructureToken({ children: ["a"], parent: "math", link_target: null }));
    assert.notEqual(base, computeStructureToken({ children: ["a"], parent: null, link_target: "target" }));
    assert.equal(
      computeStructureToken({ children: ["a"], parent: null, link_target: "" }),
      computeStructureToken({ children: ["a"], parent: null, link_target: undefined }),
    );
  });

  it("RS token covers ordered {id, ref} and fills missing ref canonically", () => {
    const mapA = {
      id: "root",
      label: "地图",
      _version: 17,
      children: [
        { id: "a", label: "A", ref: "nodes/a/node.json" },
        { id: "b", label: "B" },
      ],
    };
    const token = computeRootOrderToken(mapA);
    assert.ok(token.startsWith("v1rs:"));
    // Labels/top-level metadata are excluded; missing ref equals canonical ref.
    assert.equal(
      token,
      computeRootOrderToken({
        id: "root",
        label: "changed",
        children: [
          { id: "a", label: "other", ref: "nodes/a/node.json" },
          { id: "b", ref: "nodes/b/node.json" },
        ],
      }),
    );
    assert.notEqual(
      token,
      computeRootOrderToken({ ...mapA, children: [...mapA.children].reverse() }),
    );
    assert.throws(() => computeRootOrderToken({ children: "bad" }), (err: unknown) => err instanceof DomainDataError);
  });

  it("v1f file token hashes exact bytes (empty/LF/CRLF differ)", () => {
    assert.equal(
      computeFileToken(""),
      "v1f:e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
    );
    assert.notEqual(computeFileToken("a\nb"), computeFileToken("a\r\nb"));
    assert.equal(computeFileToken(Buffer.from("abc")), computeFileToken("abc"));
  });

  it("reads raw node/mastery pairs and computes tokens from disk with loud data errors", async () => {
    const nodeDir = path.join(dir, "nodes", "x");
    await fse.ensureDir(nodeDir);
    await fse.writeJson(path.join(nodeDir, "node.json"), { ...baseNode, _version: 17 });
    // Missing mastery is allowed (projects as null / {}).
    const pair = await readRawNodePair(nodeDir);
    assert.equal(pair.rawMastery, null);
    const tokens = await computeNodeDomainsFromDisk(nodeDir);
    assert.equal(tokens.content, computeContentToken(baseNode, null));
    assert.equal(tokens.structure, computeStructureToken(baseNode));

    await fse.writeFile(path.join(nodeDir, "mastery.json"), "{broken");
    await assert.rejects(() => readRawNodePair(nodeDir), (err: unknown) => err instanceof DomainDataError);
    await fse.writeFile(path.join(nodeDir, "node.json"), "{broken");
    await assert.rejects(() => readRawNodePair(nodeDir), (err: unknown) => err instanceof DomainDataError);
  });
});
