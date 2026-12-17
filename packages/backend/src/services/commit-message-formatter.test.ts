import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { formatCommitMessageForUser } from "./commit-message-formatter.js";

describe("formatCommitMessageForUser", () => {
  it("maps post-prompt to 对话修改", () => {
    assert.equal(
      formatCommitMessageForUser("post-prompt: 解释光的折射"),
      "对话修改：解释光的折射"
    );
  });

  it("maps pre-prompt to 对话前快照", () => {
    assert.equal(
      formatCommitMessageForUser("pre-prompt: 解释光的折射"),
      "对话前快照：解释光的折射"
    );
  });

  it("maps pre-delete-session to 删除会话前快照", () => {
    assert.equal(
      formatCommitMessageForUser("pre-delete-session: s_20260524_213440_531"),
      "删除会话前快照"
    );
  });

  it("maps session-title to 重命名会话 with title", () => {
    assert.equal(
      formatCommitMessageForUser("session-title: s_2026 → 牛顿定律"),
      "重命名会话：牛顿定律"
    );
  });

  it("maps pre-batch-delete with node count", () => {
    assert.equal(
      formatCommitMessageForUser("pre-batch-delete: snapshot before deleting 5 nodes"),
      "批量删除前快照（5个节点）"
    );
  });

  it("maps migrate to 数据升级", () => {
    assert.equal(
      formatCommitMessageForUser("migrate: V1->V2"),
      "数据升级：V1->V2"
    );
  });

  it("maps pre-migrate to 升级前快照", () => {
    assert.equal(
      formatCommitMessageForUser("pre-migrate: V1->V2 snapshot"),
      "升级前快照：V1->V2 snapshot"
    );
  });

  it("maps initial to 初始版本", () => {
    assert.equal(
      formatCommitMessageForUser("initial: repo initialized"),
      "初始版本"
    );
  });

  it("maps debug:pre to 调试前", () => {
    assert.equal(
      formatCommitMessageForUser("debug:pre:create_node"),
      "调试：create_node 前"
    );
  });

  it("maps debug:post to 调试后", () => {
    assert.equal(
      formatCommitMessageForUser("debug:post:edit_html"),
      "调试：edit_html 后"
    );
  });

  it("passes through revert messages unchanged", () => {
    assert.equal(
      formatCommitMessageForUser("revert: 回退到 2026-05-30 版本"),
      "回退到 2026-05-30 版本"
    );
  });

  it("passes through unknown messages unchanged", () => {
    assert.equal(
      formatCommitMessageForUser("some random message"),
      "some random message"
    );
  });

  it("maps pre-move to 移动节点前快照", () => {
    assert.equal(
      formatCommitMessageForUser("pre-move: 移动 math-geometry → chinese"),
      "移动节点前快照：移动 math-geometry → chinese"
    );
  });

  it("maps pre-clone to 复制节点前快照", () => {
    assert.equal(
      formatCommitMessageForUser("pre-clone: 复制 math-algebra → chinese"),
      "复制节点前快照：复制 math-algebra → chinese"
    );
  });

  it("maps pre-import to 导入前快照", () => {
    assert.equal(
      formatCommitMessageForUser("pre-import: 导入前快照"),
      "导入前快照"
    );
  });

  it("maps post-import with node label", () => {
    assert.equal(
      formatCommitMessageForUser("post-import: 物理"),
      "导入：物理"
    );
  });

  it("maps post-import with multiple node labels", () => {
    assert.equal(
      formatCommitMessageForUser("post-import: 物理、化学"),
      "导入：物理、化学"
    );
  });

  it("maps post-import with fallback count", () => {
    assert.equal(
      formatCommitMessageForUser("post-import: 37 个节点"),
      "导入：37 个节点"
    );
  });
});
