import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';

import { dayLevel, emptyHistory, headline, parseStatuspage, record, rollup, serviceDays, uptime } from '../public/model.mjs';

const NOW = Date.parse('2026-10-16T15:00:00Z');
const DAY = 86400000;
const result = (level, id = 'website') => ({ id, name: 'spec-weave.com', level, detail: level === 'operational' ? 'ok' : 'Connection failed', probed: true });

test('config is valid and every dependency it names exists', async () => {
  const config = JSON.parse(await readFile(new URL('../config/services.json', import.meta.url), 'utf8'));
  const ids = new Set(config.services.map((s) => s.id));
  const groups = new Set(config.groups.map((g) => g.id));
  assert.equal(ids.size, config.services.length);
  for (const service of config.services) {
    assert.ok(groups.has(service.group), service.id);
    assert.ok(service.feed || service.checks?.length, service.id);
    const usedBy = Array.isArray(service.usedBy) ? [service.usedBy] : Object.values(service.usedBy ?? {});
    assert.ok(usedBy.length && usedBy.every((list) => list.length), service.id);
    for (const dep of service.dependsOn ?? []) assert.ok(ids.has(dep), `${service.id} -> ${dep}`);
  }
});

test('reads Statuspage components and only incidents on tracked components', () => {
  const feed = { components: ['Pages', 'Actions'], page: 'https://www.githubstatus.com' };
  const parsed = parseStatuspage({
    components: [
      { id: 'a', name: 'Pages', status: 'degraded_performance' },
      { id: 'b', name: 'Actions', status: 'operational' },
      { id: 'c', name: 'Copilot', status: 'major_outage' },
    ],
    incidents: [
      { id: '1', name: 'Pages builds delayed', status: 'identified', impact: 'minor', started_at: '2026-10-16T14:00:00Z', shortlink: 'https://stspg.io/1', components: [{ id: 'a' }] },
      { id: '2', name: 'Copilot down', status: 'investigating', impact: 'critical', started_at: '2026-10-16T14:00:00Z', components: [{ id: 'c' }] },
    ],
  }, feed, 'github');
  assert.deepEqual(parsed.components.map((c) => [c.name, c.level]), [['Pages', 'degraded'], ['Actions', 'operational']]);
  assert.equal(parsed.level, 'degraded');
  assert.deepEqual(parsed.incidents.map((i) => i.title), ['Pages builds delayed']);
  assert.equal(parseStatuspage(null, feed, 'github').level, 'unknown');
});

test('ignoreUnlisted drops incidents that name no component', () => {
  const json = { components: [{ id: 'a', name: 'CDN/Cache', status: 'operational' }], incidents: [{ id: '9', name: 'Regional issue', status: 'investigating', impact: 'minor', started_at: '2026-10-16T14:00:00Z', components: [] }] };
  assert.equal(parseStatuspage(json, { components: ['CDN/Cache'], ignoreUnlisted: true }, 'cloudflare').incidents.length, 0);
  assert.equal(parseStatuspage(json, { components: ['CDN/Cache'] }, 'cloudflare').incidents.length, 1);
});

test('opens an incident after two failed checks and resolves after two healthy ones', () => {
  let history = emptyHistory();
  let incidents = [];
  const step = (level, at) => ({ history, incidents } = record(history, incidents, [result(level)], at));
  step('major_outage', NOW);
  assert.equal(incidents.length, 0);
  step('major_outage', NOW + 600000);
  assert.equal(incidents.length, 1);
  assert.equal(incidents[0].startedAt, new Date(NOW).toISOString());
  step('operational', NOW + 1200000);
  assert.equal(incidents[0].stage, 'monitoring');
  step('operational', NOW + 1800000);
  assert.equal(incidents[0].stage, 'resolved');
  const today = serviceDays(history, 'website', NOW).at(-1);
  assert.deepEqual([today.level, today.checks, today.failures], ['major_outage', 4, 2]);
  assert.equal(uptime(history, 'website', NOW), 50);
});

test('a single failed check among many is capped at Needs attention; old days drop', () => {
  assert.equal(dayLevel({ operational: 140, major_outage: 1 }), 'degraded');
  assert.equal(dayLevel({ operational: 140, major_outage: 2 }), 'major_outage');
  assert.equal(dayLevel({}), 'unknown');
  let { history } = record(emptyHistory(), [], [result('operational')], NOW - 120 * DAY);
  ({ history } = record(history, [], [result('operational')], NOW));
  assert.deepEqual(Object.keys(history.days), ['2026-10-16']);
  assert.equal(serviceDays(history, 'website', NOW).length, 90);
});

test('banner separates our services from upstream trouble', () => {
  const groups = [{ id: 'specweave' }, { id: 'dependencies' }];
  assert.equal(headline([{ name: 'Site', group: 'specweave', level: 'operational' }], groups).title, 'All systems operational');
  const upstream = headline([{ name: 'Site', group: 'specweave', level: 'operational' }, { name: 'GitHub', group: 'dependencies', level: 'degraded' }], groups);
  assert.equal(upstream.title, 'Our services are operational');
  const own = headline([{ name: 'Site', group: 'specweave', level: 'major_outage' }], groups);
  assert.equal(own.title, '1 service needs attention');
  const unknown = { name: 'Crawl workers', group: 'specweave', level: 'unknown' };
  assert.equal(headline([unknown], groups).level, 'unknown');
  assert.equal(headline([unknown, { name: 'GitHub', group: 'dependencies', level: 'degraded' }], groups).title, '1 service needs attention');
  assert.equal(rollup(['operational', 'unknown']), 'unknown');
});

test('daily history distinguishes unknown results from observed checks', () => {
  const { history } = record(emptyHistory(), [], [result('unknown')], NOW);
  const day = serviceDays(history, 'website', NOW).at(-1);
  assert.equal(day.level, 'unknown');
  assert.equal(day.unknown, day.checks);
  assert.equal(uptime(history, 'website', NOW), null);
});

test('the public config names no raw worker addresses', async () => {
  const text = await readFile(new URL('../config/services.json', import.meta.url), 'utf8');
  assert.doesNotMatch(text, /\b\d{1,3}(\.\d{1,3}){3}\b/);
});

// --- Corrections to the stored record (scripts/correct-history.mjs) ---
const { correct, verify, MONITORING_ERROR } = await import('../scripts/correct-history.mjs');
const { fold } = await import('../scripts/collect.mjs');

function decemberRecord() {
  const stale = (name) => [`${name}: Redirect reached an unexpected destination`];
  const days = {
    '2026-12-09': { 'persi-home': { counts: { operational: 140 }, notes: [] } },
    '2026-12-12': {
      'persi-home': { counts: { partial_outage: 121 }, notes: stale('Persi · persi.dev') },
      'specwithcode-home': { counts: { partial_outage: 121 }, notes: stale('SpecWithCode · specwithcode.com') },
      'persi-download': { counts: { partial_outage: 121 }, notes: stale('Persi download page') },
      'persi-install': { counts: { major_outage: 121 }, notes: ['Persi install script: HTTP 404'] },
      connect: { counts: { operational: 120, partial_outage: 1 }, notes: ['Relay: HTTP 500'] },
    },
    '2026-12-18': {
      'persi-install': { counts: { major_outage: 94, partial_outage: 43 }, notes: ['Persi install script: HTTP 404', ...stale('Persi install script')] },
    },
    '2026-12-24': {
      'persi-home': { counts: { partial_outage: 88, operational: 50 }, notes: stale('Persi · persi.dev') },
      'specwithcode-home': { counts: { partial_outage: 88, operational: 50 }, notes: stale('SpecWithCode · specwithcode.com') },
    },
    '2026-12-27': { 'specwithcode-home': { counts: { operational: 138 }, notes: [] } },
  };
  const probe = (serviceId, stamp, startedAt, title, level) => ({ id: `probe:${serviceId}:${stamp}`, serviceId, title, level, stage: 'resolved', origin: 'probe', startedAt, updatedAt: '2026-12-24T15:59:11.207Z', resolvedAt: '2026-12-24T15:59:11.207Z', url: null });
  const incidents = [
    probe('persi-home', 1796886016217, '2026-12-10T06:42:04.671Z', 'Persi · persi.dev: Persi · persi.dev: Redirect reached an unexpected destination', 'partial_outage'),
    probe('persi-install', 1796886016217, '2026-12-10T06:42:04.671Z', 'Persi install script: Persi install script: HTTP 404', 'major_outage'),
    probe('specwithcode-home', 1796946805689, '2026-12-10T23:43:14.618Z', 'SpecWithCode · specwithcode.com: SpecWithCode · specwithcode.com: Redirect reached an unexpected destination', 'partial_outage'),
    probe('persi-download', 1796946805689, '2026-12-10T23:43:14.618Z', 'Persi download page: Persi download page: Redirect reached an unexpected destination', 'partial_outage'),
    { ...probe('connect', 1, '2026-12-12T03:00:00.000Z', 'Relay: HTTP 500', 'partial_outage') },
  ];
  const streaks = { 'specwithcode-home': { level: 'operational', count: 490, since: Date.parse('2026-12-24T15:59:11Z') }, 'persi-home': { level: 'operational', count: 490, since: 1 } };
  return { history: { schemaVersion: 1, days, streaks }, incidents };
}

test('the December monitoring error leaves uptime and is labelled; the real outage stays', () => {
  const before = decemberRecord();
  assert.ok(verify(before).length > 0);
  const fixed = correct(before);
  assert.equal(fixed.changed, true);
  assert.deepEqual(verify(fixed), []);

  const day = fixed.history.days['2026-12-12'];
  assert.deepEqual(day['persi-home'], { counts: { operational: 121 }, corrected: 121, notes: [`${MONITORING_ERROR}: the check expected an old address`] });
  assert.equal(day['specwithcode-home'], undefined);
  assert.equal(day['old-address'].corrected, 121);
  // The install script outage is real and untouched; so is an unrelated failure in the same window.
  assert.deepEqual(day['persi-install'], before.history.days['2026-12-12']['persi-install']);
  assert.deepEqual(day.connect, before.history.days['2026-12-12'].connect);
  // December 18: the 404 part stays, the stale-address part is corrected.
  assert.deepEqual(fixed.history.days['2026-12-18']['persi-install'].counts, { major_outage: 94, operational: 43 });
  assert.deepEqual(fixed.history.days['2026-12-18']['persi-install'].notes, ['Persi install script: HTTP 404', `${MONITORING_ERROR}: the check expected an old address`]);

  const at = Date.parse('2026-12-28T06:00:00Z');
  assert.equal(uptime(fixed.history, 'persi-home', at), 100);
  assert.equal(uptime(fixed.history, 'old-address', at), 100);
  assert.ok(uptime(fixed.history, 'persi-install', at) < 20);
  assert.equal(serviceDays(fixed.history, 'persi-home', at).find((d) => d.date === '2026-12-12').corrected, 121);

  const byService = Object.fromEntries(fixed.incidents.map((i) => [i.serviceId, i]));
  assert.equal(byService['old-address'].id, 'probe:old-address:1796946805689');
  for (const id of ['persi-home', 'old-address', 'persi-download']) {
    assert.match(byService[id].title, /^Monitoring error, service was up: the .+ check expected an old address$/);
    assert.doesNotMatch(byService[id].title, /SpecWithCode/);
  }
  assert.equal(byService['persi-install'].title, 'Install script: HTTP 404');
  assert.equal(byService['persi-install'].startedAt, '2026-12-10T06:42:04.671Z');
  assert.equal(byService['persi-install'].resolvedAt, '2026-12-18T16:43:03.113Z');
  assert.deepEqual(byService['persi-install'].updates.map((u) => u.stage), ['identified', 'resolved']);
  assert.deepEqual(byService.connect, before.incidents[4]);
});

test('correcting twice changes nothing, and the collector does not recompute over it', () => {
  const fixed = correct(decemberRecord());
  const again = correct(fixed);
  assert.equal(again.changed, false);
  assert.deepEqual(again.history, fixed.history);
  assert.deepEqual(again.incidents, fixed.incidents);

  // A collection round under the new id: old days stay as corrected, the streak
  // carries over, and nothing opens or resolves.
  const at = Date.parse('2026-12-28T06:00:00Z');
  const services = ['persi-home', 'old-address', 'persi-download', 'persi-install'].map((id) => ({ id, name: id, level: 'operational', detail: 'ok', components: [], upstream: [], probed: true }));
  const folded = fold({ services, previousIncidents: fixed.incidents, history: fixed.history, now: at });
  for (const date of ['2026-12-12', '2026-12-18', '2026-12-24']) assert.deepEqual(folded.history.days[date], fixed.history.days[date]);
  assert.deepEqual(folded.incidents, fixed.incidents);
  assert.deepEqual(folded.history.streaks['old-address'], { level: 'operational', count: 491, since: Date.parse('2026-12-24T15:59:11Z') });
  assert.equal('specwithcode-home' in folded.history.streaks, false);
  assert.deepEqual(verify({ history: folded.history, incidents: folded.incidents }), []);
});

test('the stored record survives the id change with no lost day and no spurious incident', async () => {
  const read = async (name) => JSON.parse(await readFile(new URL(`../data/${name}.json`, import.meta.url), 'utf8'));
  let history;
  let stored;
  try { [history, stored] = [await read('history'), await read('incidents')]; } catch { return; }
  const config = JSON.parse(await readFile(new URL('../config/services.json', import.meta.url), 'utf8'));
  const fixed = correct({ history, incidents: stored.incidents });
  assert.deepEqual(Object.keys(fixed.history.days), Object.keys(history.days));
  // The four mistaken outages of the late v1.3.46 release become one record.
  const mistaken = stored.incidents.filter((i) => i.origin === 'probe' && i.title.includes('Missing from the release: v1.3.46')).length;
  assert.equal(fixed.incidents.length, stored.incidents.length - mistaken + (mistaken ? 1 : 0));
  assert.equal(new Set(fixed.incidents.map((i) => i.id)).size, fixed.incidents.length);
  const total = (h, ids) => Object.values(h.days).reduce((sum, day) => sum + ids.reduce((n, id) => n + Object.values(day[id]?.counts ?? {}).reduce((a, b) => a + b, 0), 0), 0);
  assert.equal(total(fixed.history, ['old-address']), total(history, ['specwithcode-home', 'old-address']));
  for (const id of ['persi-home', 'persi-download', 'persi-install', 'connect', 'signin', 'downloads-windows', 'downloads-linux', 'updates']) assert.equal(total(fixed.history, [id]), total(history, [id]), id);

  const now = Date.parse(Object.keys(history.days).sort().at(-1) + 'T23:00:00Z');
  const open = (list) => list.filter((i) => !i.resolvedAt).map((i) => i.id).sort();
  const stillLate = fixed.incidents.some((i) => i.release === 'v1.3.46' && !i.resolvedAt);
  const services = config.services.filter((s) => s.checks && s.group === 'persi').map((s) => ({ id: s.id, name: s.name, level: 'operational', detail: 'ok', components: [], upstream: [], probed: true }))
    // While the stored v1.3.46 record is open, that release is still late in this round.
    .map((s) => (stillLate && ['persi-install', 'downloads-windows', 'downloads-linux', 'updates'].includes(s.id) ? { ...s, level: 'degraded', detail: 'Serving v1.3.45', late: true, lateRelease: 'v1.3.46' } : s));
  const folded = fold({ services, previousIncidents: fixed.incidents, history: fixed.history, now });
  assert.deepEqual(open(folded.incidents), open(fixed.incidents));
  // A round may drop records that have aged out of the window, and adds none.
  assert.ok(folded.incidents.length <= fixed.incidents.length);
  assert.ok(folded.incidents.every((i) => fixed.incidents.some((f) => f.id === i.id)));
});

test('the late v1.3.46 release is one Needs attention record and no longer an outage', () => {
  const note = (name, hours) => `${name}: Missing from the release: v1.3.46 was published ${hours} hr ago`;
  const ids = ['persi-install', 'downloads-windows', 'downloads-linux', 'updates'];
  const history = {
    schemaVersion: 1,
    days: { '2026-12-28': Object.fromEntries([...ids.map((id) => [id, { counts: { operational: 31, pending: 11, major_outage: 27 }, notes: [note('File', 2), note('File', 3)] }]), ['connect', { counts: { operational: 60, major_outage: 2 }, notes: ['Relay: HTTP 503'] }]]) },
    streaks: Object.fromEntries([...ids.map((id) => [id, { level: 'major_outage', count: 27, since: 1 }]), ['connect', { level: 'operational', count: 9, since: 2 }]]),
  };
  const incidents = [
    ...ids.map((id, n) => ({ id: `probe:${id}:1`, serviceId: id, title: `Row: ${note('File', 2)}`, level: 'major_outage', stage: 'identified', origin: 'probe', startedAt: `2026-12-28T07:52:5${n}.000Z`, updatedAt: '2026-12-28T12:48:21.915Z', resolvedAt: null, url: null })),
    { id: 'probe:connect:2', serviceId: 'connect', title: 'Connect relay: HTTP 503', level: 'major_outage', stage: 'resolved', origin: 'probe', startedAt: '2026-12-28T03:00:00.000Z', updatedAt: '2026-12-28T03:30:00.000Z', resolvedAt: '2026-12-28T03:30:00.000Z', url: null },
  ];
  const fixed = correct({ history, incidents });
  assert.equal(fixed.changed, true);
  for (const id of ids) {
    const entry = fixed.history.days['2026-12-28'][id];
    assert.deepEqual(entry.counts, { operational: 31, pending: 11, late: 27 });
    assert.equal(entry.corrected, 27);
    assert.deepEqual(entry.notes, ['Late release, service was up: v1.3.46 had no Windows or Linux files and v1.3.45 was served']);
    assert.equal(uptime(fixed.history, id, Date.parse('2026-12-28T23:00:00Z')), 100);
    assert.equal(fixed.history.streaks[id], undefined);
  }
  // A real outage on the same day is untouched.
  assert.deepEqual(fixed.history.days['2026-12-28'].connect, history.days['2026-12-28'].connect);
  assert.deepEqual(fixed.history.streaks.connect, history.streaks.connect);
  assert.deepEqual(fixed.incidents.map((i) => i.id), ['probe:connect:2', 'release:v1.3.46']);
  const record = fixed.incidents[1];
  assert.deepEqual([record.level, record.origin, record.resolvedAt, record.startedAt, record.serviceIds], ['degraded', 'release', null, '2026-12-28T07:52:50.000Z', ids]);
  assert.equal(record.replaces.length, 4);
  assert.match(record.updates[0].body, /nothing was down/);
  // Twice is the same as once.
  const again = correct({ history: fixed.history, incidents: fixed.incidents });
  assert.equal(again.changed, false);
  assert.deepEqual(again.incidents, fixed.incidents);
});
