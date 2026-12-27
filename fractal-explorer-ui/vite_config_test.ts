import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { type Plugin, type UserConfig } from "vite";

import { CROSS_ORIGIN_ISOLATION_HEADERS, createUiViteConfig } from "./vite_config.ts";

type RolldownConfig = NonNullable<NonNullable<UserConfig["build"]>["rolldownOptions"]>;

function assertOxcAssertPure(rolldown: RolldownConfig | undefined): void {
  assert.ok(rolldown);
  const { treeshake, output } = rolldown;
  assert.ok(typeof treeshake === "object");
  assert.deepEqual(treeshake.manualPureFunctions, ["assert"]);
  assert.ok(output && !Array.isArray(output));
  const { minify } = output;
  assert.ok(typeof minify === "object");
  assert.ok(typeof minify.compress === "object");
  assert.deepEqual(minify.compress.treeshake?.manualPureFunctions, ["assert"]);
}

void describe("createUiViteConfig", () => {
  void it("configures shared root, Oxc minification, and assetsInlineLimit: 0 for main and worker bundles", () => {
    const config = createUiViteConfig({
      entryScript: "./src/server/main.ts",
      outDir: "../target/ui-dist",
    });
    assert.equal(config.root, import.meta.dirname);
    assert.equal(config.base, "./");
    assert.ok(config.build);
    assert.equal(config.build.outDir, "../target/ui-dist");
    assert.equal(config.build.assetsInlineLimit, 0);
    assert.equal(config.build.minify, "oxc");
    assert.equal(config.worker?.format, "es");
    assert.deepEqual(config.server?.headers, CROSS_ORIGIN_ISOLATION_HEADERS);
    assert.deepEqual(config.preview?.headers, CROSS_ORIGIN_ISOLATION_HEADERS);

    assertOxcAssertPure(config.build.rolldownOptions);
    assertOxcAssertPure(config.worker.rolldownOptions);
  });

  void it("forwards optional dev server proxy, plugins, and publicDir settings", () => {
    const customPlugin: Plugin = { name: "custom-test-plugin" };
    const config = createUiViteConfig({
      entryScript: "./src/web/main.ts",
      outDir: "../target/web-dist",
      publicDir: false,
      plugins: [customPlugin],
      server: {
        proxy: {
          "/ws": {
            target: "ws://127.0.0.1:3000",
            ws: true,
          },
        },
      },
    });
    assert.ok(config.server?.proxy?.["/ws"]);
    assert.deepEqual(config.server.headers, CROSS_ORIGIN_ISOLATION_HEADERS);
    assert.deepEqual(config.preview?.headers, CROSS_ORIGIN_ISOLATION_HEADERS);
    assert.equal(config.publicDir, false);
    assert.equal(config.plugins?.length, config.define?.["hasBandtableAssets"] ? 3 : 2);
    assert.equal(config.plugins[1], customPlugin);

    const noCoi = createUiViteConfig({
      entryScript: "./src/web/main.ts",
      outDir: "../target/web-dist",
      crossOriginIsolation: false,
    });
    assert.deepEqual(noCoi.server?.headers, {});
    assert.deepEqual(noCoi.preview?.headers, {});
  });

  void it("rewrites the shared index.html host entry placeholder and fails fast when missing", () => {
    const config = createUiViteConfig({
      entryScript: "./src/web/main.ts",
      outDir: "../target/web-dist",
    });
    const hostEntry = config.plugins?.[0] as Plugin | undefined;
    assert.ok(hostEntry && typeof hostEntry === "object" && "transformIndexHtml" in hostEntry);
    assert.equal(hostEntry.name, "fractal-host-entry");
    const hook = hostEntry.transformIndexHtml;
    assert.ok(typeof hook === "object" && "order" in hook && "handler" in hook);
    assert.equal(hook.order, "pre");

    const handler = hook.handler as (html: string) => string;
    const rewritten = handler('<script src="./__host_main__.ts" type="module"></script>');
    assert.equal(rewritten, '<script src="./src/web/main.ts" type="module"></script>');
    assert.throws(() => handler("<head></head>"), /missing entry script placeholder/);
  });
});
