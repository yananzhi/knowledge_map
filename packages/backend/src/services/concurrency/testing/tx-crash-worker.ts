/**
 * Child-process crash worker (T09). Usage:
 *   node --import tsx tx-crash-worker.ts <root> <crashPoint|none> <write|delete>
 */
import { runScenarioTransaction, type CrashScenario } from "./tx-scenario.js";

const root = process.argv[2];
const crashPoint = process.argv[3] ?? "none";
const scenarioArg = process.argv[4] ?? "write";
if (!root || (scenarioArg !== "write" && scenarioArg !== "delete")) {
  console.error("usage: tx-crash-worker.ts <root> <crashPoint|none> <write|delete>");
  process.exit(64);
}
const scenario: CrashScenario = scenarioArg;
try {
  await runScenarioTransaction(root, scenario, crashPoint === "none" ? null : crashPoint);
  console.log("OK");
} catch (err) {
  console.error(err instanceof Error ? `${err.name}: ${err.message}` : String(err));
  process.exit(3);
}
