import { resolve } from "node:path";

import { defineConfig } from "vite";

const TERSER_NAME_CACHE = {};

const ISOLATION_HEADERS = {
  "Cross-Origin-Embedder-Policy": "require-corp",
  "Cross-Origin-Opener-Policy": "same-origin",
};

// The service worker is a second entry so it keeps a fixed, un-hashed name at the site root.
function rollupInput(mode: string): Record<string, string> {
  const input = { index: resolve(import.meta.dirname, "index.html") };
  if (mode !== "static") return input;
  return { ...input, "coi-service-worker": resolve(import.meta.dirname, "src/worker/coi.service-worker.ts") };
}

// `--mode static` ships the renderer as wasm for static hosting; the default mode talks to the native server.
export default defineConfig(({ mode }) => ({
  base: "./",
  css: {
    transformer: "lightningcss",
  },
  worker: {
    format: "es",
  },
  resolve: {
    alias: {
      "fractal-wasm": resolve(import.meta.dirname, "src/generated/fractal_wasm.js"),
    },
  },
  build: {
    outDir: mode === "static" ? "../target/ui-static" : "../target/ui-dist",
    emptyOutDir: true,
    target: "esnext",
    rollupOptions: {
      input: rollupInput(mode),
      output: {
        entryFileNames: chunk => (chunk.name === "coi-service-worker" ? "[name].js" : "assets/[name]-[hash].js"),
      },
    },
    modulePreload: {
      polyfill: false,
    },
    minify: "terser",
    terserOptions: {
      // Shared so `_`-suffixed properties mangle identically in every chunk and worker (e.g. the lazily loaded wasm backend).
      nameCache: TERSER_NAME_CACHE,
      ecma: 2020,
      module: true,
      toplevel: true,
      compress: {
        passes: 3,
        /* oxlint-disable project/identifier-case */
        drop_console: true,
        drop_debugger: true,
        unsafe: true,
        booleans_as_integers: true,
        unsafe_arrows: true,
        unsafe_math: true,
        unsafe_methods: true,
        pure_getters: true,
        // Because `assert` is `pure` and returns `void` it will be removed from production builds.
        pure_funcs: ["assert"],
        /* oxlint-enable project/identifier-case */
      },
      mangle: {
        properties: {
          regex: /_$/,
        },
      },
    },
  },
  server: {
    headers: mode === "static" ? ISOLATION_HEADERS : {},
    proxy: {
      "/ws": {
        target: "ws://127.0.0.1:3000",
        ws: true,
        changeOrigin: true,
      },
    },
  },
}));
