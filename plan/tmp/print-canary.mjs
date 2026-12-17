import fs from "node:fs";
for (const id of ["batch", "learning", "recap"]) {
  const e = JSON.parse(fs.readFileSync(`plan/tmp/m9-canary-${id}.json`, "utf8"));
  console.log(`  ${id}: ${JSON.stringify(e)},`);
}
