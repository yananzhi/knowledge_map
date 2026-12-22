/**
 * Child-process crash worker for stage 2 composite MapService.addNode (T09).
 * Usage: node --import tsx add-node-crash-worker.ts <root> <crashPoint|none> <parentId> <nodeId>
 */
import { writeSync } from "node:fs";
import { CURRENT_DATA_VERSION } from "@knowledge-world/shared";
import { MapService } from "../../map-service.js";
import { ChatService } from "../../chat-service.js";
import type { TransactionHooks } from "../journal.js";

const root = process.argv[2];
const crashPoint = process.argv[3] ?? "none";
const parentId = process.argv[4] ?? "math";
const nodeId = process.argv[5] ?? "tx-node";
const operation = process.argv[6] ?? "add";
const targetParentId = process.argv[7] ?? "chinese";
if (!root) {
  console.error("usage: add-node-crash-worker.ts <root> <crashPoint|none> <parentId> <nodeId>");
  process.exit(64);
}

const maybeCrash = async (name: string): Promise<void> => {
  if (crashPoint !== name) return;
  writeSync(1, `AT ${name}\n`);
  process.kill(process.pid, "SIGKILL");
  await new Promise<never>(() => undefined);
};

const hooks: TransactionHooks = {
  afterPrepare: () => maybeCrash("afterPrepare"),
  beforeDecide: () => maybeCrash("beforeDecide"),
  afterDecide: () => maybeCrash("afterDecide"),
  beforeStep: (index) => maybeCrash(`beforeStep:${index}`),
  afterStep: (index) => maybeCrash(`afterStep:${index}`),
  afterAllSteps: () => maybeCrash("afterAllSteps"),
  afterDone: () => maybeCrash("afterDone"),
};

try {
  const svc = new MapService(root, { transactionHooks: hooks });
  if (operation === "writeNode") {
    const node = await svc.readNode("u1", nodeId);
    node.label = "事务写节点";
    await svc.writeNode("u1", node);
  } else if (operation === "moveNode") {
    await svc.moveNode("u1", nodeId, targetParentId);
  } else if (operation === "deleteNode") {
    await svc.deleteNode("u1", nodeId, { force: true });
  } else if (operation === "restoreNode") {
    await svc.restoreNode("u1", nodeId);
  } else if (operation === "addHtmlFile") {
    await svc.addHtmlFile(
      "u1",
      nodeId,
      `${nodeId}.html`,
      "<html><head><title>tx</title></head><body><p>事务页面</p></body></html>",
    );
  } else if (operation === "archiveHtmlFile") {
    await svc.archiveHtmlFile("u1", nodeId, targetParentId);
  } else if (operation === "permanentDelete") {
    await svc.permanentDelete("u1", nodeId);
  } else if (operation === "moveFromInbox") {
    await svc.moveFromInbox("u1", nodeId, parentId);
  } else if (operation === "createWrongbookNode") {
    await svc.createWrongbookNode("u1", parentId);
  } else if (operation === "writeQuizEvaluationWithParent") {
    const parent = await svc.readNode("u1", "math");
    parent.mastery = "事务掌握";
    await svc.writeQuizEvaluation(
      "u1",
      nodeId,
      {
        _version: 1,
        parent_node_id: "math",
        html_file: `${nodeId}.html`,
        evaluation: {
          score: 80,
          correct_ratio: "4/5",
          summary: "ok",
          question_results: [],
          weak_points: [],
          strong_points: [],
        },
        submitted_answers: {},
        taken_at: "2026-06-05T14:30:00Z",
        attempt_count: 1,
      } as never,
      { nodeId: "math", node: parent },
    );
  } else if (operation === "renameNode") {
    await svc.renameNodeId("u1", nodeId, targetParentId);
  } else if (operation === "cloneNode") {
    await svc.cloneSubtree("u1", nodeId, targetParentId);
  } else if (operation === "mergeNodes") {
    const sourceIds = (process.argv[8] ?? "").split(",").filter(Boolean);
    await svc.mergeNodes("u1", {
      nodeIds: sourceIds,
      mergedNodeId: nodeId,
      mergedNodeLabel: "Merged Node",
      copySourcePages: true,
    });
  } else if (operation === "batchDelete") {
    const ids = (targetParentId ?? "").split(",").filter(Boolean);
    await svc.batchPermanentDelete("u1", ids, "crash-batch-delete");
  } else if (operation === "forkImport") {
    const parentIdForFork = targetParentId || "math";
    await svc.applyForkImport("u1", {
      entries: [
        {
          id: nodeId,
          node: {
            id: nodeId,
            label: "Fork Import",
            parent: parentIdForFork,
            status: "unvisited",
            children: [],
            relations: [],
            level: "general",
            tags: [],
            node_type: "knowledge",
            html_files: ["fork-page.html"],
            primary_html_file: null,
            link_target: null,
            guidance: null,
            _version: CURRENT_DATA_VERSION,
          },
          allowNoteCreation: false,
          htmlFiles: [
            {
              filename: "fork-page.html",
              content: "<html><body><p>fork page</p></body></html>",
            },
          ],
        },
      ],
      rootParentId: parentIdForFork,
      rootNewIds: [nodeId],
      orphanLinks: [],
      newIds: new Set([nodeId]),
    });
  } else if (operation === "chatCreateSession") {
    const chat = new ChatService(root, { transactionHooks: hooks });
    await chat.createSession("u1", { title: "crash-chat" });
  } else if (operation === "chatAppendMessage") {
    const chat = new ChatService(root, { transactionHooks: hooks });
    await chat.appendMessage("u1", targetParentId, {
      role: "user",
      content: "crash-msg",
      ts: new Date().toISOString(),
    });
  } else if (operation === "chatDeleteSession") {
    const chat = new ChatService(root, { transactionHooks: hooks });
    await chat.deleteSession("u1", targetParentId);
  } else if (operation === "mcpBatch") {
    await svc.addBatchNodesWithHtml("u1", [
      {
        parentId: "math",
        nodeId: "batch-a",
        label: "批量A",
        filename: "batch-a.html",
        content: "<html><body>A</body></html>",
      },
      {
        parentId: "batch-a",
        nodeId: "batch-b",
        label: "批量B",
        filename: "batch-b.html",
        content: "<html><body>B</body></html>",
      },
    ]);
  } else {
    await svc.addNode("u1", parentId, { id: nodeId, label: "事务节点" });
  }
  console.log("OK");
} catch (err) {
  console.error(err instanceof Error ? `${err.name}: ${err.message}` : String(err));
  process.exit(3);
}
