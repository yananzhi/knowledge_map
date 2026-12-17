import { MapService } from "./dist/services/map-service.js";
import { ShareService } from "./dist/services/share-service.js";
import path from "node:path";

const dataDir = path.resolve("./data");
const mapService = new MapService(dataDir);
const shareService = new ShareService(mapService);

try {
  const zip = await shareService.exportFullMap("default");
  console.log("EXPORT OK, zip bytes:", zip.length);

  const pkg = await shareService.parsePackage(zip);
  console.log("PARSE OK, nodes:", pkg.nodes.size, "root_id:", pkg.manifest.root_id);
  for (const [id, e] of pkg.nodes) {
    console.log("  node", id, "label:", e.node.label, "html:", [...e.htmlFiles.keys()]);
  }

  const preview = await shareService.previewImport("default", zip);
  console.log("PREVIEW OK:", JSON.stringify(preview, null, 2));
} catch (e) {
  console.error("REPRO ERROR:", e.stack || e.message);
}
