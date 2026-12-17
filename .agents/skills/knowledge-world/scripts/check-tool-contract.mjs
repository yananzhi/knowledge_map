import { readFile } from "node:fs/promises";

const skillPath = new URL("../SKILL.md", import.meta.url);
const sourcePath = new URL("../../../../packages/mcp-server/src/index.ts", import.meta.url);
const [skill, source] = await Promise.all([readFile(skillPath, "utf8"), readFile(sourcePath, "utf8")]);
const expectedTools = ["get_map", "search_nodes", "get_node", "create_node", "read_page", "write_page", "preview_batch", "apply_batch"];
const missingFromSkill = expectedTools.filter((tool) => !skill.includes(`\`${tool}\``));
const missingFromServer = expectedTools.filter((tool) => !source.includes(`registerTool("${tool}"`));

if (missingFromSkill.length > 0 || missingFromServer.length > 0) {
  throw new Error(
    `MCP tool contract mismatch: skill missing ${missingFromSkill.join(", ") || "none"}; ` +
      `server missing ${missingFromServer.join(", ") || "none"}`,
  );
}

console.log(`Knowledge World MCP tool contract OK (${expectedTools.join(", ")})`);
