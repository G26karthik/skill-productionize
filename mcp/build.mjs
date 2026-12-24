import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const here = (path) => fileURLToPath(new URL(path, import.meta.url));

// One file with the checklists inside, so that the plugin runs with plain node and no install step.
await build({
  entryPoints: [here("src/main.ts")],
  outfile: here("dist/productionize.mjs"),
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node22.18",
  loader: { ".md": "text" },
  legalComments: "none",
  banner: { js: "#!/usr/bin/env node\nimport { createRequire as __createRequire } from 'node:module'; const require = __createRequire(import.meta.url);" },
});
