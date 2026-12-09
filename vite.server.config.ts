import { defineConfig } from "vite";

export default defineConfig({
  publicDir: false,
  build: {
    lib: {
      entry: "src/server/electron/process-versions.ts",
      fileName: () => "process-versions.js",
      formats: ["cjs"],
    },
    outDir: "src/server/electron",
    emptyOutDir: false,
    minify: false,
    sourcemap: true,
  },
});
