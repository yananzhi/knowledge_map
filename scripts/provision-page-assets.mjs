#!/usr/bin/env node
/** Copy pinned npm distributions, fonts and licenses. Never downloads at runtime. */
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";

const root = fileURLToPath(new URL("../", import.meta.url));
const target = path.join(root, "vendor", "page-assets");
const manifest = JSON.parse(await fs.readFile(path.join(root, "packages/shared/src/page-assets.json"), "utf8"));
const checkOnly = process.argv.includes("--check-only");

async function inventory(dir, relative = "") {
  const files = {};
  for (const entry of await fs.readdir(path.join(dir, relative), { withFileTypes: true })) {
    const name = path.posix.join(relative, entry.name);
    if (entry.isDirectory()) Object.assign(files, await inventory(dir, name));
    else if (entry.isFile() && name !== "manifest.json") {
      files[name] = createHash("sha256").update(await fs.readFile(path.join(dir, name))).digest("hex");
    }
  }
  return files;
}

async function check() {
  const current = JSON.parse(await fs.readFile(path.join(target, "manifest.json"), "utf8"));
  if (JSON.stringify(current.libraries) !== JSON.stringify(manifest)) throw new Error("page asset versions changed");
  const actual = await inventory(target);
  const names = Object.keys(actual);
  if (names.length !== Object.keys(current.files).length || names.some(name => actual[name] !== current.files[name])) {
    throw new Error("page asset files are missing or modified");
  }
  for (const library of Object.values(manifest)) {
    for (const file of library.required) {
      if (!actual[`${library.directory}/${file}`]) throw new Error(`missing page asset: ${library.directory}/${file}`);
    }
  }
}

try {
  await check();
  console.log("[page-assets] Pinned scripts, styles, fonts and licenses verified.");
} catch (error) {
  if (checkOnly) {
    console.error(`[page-assets] ${error.message}. Run npm run setup:page-assets.`);
    process.exitCode = 1;
  } else {
    try {
      // Both paths are fixed children of the repository's ignored vendor tree.
      const staging = path.join(root, "vendor", `page-assets-staging-${process.pid}`);
      await fs.mkdir(staging, { recursive: true });
      try {
        for (const library of Object.values(manifest)) {
          const packageFile = fileURLToPath(import.meta.resolve(`${library.package}/package.json`));
          const metadata = JSON.parse(await fs.readFile(packageFile, "utf8"));
          if (metadata.version !== library.version) throw new Error(`expected ${library.package}@${library.version}, found ${metadata.version}`);
          const packageDir = path.dirname(packageFile);
          const destination = path.join(staging, library.directory);
          await fs.cp(path.join(packageDir, library.source), destination, { recursive: true });
          await fs.copyFile(path.join(packageDir, "LICENSE"), path.join(destination, "LICENSE"));
        }
        const files = await inventory(staging);
        await fs.writeFile(path.join(staging, "manifest.json"), JSON.stringify({ libraries: manifest, files }, null, 2) + "\n");
        await fs.rm(target, { recursive: true, force: true });
        await fs.rename(staging, target);
      } finally { await fs.rm(staging, { recursive: true, force: true }); }
      await check();
      console.log("[page-assets] Prepared local KaTeX and MathJax, including fonts and licenses.");
    } catch (cause) {
      console.error(`[page-assets] ${cause.message}. Install locked dependencies with npm install, then run npm run setup:page-assets.`);
      process.exitCode = 1;
    }
  }
}
