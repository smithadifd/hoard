/**
 * Bundles scripts/page-check-worker.ts with the app's query code into one file,
 * because the runtime image has neither the sources nor their packages.
 *
 * Usage: node scripts/build-page-check.mjs <output file>
 */

import { build } from 'esbuild';
import { realpathSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

export async function buildPageCheckWorker(outfile, entryPoint = join(ROOT, 'scripts/page-check-worker.ts')) {
  await build({
    entryPoints: [entryPoint],
    outfile,
    bundle: true,
    platform: 'node',
    target: 'node22',
    format: 'cjs',
    // CommonJS has no import.meta.url, and node-cron reads it while loading. The
    // banner repeats "use strict" because a directive only counts before any other statement.
    define: { 'import.meta.url': '__bundleUrl' },
    banner: { js: '"use strict"; const __bundleUrl = require("node:url").pathToFileURL(__filename).href;' },
    // Resolves the @/ alias.
    tsconfig: join(ROOT, 'tsconfig.json'),
    // Has a native binary; the standalone app already ships it.
    external: ['better-sqlite3'],
    // The condition Next.js sets for server code, under which `server-only` is empty.
    conditions: ['react-server'],
    logLevel: 'warning',
  });
}

const isMain =
  process.argv[1] &&
  realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
if (isMain) {
  const outfile = process.argv[2];
  if (!outfile) {
    console.error('Usage: node scripts/build-page-check.mjs <output file>');
    process.exit(1);
  }
  await buildPageCheckWorker(resolve(outfile));
}
