import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';

import { SITES, renderPage, siteData } from '../scripts/build.mjs';
import { feedEntries } from '../scripts/feed.mjs';
import { correct } from '../scripts/correct-history.mjs';
import { parseIncident } from '../scripts/incidents.mjs';

const config = JSON.parse(await readFile(new URL('../config/services.json', import.meta.url), 'utf8'));
const template = await readFile(new URL('../public/index.html', import.meta.url), 'utf8');
const NOW = '2026-12-28T06:00:00.000Z';
const BANNED = /SpecWithCode|SpecWeave Studio|SpecWeave Status|formerly|vskill|verified-skill|SpecWeave/;

/** A round in which everything is up, as the collector would store it. */
function input(overrides = {}) {
  const services = config.services.map((s) => ({
    id: s.id,
    name: s.name,
    level: overrides[s.id] ?? 'operational',
    detail: 'ok',
    components: (s.checks ?? []).map((c) => ({ id: c.id, name: c.name, level: 'operational', detail: 'ok', ms: 100 })),
  }));
  const written = parseIncident('---\ntitle: Sign-in was failing\nservices: signin\nlevel: outage\n---\n\n## 2026-12-27 10:00 UTC - Investigating\nLooking <b>into</b> it & more.\n\n## 2026-12-27 11:00 UTC - Resolved\nFixed.\n', '2026-12-27-sign-in.md');
  const probe = (serviceId, extra = {}) => ({ id: `probe:${serviceId}:1`, serviceId, title: `${serviceId}: HTTP 500`, level: 'major_outage', stage: 'resolved', origin: 'probe', startedAt: '2026-12-26T10:00:00.000Z', updatedAt: '2026-12-26T10:30:00.000Z', resolvedAt: '2026-12-26T10:30:00.000Z', url: null, ...extra });
  return {
    config,
    status: { schemaVersion: 1, generatedAt: NOW, level: 'degraded', services },
    history: { schemaVersion: 1, days: { '2026-12-27': Object.fromEntries(config.services.map((s) => [s.id, { counts: { operational: 140 }, notes: [] }])) }, streaks: Object.fromEntries(config.services.map((s) => [s.id, { level: 'operational', count: 3, since: 1 }])) },
    incidents: { schemaVersion: 1, incidents: [
      probe('connect'),
      probe('vskill-api'),
      probe('crawl-workers', { resolvedAt: null, stage: 'identified' }),
      probe('updates', { id: 'probe:updates:2', resolvedAt: null, stage: 'investigating', startedAt: '2026-12-28T05:40:00.000Z' }),
      { ...probe('github'), id: 'github:abc', origin: 'upstream', title: 'Pages builds delayed' },
      { ...probe('persi-home'), id: 'probe:persi-home:9', title: 'Monitoring error, service was up: the Website check expected an old address', corrected: 'monitoring-error' },
      written,
    ] },
  };
}

test('the Persi page holds Persi and its providers only, under the Persi name', () => {
  const data = siteData(SITES.persi, input({ 'crawl-workers': 'major_outage', cloudflare: 'degraded', updates: 'pending' }));
  assert.deepEqual(data.services.groups.map((g) => g.id), ['persi', 'dependencies']);
  const ids = data.services.services.map((s) => s.id);
  for (const id of ['vskill-platform', 'vskill-api', 'vskill-registry', 'crawl-workers', 'npm-package', 'plugin', 'website']) assert.equal(ids.includes(id), false, id);
  for (const id of ['connect', 'signin', 'updates', 'downloads-windows', 'downloads-linux', 'persi-npm', 'old-address', 'github', 'copilot', 'cloudflare', 'vercel', 'clerk', 'npm', 'claude', 'openai', 'google', 'xai']) assert.ok(ids.includes(id), id);
  assert.deepEqual(data.status.services.map((s) => s.id), ids.filter((id) => data.status.services.some((s) => s.id === id)));
  assert.equal(data.status.services.length, ids.length);
  assert.deepEqual(Object.keys(data.history.days['2026-12-27']).sort(), [...ids].sort());
  assert.deepEqual(Object.keys(data.history.streaks).sort(), [...ids].sort());
  assert.deepEqual(data.incidents.incidents.map((i) => i.serviceId).sort(), ['connect', 'github', 'persi-home', 'signin', 'updates']);

  // Every label a reader sees: names, descriptions, details, titles, notes, the feed and the page itself.
  const page = renderPage(template, SITES.persi);
  const labels = JSON.stringify([data.services, data.status, data.incidents, Object.values(data.history.days)]) + data.feed + page.replace(/<script[\s\S]*?<\/script>/g, '');
  const visible = labels.replace(/https?:\/\/[^\s"'<>)]+/g, '').replace(/"id":"[^"]+"/g, '');
  assert.doesNotMatch(visible, BANNED);
  assert.match(page, /<title>Persi Status<\/title>/);
  assert.match(page, /data-base=""/);
  assert.match(page, /href="feed\.xml"/);
  assert.doesNotMatch(page, /\{\{/);
  assert.doesNotMatch(page, /1 minute|every minute/i);
  assert.match(page, /about every 10 minutes/);
});

test('status.json follows the documented format and judges Persi alone', () => {
  // A vskill outage and a provider's trouble do not move Persi's level; a pending release file is up.
  const calm = siteData(SITES.persi, input({ 'crawl-workers': 'major_outage', cloudflare: 'degraded', updates: 'pending' })).status;
  assert.deepEqual(Object.keys(calm), ['schemaVersion', 'generatedAt', 'staleAfterSeconds', 'page', 'level', 'services', 'incidents']);
  assert.deepEqual([calm.schemaVersion, calm.generatedAt, calm.staleAfterSeconds, calm.page, calm.level], [2, NOW, 2700, 'https://status.persi.dev/', 'operational']);
  for (const service of calm.services) {
    assert.deepEqual(Object.keys(service).sort(), ['components', 'detail', 'group', 'id', 'level', 'name']);
    assert.ok(['persi', 'dependencies'].includes(service.group));
    assert.doesNotMatch(service.id, /specwithcode|studio/i);
  }
  assert.equal(calm.services.find((s) => s.id === 'updates').level, 'pending');
  // Open incidents only, without the long text.
  assert.deepEqual(calm.incidents.map((i) => i.id), ['probe:updates:2']);
  assert.equal('updates' in calm.incidents[0], false);
  assert.equal(siteData(SITES.persi, input({ connect: 'major_outage' })).status.level, 'major_outage');
  assert.equal(siteData(SITES.persi, input({ stores: 'degraded' })).status.level, 'degraded');
  // A Persi row that could not be checked shows in the level, as it does in the page's headline; a provider's does not.
  assert.equal(siteData(SITES.persi, input({ connect: 'unknown' })).status.level, 'unknown');
  assert.equal(siteData(SITES.persi, input({ github: 'unknown' })).status.level, 'operational');
  for (const id of config.services.filter((s) => s.group === 'persi').flatMap((s) => [s.id, ...s.checks.map((c) => c.id)])) assert.doesNotMatch(id, /specwithcode|studio/i, id);
  assert.equal(siteData(SITES.persi, { ...input(), status: null }).status, null);
});

test('the feed is valid Atom with an entry per update and escaped text', () => {
  const data = siteData(SITES.persi, input());
  const feed = data.feed;
  assert.match(feed, /^<\?xml version="1\.0" encoding="utf-8"\?>\n<feed xmlns="http:\/\/www\.w3\.org\/2005\/Atom">/);
  for (const tag of ['<title>Persi Status</title>', '<id>https://status.persi.dev/</id>', '<link rel="self" type="application/atom+xml" href="https://status.persi.dev/feed.xml"/>', '<updated>2026-12-28T05:40:00.000Z</updated>']) assert.ok(feed.includes(tag), tag);
  const entries = feed.split('<entry>').slice(1);
  // Written: 2 updates. Automatic: connect start and end, updates start. Upstream and monitoring errors stay out.
  assert.equal(entries.length, 5);
  for (const entry of entries) for (const tag of ['<id>', '<title>', '<updated>', '<content type="text">']) assert.ok(entry.includes(tag), tag);
  const ids = entries.map((e) => /<id>(.*?)<\/id>/.exec(e)[1]);
  assert.equal(new Set(ids).size, 5);
  // A valid address: one "#", and every part after it legal in a fragment.
  for (const id of ids) assert.match(id, /^https:\/\/status\.persi\.dev\/#[A-Za-z0-9:\/._-]+$/, id);
  assert.ok(feed.includes('Looking &lt;b&gt;into&lt;/b&gt; it &amp; more.'));
  assert.doesNotMatch(feed, /<b>|Pages builds delayed|Monitoring error/);
  // Well formed: every tag that opens also closes, in order.
  const stack = [];
  for (const [, close, name, selfClosing] of feed.replace(/<\?xml.*?\?>/, '').matchAll(/<(\/?)([a-z]+)[^>]*?(\/?)>/g)) {
    if (selfClosing) continue;
    if (close) assert.equal(stack.pop(), name); else stack.push(name);
  }
  assert.deepEqual(stack, []);
  assert.deepEqual(feedEntries(data.incidents.incidents, new Map()).map((e) => e.at), [...feedEntries(data.incidents.incidents, new Map()).map((e) => e.at)].sort().reverse());
});

test('the older page keeps vskill and the SpecWeave CLI and points to the Persi page', () => {
  const data = siteData(SITES.specweave, input());
  const page = renderPage(template, SITES.specweave);
  assert.match(page, /<title>SpecWeave Status<\/title>/);
  assert.match(page, /data-base="data\/"/);
  assert.match(page, /href="data\/status\.json"/);
  assert.match(page, /<p class="notice">Looking for Persi\? Its status has its own page: <a href="https:\/\/status\.persi\.dev\/">status\.persi\.dev<\/a>\.<\/p>/);
  assert.deepEqual(data.services.groups.map((g) => g.id), ['vskill', 'specweave', 'dependencies']);
  assert.deepEqual(data.services.services.map((s) => s.id), ['vskill-platform', 'vskill-api', 'vskill-registry', 'crawl-workers', 'website', 'npm-package', 'plugin', 'github', 'cloudflare', 'npm', 'claude', 'openai']);
  assert.deepEqual(data.status.services.map((s) => s.id), data.services.services.map((s) => s.id));
  assert.equal(data.incidents.incidents.some((i) => ['connect', 'signin', 'updates', 'persi-home'].includes(i.serviceId)), false);
  assert.deepEqual(Object.keys(data.history.days['2026-12-27']).sort(), data.services.services.map((s) => s.id).sort());
  assert.deepEqual(data.services.services.find((s) => s.id === 'claude').usedBy, ['SpecWeave in Claude Code']);
  // A Persi outage no longer moves this page's level; a crawl worker outage does.
  assert.equal(siteData(SITES.specweave, input({ connect: 'major_outage' })).status.level, 'operational');
  assert.equal(siteData(SITES.specweave, input({ 'crawl-workers': 'major_outage' })).status.level, 'major_outage');
});

test('the stored record builds a Persi page with no old name in any label', async () => {
  const read = async (name) => JSON.parse(await readFile(new URL(`../data/${name}.json`, import.meta.url), 'utf8'));
  let history;
  let stored;
  try { [history, stored] = [await read('history'), await read('incidents')]; } catch { return; }
  const fixed = correct({ history, incidents: stored.incidents });
  const data = siteData(SITES.persi, { ...input(), history: fixed.history, incidents: { incidents: fixed.incidents } });
  // Providers word their own incidents: only our services' records are ours to keep clean.
  const own = new Set(data.services.services.filter((s) => s.group !== 'dependencies').map((s) => s.id));
  const days = Object.values(data.history.days).map((day) => Object.entries(day).filter(([id]) => own.has(id)));
  const text = JSON.stringify([data.incidents.incidents.filter((i) => i.origin !== 'upstream'), days]) + data.feed;
  assert.doesNotMatch(text.replace(/https?:\/\/[^\s"'<>)]+/g, '').replace(/"id":"[^"]+"/g, ''), /SpecWithCode|SpecWeave Studio|SpecWeave Status|formerly/);
});
