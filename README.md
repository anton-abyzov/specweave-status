# SpecWeave Status

One set of checks, two pages:

- [status.spec-weave.com](https://status.spec-weave.com): vskill (verified-skill.com, its API, the skill registry, crawl workers) and the SpecWeave CLI (spec-weave.com, the npm package, the Claude Code plugin).
- [status.persi.dev](https://status.persi.dev): [Persi](https://persi.dev/) (Connect relay, sign-in, website, downloads for macOS, Windows and Linux, update feeds, npm package, store listings). It is served from [anton-abyzov/persi-status](https://github.com/anton-abyzov/persi-status), which this repository's workflow fills.

Both show the providers they run on.

## Layout

- `config/services.json`: groups, services, their checks or provider status feeds, and what depends on each. It is the one list of what is checked.
- `scripts/collect.mjs`: runs every check once and folds the result into `data/` (current status, 90 days of daily counts, incidents). An incident opens after two failed checks in a row and closes after two good ones. A file the newest Persi release does not carry yet is "Pending release" and counts as up for 2 hours. `--dry-run` runs every check and writes nothing.
- `incidents/`: written incidents, one Markdown file each. See [incidents/README.md](incidents/README.md).
- `scripts/build.mjs`: builds `dist/` (status.spec-weave.com) and `dist-persi/` (status.persi.dev) from the same data. `site-persi/` holds the files only the Persi repository gets.
- `scripts/notify.mjs`: keeps one GitHub issue per Persi incident in `anton-abyzov/persi-status`.
- `scripts/linux-install-check.sh`: the daily Linux install check behind the "Linux install" row.
- `public/`: the static page (no build step, no dependencies). `public/model.mjs` is shared by the collector and the page.
- Crawl worker health addresses come from the `CRAWL_WORKER_URLS` secret, so the public config and page never show them.

## Workflows

- `status.yml`: about every 10 minutes it collects, commits `data/`, deploys `dist/` to GitHub Pages and pushes `dist-persi/` as a single commit to the `site` branch of `anton-abyzov/persi-status` (deploy key in the `PERSI_STATUS_DEPLOY_KEY` secret). Its form posts an incident update.
- `check.yml`: on pull requests, the tests, a dry run of every check and a headless check of both pages at 1440 and 390 pixels.
- `linux-install.yml`: daily.

## Local

`npm test`, `node scripts/collect.mjs --dry-run`, `node scripts/build.mjs`, then serve `dist/` or `dist-persi/`. Headless page check: `PLAYWRIGHT_MODULE=/path/to/playwright-core node scripts/ui-check.mjs <screenshot-dir>`.
