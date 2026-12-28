import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';

import { createProber, fold, RETRY_WAIT_MS, SLOW_MS } from '../scripts/collect.mjs';
import { PENDING_MS, assetState, dayLevel, emptyHistory, parseIncidentList, record, uptime } from '../public/model.mjs';

const NOW = Date.parse('2026-12-28T06:00:00Z');
const reply = (status, body = '', url = null) => (requested) => ({
  url: url ?? requested,
  status,
  ok: status >= 200 && status < 300,
  text: async () => (typeof body === 'string' ? body : JSON.stringify(body)),
  body: { cancel: async () => {} },
});

/** A prober over canned answers: `routes[url]` is one answer or a list used in order. */
function prober(routes, { tick = 5, ...options } = {}) {
  const calls = [];
  const waits = [];
  let time = 0;
  const fetch = async (url, init) => {
    calls.push({ url, init });
    const route = routes[url];
    if (route === undefined) throw new Error(`unexpected request ${url}`);
    const answer = Array.isArray(route) ? route.shift() : route;
    if (answer instanceof Error) throw answer;
    return answer(url);
  };
  const instance = createProber({
    fetch,
    sleep: async (ms) => { waits.push(ms); },
    now: () => NOW,
    clock: () => (time += tick),
    env: {},
    ...options,
  });
  return { ...instance, calls, waits };
}

const release = (minutesAgo, assets) => reply(200, {
  tag_name: 'v1.3.46',
  published_at: new Date(NOW - minutesAgo * 60000).toISOString(),
  assets: assets.map((name) => ({ name })),
});
const RELEASE_URL = 'https://api.github.com/repos/acme/app/releases/latest';

test('a redirect to another address is a partial outage; the expected one passes', async () => {
  const check = { id: 'home', name: 'Home', kind: 'http', url: 'https://old.example/', expectedUrl: 'https://new.example/', expect: '<title>New' };
  const good = prober({ 'https://old.example/': reply(200, '<title>New site', 'https://new.example/') });
  assert.equal((await good.probe(check)).level, 'operational');
  const moved = prober({ 'https://old.example/': reply(200, '<title>New site', 'https://elsewhere.example/') });
  assert.deepEqual([(await moved.probe(check)).level, (await moved.probe(check)).detail], ['partial_outage', 'Redirect reached an unexpected destination']);
  const empty = prober({ 'https://old.example/': reply(200, 'nothing here', 'https://new.example/') });
  assert.equal((await empty.probe(check)).detail, 'Page loaded without its expected content');
});

test('one server error or dropped connection is retried once after a wait', async () => {
  const check = { id: 'api', name: 'API', kind: 'http', url: 'https://api.example/' };
  const flaky = prober({ 'https://api.example/': [reply(503), reply(200, 'ok')] });
  assert.equal((await flaky.probe(check)).level, 'operational');
  assert.deepEqual(flaky.waits, [RETRY_WAIT_MS]);
  const dropped = prober({ 'https://api.example/': [new Error('socket hang up'), reply(200, 'ok')] });
  assert.equal((await dropped.probe(check)).level, 'operational');
  const down = prober({ 'https://api.example/': [reply(503), reply(503)] });
  assert.deepEqual([(await down.probe(check)).level, down.calls.length], ['major_outage', 2]);
  const gone = prober({ 'https://api.example/': [new Error('reset'), new Error('reset')] });
  assert.equal((await gone.probe(check)).detail, 'Connection failed');
  // A 404 is an answer, not a dropped connection: no retry.
  const missing = prober({ 'https://api.example/': [reply(404)] });
  assert.deepEqual([(await missing.probe(check)).level, missing.waits.length], ['major_outage', 0]);
});

test('a slow answer needs attention but is not an outage', async () => {
  const check = { id: 'api', name: 'API', kind: 'http', url: 'https://api.example/' };
  const slow = prober({ 'https://api.example/': reply(200, 'ok') }, { tick: SLOW_MS + 1 });
  const outcome = await slow.probe(check);
  assert.equal(outcome.level, 'degraded');
  assert.match(outcome.detail, /^Slow response/);
});

test('a file the newest release lacks is pending for two hours, then an outage', async () => {
  const check = { id: 'windows-feed', name: 'Windows update feed', kind: 'http', url: 'https://example/latest.yml', expect: 'version:', asset: 'latest.yml' };
  const inside = prober({ [RELEASE_URL]: release(119, ['latest-mac.yml']) }, { releaseRepo: 'acme/app' });
  const pending = await inside.probe(check);
  assert.equal(pending.level, 'pending');
  assert.match(pending.detail, /^Not attached yet: v1\.3\.46 was published 2 hr ago$/);
  // The feed itself is not requested while it is pending.
  assert.deepEqual(inside.calls.map((c) => c.url), [RELEASE_URL]);

  const past = prober({ [RELEASE_URL]: release(121, ['latest-mac.yml']) }, { releaseRepo: 'acme/app' });
  const missing = await past.probe(check);
  assert.equal(missing.level, 'major_outage');
  assert.match(missing.detail, /^Missing from the release/);

  const attached = prober({ [RELEASE_URL]: release(500, ['latest.yml']), 'https://example/latest.yml': reply(200, 'version: 1.3.46') }, { releaseRepo: 'acme/app' });
  assert.equal((await attached.probe(check)).level, 'operational');

  // When the release cannot be read, the file's own address decides.
  const blind = prober({ [RELEASE_URL]: [reply(403), reply(403)], 'https://example/latest.yml': reply(200, 'version: 1.3.46') }, { releaseRepo: 'acme/app' });
  assert.equal((await blind.probe(check)).level, 'operational');
});

test('the two-hour limit is exact and a pending file counts as up', () => {
  const at = (ms) => ({ tag: 'v1', publishedAt: new Date(NOW - ms).toISOString(), assets: ['a'] });
  assert.equal(assetState(at(PENDING_MS - 1), 'b', NOW), 'pending');
  assert.equal(assetState(at(PENDING_MS), 'b', NOW), 'missing');
  assert.equal(assetState(at(PENDING_MS), 'a', NOW), 'present');
  assert.equal(assetState(null, 'a', NOW), 'unknown');
  assert.equal(PENDING_MS, 2 * 60 * 60 * 1000);

  let history = emptyHistory();
  let incidents = [];
  for (let i = 0; i < 3; i += 1) {
    ({ history, incidents } = record(history, incidents, [{ id: 'updates', name: 'Update feeds', level: 'pending', detail: 'Not attached yet', probed: true }], NOW + i * 600000));
  }
  assert.equal(incidents.length, 0);
  assert.equal(uptime(history, 'updates', NOW), 100);
  assert.equal(dayLevel(history.days['2026-12-28'].updates.counts), 'operational');
  assert.deepEqual(history.days['2026-12-28'].updates.notes, []);
});

test('the release is read once per round, however many files depend on it', async () => {
  const instance = prober({ [RELEASE_URL]: release(10, []) }, { releaseRepo: 'acme/app' });
  const checks = ['a', 'b', 'c'].map((asset) => ({ id: asset, name: asset, kind: 'download', url: `https://example/${asset}`, asset }));
  const levels = (await Promise.all(checks.map(instance.probe))).map((r) => r.level);
  assert.deepEqual(levels, ['pending', 'pending', 'pending']);
  assert.equal(instance.calls.length, 1);
});

test('the npm label names the package that was checked', async () => {
  const persi = prober({ 'https://registry.npmjs.org/persi/latest': reply(200, { name: 'persi', version: '1.3.46' }) });
  assert.equal((await persi.probe({ id: 'latest', name: 'Latest', kind: 'npm', url: 'https://registry.npmjs.org/persi/latest' })).detail, 'persi@1.3.46');
  const unnamed = prober({ 'https://registry.npmjs.org/specweave/latest': reply(200, { version: '3.2.14' }) });
  assert.equal((await unnamed.probe({ id: 'latest', name: 'Latest', kind: 'npm', url: 'https://registry.npmjs.org/specweave/latest' })).detail, 'specweave@3.2.14');
});

test('a store that refuses the runner needs attention, never an outage', async () => {
  const check = { id: 'play', name: 'Google Play', kind: 'http', url: 'https://play.example/app', expect: 'Persi', soft: true };
  assert.equal((await prober({ 'https://play.example/app': reply(429) }).probe(check)).level, 'degraded');
  assert.equal((await prober({ 'https://play.example/app': reply(404) }).probe(check)).level, 'degraded');
  assert.equal((await prober({ 'https://play.example/app': reply(200, 'Persi') }).probe(check)).level, 'operational');
});

test('a scheduled workflow row follows its newest finished run', async () => {
  const check = { id: 'run', name: 'Daily run', kind: 'workflow', repo: 'acme/status', workflow: 'linux-install.yml' };
  const url = 'https://api.github.com/repos/acme/status/actions/workflows/linux-install.yml/runs?branch=main&status=completed&per_page=1';
  const run = (conclusion, hoursAgo) => reply(200, { workflow_runs: [{ conclusion, updated_at: new Date(NOW - hoursAgo * 3600000).toISOString() }] });
  assert.equal((await prober({ [url]: run('success', 3) }).probe(check)).level, 'operational');
  assert.equal((await prober({ [url]: run('failure', 3) }).probe(check)).level, 'partial_outage');
  assert.equal((await prober({ [url]: run('success', 40) }).probe(check)).level, 'unknown');
  assert.equal((await prober({ [url]: reply(200, { workflow_runs: [] }) }).probe(check)).level, 'unknown');
});

test('a service with one check does not repeat its name in the detail', async () => {
  const config = { services: [{ id: 'docs', name: 'Documentation', checks: [{ id: 'public', name: 'Documentation', kind: 'http', url: 'https://docs.example/' }] }] };
  const [service] = await prober({ 'https://docs.example/': reply(404) }).round(config);
  assert.equal(service.detail, 'HTTP 404');
  let state = { history: emptyHistory(), incidents: [] };
  for (let i = 0; i < 2; i += 1) {
    const folded = fold({ services: [service], previousIncidents: state.incidents, history: state.history, now: NOW + i * 600000 });
    state = { history: folded.history, incidents: folded.incidents };
  }
  assert.equal(state.incidents[0].title, 'Documentation: HTTP 404');
});

test('an incident list keeps only the listed products and treats no open incident as operational', () => {
  const feed = { products: ['Gemini'], page: 'https://status.cloud.google.com/' };
  const list = [
    { id: 'a', begin: '2026-12-28T05:00:00+00:00', severity: 'high', external_desc: 'Gemini API errors', affected_products: [{ title: 'Vertex Gemini API' }], uri: 'incidents/a' },
    { id: 'b', begin: '2026-12-28T05:00:00+00:00', severity: 'medium', external_desc: 'Storage errors', affected_products: [{ title: 'Google Cloud Storage' }] },
    { id: 'c', begin: '2026-12-20T05:00:00+00:00', end: '2026-12-20T06:00:00+00:00', severity: 'low', external_desc: 'Gemini slow', affected_products: [{ title: 'Gemini API' }] },
    { id: 'd', begin: '2026-10-01T05:00:00+00:00', end: '2026-10-01T06:00:00+00:00', severity: 'low', external_desc: 'Old', affected_products: [{ title: 'Gemini API' }] },
  ];
  const parsed = parseIncidentList(list, feed, 'google', NOW);
  assert.equal(parsed.level, 'major_outage');
  assert.deepEqual(parsed.incidents.map((i) => i.id), ['google:a', 'google:c']);
  assert.equal(parsed.incidents[0].url, 'https://status.cloud.google.com/incidents/a');
  assert.equal(parseIncidentList(list.slice(1), feed, 'google', NOW).level, 'operational');
  assert.equal(parseIncidentList(null, feed, 'google', NOW).level, 'unknown');
});

test('every Persi check points at a current address', async () => {
  const text = await readFile(new URL('../config/services.json', import.meta.url), 'utf8');
  const config = JSON.parse(text);
  assert.doesNotMatch(text, /anton-abyzov\/specwithcode|SpecWithCode-arm64/);
  const urls = config.services.flatMap((s) => (s.checks ?? []).map((c) => c.url)).filter(Boolean);
  for (const expected of [
    'https://persi.dev/docs/',
    'https://github.com/anton-abyzov/persi/releases/latest/download/Persi-arm64.dmg',
    'https://persi.dev/download/Persi-x64.exe', 'https://persi.dev/download/Persi-arm64.exe',
    'https://persi.dev/download/Persi-x86_64.AppImage', 'https://persi.dev/download/Persi-arm64.AppImage',
    'https://persi.dev/download/Persi-amd64.deb', 'https://persi.dev/download/Persi-arm64.deb',
    'https://github.com/anton-abyzov/persi/releases/latest/download/latest.yml',
    'https://github.com/anton-abyzov/persi/releases/latest/download/latest-linux.yml',
    'https://github.com/anton-abyzov/persi/releases/latest/download/latest-linux-arm64.yml',
    'https://persi.dev/download/install.sh', 'https://persi.dev/download/SHA256SUMS.asc', 'https://persi.dev/download/install.ps1',
    'https://registry.npmjs.org/persi/latest', 'https://spec-weave.com/connect/return/',
    'https://relay.spec-weave.com/.well-known/oauth-authorization-server',
  ]) assert.ok(urls.includes(expected), expected);
  const byId = new Map(config.services.map((s) => [s.id, s]));
  for (const id of ['persi-home', 'persi-download', 'persi-install']) {
    assert.ok(['vercel', 'cloudflare'].every((dep) => byId.get(id).dependsOn.includes(dep)), id);
  }
  assert.ok(byId.get('signin').dependsOn.includes('clerk'));
  assert.equal(byId.get('old-address').name, 'Old address redirect');
  for (const provider of ['github', 'copilot', 'cloudflare', 'vercel', 'clerk', 'npm', 'claude', 'openai', 'google', 'xai']) {
    assert.equal(byId.get(provider)?.group, 'dependencies', provider);
  }
  // Every file that is attached after the release names it, so the pending rule applies.
  for (const check of config.services.flatMap((s) => s.checks ?? [])) {
    if (/\.(exe|AppImage|deb|asc|ps1)$|latest(-linux(-arm64)?)?\.yml$/.test(check.url ?? '')) assert.ok(check.asset, check.url);
  }
});

test('a store listing that is gone answers with an empty list and is not passed', async () => {
  const check = { id: 'app-store', name: 'App Store', kind: 'json', url: 'https://store.example/lookup', expectKey: 'results', expectNonEmpty: 'results', emptyDetail: 'Not listed', okDetail: 'Listed', soft: true };
  const gone = await prober({ [check.url]: reply(200, { resultCount: 0, results: [] }) }).probe(check);
  assert.deepEqual([gone.level, gone.detail], ['degraded', 'Not listed']);
  assert.equal((await prober({ [check.url]: reply(200, { resultCount: 0, results: [] }) }).probe({ ...check, soft: false })).level, 'partial_outage');
  const listed = await prober({ [check.url]: reply(200, { resultCount: 1, results: [{ trackId: 1 }] }) }).probe(check);
  assert.deepEqual([listed.level, listed.detail], ['operational', 'Listed']);
  const config = JSON.parse(await readFile(new URL('../config/services.json', import.meta.url), 'utf8'));
  assert.equal(config.services.find((s) => s.id === 'stores').checks.find((c) => c.id === 'app-store').expectNonEmpty, 'results');
});

test('a workflow run with no date is not checked, never passed', async () => {
  const check = { id: 'run', name: 'Daily run', kind: 'workflow', repo: 'acme/status', workflow: 'linux-install.yml' };
  const url = 'https://api.github.com/repos/acme/status/actions/workflows/linux-install.yml/runs?branch=main&status=completed&per_page=1';
  assert.equal((await prober({ [url]: reply(200, { workflow_runs: [{ conclusion: 'success' }] }) }).probe(check)).level, 'unknown');
  assert.equal((await prober({ [url]: reply(200, { workflow_runs: [{ conclusion: 'cancelled', updated_at: new Date(NOW - 3600000).toISOString() }] }) }).probe(check)).level, 'unknown');
});

test('a provider link is an http address or the provider page, whatever the feed sends', () => {
  const feed = { products: ['Vertex'], page: 'https://status.cloud.google.com/' };
  const item = (uri) => ({ id: 'a', begin: '2026-12-28T01:00:00Z', severity: 'low', external_desc: 'x', affected_products: [{ title: 'Vertex AI' }], uri });
  const url = (uri) => parseIncidentList([item(uri)], feed, 'google', NOW).incidents[0].url;
  assert.equal(url('incidents/abc'), 'https://status.cloud.google.com/incidents/abc');
  assert.equal(url('javascript:alert(1)'), feed.page);
  assert.equal(url('http://[bad'), feed.page);
  assert.equal(url(undefined), feed.page);
});

test('one failed check among pending ones is still capped at Needs attention', () => {
  assert.equal(dayLevel({ pending: 12, major_outage: 1 }), 'degraded');
  assert.equal(dayLevel({ pending: 12, major_outage: 2 }), 'major_outage');
});
