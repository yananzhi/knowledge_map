import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  bodyHash,
  makeObservationKey,
  HtmlObservationStore,
  type ObservationRecord,
} from "./html-observation.js";

// ---------------------------------------------------------------------------
// bodyHash — body 内容哈希（与 head 无关，只对 edit 比对的单位负责）
// ---------------------------------------------------------------------------

describe("bodyHash", () => {
  it("相同 body 得相同 hash", () => {
    assert.equal(bodyHash("<p>a</p>"), bodyHash("<p>a</p>"));
  });

  it("不同 body 得不同 hash", () => {
    assert.notEqual(bodyHash("<p>a</p>"), bodyHash("<p>b</p>"));
  });

  it("空白差异算不同（保真：匹配侧容忍，版本侧严格）", () => {
    assert.notEqual(bodyHash("<p>a</p>"), bodyHash(" <p>a</p> "));
  });
});

// ---------------------------------------------------------------------------
// makeObservationKey — 展示页粒度 key
// ---------------------------------------------------------------------------

describe("makeObservationKey", () => {
  it("key 含 userId/nodeId/file 三段", () => {
    const key = makeObservationKey("user1", "math-add", "math-add.html");
    assert.ok(key.includes("user1"));
    assert.ok(key.includes("math-add"));
    assert.ok(key.includes("math-add.html"));
  });

  it("不同用户同节点不串", () => {
    assert.notEqual(
      makeObservationKey("user1", "n", "n.html"),
      makeObservationKey("user2", "n", "n.html"),
    );
  });
});

// ---------------------------------------------------------------------------
// HtmlObservationStore — observe / requireFresh 纯逻辑
// ---------------------------------------------------------------------------

describe("HtmlObservationStore", () => {
  it("P0-1: 无记录时 requireFresh 判 NOT_OBSERVED", () => {
    const store = new HtmlObservationStore();
    const r = store.requireFresh("k", "<p>a</p>", { mtimeMs: 1, size: 10 });
    assert.equal(r.ok, false);
    assert.equal(r.code, "FS_NOT_OBSERVED");
    assert.ok(r.remedy.includes("search_html") || r.remedy.includes("read_html_range"));
  });

  it("P0-1: observe 后同内容 requireFresh 放行", () => {
    const store = new HtmlObservationStore();
    const body = "<p>a</p>\n<p>b</p>";
    store.observe("k", body, { mtimeMs: 100, size: body.length });
    const r = store.requireFresh("k", body, { mtimeMs: 100, size: body.length });
    assert.equal(r.ok, true);
  });

  it("P0-1: 盘上已变（hash 不一致）判 STALE", () => {
    const store = new HtmlObservationStore();
    store.observe("k", "<p>a</p>", { mtimeMs: 100, size: 8 });
    const r = store.requireFresh("k", "<p>CHANGED</p>", { mtimeMs: 200, size: 14 });
    assert.equal(r.ok, false);
    assert.equal(r.code, "FS_STALE_VERSION");
    assert.ok(r.remedy.includes("重读"));
  });

  it("P0-1: edit 写盘后刷新记录不触发过期（自写不算变）", () => {
    const store = new HtmlObservationStore();
    store.observe("k", "<p>a</p>", { mtimeMs: 100, size: 8 });
    store.observe("k", "<p>b</p>", { mtimeMs: 200, size: 8 });
    const r = store.requireFresh("k", "<p>b</p>", { mtimeMs: 200, size: 8 });
    assert.equal(r.ok, true);
  });

  it("mtime 相同但内容不同仍判 STALE（hash 为准，mtime 只是廉价过滤）", () => {
    const store = new HtmlObservationStore();
    store.observe("k", "<p>a</p>", { mtimeMs: 100, size: 8 });
    // 同 mtime/size，不同内容 → 必须 STALE（防 touch 伪装）
    const r = store.requireFresh("k", "<p>z</p>", { mtimeMs: 100, size: 7 });
    assert.equal(r.ok, false);
    assert.equal(r.code, "FS_STALE_VERSION");
  });

  it("forget 释放单 key（turn 结束用）", () => {
    const store = new HtmlObservationStore();
    store.observe("k", "<p>a</p>", { mtimeMs: 1, size: 8 });
    store.forget("k");
    const r = store.requireFresh("k", "<p>a</p>", { mtimeMs: 1, size: 8 });
    assert.equal(r.code, "FS_NOT_OBSERVED");
  });

  it("clear 全清（进程兜底 LRU 用）", () => {
    const store = new HtmlObservationStore();
    store.observe("a", "<p>a</p>", { mtimeMs: 1, size: 8 });
    store.observe("b", "<p>b</p>", { mtimeMs: 1, size: 8 });
    store.clear();
    assert.equal(store.size, 0);
  });

  it("record 结构可 JSON 序列化（debug 落盘用）", () => {
    const store = new HtmlObservationStore();
    store.observe("k", "<p>a</p>", { mtimeMs: 1, size: 8 });
    const rec = store.get("k") as ObservationRecord;
    assert.equal(JSON.parse(JSON.stringify(rec)).bodyHash, rec.bodyHash);
  });
});
