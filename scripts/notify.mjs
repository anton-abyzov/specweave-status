// Keeps one GitHub issue per incident, so the owner and anyone watching the
// repository get GitHub's email and phone notification when an incident
// opens, gets an update or is resolved. Runs after each publish; a second run
// over the same data does nothing.
//
// Environment: GITHUB_TOKEN, GITHUB_REPOSITORY, NOTIFY_SINCE (ISO date: older
// incidents never get an issue), NOTIFY_ASSIGNEE (optional login), PAGE_URL.
import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';

const LABEL = 'incident';
const LEVELS = { degraded: 'Needs attention', partial_outage: 'Partial outage', major_outage: 'Outage', maintenance: 'Maintenance' };
const STAGES = { investigating: 'Investigating', identified: 'Identified', monitoring: 'Monitoring', resolved: 'Resolved' };
/** An incident that opened and closed between two runs still gets an issue, if it ended this recently. */
const MISSED_MS = 24 * 60 * 60 * 1000;
const marker = (id) => `<!-- incident:${id} -->`;
const updateMarker = (key) => `<!-- update:${key} -->`;
/** Each update with a key that stays unique when two share a minute. */
function keyed(updates) {
  const seen = new Map();
  return updates.map((update) => {
    const base = `${update.at} ${update.stage}`;
    const count = (seen.get(base) ?? 0) + 1;
    seen.set(base, count);
    return { ...update, key: count > 1 ? `${base} ${count}` : base };
  });
}
const when = (iso) => `${new Date(iso).toISOString().slice(0, 16).replace('T', ' ')} UTC`;

/** The updates of an incident; an automatic one has a start and, once over, an end. */
function updatesOf(incident) {
  if (incident.updates?.length) return keyed(incident.updates);
  const updates = [{ at: incident.startedAt, stage: 'investigating', body: 'Our checks found this problem.' }];
  if (incident.resolvedAt) updates.push({ at: incident.resolvedAt, stage: 'resolved', body: 'Our checks pass again.' });
  return keyed(updates);
}

const updateText = (update) => `**${STAGES[update.stage] ?? 'Update'}**, ${when(update.at)}\n\n${update.body || ''}`.trim();

export function issueFor(incident, { serviceNames, pageUrl }) {
  const services = (incident.serviceIds ?? [incident.serviceId]).map((id) => serviceNames.get(id) ?? id).join(', ');
  return {
    title: `[${LEVELS[incident.level] ?? 'Incident'}] ${incident.title}`.slice(0, 250),
    body: [
      marker(incident.id),
      `**Affected:** ${services}`,
      `**Started:** ${when(incident.startedAt)}`,
      `**Source:** ${incident.origin === 'written' ? 'written by a maintainer' : 'found by the automatic checks'}`,
      '',
      ...updatesOf(incident).flatMap((update) => [updateMarker(update.key), updateText(update), '']),
      `Live status: ${pageUrl}`,
    ].join('\n'),
  };
}

/**
 * What to do so the issues match the incidents. Pure: `issues` is what the
 * repository holds now ({ number, state, title, body }), the result is a list of
 * create, comment, edit and close steps.
 */
export function plan({ incidents, issues, since, now, serviceNames, pageUrl }) {
  const actions = [];
  const byId = new Map();
  for (const issue of issues) {
    const id = /<!-- incident:(.+?) -->/.exec(issue.body ?? '')?.[1];
    if (id && !byId.has(id)) byId.set(id, issue);
  }
  const wanted = incidents.filter((incident) => incident.origin !== 'upstream' && !incident.corrected && incident.startedAt >= since);
  const live = new Set(wanted.map((incident) => incident.id));
  for (const incident of wanted) {
    const issue = byId.get(incident.id);
    const draft = issueFor(incident, { serviceNames, pageUrl });
    if (!issue) {
      if (incident.resolvedAt && now - Date.parse(incident.resolvedAt) > MISSED_MS) continue;
      actions.push({ type: 'create', incident: incident.id, ...draft, close: Boolean(incident.resolvedAt) });
      continue;
    }
    if (issue.state !== 'open') continue;
    const fresh = updatesOf(incident).filter((update) => !issue.body.includes(updateMarker(update.key)));
    for (const update of fresh) actions.push({ type: 'comment', number: issue.number, body: updateText(update) });
    if (fresh.length || issue.body !== draft.body || (issue.title !== undefined && issue.title !== draft.title)) actions.push({ type: 'edit', number: issue.number, ...draft });
    if (incident.resolvedAt) actions.push({ type: 'close', number: issue.number });
  }
  // An incident file that was removed: say so and close, so no issue stays open for ever.
  for (const [id, issue] of byId) {
    if (issue.state === 'open' && !live.has(id)) {
      actions.push({ type: 'comment', number: issue.number, body: 'This incident was withdrawn from the status page.' });
      actions.push({ type: 'close', number: issue.number });
    }
  }
  return actions;
}

/** Carries the plan out through the GitHub API. */
export async function apply(actions, { repo, token, assignee, fetch = globalThis.fetch }) {
  const call = async (method, path, body) => {
    const response = await fetch(`https://api.github.com/repos/${repo}${path}`, {
      method,
      headers: { authorization: `Bearer ${token}`, accept: 'application/vnd.github+json', 'content-type': 'application/json', 'user-agent': 'status-notify' },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(20_000),
    });
    if (!response.ok) throw new Error(`${method} ${path}: HTTP ${response.status} ${(await response.text()).slice(0, 200)}`);
    return response.json();
  };
  for (const action of actions) {
    if (action.type === 'create') {
      const issue = await call('POST', '/issues', { title: action.title, body: action.body, labels: [LABEL], ...(assignee ? { assignees: [assignee] } : {}) });
      if (action.close) await call('PATCH', `/issues/${issue.number}`, { state: 'closed', state_reason: 'completed' });
    } else if (action.type === 'comment') {
      await call('POST', `/issues/${action.number}/comments`, { body: action.body });
    } else if (action.type === 'edit') {
      await call('PATCH', `/issues/${action.number}`, { title: action.title, body: action.body });
    } else if (action.type === 'close') {
      await call('PATCH', `/issues/${action.number}`, { state: 'closed', state_reason: 'completed' });
    }
    console.log(`${action.type} ${action.number ?? action.incident}`);
  }
}

async function listIssues({ repo, token, fetch = globalThis.fetch }) {
  const issues = [];
  for (let page = 1; page <= 10; page += 1) {
    const response = await fetch(`https://api.github.com/repos/${repo}/issues?state=all&labels=${LABEL}&per_page=100&page=${page}`, {
      headers: { authorization: `Bearer ${token}`, accept: 'application/vnd.github+json', 'user-agent': 'status-notify' },
      signal: AbortSignal.timeout(20_000),
    });
    if (!response.ok) throw new Error(`listing issues: HTTP ${response.status}`);
    const batch = await response.json();
    issues.push(...batch.filter((issue) => !issue.pull_request).map(({ number, state, title, body }) => ({ number, state, title, body: body ?? '' })));
    if (batch.length < 100) break;
  }
  return issues;
}

async function main() {
  const dir = process.argv[2] ?? '.';
  const env = process.env;
  if (!env.GITHUB_TOKEN || !env.GITHUB_REPOSITORY || !env.NOTIFY_SINCE) throw new Error('GITHUB_TOKEN, GITHUB_REPOSITORY and NOTIFY_SINCE are required');
  const read = async (name) => JSON.parse(await readFile(`${dir}/${name}`, 'utf8'));
  const [{ incidents }, { services }] = [await read('incidents.json'), await read('services.json')];
  // Providers' own incidents are theirs to announce; only our services get issues.
  const own = new Set(services.filter((service) => service.group !== 'dependencies').map((service) => service.id));
  const access = { repo: env.GITHUB_REPOSITORY, token: env.GITHUB_TOKEN, assignee: env.NOTIFY_ASSIGNEE };
  const actions = plan({
    incidents: incidents.filter((incident) => (incident.serviceIds ?? [incident.serviceId]).some((id) => own.has(id))),
    issues: await listIssues(access),
    since: new Date(env.NOTIFY_SINCE).toISOString(),
    now: Date.now(),
    serviceNames: new Map(services.map((service) => [service.id, service.name])),
    pageUrl: env.PAGE_URL ?? '',
  });
  if (!actions.length) return console.log('notify: issues already match the incidents');
  await apply(actions, access);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) await main();
