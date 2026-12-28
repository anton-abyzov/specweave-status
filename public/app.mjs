import { LABELS, headline, rollup, rollupKnown, serviceDays, uptime } from './model.mjs';

// Scheduled runs often start 10-30 minutes late, so allow a few missed rounds.
const STALE_MS = 45 * 60 * 1000;
const BASE = document.documentElement.dataset.base ?? 'data/';
/** On a phone each bar covers this many days, so every screen shows the same 90 days. */
const PHONE_DAYS_PER_BAR = 3;
const PHONE = matchMedia('(max-width: 640px)');
const REFRESH_MS = 2 * 60 * 1000;
const PAST_MS = 14 * 86400000;
/** Incidents with written updates stay listed for the whole history. */
const WRITTEN_PAST_MS = 90 * 86400000;
const STAGES = { investigating: 'Investigating', identified: 'Identified', monitoring: 'Monitoring', resolved: 'Resolved' };
const $ = (selector) => document.querySelector(selector);
const expanded = new Set();
const collapsedGroups = new Set();
let pastOpen = false;
const openDays = new Set();

function el(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs)) {
    if (value === null || value === undefined || value === false) continue;
    if (key === 'class') node.className = value;
    else if (key.startsWith('on')) node.addEventListener(key.slice(2), value);
    else if (key === 'dataset') Object.assign(node.dataset, value);
    else node.setAttribute(key, value === true ? '' : value);
  }
  for (const child of children.flat()) if (child !== null && child !== undefined && child !== false) node.append(child);
  return node;
}

const chip = (level) => el('span', { class: 'chip', dataset: { level } }, LABELS[level]);
const dateLabel = (date) =>
  new Date(`${date}T12:00:00Z`).toLocaleDateString(undefined, { month: 'long', day: 'numeric', year: 'numeric', timeZone: 'UTC' });
const timeLabel = (iso) =>
  new Date(iso).toLocaleString(undefined, { month: 'long', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit', timeZoneName: 'short' });
function age(iso, now) {
  const minutes = Math.max(0, Math.floor((now - Date.parse(iso)) / 60000));
  if (minutes < 1) return 'just now';
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.floor(minutes / 60);
  return hours < 48 ? `${hours} hr ago` : `${Math.floor(hours / 24)} days ago`;
}

async function getJson(path, fallback) {
  try {
    const response = await fetch(`${path}?t=${Date.now()}`, { cache: 'no-store' });
    return response.ok ? await response.json() : fallback;
  } catch {
    return fallback;
  }
}

/** Folds neighbouring days into one bar: the worst known level, with the counts added up. */
function bucket(days, size) {
  if (size <= 1) return days.map((day) => ({ ...day, from: day.date }));
  const bars = [];
  for (let end = days.length; end > 0; end -= size) {
    const span = days.slice(Math.max(0, end - size), end);
    const known = span.map((day) => day.level).filter((level) => level !== 'unknown');
    const sum = (key) => span.reduce((total, day) => total + day[key], 0);
    bars.unshift({
      from: span[0].date,
      date: span.at(-1).date,
      level: known.length ? rollup(known) : 'unknown',
      checks: sum('checks'),
      failures: sum('failures'),
      unknown: sum('unknown'),
      corrected: sum('corrected'),
      notes: [...new Set(span.flatMap((day) => day.notes))].slice(0, 4),
    });
  }
  return bars;
}

function showPopover(bar, day, incidents) {
  const popover = $('#day-popover');
  const related = incidents.filter((i) => i.startedAt.slice(0, 10) <= day.date && (i.resolvedAt ?? '9999').slice(0, 10) >= day.from);
  const observed = day.checks - day.unknown;
  let summary = 'No checks recorded this day.';
  if (observed) summary = day.failures === 0
    ? `${observed} checks passed.`
    : `${day.failures} of ${observed} checks found a problem.`;
  if (day.unknown) summary = `${observed ? summary + ' ' : ''}${day.unknown} checks had unknown results.`;
  popover.replaceChildren(
    el('div', { class: 'popover-head' }, el('span', {}, day.from === day.date ? dateLabel(day.date) : `${dateLabel(day.from)} to ${dateLabel(day.date)}`), chip(day.level)),
    el('p', {}, summary),
    day.corrected ? el('p', {}, `${day.corrected} of them first failed because of a monitoring error. The service was up, so they count as passed.`) : null,
    day.notes.length ? el('ul', {}, day.notes.map((note) => el('li', {}, note))) : null,
    related.length
      ? el('div', { class: 'related' }, el('strong', {}, 'Related incidents'), el('ul', {}, related.slice(0, 3).map((i) => el('li', {}, i.title))))
      : null,
  );
  popover.hidden = false;
  const rect = bar.getBoundingClientRect();
  const width = popover.offsetWidth;
  const left = Math.min(Math.max(8, rect.left + rect.width / 2 - width / 2), document.documentElement.clientWidth - width - 8);
  popover.style.left = `${left + scrollX}px`;
  popover.style.top = `${rect.top + scrollY - popover.offsetHeight - 10}px`;
  document.querySelectorAll('.bar.active').forEach((node) => node.classList.remove('active'));
  bar.classList.add('active');
}
function hidePopover() {
  $('#day-popover').hidden = true;
  document.querySelectorAll('.bar.active').forEach((node) => node.classList.remove('active'));
}

function dayBars(service, allDays, incidents, percent) {
  const days = bucket(allDays, PHONE.matches ? PHONE_DAYS_PER_BAR : 1);
  const own = incidents.filter((i) => (i.serviceIds ?? [i.serviceId]).includes(service.id));
  let active = days.length - 1;
  const bars = days.map((day, index) =>
    el('span', { class: 'bar', dataset: { level: day.level, date: day.date, ...(day.corrected ? { corrected: 'true' } : {}) }, onmouseenter: (event) => { active = index; showPopover(event.currentTarget, day, own); } }),
  );
  const strip = el(
    'div',
    {
      class: 'bars',
      role: 'group',
      tabindex: '0',
      'aria-label': `${service.name}: daily status for the last ${allDays.length} days. Use the arrow keys to read ${days.length === allDays.length ? 'a day' : `${PHONE_DAYS_PER_BAR} days at a time`}.`,
      onmouseleave: hidePopover,
      onblur: hidePopover,
      onfocus: () => showPopover(bars[active], days[active], own),
      onkeydown: (event) => {
        const moves = { ArrowLeft: -1, ArrowRight: 1 };
        if (event.key === 'Home') active = 0;
        else if (event.key === 'End') active = days.length - 1;
        else if (event.key in moves) active = Math.min(days.length - 1, Math.max(0, active + moves[event.key]));
        else return;
        event.preventDefault();
        showPopover(bars[active], days[active], own);
      },
    },
    bars,
  );
  const uptimeLabel = percent === null ? 'No data yet' : `${percent >= 99.995 ? '100' : percent.toFixed(2)}% uptime`;
  return [strip, el('div', { class: 'bar-labels' }, el('span', {}, `${allDays.length} days ago`), el('span', { class: 'bar-uptime' }, uptimeLabel), el('span', {}, 'Today'))];
}

function serviceRow(definition, service, history, incidents, now, servicesById) {
  const days = serviceDays(history, definition.id, now);
  const percent = uptime(history, definition.id, now);
  const open = expanded.has(definition.id);
  const panelId = `panel-${definition.id}`;
  const dependsOn = (definition.dependsOn ?? []).map((id) => servicesById.get(id)).filter(Boolean);
  return el(
    'li',
    { class: 'service', dataset: { serviceId: definition.id } },
    el(
      'div',
      { class: 'service-head' },
      el(
        'button',
        {
          class: 'service-toggle',
          type: 'button',
          'aria-expanded': String(open),
          'aria-controls': panelId,
          onclick: () => { open ? expanded.delete(definition.id) : expanded.add(definition.id); render(); },
        },
        el('span', { class: 'chevron', 'aria-hidden': 'true' }, '›'),
        el('span', { class: 'grow' }, el('div', { class: 'service-name' }, definition.name), el('div', { class: 'service-detail' }, service?.detail ?? definition.description)),
      ),
      chip(service?.level ?? 'unknown'),
    ),
    dayBars(definition, days, incidents, percent),
    open
      ? el(
          'div',
          { class: 'panel', id: panelId },
          service?.detail && definition.description ? el('p', {}, definition.description) : null,
          el('ul', {}, (service?.components ?? []).map((c) =>
            el('li', {}, el('div', {}, el('div', {}, c.name), c.detail ? el('div', { class: 'component-detail' }, c.detail) : null), chip(c.level)),
          )),
          dependsOn.length
            ? el('div', { class: 'panel-section' }, el('span', { class: 'muted' }, 'Depends on'),
                el('div', { class: 'tags' }, dependsOn.map((d) => el('span', { class: 'tag' }, `${d.name}: ${LABELS[d.level]}`))))
            : null,
          el('div', { class: 'panel-section' }, el('span', { class: 'muted' }, 'Used by'),
            el('div', { class: 'tags' }, (definition.usedBy ?? []).map((u) => el('span', { class: 'tag' }, u)))),
          definition.feed
            ? el('div', { class: 'panel-section muted' }, 'Source: ', el('a', { href: definition.feed.page, rel: 'noreferrer' }, new URL(definition.feed.page).host))
            : el('div', { class: 'panel-section muted' }, 'Source: checked from GitHub Actions about every 10 minutes'),
        )
      : null,
  );
}

/** Resolved incidents by the viewer's local day, newest first; the same service and title on one day fold into one row. */
function pastDays(resolved) {
  const days = new Map();
  for (const incident of [...resolved].sort((a, b) => b.resolvedAt.localeCompare(a.resolvedAt))) {
    const date = new Date(incident.resolvedAt).toLocaleDateString(undefined, { month: 'long', day: 'numeric', year: 'numeric' });
    const items = days.get(date) ?? days.set(date, []).get(date);
    const same = items.find((item) => item.incident.serviceId === incident.serviceId && item.incident.title === incident.title);
    if (same) same.repeats += 1;
    else items.push({ incident, repeats: 1 });
  }
  return [...days].map(([date, items]) => ({ date, items }));
}

let state = null;

function render() {
  if (!state) return;
  const { config, status, history, incidents } = state;
  const now = Date.now();
  const services = status?.services ?? [];
  const byId = new Map(services.map((s) => [s.id, s]));
  const staleMs = Number.isFinite(status?.staleAfterSeconds) ? status.staleAfterSeconds * 1000 : STALE_MS;
  const stale = status?.generatedAt ? now - Date.parse(status.generatedAt) > staleMs : true;
  const shown = config.services.map((d) => ({ ...d, level: byId.get(d.id)?.level ?? 'unknown' }));
  const head = headline(services.length ? shown : [], config.groups);

  const banner = $('#banner');
  banner.dataset.level = stale && services.length ? 'unknown' : head.level;
  $('#banner-title').textContent = stale && services.length ? 'Current status unavailable' : head.title;
  $('#banner-description').textContent = stale && services.length ? 'Showing the last published checks.' : head.description;
  $('#banner-age').textContent = status?.generatedAt
    ? `Last checked ${age(status.generatedAt, now)} · ${timeLabel(status.generatedAt)}${stale ? ' · checks are delayed; this may be out of date' : ''}`
    : 'The first check has not run yet.';

  const serviceName = (id) => config.services.find((s) => s.id === id)?.name ?? id;
  const ORIGINS = { upstream: 'Upstream status page', written: 'Written by us', probe: 'Detected by our checks' };
  const incidentRow = (i, repeats = 1) =>
    el('li', { class: 'incident', dataset: { incidentId: i.id } },
      chip(i.resolvedAt ? 'operational' : i.level),
      el('div', { class: 'grow' },
        el('div', { class: 'incident-title' }, i.title, repeats > 1 ? el('span', { class: 'repeat' }, ` ×${repeats}`) : null),
        el('div', { class: 'incident-meta' },
          `${(i.serviceIds ?? [i.serviceId]).map(serviceName).join(', ')} · ${ORIGINS[i.origin] ?? ORIGINS.probe} · ${i.resolvedAt ? `Resolved ${timeLabel(i.resolvedAt)}` : `Started ${timeLabel(i.startedAt)}`}`,
          /^https?:\/\//i.test(i.url ?? '') ? [' · ', el('a', { href: i.url, rel: 'noreferrer' }, 'Details')] : null),
        // Newest first: the reader wants the latest word, then how it got there.
        i.updates?.length
          ? el('ol', { class: 'updates' }, [...i.updates].reverse().map((update) =>
              el('li', { class: 'update' },
                el('div', { class: 'update-head' }, el('span', { class: 'update-stage' }, STAGES[update.stage] ?? 'Update'), el('time', { datetime: update.at, class: 'muted' }, timeLabel(update.at))),
                update.body ? el('p', { class: 'update-body' }, update.body) : null)))
          : null),
      el('span', { class: `stage${i.resolvedAt ? '' : ' open'}` }, STAGES[i.stage] ?? 'Investigating'));
  const open = incidents.filter((i) => !i.resolvedAt).sort((a, b) => b.startedAt.localeCompare(a.startedAt));
  const past = pastDays(incidents.filter((i) => i.resolvedAt && now - Date.parse(i.resolvedAt) <= (i.updates?.length ? WRITTEN_PAST_MS : PAST_MS)));
  $('#incidents').hidden = open.length === 0;
  $('#incident-list').replaceChildren(...open.map((i) => incidentRow(i)));
  $('#past').hidden = past.length === 0;
  const count = past.reduce((sum, day) => sum + day.items.reduce((n, item) => n + item.repeats, 0), 0);
  $('#past').replaceChildren(
    el('button', { class: 'group-head', type: 'button', 'aria-expanded': String(pastOpen), onclick: () => {
      pastOpen = !pastOpen;
      render();
      $('#past > .group-head')?.focus();
    } },
      el('span', { class: 'chevron', 'aria-hidden': 'true' }, '›'),
      el('span', { class: 'grow' }, el('div', { class: 'group-name' }, 'Past incidents'), el('div', { class: 'muted small' }, `${count} recent, newest first`))),
    ...(pastOpen ? [el('ul', { class: 'rows' }, past.map((day) => {
          const dayOpen = openDays.has(day.date);
          return el('li', { class: 'past-day' },
            el('button', { class: 'day-toggle', type: 'button', dataset: { date: day.date }, 'aria-expanded': String(dayOpen), onclick: () => {
              dayOpen ? openDays.delete(day.date) : openDays.add(day.date);
              render();
              $(`#past .day-toggle[data-date="${day.date}"]`)?.focus();
            } },
              el('span', { class: 'chevron', 'aria-hidden': 'true' }, '›'),
              el('span', { class: 'grow' }, day.date),
              el('span', { class: 'muted small' }, `${day.items.length} incident${day.items.length === 1 ? '' : 's'}`)),
            dayOpen ? el('ul', { class: 'rows' }, day.items.map((item) => incidentRow(item.incident, item.repeats))) : null);
        }))] : []),
  );

  $('#groups').replaceChildren(...config.groups.map((group) => {
    const members = config.services.filter((s) => s.group === group.id);
    const levels = members.map((m) => byId.get(m.id)?.level ?? 'unknown');
    const operational = levels.filter((l) => l === 'operational').length;
    const open = !collapsedGroups.has(group.id);
    return el('section', { class: 'card', dataset: { groupId: group.id } },
      el('button', {
        class: 'group-head', type: 'button', 'aria-expanded': String(open),
        onclick: () => { open ? collapsedGroups.add(group.id) : collapsedGroups.delete(group.id); render(); },
      },
        el('span', { class: 'chevron', 'aria-hidden': 'true' }, '›'),
        el('span', { class: 'grow' }, el('div', { class: 'group-name' }, group.name), el('div', { class: 'muted small' }, `${operational}/${members.length} operational · ${group.description}`)),
        chip(rollupKnown(levels))),
      open ? el('ul', { class: 'rows' }, members.map((m) => serviceRow(m, byId.get(m.id), history, incidents, now, new Map(shown.map((s) => [s.id, s]))))) : null);
  }));
  $('#main').setAttribute('aria-busy', 'false');
}

async function load() {
  const [config, status, history, incidents] = await Promise.all([
    getJson(`${BASE}services.json`, null),
    getJson(`${BASE}status.json`, null),
    getJson(`${BASE}history.json`, { days: {} }),
    getJson(`${BASE}incidents.json`, { incidents: [] }),
  ]);
  if (!config) {
    $('#banner-title').textContent = 'Status data could not be loaded';
    $('#banner-description').textContent = 'Refresh the page in a minute.';
    return;
  }
  if (!state) {
    for (const group of config.groups) if (group.collapsed) collapsedGroups.add(group.id);
    // Services with trouble start expanded so their components are visible.
    for (const s of status?.services ?? []) if (!['operational', 'unknown'].includes(s.level)) expanded.add(s.id);
  }
  state = { config, status, history, incidents: incidents.incidents ?? [] };
  render();
}

const toggle = $('#theme-toggle');
const syncToggle = () => toggle.setAttribute('aria-label', `Switch to ${document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark'} theme`);
toggle.addEventListener('click', () => {
  const next = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark';
  document.documentElement.dataset.theme = next;
  try { localStorage.setItem('sw-status-theme', next); } catch {}
  syncToggle();
});
syncToggle();
addEventListener('scroll', hidePopover, { passive: true });
await load();
PHONE.addEventListener('change', render);
setInterval(() => { if (document.visibilityState === 'visible') load(); }, REFRESH_MS);
