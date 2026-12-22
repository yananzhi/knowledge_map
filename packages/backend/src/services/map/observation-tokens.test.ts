import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  NodeObservationGate,
  NodeObservationStore,
  checkNodeObservation,
  recordNodeObservation,
  type NodeObservationSnapshot,
} from "./observation-tokens.js";
import { isDomainConcurrencyEnabled } from "../concurrency/mode.js";

function snapshot(overrides: Partial<NodeObservationSnapshot> = {}): NodeObservationSnapshot {
  return {
    mapKey: "d:\\work\\data\\default",
    nodeId: "math",
    mapIncarnation: 0,
    nodeIncarnation: 1,
    content: "v1c:aaa",
    structure: "v1s:bbb",
    ...overrides,
  };
}

describe("design §3.2 node observation tokens", () => {
  it("passes when required domains and identity are unchanged", () => {
    const recorded = recordNodeObservation(snapshot());
    assert.deepEqual(checkNodeObservation(recorded, snapshot(), ["C", "S"]), { ok: true });
    assert.deepEqual(checkNodeObservation(recorded, snapshot(), ["C"]), { ok: true });
    assert.deepEqual(checkNodeObservation(recorded, snapshot(), []), { ok: true });
  });

  it("missing observation is NOT_OBSERVED; lenient gate allows it", () => {
    const current = snapshot();
    const strict = checkNodeObservation(null, current, ["C"]);
    assert.equal(strict.ok, false);
    if (!strict.ok) {
      assert.equal(strict.code, "NOT_OBSERVED");
      assert.ok(strict.remedy.includes("get_node"));
    }
    const gateStrict = new NodeObservationGate(new NodeObservationStore());
    assert.equal(gateStrict.requireFresh("math", current, ["C"]).ok, false);
    const gateLenient = new NodeObservationGate(new NodeObservationStore(), { lenientNoRecord: true });
    assert.deepEqual(gateLenient.requireFresh("math", current, ["C"]), { ok: true });
  });

  it("content-only changes reject C-requiring writes but allow S-only writes", () => {
    const recorded = recordNodeObservation(snapshot());
    const changed = snapshot({ content: "v1c:changed" });
    const cResult = checkNodeObservation(recorded, changed, ["C"]);
    assert.equal(cResult.ok, false);
    if (!cResult.ok) {
      assert.equal(cResult.code, "STALE_VERSION");
      assert.equal(cResult.domain, "C");
    }
    assert.deepEqual(checkNodeObservation(recorded, changed, ["S"]), { ok: true });
    assert.deepEqual(checkNodeObservation(recorded, changed, ["C", "S"]).ok, false);
  });

  it("structure changes reject S-requiring writes but allow C-only writes", () => {
    const recorded = recordNodeObservation(snapshot());
    const moved = snapshot({ structure: "v1s:moved" });
    const sResult = checkNodeObservation(recorded, moved, ["S"]);
    assert.equal(sResult.ok, false);
    if (!sResult.ok) {
      assert.equal(sResult.code, "STALE_VERSION");
      assert.equal(sResult.domain, "S");
    }
    assert.deepEqual(checkNodeObservation(recorded, moved, ["C"]), { ok: true });
  });

  it("identity generation changes always fail, even when digests match", () => {
    const recorded = recordNodeObservation(snapshot());
    for (const changed of [
      snapshot({ nodeIncarnation: 2 }),
      snapshot({ mapIncarnation: 1 }),
      snapshot({ mapKey: "d:\\work\\data\\other" }),
      snapshot({ nodeId: "other" }),
    ]) {
      const result = checkNodeObservation(recorded, changed, []);
      assert.equal(result.ok, false);
      if (!result.ok) {
        assert.equal(result.code, "STALE_VERSION");
        assert.equal(result.domain, "IDENTITY");
      }
    }
  });

  it("turn store takes priority; process fallback works when turn store lacks the record", () => {
    NodeObservationGate.processStore.clear();
    const turn = new NodeObservationStore();
    const gate = new NodeObservationGate(turn);
    const s1 = snapshot({ content: "v1c:1" });
    gate.observe(s1);
    // Turn store always sees its own observation.
    assert.deepEqual(gate.requireFresh("math", s1, ["C"]), { ok: true });
    const other = new NodeObservationGate(new NodeObservationStore());
    if (isDomainConcurrencyEnabled()) {
      // Domain mode forbids the process-wide fallback: another turn must
      // observe the node itself before writing.
      const otherCheck = other.requireFresh("math", s1, ["C"]);
      assert.equal(otherCheck.ok, false);
      if (!otherCheck.ok) assert.equal(otherCheck.code, "NOT_OBSERVED");
    } else {
      // Compat policy: another turn falls back to the process store.
      assert.deepEqual(other.requireFresh("math", s1, ["C"]), { ok: true });
    }
    // Newer observation updates this turn's record; stale content is rejected.
    gate.observe(snapshot({ content: "v1c:2" }));
    const stale = gate.requireFresh("math", snapshot({ content: "v1c:1" }), ["C"]);
    assert.equal(stale.ok, false);
    NodeObservationGate.processStore.clear();
  });
});
