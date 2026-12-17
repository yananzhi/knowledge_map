import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fse from "fs-extra";
import os from "node:os";
import path from "node:path";
import { runCase } from "./run-case.js";

describe("deferSave plumbing (P0-2, keyless mock)", () => {
  let tmpRoot: string;
  let caseDir: string;
  let workDir: string;

  beforeEach(async () => {
    tmpRoot = await fse.mkdtemp(path.join(os.tmpdir(), "defer-save-"));
    caseDir = path.join(tmpRoot, "case");
    workDir = path.join(tmpRoot, "work");
    await fse.ensureDir(caseDir);
    await fse.writeJson(path.join(caseDir, "case.json"), {
      id: "case-x",
      mode: "mock",
      steps: [{ user_message: "hi" }],
      mock_responses: [{ text: "hello" }],
    });
  });

  afterEach(async () => {
    await fse.remove(tmpRoot);
  });

  it("默认：saveRecording 未挂载（行为不变）", async () => {
    const r = await runCase(caseDir, { forceMode: "mock", dataRootDir: workDir });
    assert.equal(r.saveRecording, undefined);
    assert.equal(r.steps[0].aiText, "hello");
  });

  it("deferSave：saveRecording 挂载且可调用（mock 无录制步 → 空操作不抛错）", async () => {
    const r = await runCase(caseDir, { forceMode: "mock", dataRootDir: workDir, deferSave: true });
    assert.equal(typeof r.saveRecording, "function");
    await r.saveRecording!();
    assert.equal(r.steps[0].aiText, "hello");
  });
});
