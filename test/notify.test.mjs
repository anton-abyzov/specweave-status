import assert from 'node:assert/strict';
import { test } from 'node:test';

import { apply, issueFor, plan } from '../scripts/notify.mjs';

const NOW = Date.parse('2026-12-29T12:00:00Z');
const SINCE = '2026-12-28T00:00:00.000Z';
const names = new Map([['connect', 'Connect relay'], ['signin', 'Sign-in']]);
const context = { since: SINCE, now: NOW, serviceNames: names, pageUrl: 'https://status.persi.dev/' };
const probe = (extra = {}) => ({ id: 'probe:connect:1', serviceId: 'connect', title: 'Connect relay: HTTP 503', level: 'major_outage', stage: 'investigating', origin: 'probe', startedAt: '2026-12-29T11:00:00.000Z', resolvedAt: null, ...extra });
const written = (stages) => ({
  id: 'written:2026-12-29-sign-in', serviceId: 'signin', serviceIds: ['signin', 'connect'], title: 'Sign-in is failing', level: 'partial_outage', origin: 'written',
  startedAt: '2026-12-29T10:00:00.000Z', resolvedAt: stages.includes('resolved') ? '2026-12-29T11:30:00.000Z' : null,
  updates: stages.map((stage, i) => ({ at: `2026-12-29T1${i}:${stage === 'resolved' ? '30' : '00'}:00.000Z`, stage, body: `${stage} text` })),
});

/** A stand-in repository: applies a plan and returns the issues it would then hold. */
function repository(issues = []) {
  const state = issues.map((issue) => ({ ...issue }));
  const log = [];
  const run = (actions) => {
    for (const action of actions) {
      log.push(action.type);
      if (action.type === 'create') state.push({ number: state.length + 1, state: action.close ? 'closed' : 'open', body: action.body, title: action.title });
      const issue = state.find((i) => i.number === action.number);
      if (action.type === 'edit') Object.assign(issue, { body: action.body, title: action.title });
      if (action.type === 'close') issue.state = 'closed';
    }
  };
  return { state, log, run };
}

test('an incident opens one issue, each update comments once, resolving closes it', () => {
  const repo = repository();
  const step = (incidents) => { const actions = plan({ incidents, issues: repo.state, ...context }); repo.run(actions); return actions.map((a) => a.type); };

  assert.deepEqual(step([written(['investigating'])]), ['create']);
  assert.equal(repo.state[0].title, '[Partial outage] Sign-in is failing');
  assert.match(repo.state[0].body, /\*\*Affected:\*\* Sign-in, Connect relay/);
  assert.match(repo.state[0].body, /investigating text/);
  // Running again over the same data does nothing.
  assert.deepEqual(step([written(['investigating'])]), []);

  assert.deepEqual(step([written(['investigating', 'identified'])]), ['comment', 'edit']);
  assert.deepEqual(step([written(['investigating', 'identified'])]), []);
  assert.deepEqual(step([written(['investigating', 'identified', 'resolved'])]), ['comment', 'edit', 'close']);
  assert.equal(repo.state[0].state, 'closed');
  assert.deepEqual(step([written(['investigating', 'identified', 'resolved'])]), []);
  assert.equal(repo.state.length, 1);
});

test('an automatic incident opens and closes its own issue', () => {
  const repo = repository();
  const step = (incidents) => { const actions = plan({ incidents, issues: repo.state, ...context }); repo.run(actions); return actions; };
  const opened = step([probe()]);
  assert.deepEqual(opened.map((a) => a.type), ['create']);
  assert.equal(opened[0].title, '[Outage] Connect relay: HTTP 503');
  assert.equal(opened[0].close, false);
  assert.deepEqual(step([probe({ stage: 'identified' })]), []);
  const closed = step([probe({ stage: 'resolved', resolvedAt: '2026-12-29T11:40:00.000Z' })]);
  assert.deepEqual(closed.map((a) => a.type), ['comment', 'edit', 'close']);
  assert.match(closed[0].body, /\*\*Resolved\*\*, 2026-12-29 11:40 UTC/);
  assert.deepEqual(step([probe({ stage: 'resolved', resolvedAt: '2026-12-29T11:40:00.000Z' })]), []);
});

test('the stored past, corrected records and providers never open an issue', () => {
  const quiet = [
    probe({ id: 'probe:connect:old', startedAt: '2026-12-10T06:42:04.671Z', resolvedAt: '2026-12-24T15:59:11.207Z' }),
    probe({ id: 'probe:connect:old-open', startedAt: '2026-11-14T00:00:00.000Z' }),
    probe({ id: 'probe:persi-home:1', startedAt: '2026-12-28T06:42:04.671Z', corrected: 'monitoring-error' }),
    probe({ id: 'github:abc', origin: 'upstream' }),
    probe({ id: 'probe:connect:missed-long-ago', startedAt: '2026-12-28T01:00:00.000Z', resolvedAt: '2026-12-28T02:00:00.000Z' }),
  ];
  assert.deepEqual(plan({ incidents: quiet, issues: [], ...context }), []);
  // One that opened and closed between two runs still reaches the owner, already closed.
  const missed = plan({ incidents: [probe({ resolvedAt: '2026-12-29T11:20:00.000Z' })], issues: [], ...context });
  assert.deepEqual(missed.map((a) => [a.type, a.close]), [['create', true]]);
  assert.match(missed[0].body, /Our checks pass again\./);
});

test('a closed issue is left alone and a withdrawn incident closes its issue', () => {
  const incident = written(['investigating']);
  const body = issueFor(incident, context).body;
  assert.deepEqual(plan({ incidents: [written(['investigating', 'identified'])], issues: [{ number: 4, state: 'closed', body }], ...context }), []);
  const withdrawn = plan({ incidents: [], issues: [{ number: 4, state: 'open', body }, { number: 5, state: 'open', body: 'an unrelated issue' }], ...context });
  assert.deepEqual(withdrawn.map((a) => [a.type, a.number]), [['comment', 4], ['close', 4]]);
});

test('the plan becomes GitHub API calls, with the owner assigned to a new issue', async () => {
  const calls = [];
  const fetch = async (url, init) => { calls.push([init.method, url.replace('https://api.github.com/repos/acme/status', ''), JSON.parse(init.body)]); return { ok: true, json: async () => ({ number: 7 }) }; };
  await apply([
    { type: 'create', incident: 'x', title: 'T', body: 'B', close: true },
    { type: 'comment', number: 3, body: 'C' },
    { type: 'close', number: 3 },
  ], { repo: 'acme/status', token: 't', assignee: 'owner', fetch });
  assert.deepEqual(calls, [
    ['POST', '/issues', { title: 'T', body: 'B', labels: ['incident'], assignees: ['owner'] }],
    ['PATCH', '/issues/7', { state: 'closed', state_reason: 'completed' }],
    ['POST', '/issues/3/comments', { body: 'C' }],
    ['PATCH', '/issues/3', { state: 'closed', state_reason: 'completed' }],
  ]);
  await assert.rejects(apply([{ type: 'close', number: 1 }], { repo: 'acme/status', token: 't', fetch: async () => ({ ok: false, status: 403, text: async () => 'no' }) }), /HTTP 403/);
});

test('two updates in the same minute each get a comment, and a new title reaches the issue', () => {
  const repo = repository();
  const step = (incidents) => { const actions = plan({ incidents, issues: repo.state, ...context }); repo.run(actions); return actions.map((a) => a.type); };
  const at = '2026-12-29T10:00:00.000Z';
  const incident = (updates, extra = {}) => ({ ...written(['investigating']), updates, ...extra });
  const first = { at, stage: 'investigating', body: 'one' };
  assert.deepEqual(step([incident([first])]), ['create']);
  assert.deepEqual(step([incident([first, { at, stage: 'identified', body: 'two' }])]), ['comment', 'edit']);
  assert.deepEqual(step([incident([first, { at, stage: 'identified', body: 'two' }, { at, stage: 'identified', body: 'three' }])]), ['comment', 'edit']);
  assert.deepEqual(step([incident([first, { at, stage: 'identified', body: 'two' }, { at, stage: 'identified', body: 'three' }])]), []);
  // Raised from partial outage to outage with no new update.
  const raised = incident([first, { at, stage: 'identified', body: 'two' }, { at, stage: 'identified', body: 'three' }], { level: 'major_outage' });
  assert.deepEqual(step([raised]), ['edit']);
  assert.equal(repo.state[0].title, '[Outage] Sign-in is failing');
  assert.deepEqual(step([raised]), []);
});
