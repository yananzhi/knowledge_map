import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { isFatalError } from "./error-handler.js";

describe("isFatalError", () => {
  it("returns true for EACCES permission error", () => {
    assert.equal(isFatalError(new Error("EACCES: permission denied, open /data/config.json")), true);
  });

  it("returns true for ENOSPC disk full error", () => {
    assert.equal(isFatalError(new Error("ENOSPC: no space left on device, write")), true);
  });

  it("returns true for data directory error (case-insensitive)", () => {
    assert.equal(isFatalError(new Error("Data directory is not accessible")), true);
    assert.equal(isFatalError(new Error("data directory corrupted")), true);
  });

  it("returns false for non-fatal errors", () => {
    assert.equal(isFatalError(new Error("Something went wrong")), false);
    assert.equal(isFatalError(new Error("Network request failed")), false);
    assert.equal(isFatalError(new Error("ENOENT: file not found")), false);
  });

  it("returns false for empty error message", () => {
    assert.equal(isFatalError(new Error("")), false);
  });

  it("returns true for combined fatal + non-fatal message", () => {
    assert.equal(isFatalError(new Error("Failed to write: EACCES denied")), true);
  });
});
