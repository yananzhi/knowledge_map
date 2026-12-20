import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fse from "fs-extra";
import path from "node:path";
import Fastify from "fastify";
import { removeDirWithRetry } from "../_test-utils.js";
import { SelectionPromptsService, SELECTION_PROMPTS_FILE } from "./selection-prompts-service.js";
import { selectionPromptsRoutes } from "../routes/selection-prompts-routes.js";
import { DEFAULT_SELECTION_PROMPTS } from "@knowledge-world/shared";

const TEST_DIR = path.join(process.cwd(), `data-test-selection-prompts-${process.pid}-${Date.now()}`);
const USER = "u1";

void describe("SelectionPromptsService", () => {
  beforeEach(async () => { await removeDirWithRetry(TEST_DIR); });
  afterEach(async () => { await removeDirWithRetry(TEST_DIR); });

  void it("missing file → built-in defaults (customized=false)", async () => {
    const svc = new SelectionPromptsService(TEST_DIR);
    const result = await svc.readPrompts(USER);
    assert.equal(result.customized, false);
    assert.deepEqual(result.prompts, [...DEFAULT_SELECTION_PROMPTS]);
  });

  void it("round-trip: save then read keeps prompts and customized=true", async () => {
    const svc = new SelectionPromptsService(TEST_DIR);
    const prompts = [
      { id: "explain-more", label: "再详细解释一下", prompt: "请更详细地解释" },
      { id: "kid-mode", label: "用初中生能听懂的话讲", prompt: "请用初中生能听懂的话解释" },
    ];
    const saved = await svc.savePrompts(USER, prompts);
    assert.deepEqual(saved, prompts);
    const file = svc.filePath(USER);
    assert.ok(file.endsWith(path.join(USER, SELECTION_PROMPTS_FILE)));
    const read = await svc.readPrompts(USER);
    assert.equal(read.customized, true);
    assert.deepEqual(read.prompts, prompts);
  });

  void it("corrupt file → falls back to defaults without throwing", async () => {
    const svc = new SelectionPromptsService(TEST_DIR);
    await fse.outputFile(svc.filePath(USER), "{not json");
    const broken = await svc.readPrompts(USER);
    assert.equal(broken.customized, false);
    assert.deepEqual(broken.prompts, [...DEFAULT_SELECTION_PROMPTS]);

    await fse.writeJson(svc.filePath(USER), { version: 1, prompts: [{ id: "x", label: "", prompt: "" }] });
    const invalid = await svc.readPrompts(USER);
    assert.equal(invalid.customized, false);
    assert.deepEqual(invalid.prompts, [...DEFAULT_SELECTION_PROMPTS]);
  });

  void it("rejects invalid prompts on save", async () => {
    const svc = new SelectionPromptsService(TEST_DIR);
    await assert.rejects(() => svc.savePrompts(USER, [{ id: "bad id", label: "x", prompt: "y" }]));
    await assert.rejects(() => svc.savePrompts(USER, [
      { id: "same", label: "a", prompt: "b" },
      { id: "same", label: "c", prompt: "d" },
    ]));
  });
});

void describe("selection-prompts routes", () => {
  let app: Fastify.FastifyInstance;

  beforeEach(async () => {
    await removeDirWithRetry(TEST_DIR);
    await fse.ensureDir(TEST_DIR);
    app = Fastify();
    await app.register(selectionPromptsRoutes, { dataDir: TEST_DIR });
    await app.ready();
  });

  afterEach(async () => {
    await app.close();
    await removeDirWithRetry(TEST_DIR);
  });

  void it("GET without file returns defaults", async () => {
    const res = await app.inject({ method: "GET", url: "/api/selection-prompts/u1" });
    assert.equal(res.statusCode, 200);
    const body = res.json() as { prompts: unknown[]; customized: boolean };
    assert.equal(body.customized, false);
    assert.equal(body.prompts.length, 1);
  });

  void it("PUT persists and subsequent GET returns the saved prompts", async () => {
    const prompts = [
      { id: "explain-more", label: "再详细解释一下", prompt: "请解释" },
      { id: "example", label: "举个例子", prompt: "请举一个例子" },
    ];
    const put = await app.inject({
      method: "PUT",
      url: "/api/selection-prompts/u1",
      payload: { prompts },
    });
    assert.equal(put.statusCode, 200);
    assert.deepEqual(put.json(), { prompts, customized: true });

    const get = await app.inject({ method: "GET", url: "/api/selection-prompts/u1" });
    assert.equal(get.statusCode, 200);
    assert.deepEqual(get.json(), { prompts, customized: true });
  });

  void it("rejects invalid userId and invalid body with 400", async () => {
    const badUser = await app.inject({ method: "GET", url: "/api/selection-prompts/bad%20user" });
    assert.equal(badUser.statusCode, 400);

    const badBody = await app.inject({
      method: "PUT",
      url: "/api/selection-prompts/u1",
      payload: { prompts: [{ id: "x", label: "", prompt: "p" }] },
    });
    assert.equal(badBody.statusCode, 400);

    const duplicate = await app.inject({
      method: "PUT",
      url: "/api/selection-prompts/u1",
      payload: { prompts: [
        { id: "dup", label: "a", prompt: "b" },
        { id: "dup", label: "c", prompt: "d" },
      ] },
    });
    assert.equal(duplicate.statusCode, 400);
  });
});
