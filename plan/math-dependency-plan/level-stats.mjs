// READ-ONLY per-level stats: nodes, concept/skill split, required/helpful edges. Prints only.
import fs from "node:fs";

const g = JSON.parse(fs.readFileSync("dep-map/data/graph.json", "utf8"));
const math = g.nodes.filter((n) => n.subject === "mathematics");
const ids = new Set(math.map((n) => n.id));
const edges = g.edges.filter((e) => ids.has(e.from) && ids.has(e.to));

for (const lvl of ["elementary", "middle-school", "high-school"]) {
  const ns = math.filter((n) => n.level === lvl);
  const nid = new Set(ns.map((n) => n.id));
  const reqIn = edges.filter((e) => nid.has(e.to) && e.type === "required");
  const reqOut = edges.filter((e) => nid.has(e.from) && e.type === "required");
  const helpIn = edges.filter((e) => nid.has(e.to) && e.type === "helpful");
  const helpOut = edges.filter((e) => nid.has(e.from) && e.type === "helpful");
  process.stdout.write(
    `${lvl}\tnodes=${ns.length}\tconcept=${ns.filter((n) => n.type === "concept").length}` +
      `\tskill=${ns.filter((n) => n.type === "skill").length}\texperience=${ns.filter((n) => n.type === "experience").length}` +
      `\treqIn=${reqIn.length}\treqOut=${reqOut.length}\thelpIn=${helpIn.length}\thelpOut=${helpOut.length}\n`,
  );
}
