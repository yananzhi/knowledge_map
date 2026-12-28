import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { PAGE_ASSET_MANIFEST } from "@knowledge-world/shared";

const here = path.dirname(fileURLToPath(import.meta.url));

/** Files are outside asar, so the backend's plain Node child can read them. */
export function resolvePageAssetsDir(): string {
  const override = process.env.KW_PAGE_ASSETS_DIR;
  const candidates = override ? [path.resolve(override)] : [
    path.resolve(here, "../page-assets"),
    path.resolve(here, "../../../../vendor/page-assets"),
  ];
  for (const directory of candidates) {
    const files = Object.values(PAGE_ASSET_MANIFEST).flatMap(library =>
      library.required.map(file => path.join(directory, library.directory, file)));
    if (files.every(file => fs.existsSync(file))) return directory;
  }
  throw new Error(`Local page assets are missing at ${candidates.join(", ")}. Run npm run setup:page-assets or reinstall the application.`);
}

export function pageAssetsFileUrl(): string {
  return pathToFileURL(`${resolvePageAssetsDir()}${path.sep}`).href;
}
