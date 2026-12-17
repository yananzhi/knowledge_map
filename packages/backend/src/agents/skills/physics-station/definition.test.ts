import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { SKILL_ASSEMBLY } from "../assembly-table.js";
import { buildSkillSnapshot } from "../skill-snapshot.js";
import { createSkillRegistry } from "../loader.js";
import { backgroundDelegatedSkills } from "../delegation.js";

describe("物理精讲内置 Skill", () => {
  it("注册为可执行的内置约定，并能传入后台任务快照", () => {
    const entry = SKILL_ASSEMBLY.get("physics-station-teaching");
    assert.ok(entry, "内置装配表必须注册物理精讲");
    assert.equal(entry.definition.manifest.title, "物理精讲");
    assert.match(entry.definition.manifest.description, /精讲浮力/);
    assert.equal(entry.workerRun, true);
    assert.equal(entry.chainContinues, true);
    const registry = createSkillRegistry();
    registry.register(entry.definition);
    const snapshot = buildSkillSnapshot({
      registry,
      activations: [{ skill: "physics-station-teaching", reason: "逐站讲解" }],
      alwaysSection: "",
    });
    assert.equal(snapshot.inherited[0]?.name, "physics-station-teaching");
    assert.match(snapshot.inherited[0]?.instructions ?? "", /反直觉/);
  });

  it("后台建页真正启动后，已随快照交接的物理约定不再独立执行", () => {
    const activated = ["learning", "physics-station-teaching"];
    assert.deepEqual(backgroundDelegatedSkills(activated, false), []);
    assert.deepEqual(backgroundDelegatedSkills(activated, true), ["physics-station-teaching"]);
    assert.deepEqual(backgroundDelegatedSkills(["learning"], true), []);
  });
});
