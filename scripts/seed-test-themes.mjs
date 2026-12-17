#!/usr/bin/env node
// TEST STORES ONLY. Fills a dev store with themes that look like a real project:
// several "Production backup" themes and one manual theme, all duplicated from the live theme.
//
// Env: SHOPIFY_FLAG_STORE, SHOPIFY_CLI_THEME_TOKEN (same as theme-cleanup.mjs)
// Usage: node scripts/seed-test-themes.mjs

import { execFileSync } from 'node:child_process';

const NAMES = [
  'Production backup 2026-09-02',
  'Production backup 2026-10-14',
  'Production backup 2026-11-20',
  'Production backup 2026-12-10',
  'Production backup 2026-12-16',
  'Production backup 2026-12-16',
  'FE-Items-from-the-Retheme',
];

const shopify = (args) => execFileSync('shopify', [...args, '--no-color'], { encoding: 'utf8' });

const list = JSON.parse(shopify(['theme', 'list', '--role', 'live', '--json']));
const live = (Array.isArray(list) ? list : list.themes)[0];
if (!live) throw new Error('No live theme found');

for (const name of NAMES) {
  console.log(`Duplicating live theme ${live.id} as "${name}"`);
  shopify(['theme', 'duplicate', '--theme', String(live.id), '--name', name, '--force']);
}
