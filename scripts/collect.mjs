// Runs every check once and folds the result into data/. Read-only against
// public endpoints; a failed fetch becomes a status, never a crash.
// `--dry-run` runs every check, prints each result and writes nothing.
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { applyWritten, loadIncidents, mergeWritten } from './incidents.mjs';
import { LABELS, assetState, emptyHistory, healthy, parseIncidentList, parseStatuspage, record, rollup, rollupKnown } from '../public/model.mjs';

export const TIMEOUT_MS = 15_000;
export const SLOW_MS = 6_000;
export const RETRY_WAIT_MS = 3_000;
const USER_AGENT = 'specweave-status (+https://status.spec-weave.com)';

const result = (check, level, detail, ms = null) => ({ id: check.id, name: check.name, level, detail, ms });
const valueAt = (json, path) => path.split('.').reduce((node, key) => (node == null ? undefined : node[key]), json);

function ago(ms) {
  const minutes = Math.max(0, Math.round(ms / 60000));
  if (minutes < 90) return `${minutes} min ago`;
  const hours = Math.round(minutes / 60);
  return hours < 48 ? `${hours} hr ago` : `${Math.round(hours / 24)} days ago`;
}

/**
 * The probes, with everything that touches the outside world passed in so
 * tests can stand in for the network, the clock and the wait between tries.
 */
export function createProber({
  fetch = globalThis.fetch,
  sleep = (ms) => new Promise((done) => setTimeout(done, ms)),
  now = () => Date.now(),
  clock = () => performance.now(),
  env = process.env,
  releaseRepo = null,
} = {}) {
  async function fetchOnce(url, init = {}) {
    const started = clock();
    const headers = { 'user-agent': USER_AGENT, ...(init.headers ?? {}) };
    if (url.startsWith('https://api.github.com/') && env.GITHUB_TOKEN) headers.authorization = `Bearer ${env.GITHUB_TOKEN}`;
    const response = await fetch(url, { redirect: 'follow', signal: AbortSignal.timeout(TIMEOUT_MS), ...init, headers });
    const body = init.method === 'HEAD' || init.discardBody ? '' : await response.text();
    if (init.discardBody) await response.body?.cancel().catch(() => {});
    return { url: response.url, status: response.status, ok: response.ok, location: response.headers?.get?.('location') ?? null, body, ms: Math.round(clock() - started) };
  }

  /** One retry: a single dropped connection from a CI runner is not an outage. */
  async function fetchWithRetry(url, init) {
    try {
      const first = await fetchOnce(url, init);
      if (first.status < 500) return first;
    } catch {}
    await sleep(RETRY_WAIT_MS);
    return fetchOnce(url, init);
  }

  const releases = new Map();
  /** The newest published release of a repository, read once per round; null when it cannot be read. */
  function latestRelease(repo) {
    if (!repo) return Promise.resolve(null);
    if (!releases.has(repo)) {
      releases.set(repo, (async () => {
        try {
          const response = await fetchWithRetry(`https://api.github.com/repos/${repo}/releases/latest`);
          if (!response.ok) return null;
          const json = JSON.parse(response.body);
          if (typeof json.tag_name !== 'string' || !Array.isArray(json.assets)) return null;
          return { tag: json.tag_name, publishedAt: json.published_at, assets: json.assets.map((asset) => asset.name) };
        } catch {
          return null;
        }
      })());
    }
    return releases.get(repo);
  }

  const lists = new Map();
  /** The newest stable release that carries a file, as the app's updater finds it; null when none does or the list cannot be read. */
  function releaseList(repo) {
    if (!lists.has(repo)) {
      lists.set(repo, (async () => {
        try {
          const response = await fetchWithRetry(`https://api.github.com/repos/${repo}/releases?per_page=30`);
          const json = response.ok ? JSON.parse(response.body) : null;
          return Array.isArray(json) ? json : null;
        } catch {
          return null;
        }
      })());
    }
    return lists.get(repo);
  }
  const carries = (entry, asset) => !entry?.draft && !entry?.prerelease && typeof entry?.tag_name === 'string' && (entry.assets ?? []).some((a) => a?.name === asset);
  const releaseWith = async (repo, asset) => (await releaseList(repo))?.find((entry) => carries(entry, asset))?.tag_name ?? null;
  /** Whether a tag is a stable release that carries the file; null when the list cannot be read. */
  async function stableWith(repo, tag, asset) {
    const list = await releaseList(repo);
    return list ? list.some((entry) => entry?.tag_name === tag && carries(entry, asset)) : null;
  }

  /**
   * A pool of workers whose addresses come from a secret, so the public config
   * and page never name them. Reports how many answer /health with a running scheduler.
   */
  async function probeWorkers(check) {
    const urls = (env[check.urlsEnv] ?? '').split(/[\s,]+/).filter(Boolean);
    if (!urls.length) return result(check, 'unknown', 'Not configured');
    const answers = await Promise.all(urls.map(async (url) => {
      try {
        const response = await fetchWithRetry(url);
        const json = response.ok ? JSON.parse(response.body) : null;
        return { up: json?.status === 'ok' && json?.scheduler?.running === true, ms: response.ms };
      } catch {
        return { up: false, ms: null };
      }
    }));
    const up = answers.filter((a) => a.up).length;
    const level = up === urls.length ? 'operational' : up === 0 ? 'major_outage' : 'degraded';
    const ms = Math.max(0, ...answers.map((a) => a.ms ?? 0));
    return result(check, level, `${up} of ${urls.length} running`, ms);
  }

  /** The newest finished run of a scheduled workflow: green and recent is operational. */
  async function probeWorkflow(check) {
    const response = await fetchWithRetry(`https://api.github.com/repos/${check.repo}/actions/workflows/${check.workflow}/runs?branch=main&status=completed&per_page=1`);
    if (!response.ok) return result(check, 'unknown', `Run history unavailable (HTTP ${response.status})`, response.ms);
    const run = JSON.parse(response.body).workflow_runs?.[0];
    if (!run) return result(check, 'unknown', 'No run yet', response.ms);
    const age = now() - Date.parse(run.updated_at);
    if (!Number.isFinite(age)) return result(check, 'unknown', 'Run history has no date', response.ms);
    // A run that was cancelled or skipped says nothing about the install.
    if (run.conclusion === 'cancelled' || run.conclusion === 'skipped') return result(check, 'unknown', `Last run was ${run.conclusion} ${ago(age)}`, response.ms);
    if (run.conclusion !== 'success') return result(check, 'partial_outage', `Last run failed ${ago(age)}`, response.ms);
    if (age > (check.maxAgeHours ?? 36) * 3600000) return result(check, 'unknown', `Last run was ${ago(age)}`, response.ms);
    return result(check, 'operational', `Passed ${ago(age)}`, response.ms);
  }

  const fetchCheck = (check) => fetchWithRetry(check.url, check.kind === 'download' ? { headers: { range: 'bytes=0-0' }, discardBody: true } : {});
  const probeUrl = async (check) => judge(check, await fetchCheck(check));

  /**
   * A file the newest release still lacks past the limit. While an earlier
   * release serves it, the release is late and the service is up: that needs
   * attention, and is an outage only when no release serves the file or the
   * address fails.
   */
  async function probeLate(check, release, repo) {
    const published = `${release.tag} was published ${ago(now() - Date.parse(release.publishedAt))}`;
    let url = check.url;
    let tag = null;
    if (url.includes('/releases/latest/download/')) {
      // "latest" has no such file; the updater falls back to the newest release that does.
      tag = await releaseWith(repo, check.asset);
      if (!tag || tag === release.tag) return result(check, 'major_outage', `No release serves this file: ${published}`);
      url = `https://github.com/${repo}/releases/download/${tag}/${check.asset}`;
    }
    const response = await fetchCheck({ ...check, url });
    const outcome = judge({ ...check, url, expectedUrl: undefined }, response);
    if (outcome.level !== 'operational' && outcome.level !== 'degraded') return outcome;
    if (!tag) {
      // A download address redirects to the release it serves; the first hop names it.
      const hop = await fetchWithRetry(url, { redirect: 'manual', discardBody: true });
      const prefix = `https://github.com/${repo}/releases/download/`;
      const [served, file, ...rest] = hop.status >= 300 && hop.status < 400 && hop.location?.startsWith(prefix) ? hop.location.slice(prefix.length).split('/') : [];
      // Only this file, from a stable release: a preview or another file is not a working download.
      if (served && file === check.asset && rest.length === 0 && (await stableWith(repo, served, check.asset)) !== false) tag = served;
    }
    if (!tag || tag === release.tag) return result(check, 'major_outage', `No release serves this file: ${published}`);
    return { ...result(check, 'degraded', `Serving ${tag}: ${release.tag} does not have this file yet`, response.ms), late: true, lateRelease: release.tag };
  }

  function judge(check, response) {
    if (!response.ok) {
      return result(check, response.status >= 500 || response.status === 404 ? 'major_outage' : 'partial_outage', `HTTP ${response.status}`, response.ms);
    }
    const slow = response.ms > SLOW_MS;
    const timing = `${response.ms} ms`;
    switch (check.kind) {
      case 'http':
        if (check.expectedUrl && response.url !== check.expectedUrl) {
          return result(check, 'partial_outage', 'Redirect reached an unexpected destination', response.ms);
        }
        if (check.expectedUrl && response.status !== 200) {
          return result(check, 'partial_outage', 'Expected destination did not return HTTP 200', response.ms);
        }
        if (check.expect && !response.body.includes(check.expect)) return result(check, 'partial_outage', 'Page loaded without its expected content', response.ms);
        return result(check, slow ? 'degraded' : 'operational', slow ? `Slow response (${timing})` : `Responding in ${timing}`, response.ms);
      case 'download':
        return result(check, slow ? 'degraded' : 'operational', slow ? `Slow response (${timing})` : 'Download available', response.ms);
      case 'npm': {
        const json = JSON.parse(response.body);
        if (typeof json.version !== 'string') return result(check, 'partial_outage', 'Registry returned no version', response.ms);
        const name = typeof json.name === 'string' ? json.name : new URL(check.url).pathname.split('/').filter(Boolean)[0];
        return result(check, slow ? 'degraded' : 'operational', `${name}@${json.version}`, response.ms);
      }
      case 'release': {
        const release = JSON.parse(response.body);
        if (typeof release.tag_name !== 'string') return result(check, 'partial_outage', 'No published release', response.ms);
        const date = new Date(release.published_at).toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric', timeZone: 'UTC' });
        return result(check, 'operational', `${release.tag_name}, published ${date}`, response.ms);
      }
      case 'json': {
        const json = JSON.parse(response.body);
        if (check.expectKey && !(check.expectKey in json)) return result(check, 'partial_outage', `Missing "${check.expectKey}"`, response.ms);
        // A store answers 200 with an empty list once a listing is gone.
        if (check.expectNonEmpty && !(Array.isArray(json[check.expectNonEmpty]) && json[check.expectNonEmpty].length > 0)) return result(check, 'partial_outage', check.emptyDetail ?? `"${check.expectNonEmpty}" is empty`, response.ms);
        const off = (check.expectTrue ?? []).find((path) => valueAt(json, path) !== true);
        if (off) return result(check, 'partial_outage', `"${off}" is not true`, response.ms);
        if (slow) return result(check, 'degraded', `Slow response (${timing})`, response.ms);
        return result(check, 'operational', check.okDetail ?? (json.version ? `Version ${json.version}` : `Responding in ${timing}`), response.ms);
      }
      default:
        return result(check, 'unknown', 'Unsupported check');
    }
  }

  async function probe(check) {
    let outcome;
    try {
      if (check.kind === 'workers') return await probeWorkers(check);
      if (check.kind === 'workflow') return await probeWorkflow(check);
      if (check.asset) {
        // Some files are attached after the release is published. Inside the limit
        // that is a pending release; past it the release is late.
        const repo = check.repo ?? releaseRepo;
        const release = await latestRelease(repo);
        const state = assetState(release, check.asset, now());
        // The release could not be read: the address decides, and nothing about a late release is settled this round.
        if (state === 'unknown') return { ...(await probeUrl(check)), releaseUnknown: true };
        if (state === 'pending') return result(check, 'pending', `Not attached yet: ${release.tag} was published ${ago(now() - Date.parse(release.publishedAt))}`);
        outcome = state === 'missing' ? await probeLate(check, release, repo) : await probeUrl(check);
      } else {
        outcome = await probeUrl(check);
      }
    } catch (error) {
      const timeout = error?.name === 'TimeoutError' || error?.name === 'AbortError';
      outcome = result(check, 'major_outage', timeout ? 'Timed out' : 'Connection failed');
    }
    // A listing on someone else's store can refuse a CI runner; that is worth a look, not an outage.
    if (check.soft && (outcome.level === 'major_outage' || outcome.level === 'partial_outage')) outcome.level = 'degraded';
    return outcome;
  }

  async function readFeed(service) {
    const parse = (json) => (service.feed.kind === 'incident-list'
      ? parseIncidentList(json, service.feed, service.id, now())
      : parseStatuspage(json, service.feed, service.id));
    try {
      const response = await fetchWithRetry(service.feed.url, { headers: { accept: 'application/json' } });
      return parse(response.ok ? JSON.parse(response.body) : null);
    } catch {
      return parse(null);
    }
  }

  /** One round over every service in the config. */
  async function round(config) {
    return Promise.all(config.services.map(async (service) => {
      if (service.feed) {
        const feed = await readFeed(service);
        return { id: service.id, name: service.name, level: feed.level, detail: feed.detail, components: feed.components, upstream: feed.incidents, probed: false };
      }
      const components = await Promise.all(service.checks.map(probe));
      const level = rollupKnown(components.map((c) => c.level));
      const worst = components.find((c) => c.level === level && level !== 'operational');
      let detail = components.length === 1 ? components[0].detail : `All ${components.length} checks passing`;
      if (worst) detail = components.length === 1 ? worst.detail : `${worst.name}: ${worst.detail}`;
      // Late release files and nothing else wrong: the service is up on an earlier release.
      const down = components.filter((c) => !healthy(c.level) && c.level !== 'unknown');
      const late = down.length > 0 && down.every((c) => c.late) ? { late: true, lateRelease: down[0].lateRelease } : {};
      const blind = components.some((c) => c.releaseUnknown) ? { releaseUnknown: true } : {};
      return { id: service.id, name: service.name, level, detail, components: components.map(({ late: _late, lateRelease, releaseUnknown, ...c }) => c), upstream: [], probed: true, ...late, ...blind };
    }));
  }

  return { probe, readFeed, round, latestRelease, releaseWith };
}

export const lateTitle = (tag) => `${tag} is not out for every platform yet`;

/**
 * One incident per late release, however many rows it touches. It opens when a
 * row first reads late, gathers the rows that follow, and closes when none is
 * late any more and each of them is up.
 */
export function foldLate(incidents, services, now) {
  const at = new Date(now).toISOString();
  const byId = new Map(services.map((service) => [service.id, service]));
  const lateBy = new Map();
  for (const service of services.filter((s) => s.late && s.lateRelease)) lateBy.set(service.lateRelease, [...(lateBy.get(service.lateRelease) ?? []), service.id]);
  const list = incidents.map((incident) => {
    if (incident.origin !== 'release' || incident.resolvedAt) return incident;
    const ids = lateBy.get(incident.release);
    if (ids) {
      lateBy.delete(incident.release);
      return { ...incident, serviceIds: [...new Set([...incident.serviceIds, ...ids])], updatedAt: at, clear: 0 };
    }
    // Settled for a row when it is up, or late on a newer release; never while the release could not be read.
    const settled = (s) => !s || (!s.releaseUnknown && (healthy(s.probeLevel ?? s.level) || (s.late && s.lateRelease !== incident.release)));
    if (!incident.serviceIds.every((id) => settled(byId.get(id)))) return incident.clear ? { ...incident, clear: 0 } : incident;
    // Two clear rounds in a row, as for every other incident.
    if ((incident.clear ?? 0) + 1 < 2) return { ...incident, clear: (incident.clear ?? 0) + 1 };
    const updates = incident.updates ? { updates: [...incident.updates, { at, stage: 'resolved', body: `The files of ${incident.release} are attached, or a newer release replaced it.` }] } : {};
    return { ...incident, ...updates, stage: 'resolved', updatedAt: at, resolvedAt: at };
  });
  for (const [tag, ids] of lateBy) {
    // A release that turns late again after its record closed gets a new record, and so a new alert.
    const id = list.some((incident) => incident.id === `release:${tag}`) ? `release:${tag}:${now}` : `release:${tag}`;
    list.push({ id, release: tag, serviceId: ids[0], serviceIds: ids, title: lateTitle(tag), level: 'degraded', stage: 'identified', origin: 'release', startedAt: at, updatedAt: at, resolvedAt: null, url: null });
  }
  return list;
}

/** Folds one round into the stored incidents and history. Pure apart from its inputs. */
export function fold({ services: probed, previousIncidents, history, now, written = [], broken = [] }) {
  // A file that cannot be read still counts through its stored copy: a typo in an open outage must not show the service as up.
  const kept = new Set(broken);
  const active = [...previousIncidents.filter((incident) => incident.origin === 'written' && kept.has(incident.id) && !written.some((w) => w.id === incident.id)), ...written];
  const services = applyWritten(probed, active);
  // Upstream incidents: keep each one seen; when it leaves the feed it is resolved.
  const at = new Date(now).toISOString();
  const seenUpstream = new Map(services.flatMap((s) => s.upstream).map((i) => [i.id, i]));
  const feedOk = new Set(services.filter((s) => !s.probed && s.level !== 'unknown').map((s) => s.id));
  const incidents = previousIncidents.map((incident) => {
    if (incident.origin !== 'upstream') return incident;
    const current = seenUpstream.get(incident.id);
    seenUpstream.delete(incident.id);
    if (current) return { ...incident, ...current };
    if (!incident.resolvedAt && feedOk.has(incident.serviceId)) return { ...incident, stage: 'resolved', updatedAt: at, resolvedAt: at };
    return incident;
  });
  incidents.push(...seenUpstream.values());
  const folded = record(history, mergeWritten(incidents, written, broken), services, now);
  folded.incidents = foldLate(folded.incidents, services, now);
  const status = {
    schemaVersion: 1,
    generatedAt: at,
    level: rollup(services.map((s) => s.level)),
    services: services.map(({ upstream, probed, probeLevel, probeDetail, late, lateRelease, releaseUnknown, ...service }) => service),
  };
  return { status, history: folded.history, incidents: folded.incidents };
}

async function main() {
  const dryRun = process.argv.includes('--dry-run');
  const config = JSON.parse(await readFile(new URL('../config/services.json', import.meta.url), 'utf8'));
  const load = async (path, fallback) => {
    try { return JSON.parse(await readFile(path, 'utf8')); } catch { return fallback; }
  };
  const now = Date.now();
  const services = await createProber({ releaseRepo: config.releaseRepo }).round(config);

  for (const service of services) {
    console.log(`${service.id.padEnd(18)} ${LABELS[service.level].padEnd(16)} ${service.detail}`);
    if (dryRun) for (const c of service.components) console.log(`  ${c.id.padEnd(20)} ${LABELS[c.level].padEnd(16)} ${c.detail ?? ''}`);
  }
  if (dryRun) return;

  await mkdir(new URL('../data/', import.meta.url), { recursive: true });
  const historyPath = new URL('../data/history.json', import.meta.url);
  const incidentsPath = new URL('../data/incidents.json', import.meta.url);
  const previous = await load(incidentsPath, { schemaVersion: 1, incidents: [] });
  const written = await loadIncidents(new URL('../incidents/', import.meta.url), new Set(config.services.map((s) => s.id)));
  for (const error of written.errors) console.error(`::warning::Skipped a written incident. ${error}`);
  const folded = fold({ services, previousIncidents: previous.incidents, history: await load(historyPath, emptyHistory()), now, written: written.incidents, broken: written.broken });
  await writeFile(new URL('../data/status.json', import.meta.url), `${JSON.stringify(folded.status, null, 2)}\n`);
  await writeFile(historyPath, `${JSON.stringify(folded.history)}\n`);
  await writeFile(incidentsPath, `${JSON.stringify({ schemaVersion: 1, incidents: folded.incidents }, null, 2)}\n`);
  if (process.env.GITHUB_OUTPUT) await writeFile(process.env.GITHUB_OUTPUT, `observed_at=${folded.status.generatedAt}\n`, { flag: 'a' });
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) await main();
