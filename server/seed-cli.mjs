#!/usr/bin/env node
/**
 * Manage the demo dataset.
 *
 *   npm run seed            # create data/store.json if missing
 *   npm run seed -- --reset # wipe and reseed the demo workspace
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Store } from './store.mjs';
import { detectLocalOpencode } from './opencode.mjs';

const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DATA_DIR = path.resolve(process.env.DATA_DIR || path.join(PROJECT_ROOT, 'data'));
const reset = process.argv.includes('--reset');

const opencode = process.env.ALLCHAT_DISABLE_AUTODETECT
  ? null
  : await detectLocalOpencode().catch(() => null);

const store = await new Store({
  dataDir: DATA_DIR,
  projectRoot: PROJECT_ROOT,
  opencode,
}).init();

if (reset) {
  await store.reset();
  console.log(`Reseeded ${DATA_DIR}/store.json`);
} else {
  console.log(`Store ready at ${DATA_DIR}/store.json`);
}
console.log(
  opencode?.url
    ? `Demo agents point at ${opencode.url} (${opencode.source})`
    : 'No OpenCode endpoint detected; configure agents in the UI.',
);
await store.close();
