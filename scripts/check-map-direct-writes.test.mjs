import { test } from "node:test";
import assert from "node:assert/strict";
import { assertNoDirectMapWrites, findMapDirectWrites } from "./check-map-direct-writes.mjs";

test("no unaudited direct writes to map/node artifacts in backend production code", () => {
  const findings = findMapDirectWrites();
  assert.deepEqual(
    findings,
    [],
    `direct map/node writes must go through MapService/coordinator (or an audited allowlist module):\n${findings
      .map((f) => `  ${f.file}:${f.line}: ${f.code}`)
      .join("\n")}`,
  );
  assert.doesNotThrow(() => assertNoDirectMapWrites());
});
