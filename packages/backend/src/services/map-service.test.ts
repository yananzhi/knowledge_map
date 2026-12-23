import { describe, it, beforeEach, afterEach } from "node:test";
import { removeDirWithRetry } from "../_test-utils.js";
import assert from "node:assert/strict";
import fse from "fs-extra";
import path from "node:path";
import { MapService } from "./map-service.js";

const TEST_DIR = path.join(process.cwd(), "data-test-map-service");

describe("MapService", () => {
  const subjects = [
    { id: "math", label: "数学" },
    { id: "chinese", label: "语文" },
  ];

  let service: MapService;

  beforeEach(async () => {
    await removeDirWithRetry(TEST_DIR);
    service = new MapService(TEST_DIR);
  });

  afterEach(async () => {
    await removeDirWithRetry(TEST_DIR);
  });

  it("initUser creates directory structure and files", async () => {
    await service.initUser("user1", subjects);

    const mapExists = await fse.pathExists(path.join(TEST_DIR, "user1", "map.json"));
    assert.equal(mapExists, true);

    const nodeJsonExists = await fse.pathExists(path.join(TEST_DIR, "user1", "nodes", "math", "node.json"));
    assert.equal(nodeJsonExists, true);

    const masteryExists = await fse.pathExists(path.join(TEST_DIR, "user1", "nodes", "math", "mastery.json"));
    assert.equal(masteryExists, true);

    const trashExists = await fse.pathExists(path.join(TEST_DIR, "user1", "nodes", "_trash.json"));
    assert.equal(trashExists, true);

    const inboxExists = await fse.pathExists(path.join(TEST_DIR, "user1", "nodes", "_inbox.json"));
    assert.equal(inboxExists, true);

    const orphanExists = await fse.pathExists(path.join(TEST_DIR, "user1", "nodes", "_orphan.json"));
    assert.equal(orphanExists, true);
  });

  it("readMap returns parsed map.json", async () => {
    await service.initUser("user1", subjects);
    const map = await service.readMap("user1");

    assert.equal(map.id, "root");
    assert.equal(map.label, "知识地图");
    assert.equal(map.children.length, 2);
    assert.equal(map.children[0].id, "math");
    assert.equal(map.children[0].ref, "nodes/math/node.json");
  });

  it("readNode returns merged node from node.json + mastery.json", async () => {
    await service.initUser("user1", subjects);
    const node = await service.readNode("user1", "math");

    assert.equal(node.id, "math");
    assert.equal(node.label, "数学");
    assert.equal(node.status, "unvisited");
    assert.equal(node.level, "general");
    assert.deepEqual(node.children, []);
    assert.deepEqual(node.tags, []);
  });

  it("addNode creates node folder and updates parent", async () => {
    await service.initUser("user1", subjects);

    const fraction = {
      id: "math-fraction",
      label: "分数",
      parent: "math",
      status: "unvisited" as const,
      children: [] as string[],
      relations: [] as string[],
      level: "general" as const,
      tags: [] as string[],
    };
    await service.addNode("user1", "math", fraction);

    const parentNode = await service.readNode("user1", "math");
    assert.ok(parentNode.children.includes("math-fraction"));

    const childNode = await service.readNode("user1", "math-fraction");
    assert.equal(childNode.id, "math-fraction");
    assert.equal(childNode.label, "分数");

    const nodeJsonExists = await fse.pathExists(path.join(TEST_DIR, "user1", "nodes", "math-fraction", "node.json"));
    assert.equal(nodeJsonExists, true);
    const masteryJsonExists = await fse.pathExists(path.join(TEST_DIR, "user1", "nodes", "math-fraction", "mastery.json"));
    assert.equal(masteryJsonExists, true);
  });

  it("addNode to root updates map.json children", async () => {
    await service.initUser("user1", subjects);

    const english = {
      id: "english",
      label: "英语",
      status: "unvisited" as const,      children: [] as string[],
      relations: [] as string[],
      level: "general" as const,
      tags: [] as string[],
    };
    await service.addNode("user1", "root", english);

    const map = await service.readMap("user1");
    assert.equal(map.children.length, 3);
    assert.equal(map.children[2].id, "english");
    assert.equal(map.children[2].ref, "nodes/english/node.json");
  });

  it("updateNodeStatus changes status and sets timestamps", async () => {
    await service.initUser("user1", subjects);
    const updated = await service.updateNodeStatus("user1", "math", "mastered");

    assert.equal(updated.status, "mastered");
    assert.ok(updated.last_review);

    const reviewed = await service.updateNodeStatus("user1", "math", "need_review");
    assert.equal(reviewed.status, "need_review");
    assert.ok(reviewed.last_review);
  });

  it("readFullMap returns root with resolved nodes", async () => {
    await service.initUser("user1", subjects);
    const full = await service.readFullMap("user1");

    assert.equal(full.id, "root");
    assert.ok(full.nodes["math"]);
    assert.equal(full.nodes["math"].label, "数学");
    assert.ok(full.nodes["chinese"]);
  });

  it("writeNode splits data into node.json + mastery.json", async () => {
    await service.initUser("user1", subjects);

    await service.writeNode("user1", {
      id: "math-fraction",
      label: "分数",
      parent: "math",
      status: "unvisited",
      children: [],
      relations: [],
      level: "middle",
      grade: "7",
      tags: ["加减法"],
      mastery: "能做简单分数加减",
      last_topic: "通分与约分",
      first_learn: "2026-05-19T10:00:00Z",
      last_review: "2026-05-19T14:30:00Z",
    });

    // Verify node.json has structural fields only
    const nodeData = await fse.readJson(path.join(TEST_DIR, "user1", "nodes", "math-fraction", "node.json"));
    assert.equal(nodeData.id, "math-fraction");
    assert.equal(nodeData.level, "middle");
    assert.equal(nodeData.grade, "7");
    assert.equal("mastery" in nodeData, false);
    assert.equal("first_learn" in nodeData, false);

    // Verify mastery.json
    const masteryData = await fse.readJson(path.join(TEST_DIR, "user1", "nodes", "math-fraction", "mastery.json"));
    assert.equal(masteryData.mastery, "能做简单分数加减");
    assert.equal(masteryData.first_learn, "2026-05-19T10:00:00Z");
  });

  // --- Trash tests ---

  describe("trash operations", () => {
    it("moveToTrash moves node folder to _trash and updates parent", async () => {
      await service.initUser("user1", subjects);

      await service.addNode("user1", "math", {
        id: "math-fraction",
        label: "分数",
        parent: "math",
        status: "unvisited",
        children: [],
        relations: [],
        level: "general",
        tags: [],
      });

      const mathBefore = await service.readNode("user1", "math");
      assert.ok(mathBefore.children.includes("math-fraction"));

      const ok = await service.moveToTrash("user1", "math-fraction");
      assert.equal(ok, true);

      await assert.rejects(() => service.readNode("user1", "math-fraction"));

      const mathAfter = await service.readNode("user1", "math");
      assert.ok(!mathAfter.children.includes("math-fraction"));

      const trash = await service.readTrash("user1");
      assert.equal(trash.entries.length, 1);
      assert.equal(trash.entries[0].id, "math-fraction");
      assert.equal(trash.entries[0].label, "分数");

      const trashDir = path.join(TEST_DIR, "user1", "nodes", "_trash", "math-fraction");
      assert.ok(await fse.pathExists(trashDir));
    });

    it("moveToTrash returns false for non-existent node", async () => {
      await service.initUser("user1", subjects);
      const ok = await service.moveToTrash("user1", "non-exist");
      assert.equal(ok, false);
    });

    it("moveToTrash handles root-level node (no parent)", async () => {
      await service.initUser("user1", subjects);
      const ok = await service.moveToTrash("user1", "math");
      assert.equal(ok, true);

      const map = await service.readMap("user1");
      assert.ok(!map.children.some((c) => c.id === "math"));

      const trash = await service.readTrash("user1");
      assert.equal(trash.entries.length, 1);
    });

    it("moveToTrash moves entire folder to _trash", async () => {
      await service.initUser("user1", subjects);

      await service.addNode("user1", "math", {
        id: "math-fraction",
        label: "分数",
        parent: "math",
        status: "unvisited",
        children: [],
        relations: [],
        level: "general",
        tags: [],
      });
      const nodeDir = path.join(TEST_DIR, "user1", "nodes", "math-fraction");
      await fse.writeFile(path.join(nodeDir, "test.txt"), "hello");

      await service.moveToTrash("user1", "math-fraction");

      const trashDir = path.join(TEST_DIR, "user1", "nodes", "_trash", "math-fraction");
      const exists = await fse.pathExists(trashDir);
      assert.equal(exists, true);
      assert.ok(await fse.pathExists(path.join(trashDir, "test.txt")));

      const trash = await service.readTrash("user1");
      assert.equal(trash.entries[0].id, "math-fraction");
    });

    it("restoreFromTrash restores node folder and rebuilds parent refs", async () => {
      await service.initUser("user1", subjects);

      await service.addNode("user1", "math", {
        id: "math-fraction",
        label: "分数",
        parent: "math",
        status: "unvisited",
        children: [],
        relations: [],
        level: "general",
        tags: [],
      });

      await service.moveToTrash("user1", "math-fraction");

      const ok = await service.restoreFromTrash("user1", "math-fraction");
      assert.equal(ok, true);

      const node = await service.readNode("user1", "math-fraction");
      assert.equal(node.label, "分数");

      const math = await service.readNode("user1", "math");
      assert.ok(math.children.includes("math-fraction"));

      const nodeDir = path.join(TEST_DIR, "user1", "nodes", "math-fraction");
      assert.ok(await fse.pathExists(nodeDir));

      const trash = await service.readTrash("user1");
      assert.equal(trash.entries.length, 0);
    });

    it("restoreFromTrash returns false for non-existent entry", async () => {
      await service.initUser("user1", subjects);
      const ok = await service.restoreFromTrash("user1", "non-exist");
      assert.equal(ok, false);
    });

    it("permanentDelete removes from trash completely", async () => {
      await service.initUser("user1", subjects);
      await service.addNode("user1", "math", {
        id: "math-fraction",
        label: "分数",
        parent: "math",
        status: "unvisited",
        children: [],
        relations: [],
        level: "general",
        tags: [],
      });
      await service.moveToTrash("user1", "math-fraction");

      const ok = await service.permanentDelete("user1", "math-fraction");
      assert.equal(ok, true);

      const trash = await service.readTrash("user1");
      assert.equal(trash.entries.length, 0);

      const trashDir = path.join(TEST_DIR, "user1", "nodes", "_trash", "math-fraction");
      assert.ok(!(await fse.pathExists(trashDir)));
    });

    it("enforces trash cap at 50 entries", async () => {
      await service.initUser("user1", subjects);

      for (let i = 0; i < 52; i++) {
        const nodeId = `node-a${String(i).padStart(2, "0")}`;
        await service.addNode("user1", "root", {
          id: nodeId,
          label: `Node ${i}`,
          status: "unvisited",
          children: [],
          relations: [],
          level: "general",
          tags: [],
        });
        await service.moveToTrash("user1", nodeId);
      }

      const trash = await service.readTrash("user1");
      assert.equal(trash.entries.length, 50);
    });

    it("expires trash entries older than 30 days", async () => {
      await service.initUser("user1", subjects);
      await service.addNode("user1", "math", {
        id: "math-old",
        label: "旧节点",
        parent: "math",
        status: "unvisited",
        children: [],
        relations: [],
        level: "general",
        tags: [],
      });
      await service.moveToTrash("user1", "math-old");

      const trash = await service.readTrash("user1");
      const oldDate = new Date(Date.now() - 31 * 24 * 60 * 60 * 1000).toISOString();
      trash.entries[0].deleted_at = oldDate;
      await service.writeTrash("user1", trash);

      await service.addNode("user1", "math", {
        id: "math-new",
        label: "新节点",
        parent: "math",
        status: "unvisited",
        children: [],
        relations: [],
        level: "general",
        tags: [],
      });
      await service.moveToTrash("user1", "math-new");

      const trashAfter = await service.readTrash("user1");
      assert.equal(trashAfter.entries.length, 1);
      assert.equal(trashAfter.entries[0].id, "math-new");
    });
  });

  // --- Inbox tests ---

  describe("inbox operations", () => {
    it("addToInbox adds a node to inbox", async () => {
      await service.initUser("user1", subjects);
      const ok = await service.addToInbox("user1", {
        id: "temp-topic",
        label: "临时主题",
        status: "unvisited",
        children: [],
        relations: [],
        level: "general",
        tags: [],
      });
      assert.equal(ok, true);

      const inbox = await service.readInbox("user1");
      assert.equal(inbox.entries.length, 1);
      assert.equal(inbox.entries[0].id, "temp-topic");
    });

    it("addToInbox rejects when cap (10) reached", async () => {
      await service.initUser("user1", subjects);

      for (let i = 0; i < 10; i++) {
        await service.addToInbox("user1", {
          id: `temp-${i}`,
          label: `Temp ${i}`,
          status: "unvisited",
          children: [],
          relations: [],
          level: "general",
          tags: [],
        });
      }

      const ok = await service.addToInbox("user1", {
        id: "temp-overflow",
        label: "Overflow",
        status: "unvisited",
        children: [],
        relations: [],
        level: "general",
        tags: [],
      });
      assert.equal(ok, false);
    });

    it("moveFromInbox moves node to tree and removes from inbox", async () => {
      await service.initUser("user1", subjects);
      await service.addToInbox("user1", {
        id: "math-geometry",
        label: "几何",
        status: "unvisited",
        children: [],
        relations: [],
        level: "general",
        tags: [],
      });

      const ok = await service.moveFromInbox("user1", "math-geometry", "math");
      assert.equal(ok, true);

      const node = await service.readNode("user1", "math-geometry");
      assert.equal(node.label, "几何");
      assert.equal(node.parent, "math");

      const inbox = await service.readInbox("user1");
      assert.equal(inbox.entries.length, 0);

      const math = await service.readNode("user1", "math");
      assert.ok(math.children.includes("math-geometry"));
    });

    it("moveFromInbox returns false for non-existent node", async () => {
      await service.initUser("user1", subjects);
      const ok = await service.moveFromInbox("user1", "non-exist", "math");
      assert.equal(ok, false);
    });
  });

  // --- Orphan detection tests ---

  describe("orphan detection", () => {
    it("detectOrphans finds nodes with missing parent", async () => {
      await service.initUser("user1", subjects);

      await service.writeNode("user1", {
        id: "orphan-node",
        label: "孤立节点",
        parent: "non-existent-parent",
        status: "unvisited",
        children: [],
        relations: [],
        level: "general",
        tags: [],
      });

      const orphans = await service.detectOrphans("user1");
      assert.equal(orphans.length, 1);
      assert.equal(orphans[0].id, "orphan-node");
      assert.ok(orphans[0].reason.includes("non-existent-parent"));

      const orphan = await service.readOrphan("user1");
      assert.equal(orphan.entries.length, 1);
    });

    it("detectOrphans returns empty for valid tree", async () => {
      await service.initUser("user1", subjects);
      const orphans = await service.detectOrphans("user1");
      assert.equal(orphans.length, 0);
    });
  });

  // --- withWriteLock serialization tests ---

  describe("withWriteLock serialization", () => {
    it("serializes writes across MapService instances that share the same data directory", async () => {
      await service.initUser("user1", subjects);
      const otherService = new MapService(TEST_DIR);

      await Promise.all([
        service.addNode("user1", "math", { id: "page-one", label: "页面一" }),
        otherService.addNode("user1", "math", { id: "page-two", label: "页面二" }),
      ]);

      const parent = await service.readNode("user1", "math");
      assert.deepEqual(parent.children.sort(), ["page-one", "page-two"]);
    });

    it("withWriteLock serializes concurrent writes for the same user", async () => {
      await service.initUser("user1", subjects);

      const results: number[] = [];
      const concurrency: number[] = [];
      let inFlight = 0;
      let maxInFlight = 0;

      // Launch 10 concurrent operations that each do a read-modify-write on the same node
      const ops = Array.from({ length: 10 }, (_, i) =>
        service.withWriteLock("user1", async () => {
          inFlight++;
          maxInFlight = Math.max(maxInFlight, inFlight);
          // Simulate a read-modify-write with a small delay to increase contention
          const node = await service.readNode("user1", "math");
          // Use a numeric field we can track: append to tags
          node.tags = [...node.tags, `op-${i}`];
          await new Promise((r) => setTimeout(r, 10));
          await service.writeNode("user1", node);
          results.push(i);
          inFlight--;
        })
      );

      await Promise.all(ops);

      // All operations should have completed
      assert.equal(results.length, 10, "all 10 operations should complete");

      // maxInFlight should be 1 — operations are serialized, not concurrent
      assert.equal(maxInFlight, 1, "withWriteLock should serialize: only one in flight at a time");

      // Verify all tags were written (no lost updates)
      const finalNode = await service.readNode("user1", "math");
      assert.equal(finalNode.tags.length, 10, "all 10 tags should be present — no lost updates");
    });

    it("withWriteLock allows concurrent writes for different users", async () => {
      await service.initUser("user1", subjects);
      await service.initUser("user2", subjects);

      let user1InFlight = false;
      let user2InFlight = false;
      let bothInFlight = false;

      const op1 = service.withWriteLock("user1", async () => {
        user1InFlight = true;
        await new Promise((r) => setTimeout(r, 50));
        user1InFlight = false;
      });

      const op2 = service.withWriteLock("user2", async () => {
        user2InFlight = true;
        // Check if user1 is also in flight
        if (user1InFlight) bothInFlight = true;
        await new Promise((r) => setTimeout(r, 50));
        user2InFlight = false;
      });

      await Promise.all([op1, op2]);

      // Both users should be able to run concurrently
      assert.equal(bothInFlight, true, "different users should run concurrently under separate locks");
    });
  });

  // --- Wrongbook operation tests ---

  describe("wrongbook operations", () => {
    it("readWrongbook returns null when no wrongbook.json exists", async () => {
      await service.initUser("user1", subjects);
      const result = await service.readWrongbook("user1", "math");
      assert.equal(result, null);
    });

    it("writeWrongbook + readWrongbook round-trip", async () => {
      await service.initUser("user1", subjects);

      const data = {
        _version: 1 as const,
        parent_node_id: "math",
        entries: [{
          entry_id: "wq-1",
          concept_category: "分数",
          concept: "通分",
          wrong_records: [{
            exam_node_id: "math-fraction-quiz",
            question_ref: "Q1",
            user_answer: "1/3",
            correct_answer: "3/6",
            analysis: "未正确通分",
            wrong_at: "2026-06-05T14:30:00Z",
          }],
          wrong_count: 1,
          first_wrong_at: "2026-06-05T14:30:00Z",
          last_wrong_at: "2026-06-05T14:30:00Z",
          last_reviewed_at: null,
          status: "active" as const,
          source_exam_nodes: ["math-fraction-quiz"],
        }],
      };

      // Domain mode requires a live node (I4): create the wrongbook node
      // through the normal node creation path instead of just mkdir.
      await service.addNode("user1", "math", {
        id: "math-wrongbook",
        label: "错题本",
        parent: "math",
        status: "unvisited",
        children: [],
        relations: [],
        level: "general",
        tags: [],
      });
      await service.writeWrongbook("user1", "math-wrongbook", data);

      const read = await service.readWrongbook("user1", "math-wrongbook");
      assert.ok(read);
      assert.equal(read.parent_node_id, "math");
      assert.equal(read.entries.length, 1);
      assert.equal(read.entries[0].concept, "通分");
      assert.equal(read.entries[0].wrong_count, 1);
    });

    it("findWrongbookChild returns null when no wrongbook child exists", async () => {
      await service.initUser("user1", subjects);

      // Add a child under math
      await service.addNode("user1", "math", {
        id: "math-fraction",
        label: "分数",
        parent: "math",
        status: "unvisited",
        children: [],
        relations: [],
        level: "general",
        tags: [],
      });

      const result = await service.findWrongbookChild("user1", "math");
      assert.equal(result, null);
    });

    it("findWrongbookChild returns wrongbook child ID when one exists", async () => {
      await service.initUser("user1", subjects);

      // Add children under math so it has >= 2
      await service.addNode("user1", "math", {
        id: "math-fraction",
        label: "分数",
        parent: "math",
        status: "unvisited",
        children: [],
        relations: [],
        level: "general",
        tags: [],
      });
      await service.addNode("user1", "math", {
        id: "math-algebra",
        label: "代数",
        parent: "math",
        status: "unvisited",
        children: [],
        relations: [],
        level: "general",
        tags: [],
      });

      // Create a wrongbook node under math
      await service.createWrongbookNode("user1", "math");

      const result = await service.findWrongbookChild("user1", "math");
      assert.equal(result, "math-wrongbook");
    });

    it("findWrongbookChild walks ancestor chain to find wrongbook", async () => {
      await service.initUser("user1", subjects);

      // math -> math-fraction -> math-fraction-quiz (page:quiz)
      await service.addNode("user1", "math", {
        id: "math-fraction",
        label: "分数",
        parent: "math",
        status: "unvisited",
        children: [],
        relations: [],
        level: "general",
        tags: [],
      });
      await service.addNode("user1", "math-fraction", {
        id: "math-fraction-quiz",
        label: "分数测验",
        parent: "math-fraction",
        status: "unvisited",
        children: [],
        node_type: "page:quiz",
        html_files: [],
        relations: [],
        tags: [],
      });
      // Add second child to math so it can host a wrongbook
      await service.addNode("user1", "math", {
        id: "math-algebra",
        label: "代数",
        parent: "math",
        status: "unvisited",
        children: [],
        relations: [],
        level: "general",
        tags: [],
      });

      // Create wrongbook at math level
      await service.createWrongbookNode("user1", "math");

      // Searching from math-fraction should find math-wrongbook via ancestor walk
      const result = await service.findWrongbookChild("user1", "math-fraction");
      assert.equal(result, "math-wrongbook");
    });

    it("findMountTarget returns ancestor with >= 2 children", async () => {
      await service.initUser("user1", subjects);

      // math (2 children) -> math-fraction (leaf)
      await service.addNode("user1", "math", {
        id: "math-fraction",
        label: "分数",
        parent: "math",
        status: "unvisited",
        children: [],
        relations: [],
        level: "general",
        tags: [],
      });
      await service.addNode("user1", "math", {
        id: "math-algebra",
        label: "代数",
        parent: "math",
        status: "unvisited",
        children: [],
        relations: [],
        level: "general",
        tags: [],
      });

      const result = await service.findMountTarget("user1", "math-fraction");
      assert.equal(result, "math");
    });

    it("findMountTarget falls back to root child when all ancestors are leaves", async () => {
      await service.initUser("user1", subjects);

      // math (1 child) -> math-fraction (leaf)
      await service.addNode("user1", "math", {
        id: "math-fraction",
        label: "分数",
        parent: "math",
        status: "unvisited",
        children: [],
        relations: [],
        level: "general",
        tags: [],
      });

      // math has only 1 child, so mountTarget falls back to math itself (root child)
      const result = await service.findMountTarget("user1", "math-fraction");
      assert.equal(result, "math");
    });

    it("createWrongbookNode creates page:wrongbook node under parent", async () => {
      await service.initUser("user1", subjects);

      // Add second child so math has >= 2
      await service.addNode("user1", "math", {
        id: "math-fraction",
        label: "分数",
        parent: "math",
        status: "unvisited",
        children: [],
        relations: [],
        level: "general",
        tags: [],
      });
      await service.addNode("user1", "math", {
        id: "math-algebra",
        label: "代数",
        parent: "math",
        status: "unvisited",
        children: [],
        relations: [],
        level: "general",
        tags: [],
      });

      const wrongbookId = await service.createWrongbookNode("user1", "math");
      assert.equal(wrongbookId, "math-wrongbook");

      // Verify node structure
      const node = await service.readNode("user1", wrongbookId);
      assert.equal(node.node_type, "page:wrongbook");
      assert.equal(node.parent, "math");
      assert.equal(node.label, "数学错题本");
      assert.deepEqual(node.html_files, []);

      // Verify parent now includes wrongbook in children
      const math = await service.readNode("user1", "math");
      assert.ok(math.children.includes("math-wrongbook"));

      // Verify wrongbook.json was initialized
      const wrongbook = await service.readWrongbook("user1", wrongbookId);
      assert.ok(wrongbook);
      assert.equal(wrongbook.parent_node_id, "math");
      assert.deepEqual(wrongbook.entries, []);
    });

    it("createWrongbookNode generated ID matches NODE_ID_REGEX", async () => {
      const NODE_ID_REGEX = /^[a-z][a-z0-9]*(-[a-z][a-z0-9]*)*$/;
      await service.initUser("user1", subjects);

      await service.addNode("user1", "math", {
        id: "math-fraction",
        label: "分数",
        parent: "math",
        status: "unvisited",
        children: [],
        relations: [],
        level: "general",
        tags: [],
      });
      await service.addNode("user1", "math", {
        id: "math-algebra",
        label: "代数",
        parent: "math",
        status: "unvisited",
        children: [],
        relations: [],
        level: "general",
        tags: [],
      });

      const wrongbookId = await service.createWrongbookNode("user1", "math");
      assert.ok(NODE_ID_REGEX.test(wrongbookId), `ID "${wrongbookId}" does not match NODE_ID_REGEX`);
    });

    it("createWrongbookNode fallback ID matches NODE_ID_REGEX and does not overwrite existing node", async () => {
      const NODE_ID_REGEX = /^[a-z][a-z0-9]*(-[a-z][a-z0-9]*)*$/;
      await service.initUser("user1", subjects);

      // Pre-create a non-wrongbook node that occupies math-wrongbook
      await service.addNode("user1", "math", {
        id: "math-fraction",
        label: "分数",
        parent: "math",
        status: "unvisited",
        children: [],
        relations: [],
        level: "general",
        tags: [],
      });
      await service.addNode("user1", "math", {
        id: "math-algebra",
        label: "代数",
        parent: "math",
        status: "unvisited",
        children: [],
        relations: [],
        level: "general",
        tags: [],
      });
      // This occupies the primary wrongbook ID
      await service.addNode("user1", "math", {
        id: "math-wrongbook",
        label: "错题本占位符",
        parent: "math",
        status: "unvisited",
        children: [],
        relations: [],
        level: "general",
        tags: [],
      });

      const wrongbookId = await service.createWrongbookNode("user1", "math");
      // Should NOT be math-wrongbook (occupied) and must match regex
      assert.notEqual(wrongbookId, "math-wrongbook");
      assert.ok(NODE_ID_REGEX.test(wrongbookId), `Fallback ID "${wrongbookId}" does not match NODE_ID_REGEX`);

      // Verify the original math-wrongbook node was NOT overwritten
      const originalNode = await service.readNode("user1", "math-wrongbook");
      assert.equal(originalNode.label, "错题本占位符");
      assert.equal(originalNode.node_type, "knowledge"); // not a wrongbook

      // Verify the new wrongbook node is correctly typed
      const wbNode = await service.readNode("user1", wrongbookId);
      assert.equal(wbNode.node_type, "page:wrongbook");
    });

    it("createWrongbookNode handles multiple collisions with valid fallback IDs", async () => {
      const NODE_ID_REGEX = /^[a-z][a-z0-9]*(-[a-z][a-z0-9]*)*$/;
      await service.initUser("user1", subjects);

      await service.addNode("user1", "math", {
        id: "math-fraction",
        label: "分数",
        parent: "math",
        status: "unvisited",
        children: [],
        relations: [],
        level: "general",
        tags: [],
      });
      await service.addNode("user1", "math", {
        id: "math-algebra",
        label: "代数",
        parent: "math",
        status: "unvisited",
        children: [],
        relations: [],
        level: "general",
        tags: [],
      });
      // Occupy primary ID
      await service.addNode("user1", "math", {
        id: "math-wrongbook",
        label: "占位1",
        parent: "math",
        status: "unvisited",
        children: [],
        relations: [],
        level: "general",
        tags: [],
      });
      // Occupy first fallback ID
      await service.addNode("user1", "math", {
        id: "math-wb-alt",
        label: "占位2",
        parent: "math",
        status: "unvisited",
        children: [],
        relations: [],
        level: "general",
        tags: [],
      });

      const wrongbookId = await service.createWrongbookNode("user1", "math");
      // Should NOT be math-wrongbook or math-wb-alt, must match regex
      assert.notEqual(wrongbookId, "math-wrongbook");
      assert.notEqual(wrongbookId, "math-wb-alt");
      assert.ok(NODE_ID_REGEX.test(wrongbookId), `Collision-resolved ID "${wrongbookId}" does not match NODE_ID_REGEX`);

      // Verify the wrongbook node is correctly typed
      const wbNode = await service.readNode("user1", wrongbookId);
      assert.equal(wbNode.node_type, "page:wrongbook");

      // Verify neither occupied node was overwritten
      const orig1 = await service.readNode("user1", "math-wrongbook");
      assert.equal(orig1.label, "占位1");
      const orig2 = await service.readNode("user1", "math-wb-alt");
      assert.equal(orig2.label, "占位2");
    });
  });

  describe("addNode duplicate check", () => {
    it("addNode to root with duplicate id should not create duplicate children entries", async () => {
      await service.initUser("user1", subjects);

      // "math" already exists from initUser — adding it again should NOT duplicate
      await service.addNode("user1", "root", {
        id: "math",
        label: "数学",
        status: "unvisited",
        children: [],
        relations: [],
        level: "general",
        tags: [],
      });

      const map = await service.readMap("user1");
      const mathEntries = map.children.filter((c) => c.id === "math");
      assert.equal(mathEntries.length, 1, "addNode should not create duplicate children entries for same id");
    });

    it("addNode to root with new id should work normally", async () => {
      await service.initUser("user1", subjects);

      await service.addNode("user1", "root", {
        id: "english",
        label: "英语",
        status: "unvisited",
        children: [],
        relations: [],
        level: "general",
        tags: [],
      });

      const map = await service.readMap("user1");
      assert.equal(map.children.length, 3);
      assert.equal(map.children[2].id, "english");
    });
  });

  describe("writeNode 原子发布", () => {
    it("并发写 + 裸读：node.json 永远可 parse（无 torn）", async () => {
      await service.initUser("user1", subjects);
      // 4000 字 payload 足以拉宽旧直写实现的 torn 窗口；3×20 次并发写仍能稳定命中
      // 「非原子直写」回归，同时把原 4×60×20k（单文件 26s）压到秒级。
      const big = "描".repeat(4000);
      await service.addNode("user1", "math", {
        id: "conc-node", label: `并发节点${big}`, status: "unvisited",
        children: [], relations: [], level: "general", tags: [],
      });
      const nodePath = path.join(TEST_DIR, "user1", "nodes", "conc-node", "node.json");

      let stop = false;
      let torn = 0;
      const TRANSIENT = new Set(["EPERM", "EBUSY", "EACCES", "ENOENT"]);
      const prober = (async () => {
        while (!stop) {
          try {
            JSON.parse(await fse.readFile(nodePath, "utf-8"));
          } catch (err) {
            // 只有 SyntaxError 才是 torn；瞬时占锁忽略（读者永远看到旧或新整体）。
            if (err instanceof SyntaxError) {
              torn++;
            } else if (!TRANSIENT.has((err as NodeJS.ErrnoException).code ?? "")) {
              throw err;
            }
          }
          // 让出事件循环，避免 prober 在单进程里把写者饿死（读取频率仍远高于写频率）。
          await new Promise<void>((resolve) => setImmediate(resolve));
        }
      })();

      const writers = Array.from({ length: 3 }, (_, wi) => (async () => {
        for (let k = 0; k < 20; k++) {
          const n = await service.readNode("user1", "conc-node");
          await service.writeNode("user1", { ...n, label: `w${wi}-k${k}-${big}` });
        }
      })());
      try {
        await Promise.all(writers);
      } finally {
        stop = true;
      }
      await prober;
      assert.equal(torn, 0, `torn read ${torn} 次（node.json 写非原子）`);
    });
  });
});
