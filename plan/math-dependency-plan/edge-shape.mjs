// READ-ONLY edge-shape census: concept->skill vs skill->concept vs concept->concept
// vs skill->skill, over required edges of the math graph. Prints only.
import fs from "node:fs";

const g = JSON.parse(fs.readFileSync("dep-map/data/graph.json", "utf8"));
const math = g.nodes.filter((n) => n.subject === "mathematics");
const ids = new Set(math.map((n) => n.id));
const nodeById = new Map(math.map((n) => [n.id, n]));
const req = g.edges.filter((e) => ids.has(e.from) && ids.has(e.to) && e.type === "required");

const counts = { "concept->skill": 0, "skill->concept": 0, "concept->concept": 0, "skill->skill": 0 };
for (const e of req) {
  const a = nodeById.get(e.from).type;
  const b = nodeById.get(e.to).type;
  const key = `${a}->${b}`;
  if (key in counts) counts[key] += 1;
  else (counts[key] ??= 0), (counts[key] += 1);
}
process.stdout.write(`required edges=${req.length}\n`);
for (const [k, v] of Object.entries(counts)) process.stdout.write(`${k}\t${v}\n`);

// which skills feed a concept (the "constructive" direction that exists)?
const s2c = req.filter((e) => nodeById.get(e.from).type === "skill" && nodeById.get(e.to).type === "concept");
process.stdout.write(`\n-- skill -> concept edges (${s2c.length}) --\n`);
for (const e of s2c) process.stdout.write(`${nodeById.get(e.from).name} -> ${nodeById.get(e.to).name}\n`);
