import AdmZip from "adm-zip";
const file = "C:/Users/zaczh/Documents/Downloads/science-mechanics-share (1).zip";
try {
  const zip = new AdmZip(file);
  const entries = zip.getEntries();
  console.log("entries:", entries.length);
  for (const e of entries) {
    console.log("  ", e.isDirectory ? "[DIR]" : "[FILE]", e.entryName, e.header.size, "bytes");
  }
  const m = zip.getEntry("manifest.json");
  if (m) { console.log("--- manifest.json ---"); console.log(m.getData().toString("utf-8")); }
  else { console.log("NO manifest.json"); }
} catch (e) {
  console.error("INSPECT ERROR:", e.stack || e.message);
}
