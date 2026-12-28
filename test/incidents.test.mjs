import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';

import { applyWritten, composeUpdate, loadIncidents, mergeWritten, parseIncident } from '../scripts/incidents.mjs';
import { fold } from '../scripts/collect.mjs';
import { emptyHistory } from '../public/model.mjs';

const FILE = '2026-12-28-sign-in-failing.md';
const TEXT = `---
title: Sign-in is failing for new accounts
services: signin, connect
level: outage
---

## 2026-12-28 14:05 UTC - Investigating
New accounts cannot finish sign-in.
Still works: existing sessions.

What to do: stay signed in.

## 2026-12-28 14:20 UTC - Identified
The sign-in provider rejects our callback.

## 2026-12-28 14:45 UTC - Monitoring
A fix is live.

## 2026-12-28 15:30 UTC - Resolved
Sign-in works again.
`;
const KNOWN = new Set(['signin', 'connect', 'updates']);
const service = (id, level = 'operational') => ({ id, name: id, level, detail: 'ok', components: [], upstream: [], probed: true });

test('a written incident keeps its title, services, level and four staged updates', () => {
  const incident = parseIncident(TEXT, FILE, KNOWN);
  assert.equal(incident.id, 'written:2026-12-28-sign-in-failing');
  assert.equal(incident.title, 'Sign-in is failing for new accounts');
  assert.deepEqual(incident.serviceIds, ['signin', 'connect']);
  assert.equal(incident.level, 'major_outage');
  assert.deepEqual(incident.updates.map((u) => u.stage), ['investigating', 'identified', 'monitoring', 'resolved']);
  assert.equal(incident.updates[0].body, 'New accounts cannot finish sign-in.\nStill works: existing sessions.\n\nWhat to do: stay signed in.');
  assert.equal(incident.startedAt, '2026-12-28T14:05:00.000Z');
  assert.equal(incident.resolvedAt, '2026-12-28T15:30:00.000Z');
  assert.equal(incident.stage, 'resolved');
  const open = parseIncident(TEXT.slice(0, TEXT.indexOf('## 2026-12-28 15:30')), FILE, KNOWN);
  assert.deepEqual([open.stage, open.resolvedAt], ['monitoring', null]);
});

test('a file the page could not read says what to fix', () => {
  const bad = (text, pattern, file = FILE) => assert.throws(() => parseIncident(text, file, KNOWN), pattern);
  bad(TEXT, /name the file/, 'Sign in.md');
  bad('no header', /start the file with a block/);
  bad(TEXT.replace('title: Sign-in is failing for new accounts\n', ''), /title is missing/);
  bad(TEXT.replace('signin, connect', 'signin, billing'), /unknown service billing/);
  bad(TEXT.replace('level: outage', 'level: catastrophic'), /level must be one of attention, partial, outage, maintenance/);
  bad(TEXT.replace('- Identified', '- Fixed'), /"Fixed" is not a stage/);
  bad('---\ntitle: x\nservices: signin\nlevel: outage\n---\n', /add at least one update/);
});

test('an open written incident raises its services without opening an automatic one', () => {
  const open = parseIncident(TEXT.slice(0, TEXT.indexOf('## 2026-12-28 14:45')), FILE, KNOWN);
  const raised = applyWritten([service('signin'), service('connect', 'degraded'), service('updates')], [open]);
  assert.deepEqual(raised.map((s) => [s.id, s.level, s.probeLevel]), [['signin', 'major_outage', 'operational'], ['connect', 'major_outage', 'degraded'], ['updates', 'operational', undefined]]);
  assert.equal(raised[0].detail, 'Sign-in is failing for new accounts');

  let state = { history: emptyHistory(), incidents: [] };
  const now = Date.parse('2026-12-28T14:30:00Z');
  for (let i = 0; i < 3; i += 1) {
    const folded = fold({ services: [service('signin'), service('updates')], previousIncidents: state.incidents, history: state.history, now: now + i * 600000, written: [open] });
    state = { history: folded.history, incidents: folded.incidents };
    assert.equal(folded.status.level, 'major_outage');
    assert.equal(folded.status.services[0].level, 'major_outage');
    assert.equal('probeLevel' in folded.status.services[0], false);
  }
  assert.deepEqual(state.incidents.map((i) => i.origin), ['written']);
  assert.deepEqual(state.history.days['2026-12-28'].signin.counts, { major_outage: 3 });

  // Resolved in the file: the service follows the probes again and the text stays.
  const resolved = parseIncident(TEXT, FILE, KNOWN);
  const after = fold({ services: [service('signin')], previousIncidents: state.incidents, history: state.history, now: now + 3600000, written: [resolved] });
  assert.equal(after.status.services[0].level, 'operational');
  assert.equal(after.incidents.length, 1);
  assert.equal(after.incidents[0].updates.length, 4);
});

test('the files are the record: an edited file replaces its stored copy', () => {
  const first = parseIncident(TEXT.slice(0, TEXT.indexOf('## 2026-12-28 14:20')), FILE, KNOWN);
  const second = parseIncident(TEXT, FILE, KNOWN);
  const probe = { id: 'probe:connect:1', origin: 'probe', serviceId: 'connect' };
  assert.deepEqual(mergeWritten([probe, first], [second]), [probe, second]);
  assert.deepEqual(mergeWritten([probe, first], []), [probe]);
});

test('the form starts an incident, then appends updates to it', () => {
  const now = Date.parse('2026-12-28T14:05:30Z');
  const started = composeUpdate({ existing: {}, title: 'Sign-in is failing', services: 'signin connect', level: 'outage', stage: 'investigating', message: 'Looking into it.', now });
  assert.equal(started.file, '2026-12-28-sign-in-is-failing.md');
  const parsed = parseIncident(started.text, started.file, KNOWN);
  assert.deepEqual([parsed.serviceIds, parsed.updates[0].at, parsed.updates[0].body], [['signin', 'connect'], '2026-12-28T14:05:00.000Z', 'Looking into it.']);

  const existing = { [started.file]: started.text };
  for (const incident of ['sign-in-is-failing', started.file, started.file.replace('.md', ''), 'Sign-in is failing', undefined]) {
    const next = composeUpdate({ existing, incident, title: incident ? undefined : 'Sign-in is failing', stage: 'resolved', message: 'Fixed.', now: now + 3600000 });
    assert.equal(next.file, started.file);
    assert.deepEqual(parseIncident(next.text, next.file, KNOWN).updates.map((u) => u.stage), ['investigating', 'resolved']);
  }
  assert.throws(() => composeUpdate({ existing, incident: 'something-else', stage: 'resolved', message: 'Fixed.', now }), /no incident file matches "something-else"/);
  assert.throws(() => composeUpdate({ existing, stage: '', message: 'x', now }), /is not a stage/);

  // The same problem three weeks later starts a new record and leaves the resolved one alone.
  const resolved = { [started.file]: composeUpdate({ existing, incident: started.file, stage: 'resolved', message: 'Fixed.', now: now + 3600000 }).text };
  const later = now + 21 * 86400000;
  const again = composeUpdate({ existing: resolved, title: 'Sign-in is failing', services: 'signin', level: 'partial', stage: 'investigating', message: 'Back again.', now: later });
  assert.equal(again.file, '2027-01-18-sign-in-is-failing.md');
  assert.deepEqual(parseIncident(again.text, again.file, KNOWN).serviceIds, ['signin']);
  // On the same day the name is taken, so the new record gets a number.
  assert.equal(composeUpdate({ existing: resolved, title: 'Sign-in is failing', services: 'signin', level: 'partial', stage: 'investigating', message: 'Back.', now: now + 7200000 }).file, '2026-12-28-sign-in-is-failing-2.md');
  // Named by its short name, the open record wins over the resolved one.
  const both = { ...resolved, [again.file]: again.text };
  assert.equal(composeUpdate({ existing: both, incident: 'sign-in-is-failing', stage: 'monitoring', message: 'Watching.', now: later + 60000 }).file, again.file);
  assert.throws(() => composeUpdate({ existing, title: 'x', level: 'outage', stage: 'investigating', message: ' ', now }), /write a message/);
});

test('every incident file in the repository can be read and names known services', async () => {
  const config = JSON.parse(await readFile(new URL('../config/services.json', import.meta.url), 'utf8'));
  const { errors } = await loadIncidents(new URL('../incidents/', import.meta.url), new Set(config.services.map((s) => s.id)));
  assert.deepEqual(errors, []);
});

test('a heading with a typo is refused instead of being read as text', () => {
  for (const typo of ['## 2026-12-28 15:30 UTC - Resolved.', '## 2026-12-28 15:30:00 UTC - Resolved', '## 2026-12-28 15:30 UTC Resolved', '## Resolved']) {
    assert.throws(() => parseIncident(TEXT.replace('## 2026-12-28 15:30 UTC - Resolved', typo), FILE, KNOWN), /is not an update heading/, typo);
  }
});

test('a file that cannot be read keeps its stored copy on the page', () => {
  const stored = parseIncident(TEXT.slice(0, TEXT.indexOf('## 2026-12-28 14:20')), FILE, KNOWN);
  const probe = { id: 'probe:connect:1', origin: 'probe', serviceId: 'connect' };
  assert.deepEqual(mergeWritten([probe, stored], [], [stored.id]), [probe, stored]);
  // Fixed again: the file's version replaces the stored one.
  const fixed = parseIncident(TEXT, FILE, KNOWN);
  assert.deepEqual(mergeWritten([probe, stored], [fixed], [stored.id]), [probe, fixed]);
  const folded = fold({ services: [service('signin')], previousIncidents: [stored], history: emptyHistory(), now: Date.parse('2026-12-28T14:30:00Z'), written: [], broken: [stored.id] });
  assert.deepEqual(folded.incidents.map((i) => i.id), [stored.id]);
  // The outage it declares still shows: level, row and the day's record.
  assert.deepEqual([folded.status.level, folded.status.services[0].level], ['major_outage', 'major_outage']);
  assert.deepEqual(folded.history.days['2026-12-28'].signin.counts, { major_outage: 1 });
  // A stored copy that was already resolved raises nothing.
  const done = parseIncident(TEXT, FILE, KNOWN);
  assert.equal(fold({ services: [service('signin')], previousIncidents: [done], history: emptyHistory(), now: Date.parse('2026-12-28T16:00:00Z'), written: [], broken: [done.id] }).status.level, 'operational');
});

test('checks that fail while a written incident is open keep their own wording', () => {
  const open = parseIncident(TEXT.slice(0, TEXT.indexOf('## 2026-12-28 14:45')), FILE, KNOWN);
  let state = { history: emptyHistory(), incidents: [] };
  for (let i = 0; i < 2; i += 1) {
    const folded = fold({ services: [{ ...service('signin', 'major_outage'), detail: 'Sign-in page: HTTP 503' }], previousIncidents: state.incidents, history: state.history, now: Date.parse('2026-12-28T14:30:00Z') + i * 600000, written: [open] });
    state = { history: folded.history, incidents: folded.incidents };
    assert.equal('probeDetail' in folded.status.services[0], false);
  }
  assert.equal(state.incidents.find((i) => i.origin === 'probe').title, 'signin: Sign-in page: HTTP 503');
});
