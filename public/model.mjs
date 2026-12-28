// Pure status model shared by the collector (Node) and the page (browser).

export const LEVELS = ['major_outage', 'partial_outage', 'degraded', 'unknown', 'maintenance', 'pending', 'operational'];
export const LABELS = {
  operational: 'Operational',
  pending: 'Pending release',
  degraded: 'Needs attention',
  partial_outage: 'Partial outage',
  major_outage: 'Outage',
  maintenance: 'Maintenance',
  unknown: 'Not checked',
};
/** How long a file may be missing from a new release before that counts as an outage. */
export const PENDING_MS = 2 * 60 * 60 * 1000;
export const HISTORY_DAYS = 90;
/** Consecutive checks needed to open or resolve an incident. */
export const CONFIRMATIONS = 2;
const MAX_NOTES = 4;
const MAX_INCIDENTS = 200;

export const isLevel = (value) => LEVELS.includes(value);
/** Levels that count as up. A release file that is still being attached is up. */
export const healthy = (level) => level === 'operational' || level === 'maintenance' || level === 'pending';

/**
 * Where a release file stands: `present`, `pending` (the release is younger
 * than the limit, so the file may still be on its way), `missing`, or
 * `unknown` when the release could not be read.
 */
export function assetState(release, asset, now) {
  if (!release || !Array.isArray(release.assets)) return 'unknown';
  if (release.assets.includes(asset)) return 'present';
  const published = Date.parse(release.publishedAt);
  if (!Number.isFinite(published)) return 'missing';
  return now - published < PENDING_MS ? 'pending' : 'missing';
}

/** The worst level; unknown when there is nothing to judge. */
export function rollup(levels) {
  let worst = null;
  for (const level of levels) {
    const rank = LEVELS.indexOf(level);
    if (rank >= 0 && (worst === null || rank < worst)) worst = rank;
  }
  return worst === null ? 'unknown' : LEVELS[worst];
}

/** A provider's link as an http(s) address, or the fallback: a feed never gets to put another scheme in a link. */
export function safeUrl(value, fallback) {
  if (typeof value !== 'string' || !value.trim()) return fallback;
  try {
    const url = new URL(value, fallback);
    return url.protocol === 'https:' || url.protocol === 'http:' ? url.href : fallback;
  } catch {
    return fallback;
  }
}

/** Worst known level; unknown only when nothing is known. */
export function rollupKnown(levels) {
  const known = [...levels].filter((level) => level !== 'unknown');
  return known.length ? rollup(known) : 'unknown';
}

export const utcDate = (ms) => new Date(ms).toISOString().slice(0, 10);

export function historyDates(now, days = HISTORY_DAYS) {
  const today = Date.parse(`${utcDate(now)}T00:00:00Z`);
  return Array.from({ length: days }, (_, i) => utcDate(today - (days - 1 - i) * 86400000));
}

const COMPONENT_LEVELS = {
  operational: 'operational',
  degraded_performance: 'degraded',
  partial_outage: 'partial_outage',
  major_outage: 'major_outage',
  under_maintenance: 'maintenance',
};
const IMPACT_LEVELS = { none: 'degraded', minor: 'degraded', major: 'partial_outage', critical: 'major_outage', maintenance: 'maintenance' };
const STAGES = ['investigating', 'identified', 'monitoring', 'resolved'];

/**
 * Reads an Atlassian Statuspage summary.json into components and incidents
 * for the listed component names. Anything unreadable becomes unknown.
 */
export function parseStatuspage(json, feed, serviceId) {
  if (!json || !Array.isArray(json.components)) {
    return { level: 'unknown', detail: 'Public status page unavailable.', components: [], incidents: [] };
  }
  const wanted = new Set(feed.components);
  const components = [];
  const ids = new Set();
  const seen = new Set();
  for (const component of json.components) {
    if (!component || component.group === true || !wanted.has(component.name) || seen.has(component.name)) continue;
    seen.add(component.name);
    ids.add(component.id);
    const level = COMPONENT_LEVELS[component.status] ?? 'unknown';
    components.push({
      id: component.name.toLowerCase().replace(/[^a-z0-9]+/g, '-'),
      name: component.name,
      level,
      detail: level === 'operational' ? null : String(component.status).replaceAll('_', ' '),
    });
  }
  const incidents = [];
  for (const incident of Array.isArray(json.incidents) ? json.incidents : []) {
    if (!incident?.name || !incident.started_at && !incident.created_at) continue;
    const touched = (incident.components ?? []).map((c) => c.id);
    // Keep incidents on a tracked component; `ignoreUnlisted` also drops ones that name no component.
    if (touched.length > 0 ? !touched.some((id) => ids.has(id)) : feed.ignoreUnlisted) continue;
    const stage = STAGES.includes(incident.status) ? incident.status : incident.status === 'postmortem' ? 'resolved' : 'investigating';
    const startedAt = new Date(incident.started_at ?? incident.created_at).toISOString();
    incidents.push({
      id: `${serviceId}:${incident.id}`,
      serviceId,
      title: String(incident.name).slice(0, 240),
      level: IMPACT_LEVELS[incident.impact] ?? 'degraded',
      stage,
      origin: 'upstream',
      startedAt,
      updatedAt: new Date(incident.updated_at ?? startedAt).toISOString(),
      resolvedAt: stage === 'resolved' ? new Date(incident.resolved_at ?? incident.updated_at ?? startedAt).toISOString() : null,
      url: safeUrl(incident.shortlink, feed.page),
    });
  }
  const open = incidents.filter((incident) => !incident.resolvedAt);
  const level = rollup([...components.map((c) => c.level), ...open.map((i) => i.level), 'operational']);
  const affected = components.filter((c) => c.level !== 'operational');
  return {
    level: components.length === 0 && open.length === 0 ? 'unknown' : level,
    detail: open[0]?.title ?? (affected.length ? `${affected.map((c) => c.name).join(', ')}: ${affected[0].detail}` : 'All tracked components operational.'),
    components,
    incidents,
  };
}

const SEVERITY_LEVELS = { low: 'degraded', medium: 'partial_outage', high: 'major_outage' };
const FEED_LOOKBACK_MS = 14 * 86400000;

/**
 * Reads a Google Cloud style incidents list (an array, newest first) and keeps
 * the incidents that name one of the listed products. No open incident means operational.
 */
export function parseIncidentList(json, feed, serviceId, now) {
  if (!Array.isArray(json)) {
    return { level: 'unknown', detail: 'Public status page unavailable.', components: [], incidents: [] };
  }
  const wanted = (feed.products ?? []).map((name) => name.toLowerCase());
  const iso = (value) => (Number.isFinite(Date.parse(value)) ? new Date(value).toISOString() : null);
  const incidents = [];
  for (const incident of json) {
    const products = (Array.isArray(incident?.affected_products) ? incident.affected_products : []).map((p) => String(p?.title ?? ''));
    if (!products.some((title) => wanted.some((name) => title.toLowerCase().includes(name)))) continue;
    const startedAt = iso(incident.begin) ?? iso(incident.created);
    if (!startedAt) continue;
    const resolvedAt = iso(incident.end);
    if (resolvedAt && now - Date.parse(resolvedAt) > FEED_LOOKBACK_MS) continue;
    incidents.push({
      id: `${serviceId}:${incident.id ?? startedAt}`,
      serviceId,
      title: String(incident.external_desc ?? products.join(', ')).slice(0, 240),
      level: SEVERITY_LEVELS[incident.severity] ?? 'degraded',
      stage: resolvedAt ? 'resolved' : 'investigating',
      origin: 'upstream',
      startedAt,
      updatedAt: iso(incident.modified) ?? startedAt,
      resolvedAt,
      url: safeUrl(incident.uri, feed.page),
    });
  }
  const open = incidents.filter((incident) => !incident.resolvedAt);
  return {
    level: rollup([...open.map((i) => i.level), 'operational']),
    detail: open[0]?.title ?? 'No open incidents on tracked products.',
    components: [],
    incidents,
  };
}

/** A day's level: the worst seen, with a single failed check among many capped at Needs attention. */
export function dayLevel(counts = {}) {
  // A pending release file counts as a normal day.
  const known = LEVELS.filter((level) => level !== 'unknown' && level !== 'pending' && (counts[level] ?? 0) > 0);
  // So does a late release: an earlier one was serving.
  const up = (counts.pending ?? 0) + (counts.late ?? 0);
  if (!known.length) return up > 0 ? 'operational' : 'unknown';
  const worst = rollup(known);
  const total = known.reduce((sum, level) => sum + counts[level], up);
  if (!healthy(worst) && counts[worst] === 1 && total > 1) return rollup(['degraded', ...known.filter((l) => l !== worst)]);
  return worst;
}

export function emptyHistory() {
  return { schemaVersion: 1, days: {}, streaks: {} };
}

/** Folds one round of service results into history and incidents. */
export function record(history, incidents, results, now) {
  const date = utcDate(now);
  const at = new Date(now).toISOString();
  const day = { ...(history.days[date] ?? {}) };
  const streaks = { ...history.streaks };
  const list = [...incidents];
  for (const result of results) {
    const entry = day[result.id] ?? { counts: {}, notes: [] };
    // A late release is counted on its own, as up: an earlier release served the file.
    const key = result.late && result.probeLevel === undefined ? 'late' : result.level;
    const counts = { ...entry.counts, [key]: (entry.counts[key] ?? 0) + 1 };
    const note = key !== 'late' && !healthy(result.level) && result.level !== 'unknown' ? result.detail : null;
    const notes = note && !entry.notes.includes(note) && entry.notes.length < MAX_NOTES ? [...entry.notes, note] : entry.notes;
    day[result.id] = { ...entry, counts, notes };
    // Automatic incidents follow what the probes saw, not a level raised by a written incident.
    const seen = result.late ? 'operational' : result.probeLevel ?? result.level;
    const seenDetail = result.probeDetail ?? result.detail;
    if (!result.probed || seen === 'unknown') continue;
    const previous = streaks[result.id];
    const same = previous && healthy(previous.level) === healthy(seen);
    const streak = { level: seen, count: same ? previous.count + 1 : 1, since: same ? previous.since ?? now : now };
    streaks[result.id] = streak;
    const index = list.findIndex((i) => i.origin === 'probe' && i.serviceId === result.id && !i.resolvedAt);
    if (healthy(seen)) {
      if (index >= 0 && streak.count >= CONFIRMATIONS) list[index] = { ...list[index], stage: 'resolved', updatedAt: at, resolvedAt: at };
      else if (index >= 0) list[index] = { ...list[index], stage: 'monitoring', updatedAt: at };
    } else if (index >= 0) {
      list[index] = { ...list[index], level: rollup([list[index].level, seen]), stage: 'identified', updatedAt: at };
    } else if (streak.count >= CONFIRMATIONS) {
      list.push({
        id: `probe:${result.id}:${now}`,
        serviceId: result.id,
        title: seenDetail.startsWith(`${result.name}: `) ? seenDetail : `${result.name}: ${seenDetail}`,
        level: seen,
        stage: 'investigating',
        origin: 'probe',
        startedAt: new Date(streak.since).toISOString(),
        updatedAt: at,
        resolvedAt: null,
        url: null,
      });
    }
  }
  const oldest = historyDates(now)[0];
  const days = Object.fromEntries(Object.entries({ ...history.days, [date]: day }).filter(([d]) => d >= oldest));
  const kept = list.filter((i) => !i.resolvedAt || i.resolvedAt.slice(0, 10) >= oldest).slice(-MAX_INCIDENTS);
  return { history: { schemaVersion: 1, days, streaks }, incidents: kept };
}

export function serviceDays(history, id, now) {
  return historyDates(now).map((date) => {
    const entry = history.days?.[date]?.[id];
    const counts = entry?.counts ?? {};
    const checks = Object.values(counts).reduce((a, b) => a + b, 0);
    const unknown = counts.unknown ?? 0;
    const failures = checks - (counts.operational ?? 0) - (counts.maintenance ?? 0) - (counts.pending ?? 0) - (counts.late ?? 0) - unknown;
    return { date, level: dayLevel(counts), checks, failures, unknown, corrected: entry?.corrected ?? 0, notes: entry?.notes ?? [] };
  });
}

export function uptime(history, id, now, days = HISTORY_DAYS) {
  let known = 0;
  let good = 0;
  for (const date of historyDates(now, days)) {
    const counts = history.days?.[date]?.[id]?.counts ?? {};
    for (const level of LEVELS) {
      if (level === 'unknown') continue;
      known += counts[level] ?? 0;
      if (healthy(level)) good += counts[level] ?? 0;
    }
    known += counts.late ?? 0;
    good += counts.late ?? 0;
  }
  return known === 0 ? null : Math.round((good / known) * 10000) / 100;
}

/** The banner: own services first, dependencies as a qualifier. */
export function headline(services, groups) {
  if (!services.length) return { level: 'unknown', title: 'Status unavailable', description: 'No checks have been published yet.' };
  const deps = new Set(groups.filter((g) => g.id === 'dependencies').map((g) => g.id));
  const trouble = (s) => ['degraded', 'partial_outage', 'major_outage'].includes(s.level);
  const own = services.filter((s) => !deps.has(s.group) && trouble(s));
  const upstream = services.filter((s) => deps.has(s.group) && trouble(s));
  const unknown = services.filter((s) => s.level === 'unknown');
  if (!own.length && !upstream.length) {
    if (unknown.length) return { level: 'unknown', title: 'Some status checks are unavailable', description: unknown.map((s) => s.name).join(', ') };
    return { level: 'operational', title: 'All systems operational', description: `${services.length} services checked` };
  }
  if (!own.length && !unknown.some((s) => !deps.has(s.group))) {
    return {
      level: 'degraded',
      title: 'Our services are operational',
      description: `${upstream.map((s) => s.name).join(', ')} ${upstream.length === 1 ? 'reports' : 'report'} issues upstream.`,
    };
  }
  const all = [...own, ...upstream];
  return {
    level: rollup(all.map((s) => s.level)),
    title: `${all.length} service${all.length === 1 ? '' : 's'} need${all.length === 1 ? 's' : ''} attention`,
    description: all.map((s) => `${s.name}: ${LABELS[s.level]}`).join(' · '),
  };
}
