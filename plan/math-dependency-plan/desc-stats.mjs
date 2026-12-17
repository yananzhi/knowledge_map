// READ-ONLY probe: description size stats + per-node coverage. Prints only.
import { loadGraph } from "./lib/load.mjs";

const g = loadGraph();
const math = g.nodes.filter((n) => n.subject === "mathematics");
const ids = new Set(math.map((n) => n.id));
const req = new Map(math.map((n) => [n.id, []]));
for (const e of g.edges) if (e.type === "required" && ids.has(e.from) && ids.has(e.to)) req.get(e.to).push(e.from);

const lens = [];
let withDesc = 0;
let noReq = 0;
for (const n of math) {
  lens.push((n.description ?? "").length);
  if ((n.description ?? "").trim()) withDesc += 1;
  if (req.get(n.id).length === 0) noReq += 1;
}
lens.sort((a, b) => a - b);
const q = (p) => lens[Math.floor((lens.length - 1) * p)];
process.stdout.write(`nodes=${math.length} withDesc=${withDesc} noReqPre=${noReq}\n`);
process.stdout.write(`desc length min=${lens[0]} p25=${q(0.25)} median=${q(0.5)} p75=${q(0.75)} max=${lens.at(-1)}\n`);
