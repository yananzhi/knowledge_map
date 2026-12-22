/**
 * Child-process fixture for cross-process ownership tests (stage 0 / T14).
 * Usage: node --import tsx ownership-holder.ts <dataRoot>
 * Prints "READY <pid>" after acquiring; stays alive until killed.
 */
import { acquireDataRootOwnership } from "../process-ownership.js";

const dataRoot = process.argv[2];
if (!dataRoot) {
  console.error("missing dataRoot argument");
  process.exit(64);
}

try {
  const handle = await acquireDataRootOwnership(dataRoot);
  console.log(`READY ${process.pid}`);
  // Keep the child alive while the parent observes the ownership.
  setInterval(() => undefined, 60_000);
  process.on("SIGTERM", () => {
    void handle.release().finally(() => process.exit(0));
  });
} catch (err) {
  console.error(err instanceof Error ? `${(err as { code?: string }).code ?? "ERROR"}: ${err.message}` : String(err));
  process.exit(2);
}
