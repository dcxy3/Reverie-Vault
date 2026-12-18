import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import { fileURLToPath } from "node:url";

export default defineConfig({
  base: "./",
  plugins: [react({ exclude: [/node_modules/, /src[\\/]reader[\\/]/] }), {
    name: "separate-pdf-reader",
    enforce: "pre",
    resolveId(source, importer) {
      // PDF uses our PDF.js Viewer, not Foliate's experimental PDF adapter.
      if (source === "./pdf.js" && importer?.replace(/\\/g, "/").includes("/foliate-js/"))
        return fileURLToPath(new URL("./src/reader/unsupported-pdf.ts", import.meta.url));
    }
  }],
  server: {
    port: 5173,
    strictPort: false,
    watch: {
      // Atomic editors briefly create locked sibling staging directories on
      // Windows. Watching these can crash chokidar with EBUSY; final files
      // remain watched, so ordinary source changes still trigger HMR.
      ignored: [/(?:^|[\\/])\.[^\\/]+\.tmpdir(?:[\\/]|$)/, /(?:^|[\\/])[^\\/]+\.tmp$/]
    }
  },
  build: {
    outDir: "dist",
    rollupOptions: { input: { main: "index.html", reader: "reader.html" } }
  }
});
