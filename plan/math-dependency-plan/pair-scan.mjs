// READ-ONLY: concept<->skill pairing per node. Prints only.
import fs from "node:fs";

const g = JSON.parse(fs.readFileSync("dep-map/data/graph.json", "utf8"));
const math = g.nodes.filter((n) => n.subject === "mathematics");
const ids = new Set(math.map((n) => n.id));

const pre = new Map(math.map((n) => [n.id, []]));
const post = new Map(math.map((n) => [n.id, []]));
for (const e of g.edges) {
  if (!ids.has(e.from) || !ids.has(e.to) || e.type !== "required") continue;
  pre.get(e.to).push(e.from);
  post.get(e.from).push(e.to);
}

// Same id family = id minus the last segment.
const familyOf = (id) => id.split(".").slice(0, -1).join(".");
const byFamily = new Map();
for (const n of math) {
  const fam = familyOf(n.id);
  if (!byFamily.has(fam)) byFamily.set(fam, []);
  byFamily.get(fam).push(n);
}

const rows = [];
for (const n of math) {
  // Paired = a sibling in the family with the other type (concept <-> skill).
  const twin = (byFamily.get(familyOf(n.id)) ?? []).find((m) => m.id !== n.id && m.type !== n.type);
  rows.push({ n, twin, preN: pre.get(n.id).length, postN: post.get(n.id).length });
}

const unpaired = rows.filter((r) => !r.twin);
process.stdout.write(`nodes=${rows.length} unpaired=${unpaired.length}\n\n`);
for (const r of unpaired) {
  process.stdout.write(`${r.n.type}\t${r.n.level}\tpre=${r.preN}\tpost=${r.postN}\t${r.n.name}\n`);
}
