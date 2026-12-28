// Written incidents: one Markdown file per incident in incidents/, edited by
// hand (the GitHub phone app works) or through the workflow's form.
//
//   ---
//   title: Sign-in is failing for new accounts
//   services: signin, connect
//   level: outage
//   ---
//
//   ## 2026-12-28 14:05 UTC - Investigating
//   What we know, what still works, what to do meanwhile.
//
// Usage: node scripts/incidents.mjs post   (reads INCIDENT_* from the environment)
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { rollup } from '../public/model.mjs';

export const STAGES = ['investigating', 'identified', 'monitoring', 'resolved'];
export const WRITTEN_LEVELS = { attention: 'degraded', partial: 'partial_outage', outage: 'major_outage', maintenance: 'maintenance' };
const HEADING = /^##\s+(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2})(?:\s*UTC)?\s+[-–—·]\s+(\w+)\s*$/i;
const FILE = /^\d{4}-\d{2}-\d{2}-[a-z0-9][a-z0-9-]*\.md$/;

/** Reads one incident file. Throws with a message a maintainer can act on. */
export function parseIncident(text, file, knownServices = null) {
  const fail = (message) => { throw new Error(`${file}: ${message}`); };
  if (!FILE.test(file)) fail('name the file <year>-<month>-<day>-<short-name>.md, in lower case');
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(text.trimStart());
  if (!match) fail('start the file with a block between two --- lines holding title, services and level');
  const fields = {};
  for (const line of match[1].split(/\r?\n/)) {
    const pair = /^(\w+)\s*:\s*(.*)$/.exec(line.trim());
    if (pair) fields[pair[1].toLowerCase()] = pair[2].trim().replace(/^(["'])(.*)\1$/, '$2');
  }
  if (!fields.title) fail('title is missing');
  const serviceIds = (fields.services ?? '').split(/[\s,]+/).filter(Boolean);
  if (!serviceIds.length) fail('services is missing: list the affected service ids, separated by commas');
  const unknown = knownServices ? serviceIds.filter((id) => !knownServices.has(id)) : [];
  if (unknown.length) fail(`unknown service ${unknown.join(', ')}`);
  const level = WRITTEN_LEVELS[(fields.level ?? '').toLowerCase()];
  if (!level) fail(`level must be one of ${Object.keys(WRITTEN_LEVELS).join(', ')}`);

  const updates = [];
  for (const line of match[2].split(/\r?\n/)) {
    const heading = HEADING.exec(line);
    if (heading) {
      const stage = heading[3].toLowerCase();
      if (!STAGES.includes(stage)) fail(`"${heading[3]}" is not a stage: use ${STAGES.join(', ')}`);
      const at = new Date(`${heading[1]}T${heading[2]}:00Z`);
      if (Number.isNaN(at.getTime())) fail(`"${heading[1]} ${heading[2]}" is not a date and time`);
      updates.push({ at: at.toISOString(), stage, body: [] });
    } else if (/^##(\s|$)/.test(line)) {
      // A heading with a typo would otherwise become body text and the incident would never change stage.
      fail(`"${line.trim()}" is not an update heading: write it like "## 2026-12-28 14:05 UTC - Resolved"`);
    } else if (updates.length) {
      updates.at(-1).body.push(line);
    } else if (line.trim()) {
      fail('text before the first update: start each update with "## 2026-12-28 14:05 UTC - Investigating"');
    }
  }
  if (!updates.length) fail('add at least one update');
  for (const update of updates) update.body = update.body.join('\n').trim();
  updates.sort((a, b) => a.at.localeCompare(b.at));
  const last = updates.at(-1);
  return {
    id: `written:${file.replace(/\.md$/, '')}`,
    serviceId: serviceIds[0],
    serviceIds,
    title: fields.title.slice(0, 240),
    level,
    stage: last.stage,
    origin: 'written',
    startedAt: updates[0].at,
    updatedAt: last.at,
    resolvedAt: last.stage === 'resolved' ? last.at : null,
    url: null,
    updates,
  };
}

/**
 * Every readable incident file. A broken file is reported and skipped, so one
 * typo cannot stop the checks; `broken` lists the ids of the skipped files.
 */
export async function loadIncidents(dir, knownServices = null) {
  let names = [];
  try { names = (await readdir(dir)).filter((name) => name.endsWith('.md') && name !== 'README.md').sort(); } catch { return { incidents: [], errors: [], broken: [] }; }
  const incidents = [];
  const errors = [];
  const broken = [];
  for (const name of names) {
    try { incidents.push(parseIncident(await readFile(new URL(name, dir), 'utf8'), name, knownServices)); }
    catch (error) { errors.push(error.message); broken.push(`written:${name.replace(/\.md$/, '')}`); }
  }
  return { incidents, errors, broken };
}

/**
 * The files are the record: stored copies of written incidents are replaced
 * by what the files say now. A file that cannot be read keeps its stored copy,
 * so a typo in an open incident never takes it off the page.
 */
export function mergeWritten(stored, written, broken = []) {
  const kept = new Set(broken);
  const fresh = new Set(written.map((incident) => incident.id));
  return [...stored.filter((incident) => incident.origin !== 'written' || (kept.has(incident.id) && !fresh.has(incident.id))), ...written];
}

/**
 * Raises each affected service to the level of an open written incident. The
 * level the probes saw is kept beside it, so a written incident never opens
 * a second, automatic one.
 */
export function applyWritten(services, written) {
  const open = written.filter((incident) => !incident.resolvedAt);
  return services.map((service) => {
    const mine = open.filter((incident) => incident.serviceIds.includes(service.id));
    if (!mine.length) return service;
    const level = rollup([service.level, ...mine.map((incident) => incident.level)]);
    return { ...service, probeLevel: service.level, probeDetail: service.detail, level, detail: mine[0].title };
  });
}

const slugOf = (text) => text.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60);
const stamp = (now) => `${new Date(now).toISOString().slice(0, 16).replace('T', ' ')} UTC`;

/**
 * Adds an update. `incident` names the file to append to: its file name, with
 * or without the date and ".md", or its title. With no `incident`, an open
 * incident of the same title gets the update; otherwise a new incident starts,
 * so a problem that comes back never reopens the old record.
 * Returns the file name and its new text.
 */
export function composeUpdate({ existing, incident, title, services, level, stage, message, now }) {
  if (!STAGES.includes(stage)) throw new Error(`"${stage ?? ''}" is not a stage: use ${STAGES.join(', ')}`);
  if (!message?.trim()) throw new Error('write a message for the update');
  const heading = `## ${stamp(now)} - ${stage[0].toUpperCase()}${stage.slice(1)}`;
  const short = (name) => name.replace(/^\d{4}-\d{2}-\d{2}-/, '');
  const isOpen = (name) => !/^##\s[^\n]*\bresolved\s*$/i.test(existing[name].trimEnd().split(/\r?\n(?=##\s)/).at(-1).split(/\r?\n/)[0]);
  const named = String(incident ?? '').trim().replace(/\.md$/i, '');
  const wanted = `${slugOf(named || title || '')}.md`;
  // Newest first, open ones ahead of resolved ones.
  const names = Object.keys(existing).sort().reverse().sort((a, b) => isOpen(b) - isOpen(a));
  const found = named
    ? names.find((name) => name === wanted) ?? names.find((name) => short(name) === wanted)
    : names.find((name) => short(name) === wanted && isOpen(name));
  if (found) return { file: found, text: `${existing[found].trimEnd()}\n\n${heading}\n${message.trim()}\n` };
  if (!title?.trim()) throw new Error(named ? `no incident file matches "${named}": check the name, or add a title to start a new one` : 'a new incident needs a title');
  if (!WRITTEN_LEVELS[level]) throw new Error(`level must be one of ${Object.keys(WRITTEN_LEVELS).join(', ')}`);
  const base = `${new Date(now).toISOString().slice(0, 10)}-${slugOf(title)}`;
  let file = `${base}.md`;
  for (let n = 2; file in existing; n += 1) file = `${base}-${n}.md`;
  const head = `---\ntitle: ${title.trim().replace(/\r?\n/g, ' ')}\nservices: ${String(services ?? '').split(/[\s,]+/).filter(Boolean).join(', ')}\nlevel: ${level}\n---`;
  return { file, text: `${head}\n\n${heading}\n${message.trim()}\n` };
}

async function main() {
  if (process.argv[2] !== 'post') throw new Error('usage: node scripts/incidents.mjs post');
  const dir = new URL('../incidents/', import.meta.url);
  const config = JSON.parse(await readFile(new URL('../config/services.json', import.meta.url), 'utf8'));
  const known = new Set(config.services.map((service) => service.id));
  await mkdir(dir, { recursive: true });
  const existing = {};
  for (const name of (await readdir(dir)).filter((n) => FILE.test(n))) existing[name] = await readFile(new URL(name, dir), 'utf8');
  const env = process.env;
  const { file, text } = composeUpdate({
    existing,
    incident: env.INCIDENT_FILE,
    title: env.INCIDENT_TITLE,
    services: env.INCIDENT_SERVICES,
    level: env.INCIDENT_LEVEL,
    stage: (env.INCIDENT_STAGE ?? '').toLowerCase(),
    message: env.INCIDENT_MESSAGE,
    now: Date.now(),
  });
  parseIncident(text, file, known); // refuse to write a file the page could not read
  await writeFile(new URL(file, dir), text);
  console.log(`incidents/${file} updated`);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) await main();
