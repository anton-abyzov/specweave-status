// One-time corrections to the stored record. Safe to run on every collection:
// a second run changes nothing. `--check` writes nothing and fails when a
// correction is still owed.
//
// 1. Service id `specwithcode-home` became `old-address`.
// 2. From December 10 to December 24, 2026 four checks compared the page they
//    reached with an address that had moved. The services were up, so those
//    checks no longer count against uptime and say what they were.
// 3. The install script really did return HTTP 404 from December 10 to
//    December 18, 2026. That outage stays, with a written note.
// 4. On December 28, 2026 release v1.3.46 was published without its Windows
//    and Linux files. Downloads, install scripts and update feeds kept serving
//    v1.3.45, but four rows read Outage. Those checks now count as a late
//    release, and the four incidents are one.
import { readFile, writeFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';

export const RENAMED = { 'specwithcode-home': 'old-address' };
export const MONITORING_ERROR = 'Monitoring error, service was up';
const STALE_NOTE = 'Redirect reached an unexpected destination';
const WINDOW = ['2026-12-10', '2026-12-24'];
const STALE_SERVICES = ['persi-home', 'old-address', 'persi-download', 'persi-install'];
const NAMES = { 'persi-home': 'Website', 'old-address': 'Old address redirect', 'persi-download': 'Download page', 'persi-install': 'Install script' };
const INSTALL_OUTAGE = { startedAt: '2026-12-10T06:42:04.671Z', resolvedAt: '2026-12-18T16:43:03.113Z' };
const INSTALL_UPDATES = [
  {
    at: INSTALL_OUTAGE.startedAt,
    stage: 'identified',
    body: 'https://persi.dev/install.sh returned HTTP 404 from the day persi.dev went live. The one-line install command failed. The download page and the installers on it were not affected.',
  },
  {
    at: INSTALL_OUTAGE.resolvedAt,
    stage: 'resolved',
    body: 'The script answered again on December 18, 2026, after about 8.4 days. Nobody was told at the time, because this page sent no alert; it now opens an issue for every incident. The check kept failing until December 24 for another reason, a monitoring error: it expected an old address while the script was up.',
  },
];

export const LATE_RELEASE = 'Late release, service was up';
const LATE = {
  tag: 'v1.3.46',
  served: 'v1.3.45',
  days: ['2026-12-28', '2026-12-29'],
  services: ['persi-install', 'downloads-windows', 'downloads-linux', 'updates'],
  note: 'Missing from the release: v1.3.46',
};

const mergeEntry = (a, b) => {
  if (!a) return b;
  const counts = { ...a.counts };
  for (const [level, count] of Object.entries(b.counts ?? {})) counts[level] = (counts[level] ?? 0) + count;
  return { ...a, ...b, counts, notes: [...new Set([...(a.notes ?? []), ...(b.notes ?? [])])] };
};

/** Returns the corrected history and incidents, and whether anything changed. */
export function correct({ history, incidents }) {
  let changed = false;
  const days = {};
  for (const [date, day] of Object.entries(history.days ?? {})) {
    const next = {};
    for (const [id, entry] of Object.entries(day)) {
      const target = RENAMED[id] ?? id;
      if (target !== id) changed = true;
      next[target] = mergeEntry(next[target], entry);
    }
    if (date >= WINDOW[0] && date <= WINDOW[1]) {
      for (const id of STALE_SERVICES) {
        const entry = next[id];
        const stale = entry?.counts?.partial_outage ?? 0;
        if (!entry || entry.corrected || !stale || !(entry.notes ?? []).some((note) => note.endsWith(STALE_NOTE))) continue;
        const { partial_outage: _moved, ...counts } = entry.counts;
        counts.operational = (counts.operational ?? 0) + stale;
        next[id] = {
          ...entry,
          counts,
          corrected: stale,
          notes: [...entry.notes.filter((note) => !note.endsWith(STALE_NOTE)), `${MONITORING_ERROR}: the check expected an old address`],
        };
        changed = true;
      }
    }
    if (LATE.days.includes(date)) {
      for (const id of LATE.services) {
        const entry = next[id];
        const moved = entry?.counts?.major_outage ?? 0;
        if (!moved || !(entry.notes ?? []).some((note) => note.includes(LATE.note))) continue;
        const { major_outage: _moved, ...counts } = entry.counts;
        counts.late = (counts.late ?? 0) + moved;
        next[id] = {
          ...entry,
          counts,
          corrected: (entry.corrected ?? 0) + moved,
          notes: [...entry.notes.filter((note) => !note.includes(LATE.note)), `${LATE_RELEASE}: ${LATE.tag} had no Windows or Linux files and ${LATE.served} was served`],
        };
        changed = true;
      }
    }
    days[date] = next;
  }

  const streaks = {};
  for (const [id, streak] of Object.entries(history.streaks ?? {})) {
    const target = RENAMED[id] ?? id;
    if (target !== id) changed = true;
    // A streak already kept under the new id wins; the old one only fills the gap.
    if (!(target in streaks) || target === id) streaks[target] = streak;
  }

  const list = incidents.map((incident) => {
    let next = incident;
    const target = RENAMED[next.serviceId];
    if (target) next = { ...next, serviceId: target, id: next.id.replace(`:${incident.serviceId}:`, `:${target}:`) };
    const inWindow = next.origin === 'probe' && next.startedAt >= `${WINDOW[0]}T00:00:00.000Z` && next.startedAt <= `${WINDOW[1]}T23:59:59.999Z`;
    if (inWindow && !next.corrected && STALE_SERVICES.includes(next.serviceId)) {
      if (next.serviceId === 'persi-install' && /HTTP 404$/.test(next.title)) {
        next = { ...next, title: 'Install script: HTTP 404', resolvedAt: INSTALL_OUTAGE.resolvedAt, updatedAt: INSTALL_OUTAGE.resolvedAt, stage: 'resolved', updates: INSTALL_UPDATES, corrected: 'kept' };
      } else if (next.title.endsWith(STALE_NOTE)) {
        next = { ...next, title: `${MONITORING_ERROR}: the ${NAMES[next.serviceId]} check expected an old address`, level: 'operational', corrected: 'monitoring-error' };
      }
    }
    if (next !== incident) changed = true;
    return next;
  });

  // The four outages of the late release become one record of it.
  const mistaken = list.filter((i) => i.origin === 'probe' && LATE.services.includes(i.serviceId) && i.title.includes(LATE.note));
  let merged = list;
  if (mistaken.length) {
    changed = true;
    const id = `release:${LATE.tag}`;
    const startedAt = mistaken.map((i) => i.startedAt).sort()[0];
    const updatedAt = mistaken.map((i) => i.updatedAt).sort().at(-1);
    const existing = list.find((i) => i.id === id);
    const record = {
      id,
      release: LATE.tag,
      serviceId: LATE.services[0],
      title: `${LATE.tag} is not out for every platform yet`,
      level: 'degraded',
      stage: 'identified',
      origin: 'release',
      url: null,
      resolvedAt: null,
      ...existing,
      serviceIds: [...new Set([...(existing?.serviceIds ?? []), ...LATE.services.filter((s) => mistaken.some((i) => i.serviceId === s))])],
      startedAt,
      updatedAt: existing?.updatedAt ?? updatedAt,
      updates: [{
        at: startedAt,
        stage: 'identified',
        body: `${LATE.tag} was published on December 28, 2026 at 05:50 UTC without its Windows and Linux files. Downloads, install scripts and updates kept serving ${LATE.served}, so nothing was down. Until ${updatedAt.slice(0, 16).replace('T', ' ')} UTC this page showed four outages for it. That was wrong: a late release needs attention and is not an outage. The record is corrected and the four alerts are this one.`,
      }, ...(existing?.updates ?? [])],
      replaces: mistaken.map((i) => i.id),
    };
    merged = [...list.filter((i) => !mistaken.includes(i) && i.id !== id), record];
    // The rows were up: the streaks that would resolve those incidents no longer apply.
    for (const service of LATE.services) if (streaks[service] && !['operational', 'pending', 'maintenance'].includes(streaks[service].level)) delete streaks[service];
  }

  return { history: { ...history, days, streaks }, incidents: merged, changed };
}

/** What `--check` expects of a corrected record. Returns the list of problems. */
export function verify({ history, incidents }) {
  const problems = [];
  if (correct({ history, incidents }).changed) problems.push('a correction is still owed');
  const labelled = incidents.filter((i) => i.corrected === 'monitoring-error');
  const kept = incidents.filter((i) => i.corrected === 'kept');
  const expired = !Object.keys(history.days ?? {}).some((date) => date <= WINDOW[1]);
  if (expired) return problems;
  if (labelled.length !== 3) problems.push(`expected 3 records labelled "${MONITORING_ERROR}", found ${labelled.length}`);
  if (kept.length !== 1 || kept[0].startedAt !== INSTALL_OUTAGE.startedAt || kept[0].resolvedAt !== INSTALL_OUTAGE.resolvedAt || kept[0].updates?.length !== 2) {
    problems.push('the install script outage of December 10 to December 18 is not kept as written');
  }
  for (const [date, day] of Object.entries(history.days ?? {})) {
    for (const old of Object.keys(RENAMED)) if (old in day) problems.push(`${date} still holds ${old}`);
    if (date < WINDOW[0] || date > WINDOW[1]) continue;
    for (const id of STALE_SERVICES) if (day[id]?.counts?.partial_outage) problems.push(`${date} ${id} still counts the monitoring error`);
  }
  for (const date of LATE.days) for (const id of LATE.services) if ((history.days?.[date]?.[id]?.notes ?? []).some((note) => note.includes(LATE.note))) problems.push(`${date} ${id} still counts the late release as an outage`);
  if (!history.days?.['2026-12-12']?.['persi-install']?.counts?.major_outage) problems.push('the install script outage left the daily counts');
  return problems;
}

async function main() {
  const check = process.argv.includes('--check');
  const historyPath = new URL('../data/history.json', import.meta.url);
  const incidentsPath = new URL('../data/incidents.json', import.meta.url);
  const history = JSON.parse(await readFile(historyPath, 'utf8'));
  const stored = JSON.parse(await readFile(incidentsPath, 'utf8'));
  if (check) {
    const problems = verify({ history, incidents: stored.incidents });
    for (const problem of problems) console.error(`correct-history: ${problem}`);
    if (problems.length) process.exit(1);
    console.log('correct-history: four December records corrected; the install script outage of December 10 to 18 is kept');
    return;
  }
  const fixed = correct({ history, incidents: stored.incidents });
  if (!fixed.changed) return console.log('correct-history: nothing to do');
  await writeFile(historyPath, `${JSON.stringify(fixed.history)}\n`);
  await writeFile(incidentsPath, `${JSON.stringify({ ...stored, incidents: fixed.incidents }, null, 2)}\n`);
  console.log('correct-history: record corrected');
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) await main();
