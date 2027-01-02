import { defineConfig, loadEnv, searchForWorkspaceRoot } from "vite";
import vue from "@vitejs/plugin-vue";
import { fileURLToPath, URL } from "node:url";
import { readFileSync } from "fs";
import { nodePolyfills } from "vite-plugin-node-polyfills";

import Icons from "unplugin-icons/vite";
import IconsResolver from "unplugin-icons/resolver";
import Components from "unplugin-vue-components/vite";
import { FileSystemIconLoader } from "unplugin-icons/loaders";
import { BootstrapVueNextResolver } from "bootstrap-vue-next/resolvers";

import { ViteEjsPlugin } from "vite-plugin-ejs";
import { visualizer } from "rollup-plugin-visualizer";

import { loadConfig } from "./helpers/load-config.js";

const package_ = JSON.parse(
  readFileSync(new URL("./package.json", import.meta.url), "utf-8")
);

export default defineConfig(async ({ mode }) => {
  const rawEnv = {
    ...loadEnv(mode, process.cwd(), ""),
    ...process.env,
  };
  const { config, env, externalConfigPath } = await loadConfig(rawEnv);
  const dynamicConfig = ["true", "1", "yes"].includes(
    String(rawEnv.DYNAMIC_CONFIG || "").toLowerCase()
  );
  const configFromEnv = dynamicConfig
    ? Object.fromEntries(Object.entries(env).filter(([k]) => k !== "pathPrefix"))
    : env;

  return ({
    base: dynamicConfig ? "./" : config.pathPrefix,
    build: {
      sourcemap: mode !== "minimal",
      rollupOptions: {
        external: ["fs/promises"],
      },
    },
    // @developmentseed/geotiff's decoder pool ships a code-split worker, which
    // the production build can't bundle with Vite's default IIFE worker format
    // ("UMD and IIFE output formats are not supported for code-splitting
    // builds"). ES-format workers support code splitting.
    worker: {
      format: "es",
    },
    css: {
      preprocessorOptions: {
        scss: {
          api: "modern-compiler",
          // todo: remove in STAC Browser V6 or if resolved by bootstrap-vue-next.
          silenceDeprecations: ["color-functions", "global-builtin", "import", "if-function"],
        },
      },
    },
    define: {
      STAC_BROWSER_VERSION: JSON.stringify(package_.version),
      // JSON.stringify removes e.g. functions from the config,
      // but from env we do not accept functions anyway.
      CONFIG_FROM_ENV: JSON.stringify(configFromEnv),
      // Expose Vue component internals in the e2e build so end-to-end tests can
      // reach the OpenLayers map (see tests/e2e/helpers.js). Only enabled when the
      // e2e web server sets STAC_BROWSER_E2E; real production builds are unaffected.
      __VUE_PROD_DEVTOOLS__: process.env.STAC_BROWSER_E2E === "true",
    },
    // See https://github.com/vitejs/vite/discussions/14801#discussioncomment-15550931 for details
    optimizeDeps: {
      include: [
        "bootstrap-vue-next/components/*",
        "commonmark",
        "@radiantearth/stac-fields/*",
        "content-type",
        "json-source-map",
        "stac-node-validator",
        "stac-node-validator/src/baseValidator.js",
        "@musement/iso-duration"
      ],
      // The GRIB decoder finds its WebAssembly module with
      // `new URL('gribberish_bg.wasm', import.meta.url)`. Pre-bundled, its
      // glue is copied into node_modules/.vite/deps/, where that URL points
      // at a file which is not there, and the dev server answers index.html
      // — so the module fails to compile and the store is refused. Left
      // unbundled, the URL resolves inside the package and the module loads.
      // The production build rewrites the URL to a hashed asset and needs
      // none of this.
      exclude: ["@mattnucc/gribberish"],
    },
    plugins: [
      vue({
        template: {
          compilerOptions: {
            // Preserve whitespace behavior from Vue 2
            whitespace: "preserve",
          },
        },
      }),
      ViteEjsPlugin(config),
      Components({
        dirs: [],
        globs: [],
        resolvers: [
          BootstrapVueNextResolver({
            components: {
              BContainer: true,
              BRow: true,
              BCol: true,
              BAlert: true,
              BButton: true,
              BButtonGroup: true,
              BBadge: true,
              BForm: true,
              BFormGroup: true,
              BFormInput: true,
              BFormInvalidFeedback: true,
              BFormSelect: true,
              BFormCheckbox: true,
              BFormRadio: true,
              BFormRadioGroup: true,
              BInputGroup: true,
              BListGroup: true,
              BListGroupItem: true,
              BSpinner: true,
            },
          }), // Auto-register Bootstrap components
          IconsResolver({
            prefix: false,
            enabledCollections: ["bi"],
            alias: {
              "b-icon": "bi",
            },
            customCollections: ["share"],
          }),
        ],
      }),
      Icons({
        compiler: "vue3",
        customCollections: {
          share: FileSystemIconLoader("./src/media/"),
        },
      }),
      nodePolyfills({
        include: ["buffer", "path", "process"],
        globals: {
          Buffer: true,
          process: true,
        },
      }),
      mode === "report" &&
        visualizer({
          filename: "./dist/report.html",
          gzipSize: true,
          brotliSize: true,
          open: true,
        }),
    ],
    resolve: {
      // Ensure a single instance of OpenLayers (and stac-js) is used even when
      // ol-stac is symlinked (npm link) during development. Otherwise ol-stac
      // resolves its own copy of `ol`, and adding its LayerGroup to the app's
      // Map breaks OpenLayers' internal map wiring (the layer never gets a map).
      //
      // proj4 holds its registry of projections on the module instance. The
      // Zarr and COG layers build their own transforms, so a second instance
      // would not hold the geostationary alias that registerGeostationary
      // adds. See src/utils/projGeostationary.js.
      //
      // wkt-parser is deduped for the same reason the app pins it: the CRS
      // guard in utils/zarrSource and the layers' own reprojection must parse
      // a WKT definition the same way. @developmentseed/proj pins an older
      // copy, and two parsers can disagree once one of them gains a fix.
      dedupe: ["ol", "stac-js", "proj4", "wkt-parser"],
      alias: {
        "@": fileURLToPath(new URL("./src", import.meta.url)),
        "@stac-browser-external-config": externalConfigPath,
      },
    },
    server: {
      fs: {
        allow: [
          searchForWorkspaceRoot(process.cwd()),
          externalConfigPath
        ],
      },
      port: 8080,
      // During e2e runs, pre-transform the lazily-imported route views and
      // async components on server start. Otherwise the first in-app navigation
      // to them (Search view, Sidebar tree, item filter, …) races the cold vite
      // transform and can take many seconds under parallel worker load, causing
      // intermittent timeouts. Warmup runs in the background and does not delay
      // server readiness. Scoped to e2e so normal dev startup is unaffected.
      warmup: process.env.STAC_BROWSER_E2E === "true"
        ? { clientFiles: ["./src/**/*.vue"] }
        : undefined,
    },
  });
});
