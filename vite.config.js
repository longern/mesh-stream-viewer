import { defineConfig } from "vite";
import { resolve } from "node:path";

const displayMaterial = {
  name: "neutral-clay-display",
  enforce: "pre",
  resolveId(source, importer) {
    if (
      source === "./shaders/render_mesh.wgsl?raw" &&
      importer?.endsWith("/engine/renderer.ts")
    )
      return resolve("src/clay-material.ts");
  },
};

export default defineConfig({ plugins: [displayMaterial] });
