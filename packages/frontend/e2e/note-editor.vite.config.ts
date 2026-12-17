import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import react from "@vitejs/plugin-react";
import { defineConfig, type Plugin } from "vite";

const configDirectory = path.dirname(fileURLToPath(import.meta.url));
const frontendDirectory = path.resolve(configDirectory, "..");

const fixtureFiles = [
  ["math/note-roundtrip.md", "e2e/fixtures/notes/math/note-roundtrip.md"],
  ["math/assets/triangle.png", "e2e/fixtures/notes/math/assets/triangle.png"],
  ["review/note-roundtrip.md", "e2e/fixtures/notes/review/note-roundtrip.md"],
  ["review/assets/triangle.png", "e2e/fixtures/notes/review/assets/triangle.png"],
] as const;

const emitNoteFixtures: Plugin = {
  name: "emit-note-editor-fixtures",
  apply: "build",
  generateBundle() {
    for (const [source, destination] of fixtureFiles) {
      this.emitFile({
        type: "asset",
        fileName: destination,
        source: readFileSync(path.resolve(configDirectory, "fixtures/notes", source)),
      });
    }
  },
};

export default defineConfig({
  root: frontendDirectory,
  base: "/",
  plugins: [react(), emitNoteFixtures],
  build: {
    outDir: path.resolve(frontendDirectory, "data-test/note-editor-build"),
    emptyOutDir: true,
    rollupOptions: {
      input: [
        path.resolve(configDirectory, "fixtures/notes/math/index.html"),
        path.resolve(configDirectory, "fixtures/notes/review/index.html"),
      ],
    },
  },
});