import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { type OutgoingHttpHeaders } from "node:http";
import { resolve } from "node:path";

import { defineConfig, type Plugin, type UserConfig } from "vite";

const UI_ROOT = import.meta.dirname;
const HOST_ENTRY_PLACEHOLDER = "./__host_main__.ts";

export const CROSS_ORIGIN_ISOLATION_HEADERS: Readonly<Record<string, string>> = {
  "Cross-Origin-Opener-Policy": "same-origin",
  "Cross-Origin-Embedder-Policy": "require-corp",
  "Cross-Origin-Resource-Policy": "same-origin",
};

const OXC_MINIFY = {
  compress: {
    dropConsole: true,
    dropDebugger: true,
    treeshake: {
      manualPureFunctions: ["assert"],
    },
  },
  mangle: {
    toplevel: true,
  },
};

export interface UiViteConfigOptions {
  readonly entryScript: string;
  readonly outDir: string;
  readonly plugins?: UserConfig["plugins"];
  readonly publicDir?: UserConfig["publicDir"];
  readonly server?: UserConfig["server"];
  readonly crossOriginIsolation?: boolean;
}

export function createUiViteConfig(options: UiViteConfigOptions): UserConfig {
  const coiHeaders = options.crossOriginIsolation === false ? {} : CROSS_ORIGIN_ISOLATION_HEADERS;
  const serverHeaders = {
    ...coiHeaders,
    ...options.server?.headers,
  };
  const plugins: NonNullable<UserConfig["plugins"]> = [
    createHostEntryPlugin(options.entryScript),
    ...(options.plugins ?? []),
  ];

  const audio = bandtablePlugin(process.env["BANDTABLE_DIST"], serverHeaders);
  if (audio) plugins.push(audio);

  return defineConfig({
    define: { hasBandtableAssets: Boolean(audio) },
    root: UI_ROOT,
    base: "./",
    plugins,
    ...(options.publicDir !== undefined ? { publicDir: options.publicDir } : {}),
    css: {
      transformer: "lightningcss",
    },
    worker: {
      format: "es",
      rolldownOptions: {
        treeshake: {
          manualPureFunctions: ["assert"],
        },
        output: {
          minify: OXC_MINIFY,
        },
      },
    },
    build: {
      outDir: options.outDir,
      emptyOutDir: true,
      assetsInlineLimit: 0,
      target: "esnext",
      modulePreload: {
        polyfill: false,
      },
      minify: "oxc",
      rolldownOptions: {
        treeshake: {
          manualPureFunctions: ["assert"],
        },
        output: {
          minify: OXC_MINIFY,
        },
      },
    },
    server: {
      ...options.server,
      headers: serverHeaders,
    },
    preview: {
      headers: coiHeaders,
    },
  });
}

function createHostEntryPlugin(entryScript: string): Plugin {
  return {
    name: "fractal-host-entry",
    transformIndexHtml: {
      order: "pre",
      handler(html: string): string {
        if (!html.includes(HOST_ENTRY_PLACEHOLDER)) {
          throw new Error(
            `index.html is missing entry script placeholder '${HOST_ENTRY_PLACEHOLDER}'`,
          );
        }
        return html.replace(HOST_ENTRY_PLACEHOLDER, entryScript);
      },
    },
  };
}

// Bandtable web-v0.1.0 is private. Only serve these two pinned assets from the local build.
function bandtablePlugin(
  directory: string | undefined,
  headers: OutgoingHttpHeaders,
): Plugin | undefined {
  const dist = directory ?? resolve(UI_ROOT, "../../bandtable/web/dist");
  if (directory === "" || (directory === undefined && !existsSync(dist))) return undefined;
  const assets = [
    {
      name: "bandtable.wasm",
      digest: "a5ccf92e8645c3ed831609252961761c6fdeacff12d4fb81ce7c8804fb9808f0",
      mime: "application/wasm",
    },
    {
      name: "worklet.js",
      digest: "69c96f5be66fb0f5f3c260d699889a0faf3e0043251738c7268971e24c470969",
      mime: "text/javascript",
    },
  ].map(({ name, digest, mime }) => {
    const source = readFileSync(resolve(dist, name));
    if (createHash("sha256").update(source).digest("hex") !== digest) {
      throw new Error(`Expected Bandtable web-v0.1.0 in ${dist} (unexpected ${name})`);
    }
    return { fileName: `assets/bandtable-0.1.0/${name}`, source, mime };
  });
  return {
    name: "bandtable",
    generateBundle() {
      for (const { fileName, source } of assets) this.emitFile({ type: "asset", fileName, source });
    },
    configureServer(server) {
      server.middlewares.use((request, response, next) => {
        const asset = assets.find(item => request.url === `/${item.fileName}`);
        if (!asset) {
          next();
          return;
        }
        for (const [name, value] of Object.entries(headers)) {
          if (value !== undefined) response.setHeader(name, value);
        }
        response.setHeader("Content-Type", asset.mime);
        response.end(asset.source);
      });
    },
  };
}
