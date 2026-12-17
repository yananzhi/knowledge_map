import fse from "fs-extra";
import path from "node:path";
import { getDirname } from "./path-helpers.js";

interface ManifestEntry {
  caseId: string;
  category: "A" | "B" | "C" | "D";
  parentId?: string;
  targetNodeId?: string;
  assertType?: string;
  sourceId?: string;
  targetId?: string;
}

function generateTestFile(entry: ManifestEntry): string {
  const { caseId, category } = entry;

  // Common imports — always include SkipCaseError and RealMode
  const imports = `import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { runRealCaseAndSaveOnPass, getUserDir${category === "A" || category === "C" || (category === "D" && (entry.assertType === "new_child" || entry.assertType === "new_child_with_html")) ? ", assertNewChildNode" : ""}${category === "B" || (category === "D" && entry.assertType === "html_file") ? ", assertHasHtmlInTree" : ""}${category === "C" || (category === "D" && entry.assertType === "new_child_with_html") ? ", assertNewChildWithHtml" : ""}${entry.assertType === "relation" ? ", assertNodesRelated" : ""} } from "./_helpers.js";
import { SkipCaseError, type RealMode } from "./_helpers.js";
${category === "A" ? `import { assertFileExists, assertJsonFileFields } from "../test-cases/_runner/matchers.js";` : (category === "C" || entry.assertType === "new_child" || entry.assertType === "new_child_with_html") ? `import { assertJsonFileFields } from "../test-cases/_runner/matchers.js";` : ""}
import { findEvent } from "../agents/sse-helpers.js";`;

  // Generate assertions based on category
  let assertions = "";

  if (category === "A") {
    const parentId = entry.parentId!;
    assertions = `    const newChildId = await assertNewChildNode(userDir, "${parentId}");
    await assertFileExists(userDir, \`nodes/\${newChildId}/node.json\`);
    await assertJsonFileFields(userDir, \`nodes/\${newChildId}/node.json\`, {
      parent: "${parentId}",
      status: "*not-null",
    });`;
  } else if (category === "B") {
    const targetNodeId = entry.targetNodeId!;
    assertions = `    const { htmlFile } = await assertHasHtmlInTree(userDir, "${targetNodeId}");
    assert.ok(htmlFile, "Expected HTML file in ${targetNodeId} or its descendants");`;
  } else if (category === "C") {
    const parentId = entry.parentId!;
    assertions = `    const { nodeId, htmlFile } = await assertNewChildWithHtml(userDir, "${parentId}");
    await assertJsonFileFields(userDir, \`nodes/\${nodeId}/node.json\`, {
      parent: "${parentId}",
      status: "*not-null",
    });`;
  } else if (category === "D") {
    if (entry.assertType === "new_child") {
      const parentId = entry.parentId!;
      assertions = `    const newChildId = await assertNewChildNode(userDir, "${parentId}");
    await assertJsonFileFields(userDir, \`nodes/\${newChildId}/node.json\`, {
      parent: "${parentId}",
      status: "*not-null",
    });`;
    } else if (entry.assertType === "html_file") {
      const targetNodeId = entry.targetNodeId!;
      assertions = `    const { htmlFile } = await assertHasHtmlInTree(userDir, "${targetNodeId}");
    assert.ok(htmlFile, "Expected HTML file in ${targetNodeId} or its descendants");`;
    } else if (entry.assertType === "new_child_with_html") {
      const parentId = entry.parentId!;
      assertions = `    const { nodeId, htmlFile } = await assertNewChildWithHtml(userDir, "${parentId}");
    await assertJsonFileFields(userDir, \`nodes/\${nodeId}/node.json\`, {
      parent: "${parentId}",
      status: "*not-null",
    });`;
    } else if (entry.assertType === "relation") {
      const sourceId = entry.sourceId!;
      const targetId = entry.targetId!;
      assertions = `    await assertNodesRelated(userDir, "${sourceId}", "${targetId}");`;
    }
  }

  const testDesc = `real: ${caseId}`;

  return `${imports}

describe("${caseId} (real)", () => {
  it("${testDesc}", async (t) => {
    const realMode = (process.env.TEST_REAL_MODE ?? "mixed-cache-test") as RealMode;
    try {
      // P0-2：断言包进回调——全过才写盘，方差失败不覆盖录制。
      await runRealCaseAndSaveOnPass("${caseId}", { realMode }, async (result) => {
        const userDir = getUserDir(result);
        const events = result.steps[0].sseEvents;

${assertions.split("\n").map((l) => (l.trim().length > 0 ? `    ${l}` : l)).join("\n")}

        const doneEvent = findEvent(events, "done");
        assert.ok(doneEvent, "Should have done event");
      });
    } catch (err) {
      if (err instanceof SkipCaseError) {
        t.skip(err.message);
        return;
      }
      throw err;
    }
  });
});
`;
}

// Main
async function main() {
  const runnerDir = getDirname(import.meta.url);
  const srcDir = path.resolve(runnerDir, "..", "..");
  const manifestPath = path.join(srcDir, "test-real", "manifest.json");
  const outDir = path.join(srcDir, "test-real");

  const manifest: ManifestEntry[] = await fse.readJson(manifestPath);

  for (const entry of manifest) {
    const content = generateTestFile(entry);
    const filePath = path.join(outDir, `${entry.caseId}-real.test.ts`);
    await fse.writeFile(filePath, content, "utf-8");
    console.log(`Generated ${entry.caseId}-real.test.ts`);
  }

  console.log(`\nDone: ${manifest.length} test files generated`);
}

main().catch(console.error);
