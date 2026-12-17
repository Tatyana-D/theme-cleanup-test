#!/usr/bin/env node
// Theme cleanup: keeps the Shopify theme library under the theme limit.
//
// Rules (see theme-cleanup.config.json):
//   - live theme, protected branches (main, develop) and `exclude` entries are never touched
//   - "Production backup YYYY-MM-DD" themes: keep the newest `keepBackups`, delete the rest
//   - themes connected to a branch that no longer exists: reported, deleted only
//     when `deleteThemesOfDeletedBranches` is true
//   - themes whose branch has had no commits for `staleDays` (or `staleHours`, for testing):
//     reported as "candidate for deletion", never deleted automatically
//   - any other theme (manual, or renamed and not matched to a branch): reported only
//
// Without --apply nothing is deleted (dry run).
//
// Env:
//   SHOPIFY_FLAG_STORE        store, e.g. my-store.myshopify.com (read by Shopify CLI)
//   SHOPIFY_CLI_THEME_TOKEN   Theme Access password (read by Shopify CLI)
//   GITHUB_TOKEN              token with contents:read on the repo
//   GITHUB_REPOSITORY         owner/repo
//   THEMES_FILE, BRANCHES_FILE  optional JSON fixtures for offline testing

import { execFileSync } from 'node:child_process';
import { readFileSync, appendFileSync, realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const APPLY = process.argv.includes('--apply');
const config = JSON.parse(readFileSync(new URL('../theme-cleanup.config.json', import.meta.url), 'utf8'));
const SHOPIFY_BOT_PREFIX = 'Update from Shopify for theme ';
const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

function requireEnv(name) {
  const value = process.env[name];
  if (!value) throw new Error(`Missing environment variable ${name}`);
  return value;
}

// ---------- Shopify ----------

function shopify(args) {
  return execFileSync('shopify', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] });
}

function loadThemes() {
  if (process.env.THEMES_FILE) return JSON.parse(readFileSync(process.env.THEMES_FILE, 'utf8'));
  requireEnv('SHOPIFY_FLAG_STORE');
  requireEnv('SHOPIFY_CLI_THEME_TOKEN');
  const out = JSON.parse(shopify(['theme', 'list', '--json', '--no-color']));
  return Array.isArray(out) ? out : out.themes ?? [];
}

function deleteTheme(id) {
  shopify(['theme', 'delete', '--theme', String(id), '--force', '--no-color']);
}

// ---------- GitHub ----------

async function gh(path) {
  const res = await fetch(`https://api.github.com${path}`, {
    headers: {
      authorization: `Bearer ${requireEnv('GITHUB_TOKEN')}`,
      accept: 'application/vnd.github+json',
      'x-github-api-version': '2022-11-28',
    },
  });
  if (!res.ok) throw new Error(`GitHub ${path}: ${res.status} ${await res.text()}`);
  return res.json();
}

// Returns [{ name, lastCommitDate, shopifyThemeNames: [] }].
// shopifyThemeNames come from "Update from Shopify for theme <name>" commits that are
// on this branch only (not on the default branch), so a renamed theme can be matched.
async function loadBranches() {
  if (process.env.BRANCHES_FILE) return JSON.parse(readFileSync(process.env.BRANCHES_FILE, 'utf8'));
  const repo = requireEnv('GITHUB_REPOSITORY');
  const { default_branch: base } = await gh(`/repos/${repo}`);

  const names = [];
  for (let page = 1; ; page++) {
    const batch = await gh(`/repos/${repo}/branches?per_page=100&page=${page}`);
    names.push(...batch.map((b) => b.name));
    if (batch.length < 100) break;
  }

  const branches = [];
  for (const name of names) {
    const [head] = await gh(`/repos/${repo}/commits?sha=${encodeURIComponent(name)}&per_page=1`);
    const branch = { name, lastCommitDate: head?.commit?.committer?.date ?? null, shopifyThemeNames: [] };
    if (name !== base) {
      const cmp = await gh(`/repos/${repo}/compare/${encodeURIComponent(base)}...${encodeURIComponent(name)}`);
      for (const c of cmp.commits ?? []) {
        const firstLine = c.commit.message.split('\n')[0];
        if (firstLine.startsWith(SHOPIFY_BOT_PREFIX)) {
          branch.shopifyThemeNames.push(firstLine.slice(SHOPIFY_BOT_PREFIX.length).trim());
        }
      }
    }
    branches.push(branch);
  }
  return branches;
}

// "today 09:34" when the change was today in the given time zone, otherwise "2026-10-01".
function formatWhen(ms, now, timeZone = 'UTC') {
  const day = (t) => new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(t);
  if (day(ms) === day(now)) {
    const time = new Intl.DateTimeFormat('en-GB', { timeZone, hour: '2-digit', minute: '2-digit' }).format(ms);
    return `today ${time}`;
  }
  return day(ms);
}

// ---------- Planning (pure) ----------

export function plan(themes, branches, cfg, now = Date.now(), repoName = '') {
  const prefix = cfg.themeNamePrefix || (repoName ? `${repoName}/` : '');
  const backupRe = new RegExp(cfg.backupPattern);
  const excluded = new Set(cfg.exclude.map(String));
  const protectedBranches = new Set(cfg.protectedBranches);
  const branchByName = new Map(branches.map((b) => [b.name, b]));

  // Shopify commit titles look like "<theme name> by <editor>" (or just "<theme name>").
  // Returns the branches whose Shopify commits name this theme.
  const branchesForTheme = (themeName) =>
    branches
      .filter((b) => b.shopifyThemeNames.some((n) => n === themeName || n.startsWith(`${themeName} by `)))
      .map((b) => b.name);

  const rows = [];
  const backups = [];

  for (const t of themes) {
    const role = String(t.role).toLowerCase();
    const row = { id: t.id, name: t.name, role, group: '', action: 'keep', reason: '' };
    rows.push(row);

    if (role === 'live' || role === 'main') {
      Object.assign(row, { group: 'protected', reason: 'live theme' });
      continue;
    }
    if (excluded.has(String(t.id)) || excluded.has(t.name)) {
      Object.assign(row, { group: 'protected', reason: 'in exclude list' });
      continue;
    }
    if (role === 'development') {
      Object.assign(row, { group: 'development', reason: 'development theme (does not count toward the limit)' });
      continue;
    }
    if (backupRe.test(t.name)) {
      row.group = 'backup';
      backups.push(row);
      continue;
    }

    let branch = null;
    let matchedBy = '';
    if (prefix && t.name.startsWith(prefix)) {
      branch = t.name.slice(prefix.length);
      matchedBy = 'theme name';
    } else {
      const found = branchesForTheme(t.name);
      if (found.length === 1) {
        branch = found[0];
        matchedBy = 'Shopify commit';
      }
    }

    if (!branch) {
      Object.assign(row, { group: 'manual', reason: 'no branch found, decide manually' });
      continue;
    }

    row.branch = branch;
    if (protectedBranches.has(branch)) {
      Object.assign(row, { group: 'protected', reason: `protected branch ${branch}` });
      continue;
    }

    row.group = 'branch';
    const b = branchByName.get(branch);
    if (!b) {
      row.reason = `branch ${branch} no longer exists (matched by ${matchedBy})`;
      row.action = cfg.deleteThemesOfDeletedBranches ? 'delete' : 'report';
      continue;
    }
    // staleHours (optional, for testing) overrides staleDays.
    const useHours = cfg.staleHours != null;
    const unitMs = useHours ? HOUR_MS : DAY_MS;
    const unit = useHours ? 'hours' : 'days';
    const limit = useHours ? cfg.staleHours : cfg.staleDays;
    if (!b.lastCommitDate) {
      row.reason = `active branch ${branch}`;
      continue;
    }
    const changed = Date.parse(b.lastCommitDate);
    const age = Math.floor((now - changed) / unitMs);
    const when = `last change ${formatWhen(changed, now, cfg.timeZone)}`;
    if (age >= limit) {
      row.action = 'candidate';
      row.reason = `${when}, ${age} ${unit} ago (limit ${limit} ${unit}), candidate for deletion`;
    } else {
      row.reason = `active branch ${branch}, ${when}`;
    }
  }

  // Newest first: theme IDs grow over time, more reliable than the date in the name.
  backups.sort((a, b) => (BigInt(b.id) > BigInt(a.id) ? 1 : -1));
  backups.forEach((row, i) => {
    if (i < cfg.keepBackups) {
      row.reason = `one of the ${cfg.keepBackups} newest backups`;
    } else {
      row.action = cfg.deleteBackups ? 'delete' : 'report';
      row.reason = `older than the ${cfg.keepBackups} newest backups`;
    }
  });

  const counted = rows.filter((r) => r.group !== 'development');
  const deleting = counted.filter((r) => r.action === 'delete').length;
  const freeAfter = cfg.themeLimit - counted.length + deleting;
  return { rows, used: counted.length, deleting, freeAfter };
}

// ---------- Report ----------

function report({ rows, used, deleting, freeAfter }, cfg, applied) {
  const label = { delete: applied ? 'deleted' : 'would delete', report: 'report', candidate: 'candidate', keep: 'keep' };
  const order = { delete: 0, report: 1, candidate: 2, keep: 3 };
  const sorted = [...rows].sort((a, b) => order[a.action] - order[b.action]);
  const lines = [
    `## Theme cleanup ${applied ? '' : '(dry run, nothing deleted)'}`,
    '',
    `Themes counted: **${used} / ${cfg.themeLimit}**. ${applied ? 'Deleted' : 'Would delete'}: **${deleting}**. Free slots after: **${freeAfter}**.`,
    '',
  ];
  if (freeAfter < cfg.minFreeSlots) {
    lines.push(`> **Warning:** fewer than ${cfg.minFreeSlots} free slots. Review the themes marked report, candidate or manual.`, '');
  }
  lines.push('| Action | Theme | ID | Group | Why |', '|---|---|---|---|---|');
  for (const r of sorted) {
    lines.push(`| ${label[r.action]} | ${r.name.replace(/\|/g, '\\|')} | ${r.id} | ${r.group} | ${r.reason} |`);
  }
  const text = lines.join('\n');
  console.log(text);
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, text + '\n');
}

// ---------- Main ----------

async function main() {
  const repoName = (process.env.GITHUB_REPOSITORY ?? '').split('/')[1] ?? '';
  const themes = loadThemes();
  const branches = await loadBranches();
  const result = plan(themes, branches, config, Date.now(), repoName);

  if (APPLY) {
    for (const r of result.rows.filter((row) => row.action === 'delete')) {
      console.log(`Deleting ${r.id} ${r.name}`);
      deleteTheme(r.id);
    }
  }
  report(result, config, APPLY);
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  main().catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}
