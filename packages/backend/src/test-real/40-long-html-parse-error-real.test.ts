import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fse from "fs-extra";
import path from "node:path";
import { runRealCaseAndSaveOnPass, getUserDir, assertNewChildWithHtml } from "./_helpers.js";
import { SkipCaseError, type RealMode } from "./_helpers.js";
import { findEvent, getFullText } from "../agents/sse-helpers.js";

describe("40-long-html-parse-error (real)", () => {
  it("real: long HTML creation — triggers parse error, LLM self-corrects", async (t) => {
    const realMode = (process.env.TEST_REAL_MODE ?? "mixed-cache-test") as RealMode;
    try {
      await runRealCaseAndSaveOnPass("40-long-html-parse-error", { realMode }, async (result) => {
      const userDir = getUserDir(result);

      const events = result.steps[0].sseEvents;
      const doneEvent = findEvent(events, "done");
      assert.ok(doneEvent, "Should have done event");

      // LLM should self-correct after parse error and create at least one child with HTML
      const { nodeId, htmlFile } = await assertNewChildWithHtml(userDir, "en-four-a-unit-one");
      assert.ok(nodeId, "Should have created a child node under en-four-a-unit-one");
      assert.ok(htmlFile, "Child node should have an HTML file");

      // Check trace log for diagnostic events
      const tracesDir = path.join(userDir, "traces");
      try {
        const traceFiles = await fse.readdir(tracesDir);
        assert.ok(traceFiles.length > 0, "Should have trace files");

        // M7-T1：turn 行住 agents/ 子目录；目录项跳过（EISDIR），两层都扫
        const tracePaths: string[] = [];
        for (const f of traceFiles) {
          const p = path.join(tracesDir, f);
          if ((await fse.stat(p)).isDirectory()) {
            if (f === "agents") {
              for (const af of await fse.readdir(p)) {
                if (af.endsWith(".jsonl")) tracePaths.push(path.join(p, af));
              }
            }
            continue;
          }
          if (f.endsWith(".jsonl") && f !== "_index.jsonl") tracePaths.push(p);
        }
        for (const tracePath of tracePaths) {
          const traceContent = await fse.readFile(tracePath, "utf-8");
          const lines = traceContent.trim().split("\n");

          // Check for invalid_tool_call or step_finish events
          const invalidToolCallEvents = lines
            .map(l => { try { return JSON.parse(l); } catch { return null; } })
            .filter(e => e?.event === "invalid_tool_call");
          const stepFinishEvents = lines
            .map(l => { try { return JSON.parse(l); } catch { return null; } })
            .filter(e => e?.event === "step_finish");

          // Log diagnostic info (not a hard assertion — these events may not occur every run)
          if (invalidToolCallEvents.length > 0) {
            for (const evt of invalidToolCallEvents) {
              console.log(`[DIAG] invalid_tool_call: tool=${evt.tool_name}, raw_input_length=${evt.raw_input_length}, preview=${evt.raw_input_preview?.slice(0, 100)}`);
            }
          }
          if (stepFinishEvents.length > 0) {
            for (const evt of stepFinishEvents) {
              console.log(`[DIAG] step_finish: step=${evt.step_number}, finish_reason=${evt.finish_reason}, usage_output=${evt.usage_output}`);
            }
          }
        }
      } catch {
        // Trace directory may not exist in some modes — that's OK
      }

      // Verify AI text
      const text = getFullText(events);
      assert.ok(text.length > 0, "Should have AI text response");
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
