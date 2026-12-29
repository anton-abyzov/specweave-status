// Checks a built Persi site: node scripts/check-site.mjs <folder>
// CI runs it on dist-persi; it also accepts a checkout of anton-abyzov/persi-status.
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { isLevel } from '../public/model.mjs';

const SCRIPTS = ['app.mjs', 'model.mjs', '.github/notify.mjs'];
const PARTS = [...SCRIPTS, '.github/workflows/pages.yml', '.nojekyll', 'README.md', 'assets/persi.svg', 'feed.xml', 'history.json', 'incidents.json', 'index.html', 'services.json', 'status.json', 'style.css'];
const PAGE = ['<title>Persi Status</title>', 'data-base=""', 'src="app.mjs"', 'href="style.css"', 'href="feed.xml"', 'src="assets/persi.svg"'];
const GROUPS = new Set(['persi', 'dependencies']);
const OLD_NAMES = /SpecWithCode|SpecWeave Studio|SpecWeave Status|formerly/i;
const isDate = (value) => typeof value === 'string' && !Number.isNaN(Date.parse(value));

/** Whether every tag closes in order. Enough to catch a cut-off or hand-damaged feed. */
function balanced(xml) {
  const open = [];
  for (const [, close, name, self] of xml.matchAll(/<(\/?)([A-Za-z][\w:-]*)(?:"[^"]*"|[^">])*?(\/?)>/g)) {
    if (close) { if (open.pop() !== name) return false; } else if (!self) open.push(name);
  }
  return open.length === 0;
}

/** What is wrong with a site, one line per fault. `read` returns a file's text, or null when it is missing. */
export function siteProblems(read) {
  const problems = PARTS.filter((name) => (name === '.nojekyll' ? read(name) === null : !read(name))).map((name) => `${name} is missing or empty`);
  const need = (ok, text) => { if (!ok) problems.push(text); };
  const json = (name) => {
    try { return JSON.parse(read(name)) ?? {}; } catch { problems.push(`${name} is not JSON`); return {}; }
  };

  const status = json('status.json');
  need(status.schemaVersion === 2, 'status.json: schemaVersion is not 2');
  need(isDate(status.generatedAt), 'status.json: generatedAt is not a date');
  need(status.staleAfterSeconds > 0, 'status.json: staleAfterSeconds is not positive');
  need(status.page === 'https://status.persi.dev/', 'status.json: wrong page');
  need(isLevel(status.level), 'status.json: unknown level');
  need(Array.isArray(status.incidents), 'status.json: incidents is not a list');
  const rows = Array.isArray(status.services) ? status.services : [];
  need(rows.some((row) => row?.group === 'persi'), 'status.json: no Persi service');
  need(rows.every((row) => row?.id && row.name && GROUPS.has(row.group) && isLevel(row.level) && typeof row.detail === 'string'), 'status.json: a service lacks its id, name, group, level or detail');

  const services = json('services.json');
  const listed = Array.isArray(services.services) ? services.services : [];
  const groups = Array.isArray(services.groups) ? services.groups : [];
  need(groups.some((g) => g?.id === 'persi') && [...groups.map((g) => g?.id), ...listed.map((s) => s?.group)].every((id) => GROUPS.has(id)), 'services.json: no Persi group, or a group that is not ours');
  need(rows.every((row) => listed.some((s) => s?.id === row?.id)), 'services.json: a service of status.json is not listed');
  need(Object.keys(json('history.json').days ?? {}).length > 0, 'history.json: no days');
  need(Array.isArray(json('incidents.json').incidents), 'incidents.json: incidents is not a list');

  const feed = read('feed.xml') ?? '';
  need(feed.includes('<feed xmlns="http://www.w3.org/2005/Atom">') && balanced(feed), 'feed.xml: not a complete Atom feed');

  const workflow = read('.github/workflows/pages.yml') ?? '';
  need(workflow.includes('actions/deploy-pages@') && workflow.includes('.github/notify.mjs'), '.github/workflows/pages.yml: does not publish and notify');

  const page = read('index.html') ?? '';
  for (const part of PAGE) need(page.includes(part), `index.html: no ${part}`);
  need(!page.includes('{{'), 'index.html: a template value was not filled in');

  // Addresses, web hosts and app ids may keep an old name, and a provider writes its own incident titles.
  const own = (list) => (Array.isArray(list) ? list : []).filter((i) => i?.origin !== 'upstream' && i?.group !== 'dependencies');
  const labels = [groups.map((g) => [g?.name, g?.description]), own(listed).map((s) => [s?.name, s?.description, s?.usedBy, (s?.checks ?? []).map((c) => c?.name)])];
  const words = JSON.stringify([own(rows), own(status.incidents), own(json('incidents.json').incidents), labels]) + feed + page;
  need(!OLD_NAMES.test(words.replace(/https?:\/\/[^\s"'<>)]+|specwithcode\.com/g, '')), 'an old product name is visible');
  return [...new Set(problems)];
}

function main(folder) {
  const problems = siteProblems((name) => { try { return readFileSync(join(folder, name), 'utf8'); } catch { return null; } });
  for (const name of SCRIPTS) {
    if (spawnSync(process.execPath, ['--check', join(folder, name)]).status !== 0) problems.push(`${name} does not parse`);
  }
  for (const problem of problems) console.error(problem);
  if (problems.length === 0) console.log(`${folder}: the site is complete`);
  process.exitCode = problems.length === 0 ? 0 : 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main(process.argv[2] ?? 'dist-persi');
