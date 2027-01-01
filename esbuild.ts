import * as fs from 'node:fs';
import { type BuildOptions, build, context } from 'esbuild';

const watch = process.argv.includes('--watch');

const options: BuildOptions = {
  entryPoints: ['src/extension.ts', 'src/mcp.ts'],
  bundle: true,
  outdir: 'dist',
  external: ['vscode'],
  format: 'cjs',
  platform: 'node',
  // Its CommonJS build can't be bundled.
  alias: { 'jsonc-parser': 'jsonc-parser/lib/esm/main.js' },
  target: 'node20',
  sourcemap: watch ? 'inline' : false,
  define: { VERSION: JSON.stringify(JSON.parse(fs.readFileSync('package.json', 'utf8')).version) },
  logLevel: 'info',
};

if (watch) {
  const ctx = await context(options);
  await ctx.watch();
} else {
  await build(options);
}
