/**
 * run-tests-chunking.test.mjs — backend run-tests.ts 的分块/重型隔离逻辑锁。
 *
 * - splitHeavyBrowserFiles：12 个真 chromium 文件进 heavy，其余进 normal；
 *   Windows 反斜杠路径同样命中。
 * - 清单漂移防护：清单里的 12 个文件必须真实存在（改名/删除测试文件后忘同步清单即红）。
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(__dirname, "..");
const NODE = process.execPath;

function evalSplit(files) {
  const modUrl = pathToFileURL(path.join(ROOT, "packages/backend/scripts/run-tests.ts")).href;
  const code = `import(${JSON.stringify(modUrl)}).then((m) => console.log(JSON.stringify(m.splitHeavyBrowserFiles(${JSON.stringify(files)}))));`;
  const out = execFileSync(NODE, ["--import", "tsx", "-e", code], {
    cwd: path.join(ROOT, "packages/backend"),
    encoding: "utf8",
  });
  return JSON.parse(out.trim().split("\n").pop());
}

describe("run-tests chunking", () => {
  it("真 chromium 文件进 heavy，其余进 normal", () => {
    const { normalFiles, heavyFiles } = evalSplit([
      "src/agents/visual-review/pipeline/integration.test.ts",
      "src/agents/visual-review/capture/capture-page.test.ts",
      "src/agents/tools.test.ts",
      "src/services/config-service.test.ts",
    ]);
    assert.deepEqual(heavyFiles, [
      "src/agents/visual-review/pipeline/integration.test.ts",
      "src/agents/visual-review/capture/capture-page.test.ts",
    ]);
    assert.deepEqual(normalFiles, ["src/agents/tools.test.ts", "src/services/config-service.test.ts"]);
  });

  it("Windows 反斜杠路径同样命中", () => {
    const { heavyFiles } = evalSplit([
      "src\\agents\\visual-review\\capture\\frames.test.ts",
    ]);
    assert.deepEqual(heavyFiles, ["src\\agents\\visual-review\\capture\\frames.test.ts"]);
  });

  it("清单文件必须真实存在（防改名后清单漂移）", () => {
    const src = fs.readFileSync(
      path.join(ROOT, "packages/backend/scripts/run-tests.ts"),
      "utf8",
    );
    const listed = [...src.matchAll(/"(src\/agents\/visual-review\/[^"]+\.test\.ts)"/g)].map((m) => m[1]);
    assert.equal(listed.length, 12, `清单应 12 个，实际 ${listed.length}`);
    for (const f of listed) {
      assert.ok(
        fs.existsSync(path.join(ROOT, "packages/backend", f)),
        `清单文件不存在（改名/删除后忘同步清单）: ${f}`,
      );
    }
  });
});
