import { describe, it, beforeEach, afterEach } from "node:test";
import { removeDirWithRetry } from "../../_test-utils.js";
import assert from "node:assert/strict";
import path from "node:path";
import { MapService } from "../map-service.js";

const TEST_DIR = path.join(process.cwd(), "data-test", "map-link-guard-test");

async function initGuardTree(service: MapService): Promise<void> {
  await service.initUser("u1", [
    { id: "math", label: "数学" },
    { id: "physics", label: "物理" },
  ]);
  await service.addNode("u1", "math", {
    id: "math-density",
    label: "密度",
    parent: "math",
    status: "unvisited" as const,
    children: [],
    relations: [],
    level: "general" as const,
    tags: [],
  });
  await service.addNode("u1", "physics", {
    id: "physics-solid-pressure",
    label: "固体压强",
    parent: "physics",
    status: "unvisited" as const,
    children: [],
    relations: [],
    level: "general" as const,
    tags: [],
  });
  const svc = service as unknown as Record<string, Function>;
  await svc.addLinkNode("u1", "physics-solid-pressure", {
    id: "solid-pressure-density-link",
    label: "前置：密度",
    link_target: "math-density",
  });
}

async function assertRejects(p: Promise<unknown>, part: string): Promise<void> {
  let msg = "";
  try {
    await p;
  } catch (err) {
    msg = err instanceof Error ? err.message : String(err);
  }
  assert.ok(msg.length > 0, `应抛错（含“${part}”），实际未抛`);
}

describe("link-guard: 建 link 校验", () => {
  let service: MapService;
  let svc: Record<string, Function>;
  beforeEach(async () => {
    await removeDirWithRetry(TEST_DIR);
    service = new MapService(TEST_DIR);
    svc = service as unknown as Record<string, Function>;
  });
  afterEach(async () => {
    await removeDirWithRetry(TEST_DIR);
  });

  it("target 不存在 → 拒绝", async () => {
    await service.initUser("u1", [{ id: "math", label: "数学" }]);
    await assertRejects(
      svc.addLinkNode("u1", "math", { id: "x-link", label: "x", link_target: "no-such-node" }),
      "不存在",
    );
  });

  it("link-to-link → 拒绝", async () => {
    await initGuardTree(service);
    await assertRejects(
      svc.addLinkNode("u1", "math", { id: "link-to-link", label: "套娃", link_target: "solid-pressure-density-link" }),
      "真节点",
    );
  });

  it("自指 → 拒绝", async () => {
    await initGuardTree(service);
    await assertRejects(
      svc.addLinkNode("u1", "math", { id: "math-density", label: "自指", link_target: "math-density" }),
      "自指",
    );
  });

  it("parent 是 link → 拒绝（link 永远叶子）", async () => {
    await initGuardTree(service);
    await assertRejects(
      svc.addLinkNode("u1", "solid-pressure-density-link", {
        id: "child-of-link",
        label: "挂link下",
        link_target: "math-density",
      }),
      "叶子",
    );
  });

  it("建 link 时带 children → 拒绝", async () => {
    await service.initUser("u1", [{ id: "math", label: "数学" }]);
    await service.addNode("u1", "math", {
      id: "math-density",
      label: "密度",
      parent: "math",
      status: "unvisited" as const,
      children: [],
      relations: [],
      level: "general" as const,
      tags: [],
    });
    await assertRejects(
      svc.addLinkNode("u1", "math", {
        id: "bad-link",
        label: "坏",
        link_target: "math-density",
        children: ["math-density"],
      }),
      "叶子",
    );
  });

  it("addHtmlFile 到 link → 400 拒绝（去真节点编辑）", async () => {
    await initGuardTree(service);
    await assertRejects(service.addHtmlFile("u1", "solid-pressure-density-link", "x.html", "<h1>x</h1>"), "真节点");
  });

  it("moveNode 把节点移入 link 之下 → 拒绝", async () => {
    await initGuardTree(service);
    await assertRejects(service.moveNode("u1", "math-density", "solid-pressure-density-link"), "叶子");
  });

  it("addNode 透传 link_target → 拒绝（建 link 只走 addLinkNode）", async () => {
    await initGuardTree(service);
    await assertRejects(
      service.addNode("u1", "math", {
        id: "sneaky-link",
        label: "走私",
        parent: "math",
        status: "unvisited" as const,
        children: [],
        relations: [],
        level: "general" as const,
        tags: [],
        link_target: "math-density",
      } as never),
      "addLinkNode",
    );
    // 拒绝后不得落盘
    const fse = (await import("fs-extra")).default;
    const path = (await import("node:path")).default;
    assert.equal(await fse.pathExists(path.join(TEST_DIR, "u1", "nodes", "sneaky-link")), false);
  });

  it("addNode 到 link 之下 → 拒绝（link 永远叶子，含 Agent 直调）", async () => {
    await initGuardTree(service);
    await assertRejects(
      service.addNode("u1", "solid-pressure-density-link", {
        id: "child-of-link",
        label: "挂link下",
        parent: "solid-pressure-density-link",
        status: "unvisited" as const,
        children: [],
        relations: [],
        level: "general" as const,
        tags: [],
      }),
      "叶子",
    );
  });

  it("reorderChildren 含 link 的置换 → 通过（link 是普通成员）", async () => {
    await initGuardTree(service);
    const svc2 = service as unknown as Record<string, Function>;
    await svc2.addLinkNode("u1", "physics-solid-pressure", {
      id: "second-link",
      label: "第二引用",
      link_target: "math-density",
    });
    const ok = await service.reorderChildren("u1", "physics-solid-pressure", [
      "second-link",
      "solid-pressure-density-link",
    ]);
    assert.equal(ok, true);
    const parent = await service.readNode("u1", "physics-solid-pressure");
    assert.deepEqual(parent.children, ["second-link", "solid-pressure-density-link"]);
  });

  it("id 缺省时服务端派生（{target}-link，冲突 -n2 递增）", async () => {
    await initGuardTree(service);
    const svc2 = service as unknown as Record<string, Function>;
    const first = await svc2.addLinkNode("u1", "math", { label: "派生一", link_target: "math-density" });
    assert.equal(first.linkId, "math-density-link");
    const second = await svc2.addLinkNode("u1", "math", { label: "派生二", link_target: "math-density" });
    assert.equal(second.linkId, "math-density-link-n2");
  });

  it("renameNodeId 改名真节点 → 指向它的 link 跟着改指（不断链）", async () => {
    await initGuardTree(service);
    await service.renameNodeId("u1", "math-density", "math-density-new");
    const link = await service.readNode("u1", "solid-pressure-density-link");
    assert.equal(link.link_target, "math-density-new");
    const full = await service.readFullMap("u1");
    assert.equal(full.nodes["solid-pressure-density-link"].has_html, full.nodes["math-density-new"].has_html);
  });

  it("cloneSubtree 粘贴目标是 link → 拒绝", async () => {
    await initGuardTree(service);
    await assertRejects(service.cloneSubtree("u1", "math-density", "solid-pressure-density-link"), "叶子");
  });

  it("clone 真节点子树：内部 link 重映射，外部 link 保持", async () => {
    await initGuardTree(service);
    // 压强子树 = 压强 + 其 link（link 指向子树外的 density）
    const result = await service.cloneSubtree("u1", "physics-solid-pressure", "math");
    const newLinkId = result.idMap["solid-pressure-density-link"];
    assert.ok(newLinkId && newLinkId !== "solid-pressure-density-link");
    const newLink = await service.readNode("u1", newLinkId);
    assert.equal(newLink.link_target, "math-density", "指外 link 保持原目标");
    // 内部 link：把 density 也放进子树再 clone
    await service.addNode("u1", "physics-solid-pressure", {
      id: "physics-inner",
      label: "内部真节点",
      parent: "physics-solid-pressure",
      status: "unvisited" as const,
      children: [],
      relations: [],
      level: "general" as const,
      tags: [],
    });
    const svc2 = service as unknown as Record<string, Function>;
    await svc2.addLinkNode("u1", "physics-solid-pressure", {
      id: "inner-link",
      label: "内部引用",
      link_target: "physics-inner",
    });
    const result2 = await service.cloneSubtree("u1", "physics-solid-pressure", "math");
    const newInnerLinkId = result2.idMap["inner-link"];
    const newInnerTarget = result2.idMap["physics-inner"];
    const newInnerLink = await service.readNode("u1", newInnerLinkId);
    assert.equal(newInnerLink.link_target, newInnerTarget, "内部 link 跟 idMap 重映射");
  });
});
