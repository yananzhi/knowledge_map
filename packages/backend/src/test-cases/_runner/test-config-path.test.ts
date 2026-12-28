import { it } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import os from "node:os";
import fse from "fs-extra";
import { getTestConfigPath, loadTestConfig } from "./test-config.js";

it("isolated real-test config override leaves the shared test config untouched", async () => {
  const previous = process.env.TEST_REAL_CONFIG_PATH;
  const temp = await fse.mkdtemp(path.join(os.tmpdir(), "kw-test-config-"));
  const file = path.join(temp, "test.json");
  await fse.writeJson(file, { real_llm: { model: "isolated-model" }, data_dir: "./isolated-data" });
  try {
    process.env.TEST_REAL_CONFIG_PATH = file;
    assert.equal(getTestConfigPath(), file);
    const loaded = await loadTestConfig();
    assert.ok(loaded && loaded.real_llm !== "env_default");
    assert.equal(loaded.real_llm.model, "isolated-model");
  } finally {
    if (previous === undefined) delete process.env.TEST_REAL_CONFIG_PATH;
    else process.env.TEST_REAL_CONFIG_PATH = previous;
    await fse.remove(temp);
  }
});
