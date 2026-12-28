// Headless check of both built pages, in light and dark, at 1440 and 390
// pixels wide, with a synthetic 90-day scenario. Needs playwright-core: set
// PLAYWRIGHT_MODULE to its path. Run `node scripts/build.mjs` first.
// Usage: node scripts/ui-check.mjs <screenshot-dir>
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { cp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join, resolve, sep } from 'node:path';
import { emptyHistory, record } from '../public/model.mjs';
import { SITES, siteData } from './build.mjs';
import { parseIncident } from './incidents.mjs';

process.env.PWDEBUG = '0';
process.env.PLAYWRIGHT_HTML_OPEN = 'never';
const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT_MODULE ?? 'playwright-core');
const output = resolve(process.argv[2] ?? '.artifacts/ui');
await mkdir(output, { recursive: true });

const config = JSON.parse(await readFile('config/services.json', 'utf8'));
const NOW = Date.now();
const TODAY = Math.floor(NOW / 86400000) * 86400000;
const iso = (ms) => new Date(ms).toISOString();
const heading = (ms, stage) => `## ${iso(ms).slice(0, 16).replace('T', ' ')} UTC - ${stage}`;

// Scenario: GitHub is degraded upstream now. The Connect relay had an outage 12
// days ago; the macOS download failed one check 40 days ago; 20 days ago the
// website check failed for a monitoring error that has since been corrected.
// One written incident on sign-in went through all four stages yesterday.
let history = emptyHistory();
let incidents = [];
for (let day = 89; day >= 0; day -= 1) {
  for (let check = 0; check < 6; check += 1) {
    // Past days sit at noon UTC and today's checks never cross midnight, so the run passes at any hour.
    const at = day > 0
      ? TODAY + 12 * 3600000 - day * 86400000 + check * 600000
      : Math.max(TODAY + check, NOW - (5 - check) * 60000);
    const results = config.services.map((s) => {
      let level = 'operational';
      if (s.id === 'connect' && day === 12 && check < 3) level = 'major_outage';
      if (s.id === 'crawl-workers' && day === 12 && check < 3) level = 'major_outage';
      if (s.id === 'github' && day === 0) level = 'degraded';
      if (s.id === 'downloads' && day === 40 && check === 2) level = 'partial_outage';
      if (s.id === 'updates' && day === 0) level = 'pending';
      const detail = { operational: 'ok', pending: 'Windows update feed: Not attached yet: v9.9.9 was published 20 min ago' }[level]
        ?? (s.feed ? 'Pages: degraded performance' : 'Relay: Connection failed');
      return { id: s.id, name: s.name, level, detail, probed: !s.feed };
    });
    ({ history, incidents } = record(history, incidents, results, at));
  }
}
const corrected = iso(NOW - 20 * 86400000).slice(0, 10);
history.days[corrected]['persi-home'] = { counts: { operational: 6 }, corrected: 4, notes: ['Monitoring error, service was up: the check expected an old address'] };
incidents.push({ id: 'github:x', serviceId: 'github', title: 'Delays in GitHub Pages builds', level: 'degraded', stage: 'identified', origin: 'upstream', startedAt: iso(NOW - 3600000), updatedAt: iso(NOW - 600000), resolvedAt: null, url: 'https://www.githubstatus.com' });
const start = NOW - 26 * 3600000;
incidents.push(parseIncident([
  '---', 'title: Sign-in was failing for new accounts', 'services: signin, connect', 'level: outage', '---', '',
  heading(start, 'Investigating'), 'New accounts cannot finish sign-in.', 'Still works: existing sessions.', '',
  heading(start + 900000, 'Identified'), 'The sign-in provider rejects our callback.', '',
  heading(start + 2400000, 'Monitoring'), 'A fix is live.', '',
  heading(start + 5400000, 'Resolved'), 'Sign-in works again. What to do: nothing.', '',
].join('\n'), `${iso(start).slice(0, 10)}-sign-in-failing.md`));

const status = {
  schemaVersion: 1,
  generatedAt: iso(NOW - 4 * 60000),
  level: 'degraded',
  services: config.services.map((s) => ({
    id: s.id,
    name: s.name,
    level: s.id === 'github' ? 'degraded' : s.id === 'updates' ? 'pending' : 'operational',
    detail: s.id === 'github' ? 'Delays in GitHub Pages builds' : s.id === 'updates' ? 'Windows update feed: Not attached yet: v9.9.9 was published 20 min ago' : 'All checks passing',
    components: s.feed
      ? s.feed.kind === 'statuspage' ? s.feed.components.map((name) => ({ id: name.toLowerCase(), name, level: s.id === 'github' && name === 'Pages' ? 'degraded' : 'operational', detail: null })) : []
      : s.checks.map((c) => ({ id: c.id, name: c.name, level: 'operational', detail: 'Responding in 120 ms', ms: 120 })),
  })),
};

const EXPECT = {
  persi: { title: 'Persi Status', groups: ['persi', 'dependencies'], own: 'connect', absent: ['vskill-api', 'crawl-workers', 'npm-package', 'plugin'], githubUsedBy: /Persi downloads and updates/ },
  specweave: { title: 'SpecWeave Status', groups: SITES.specweave.groups, own: SITES.specweave.groups.includes('persi') ? 'connect' : 'crawl-workers', absent: [], githubUsedBy: /spec-weave\.com \(GitHub Pages\)/ },
};
const BANNED = /SpecWithCode|SpecWeave Studio|SpecWeave Status|formerly|vskill|SpecWeave/;

const types = { '.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css', '.html': 'text/html', '.json': 'application/json', '.svg': 'image/svg+xml', '.xml': 'application/atom+xml' };
function serve(root) {
  const server = createServer(async (req, res) => {
    try {
      const path = new URL(req.url, 'http://x').pathname;
      const file = resolve(root, `.${path === '/' ? '/index.html' : path}`);
      if (!file.startsWith(root + sep)) return res.writeHead(403).end();
      res.writeHead(200, { 'content-type': types[file.slice(file.lastIndexOf('.'))] ?? 'application/octet-stream' }).end(await readFile(file));
    } catch { res.writeHead(404).end(); }
  });
  return new Promise((done) => server.listen(0, '127.0.0.1', () => done(server)));
}

const browser = await chromium.launch({ headless: true, ...(process.env.CHROMIUM_EXECUTABLE ? { executablePath: process.env.CHROMIUM_EXECUTABLE } : {}) });
const errors = [];
const servers = [];
try {
  for (const [key, site] of Object.entries(SITES)) {
    const expect = EXPECT[key];
    const root = resolve(`.artifacts/site-${key}`);
    await rm(root, { recursive: true, force: true });
    await cp(site.out, root, { recursive: true });
    const data = siteData(site, { config, status, history, incidents: { incidents } });
    const dataDir = join(root, site.dataBase);
    for (const name of ['services', 'status', 'history', 'incidents']) await writeFile(join(dataDir, `${name}.json`), JSON.stringify(data[name]));
    await writeFile(join(root, 'feed.xml'), data.feed);
    const server = await serve(root);
    servers.push(server);
    const origin = `http://127.0.0.1:${server.address().port}`;
    const open = async (context) => {
      const page = await context.newPage();
      page.on('pageerror', (e) => errors.push(`${key}: ${e}`));
      page.on('console', (m) => m.type() === 'error' && errors.push(`${key}: ${m.text()}`));
      await page.route('**/*', (route) => (route.request().url().startsWith(origin) ? route.continue() : route.abort()));
      await page.goto(origin);
      await page.locator('#main[aria-busy="false"]').waitFor();
      return page;
    };
    const own = `[data-service-id="${expect.own}"]`;

    for (const theme of ['light', 'dark']) {
      const context = await browser.newContext({ colorScheme: theme, viewport: { width: 1440, height: 1300 }, reducedMotion: 'reduce' });
      const page = await open(context);
      assert.equal(await page.title(), expect.title);
      assert.equal(await page.locator('html').getAttribute('data-theme'), theme);
      assert.equal(await page.locator('#banner').getAttribute('data-level'), 'degraded');
      assert.match(await page.locator('#banner-title').textContent(), /Our services are operational/);
      assert.deepEqual(await page.locator('section.card[data-group-id]').evaluateAll((n) => n.map((x) => x.dataset.groupId)), expect.groups);
      for (const id of expect.absent) assert.equal(await page.locator(`[data-service-id="${id}"]`).count(), 0, id);
      assert.equal(await page.locator(`${own} .bar`).count(), 90);
      assert.equal(await page.locator(`${own} .bar`).nth(77).getAttribute('data-level'), 'major_outage');
      if (site.notice) assert.match(await page.locator('.notice').innerText(), /status\.persi\.dev/);
      assert.match(await page.locator('#incidents').textContent(), /Delays in GitHub Pages builds/);
      assert.equal(await page.locator('link[rel="alternate"][type="application/atom+xml"]').getAttribute('href'), 'feed.xml');
      assert.equal((await page.request.get(`${origin}/feed.xml`)).status(), 200);
      assert.match(await page.locator('.footnote').textContent(), /about every 10 minutes/);
      assert.doesNotMatch(await page.locator('body').innerText(), /1 minute|every minute/i);

      // Past incidents start collapsed, grouped by day.
      const past = page.locator('#past');
      assert.equal(await past.locator('.past-day').count(), 0);
      assert.doesNotMatch(await past.textContent(), /null|undefined/);
      await past.locator('.group-head').click();
      for (const toggle of await past.locator('.day-toggle').all()) await toggle.click();
      assert.match(await past.textContent(), /Connection failed/);
      if (key === 'persi' || SITES.specweave.groups.includes('persi')) {
        // The written incident shows its four updates, newest first, with its text.
        const written = past.locator('[data-incident-id^="written:"]');
        assert.equal(await written.count(), 1);
        assert.deepEqual(await written.locator('.update-stage').allTextContents(), ['Resolved', 'Monitoring', 'Identified', 'Investigating']);
        assert.match(await written.textContent(), /Sign-in, Connect relay · Written by us/);
        assert.match(await written.locator('.update-body').last().innerText(), /New accounts cannot finish sign-in\.\nStill works: existing sessions\./);
        // A release file still being attached is up and says so; the corrected day is marked and explained.
        assert.equal(await page.locator('[data-service-id="updates"] .service-head .chip').textContent(), 'Pending release');
        assert.match(await page.locator('[data-service-id="persi-home"] .bar-uptime').textContent(), /^100% uptime$/);
        assert.equal(await page.locator('[data-service-id="persi-home"] .bar[data-corrected]').count(), 1);
        await page.locator('[data-service-id="persi-home"] .bar[data-corrected]').hover();
        assert.match(await page.locator('#day-popover').textContent(), /4 of them first failed because of a monitoring error\. The service was up/);
      }
      if (key === 'persi') assert.doesNotMatch(await page.locator('body').innerText(), BANNED);

      // Providers start collapsed; GitHub is degraded, so it opens with components, dependents and source.
      assert.equal(await page.locator('[data-service-id="github"]').count(), 0);
      await page.locator('[data-group-id="dependencies"] .group-head').click();
      const githubRow = page.locator('[data-service-id="github"]');
      assert.equal(await githubRow.count(), 1);
      assert.match(await githubRow.textContent(), expect.githubUsedBy);
      assert.match(await githubRow.textContent(), /githubstatus\.com/);
      if (key === 'persi') assert.doesNotMatch(await page.locator('body').innerText(), BANNED);
      await page.mouse.move(0, 0);
      await page.screenshot({ path: join(output, `${key}-${theme}-1440.png`), fullPage: true });

      await page.locator(`${own} .service-toggle`).click();
      await page.locator(`${own} .bar`).nth(77).hover();
      const popover = page.locator('#day-popover');
      assert.match(await popover.textContent(), /3 of 6 checks found a problem/);
      assert.match(await popover.textContent(), /Related incidents/);
      await page.screenshot({ path: join(output, `${key}-${theme}-1440-hover.png`) });
      const desktopUptime = await page.locator(`${own} .bar-uptime`).textContent();
      const desktopDownloads = key === 'specweave' && !SITES.specweave.groups.includes('persi') ? null : await page.locator('[data-service-id="downloads"] .bar-uptime').textContent();
      await context.close();

      const phone = await browser.newContext({ colorScheme: theme, viewport: { width: 390, height: 1400 }, reducedMotion: 'reduce' });
      const mobile = await open(phone);
      // The same 90 days on a phone, in 30 wider bars, with the same uptime figure.
      assert.equal(await mobile.locator(`${own} .bar`).count(), 30);
      assert.match(await mobile.locator(`${own} .bar-labels`).textContent(), /^90 days ago/);
      assert.equal(await mobile.locator(`${own} .bar-uptime`).textContent(), desktopUptime);
      assert.equal(await mobile.locator(`${own} .bar`).nth(25).getAttribute('data-level'), 'major_outage');
      if (desktopDownloads) {
        assert.equal(await mobile.locator('[data-service-id="downloads"] .bar-uptime').textContent(), desktopDownloads);
        assert.doesNotMatch(desktopDownloads, /^100%/);
      }
      assert.ok(await mobile.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'no horizontal scroll on phones');
      await mobile.locator('#past .group-head').click();
      for (const toggle of await mobile.locator('#past .day-toggle').all()) await toggle.click();
      assert.ok(await mobile.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'no horizontal scroll with incidents open');
      await mobile.screenshot({ path: join(output, `${key}-${theme}-390.png`), fullPage: true });
      await phone.close();
    }

    // Data older than its limit is not shown as current.
    const staleStatus = { ...data.status, generatedAt: iso(NOW - 46 * 60000) };
    await writeFile(join(dataDir, 'status.json'), JSON.stringify(staleStatus));
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await open(context);
    assert.equal(await page.locator('#banner').getAttribute('data-level'), 'unknown');
    assert.equal(await page.locator('#banner-title').textContent(), 'Current status unavailable');
    await page.screenshot({ path: join(output, `${key}-stale-1440.png`) });
    await context.close();
  }
  assert.deepEqual(errors, []);
  console.log(`ui-check passed; screenshots in ${output}`);
} finally {
  await browser.close();
  for (const server of servers) server.close();
}
