// READ-ONLY "one pass" learnability scan.
//
// For each concept, the question is: when the student reaches it, does the graph give
// them a way to *see or do the thing first* (an operational / constructive prerequisite),
// or is the only way in "this is a concept, which depends on that concept"?
//
//   inc  = number of required prerequisites
//   conc = how many of those are concepts
//   oper = how many are skills
//   cOnly = concept whose every prerequisite is a concept (closed concept chain)
//   bare  = concept with zero prerequisites
//
// Prints only.
import fs from "node:fs";

const g = JSON.parse(fs.readFileSync("dep-map/data/graph.json", "utf8"));
const math = g.nodes.filter((n) => n.subject === "mathematics");
const ids = new Set(math.map((n) => n.id));
const nodeById = new Map(math.map((n) => [n.id, n]));

const prod = new Map(math.map((n) => [n.id, []]));
for (const e of g.edges) {
  if (!ids.has(e.from) || !ids.has(e.to) || e.type !== "required") continue;
  prod.get(e.to).push(nodeById.get(e.from));
}

const rows = math.map((n) => {
  const ps = prod.get(n.id);
  const conc = ps.filter((p) => p.type === "concept" || p.type === "experience").length;
  const oper = ps.filter((p) => p.type === "skill").length;
  return {
    n,
    inc: ps.length,
    conc,
    oper,
    cOnly: ps.length > 0 && oper === 0,
    bare: ps.length === 0,
  };
});

const cOnly = rows.filter((r) => r.cOnly);
const bare = rows.filter((r) => r.bare);
process.stdout.write(`concepts=${rows.length}\n`);
process.stdout.write(`concept reached only through concepts (no skill on its facing edges): ${cOnly.length}\n`);
process.stdout.write(`concept with no prerequisite at all: ${bare.length}\n\n`);

process.stdout.write("-- concept-only prerequisites (sorted by name) --\n");
for (const r of cOnly.sort((a, b) => b.conc - a.conc).slice(0, 25)) {
  process.stdout.write(`${r.n.name}\t[${r.n.level}]\tconc=${r.conc}\n`);
}

process.stdout.write("\n-- concepts reached with at least one skill on the way in --\n");
for (const r of rows.filter((x) => x.oper > 0).slice(0, 40)) {
  process.stdout.write(`${r.n.name}\t[${r.n.level}]\tconc=${r.conc}\toper=${r.oper}\n`);
}
