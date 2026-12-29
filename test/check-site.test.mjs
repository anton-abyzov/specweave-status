import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { renderPage, SITES, siteData } from '../scripts/build.mjs';
import { LEVELS } from '../public/model.mjs';
import { siteProblems } from '../scripts/check-site.mjs';

const at = (path) => readFile(new URL(`../${path}`, import.meta.url), 'utf8');
const config = JSON.parse(await at('config/services.json'));
const template = await at('public/index.html');
const NOW = '2026-12-28T06:00:00.000Z';

const data = siteData(SITES.persi, {
  config,
  status: { generatedAt: NOW, services: config.services.map((s) => ({ id: s.id, name: s.name, level: 'operational', detail: 'ok', components: [] })) },
  history: { days: { '2026-12-28': { connect: { counts: { operational: 1 }, notes: [] } } }, streaks: {} },
  incidents: { incidents: [{ id: 'probe:connect:1', serviceId: 'connect', title: 'Relay: HTTP 503', level: 'major_outage', stage: 'resolved', origin: 'probe', startedAt: NOW, updatedAt: NOW, resolvedAt: NOW, url: null }] },
});
const good = {
  ...Object.fromEntries(['app.mjs', 'model.mjs', '.github/notify.mjs', '.nojekyll', 'README.md', 'assets/persi.svg', 'style.css'].map((name) => [name, 'x'])),
  ...Object.fromEntries(['services', 'status', 'history', 'incidents'].map((name) => [`${name}.json`, JSON.stringify(data[name])])),
  '.github/workflows/pages.yml': await at('site-persi/.github/workflows/pages.yml'),
  'feed.xml': data.feed,
  'index.html': renderPage(template, SITES.persi),
};
const problems = (changes = {}) => siteProblems((name) => ({ ...good, ...changes })[name] ?? null);

test('a built Persi site passes', () => assert.deepEqual(problems(), []));

test('every missing file is named', () => {
  for (const name of Object.keys(good)) assert.ok(problems({ [name]: null }).includes(`${name} is missing or empty`), name);
  for (const name of ['style.css', '.github/workflows/pages.yml']) assert.ok(problems({ [name]: '' }).includes(`${name} is missing or empty`), name);
});

test('an ordinary live state passes', () => {
  for (const group of ['persi', 'dependencies']) {
    for (const level of LEVELS) {
      const services = data.status.services.map((s) => (s.group === group ? { ...s, level, detail: group === 'persi' ? 'x' : 'Slow answers in Gemini (formerly Bard)' } : s));
      assert.deepEqual(problems({ 'status.json': JSON.stringify({ ...data.status, level, services }) }), [], `${group} ${level}`);
    }
  }
});

test('a damaged file is refused', () => {
  const status = (change) => ({ 'status.json': JSON.stringify({ ...data.status, ...change }) });
  const page = (from, to) => ({ 'index.html': good['index.html'].replace(from, to) });
  const cases = {
    'a cut-off feed': { 'feed.xml': data.feed.slice(0, -20) },
    'an empty history': { 'history.json': '{}' },
    'incidents as a list': { 'incidents.json': '[]' },
    'null services': { 'services.json': 'null' },
    'no groups': { 'services.json': JSON.stringify({ ...data.services, groups: [] }) },
    'groups of the wrong kind': { 'services.json': JSON.stringify({ ...data.services, groups: 'persi' }) },
    'an old name in a description': { 'services.json': JSON.stringify({ ...data.services, services: data.services.services.map((s, n) => (n ? s : { ...s, description: 'Formerly SpecWithCode' })) }) },
    'a workflow that publishes nothing': { '.github/workflows/pages.yml': 'name: Publish' },
    'JSON cut in half': { 'status.json': '{"schemaVersion":2' },
    'no time': status({ generatedAt: undefined }),
    'an unknown level': status({ level: 'fine' }),
    'a bare service': status({ services: [{ group: 'persi' }] }),
    'a group from the other page': status({ services: data.status.services.map((s, n) => (n ? s : { ...s, group: 'vskill' })) }),
    'an old name in a label': status({ services: data.status.services.map((s, n) => (n ? s : { ...s, name: 'SpecWithCode' })) }),
    'data read from the wrong folder': page('data-base=""', 'data-base="data/"'),
    'an unfilled value': page('Persi Status</title>', 'Persi Status</title>{{notice}}'),
    'no script': page('src="app.mjs"', ''),
  };
  for (const [name, change] of Object.entries(cases)) assert.notDeepEqual(problems(change), [], name);
});
