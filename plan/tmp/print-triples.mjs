import fs from "node:fs";
const j = JSON.parse(fs.readFileSync("plan/tmp/m9-order-triples.json", "utf8"));
for (const k of ["S0", "S1", "S2", "S3", "S4", "S5", "S7", "S8", "S9", "S10"]) {
  const t = j[k];
  console.log(
    `  ${k}: {"systemHash":"${t.systemHash}","toolsHash":"${t.toolsHash}","prefixHash":"${t.prefixHash}"} as AssemblyHash,`,
  );
}
