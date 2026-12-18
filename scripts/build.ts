import { copyFile, glob, rm } from "node:fs/promises";
import { basename } from "node:path";

import { build } from "esbuild";

import packageJson from "../package.json" with { type: "json" };

await rm("dist", { recursive: true, force: true });
await build({
  entryPoints: [
    "src/cli.ts",
    "src/claude.ts",
    "src/claude-mcp.ts",
    "src/dsh.ts",
    "src/index.ts",
    "src/omp.ts",
    "src/opencode.ts",
    "src/opencode-tui.ts",
    "src/terminal.ts",
  ],
  outdir: "dist",
  bundle: true,
  splitting: true,
  format: "esm",
  platform: "node",
  banner: {
    js: 'import { createRequire } from "node:module"; const require = createRequire(import.meta.url);',
  },
  target: "es2024",
  external: [...Object.keys(packageJson.peerDependencies), "@opencode/plugin/effect"],
});
// Claude's mod loader accepts plugin modules without Node.js imports.
await build({
  entryPoints: ["src/history.ts", "src/presentation.ts"],
  outdir: "dist",
  bundle: true,
  platform: "neutral",
  format: "esm",
});
await build({
  entryPoints: ["src/dsh-client.ts"],
  outdir: "dist",
  bundle: true,
  platform: "browser",
  format: "iife",
  globalName: "client",
  external: ["react", "@deepseek-ai/dsh-client-ui-primitives"],
  banner: {
    js: `window.__ModuleLoader__.load({id:${JSON.stringify(packageJson.name)},factory:(require)=>{`,
  },
  footer: { js: "return client;}});" },
  target: "es2024",
});
for await (const source of glob("src/*.{md,json}")) {
  await copyFile(source, `dist/${basename(source)}`);
}
