import { it } from "node:test";
import assert from "node:assert/strict";
import { discoverTestFiles } from "../../../scripts/run-tests.js";

it("重叠测试目录只发现每个测试文件一次", async () => {
  const files = await discoverTestFiles(["src/agents", "src"], ["src/test-real"], 2);
  assert.ok(files.some((file) => file.endsWith("tools.test.ts")));
  assert.equal(files.length, new Set(files).size);
});
