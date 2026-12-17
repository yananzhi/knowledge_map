import fs from "node:fs";

const g = JSON.parse(fs.readFileSync("dep-map/data/graph.json", "utf8"));
const nodes = new Map(g.nodes.map((n) => [n.id, n]));
const mathEdges = g.edges.filter((e) => nodes.get(e.from)?.subject === "mathematics" && nodes.get(e.to)?.subject === "mathematics");
const mathNodes = g.nodes.filter((n) => n.subject === "mathematics");
console.log("math nodes", mathNodes.length, "math edges", mathEdges.length);
