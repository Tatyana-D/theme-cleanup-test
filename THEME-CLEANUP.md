# Theme cleanup

Keeps the Shopify theme library under the 20-theme limit. Runs daily in GitHub Actions
and can be started by hand (Actions > Theme cleanup > Run workflow).

## Rules

| Theme | What happens |
|---|---|
| Live theme, `<repo>/main`, `<repo>/develop`, `exclude` list | Never touched |
| `Production backup YYYY-MM-DD` | The 3 newest are kept, older ones are deleted |
| Connected to a branch that no longer exists | Reported. Deleted only when `deleteThemesOfDeletedBranches` is `true` |
| Branch exists, no commits for 60 days | Reported as candidate for deletion. Never deleted automatically |
| Anything else (manual, or renamed and not matched) | Reported only |

A connected theme is matched to its branch by name (`<repo>/<branch>`) or, if it was renamed,
by the `Update from Shopify for theme <name>` commits Shopify makes on the branch. A renamed
theme that was never saved in the admin after renaming has no such commit and is reported as manual.

Backups are ordered by theme ID (IDs grow over time), not by the date in the name.

## Setup

1. Create a Theme Access password for the store.
2. Repo settings > Secrets and variables > Actions:
   - secret `SHOPIFY_CLI_THEME_TOKEN`: the Theme Access password
   - variable `SHOPIFY_FLAG_STORE`: `your-store.myshopify.com`
   - variable `THEME_CLEANUP_APPLY`: leave unset for dry runs, set to `true` to let scheduled runs delete
3. Adjust `theme-cleanup.config.json` if needed.
   - `themeLimit`: `20` on regular plans, `100` on Shopify Plus. Everything else stays the same:
     backups are rotated on every store, whatever the limit.

Scheduled workflows run only from the default branch.

## Local run

```bash
SHOPIFY_FLAG_STORE=your-store.myshopify.com SHOPIFY_CLI_THEME_TOKEN=... \
GITHUB_TOKEN=$(gh auth token) GITHUB_REPOSITORY=owner/repo \
node scripts/theme-cleanup.mjs          # dry run
node scripts/theme-cleanup.mjs --apply  # delete
```

## Test data (dev store only)

`node scripts/seed-test-themes.mjs` duplicates the live theme into several backups and one manual theme.
