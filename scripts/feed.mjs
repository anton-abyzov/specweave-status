// An Atom feed of a site's own incidents and their updates.
const escape = (text) => String(text).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' }[c]));
const STAGE = { investigating: 'Investigating', identified: 'Identified', monitoring: 'Monitoring', resolved: 'Resolved' };
const MAX_ENTRIES = 50;

/** A key that stays unique when two updates share a minute, and holds no "#". */
function entryKey(seen, id, at, stage) {
  const key = `${id}/${at}/${stage}`.replace(/#/g, '');
  const count = (seen.get(key) ?? 0) + 1;
  seen.set(key, count);
  return count > 1 ? `${key}/${count}` : key;
}

/** One entry per written update; an automatic incident gets a start and an end. */
export function feedEntries(incidents, serviceNames) {
  const entries = [];
  for (const incident of incidents) {
    if (incident.origin === 'upstream' || incident.corrected === 'monitoring-error') continue;
    const services = (incident.serviceIds ?? [incident.serviceId]).map((id) => serviceNames.get(id) ?? id).join(', ');
    const seen = new Map();
    const add = (at, stage, body) => entries.push({
      id: entryKey(seen, incident.id, at, stage),
      at,
      title: `${STAGE[stage] ?? 'Update'}: ${incident.title}`,
      body: body || (stage === 'resolved' ? 'Our checks pass again.' : 'Our checks found this problem.'),
      services,
    });
    if (incident.updates?.length) {
      for (const update of incident.updates) add(update.at, update.stage, update.body);
    } else {
      add(incident.startedAt, 'investigating', '');
      if (incident.resolvedAt) add(incident.resolvedAt, 'resolved', '');
    }
  }
  return entries.sort((a, b) => b.at.localeCompare(a.at)).slice(0, MAX_ENTRIES);
}

export function atomFeed({ site, incidents, serviceNames, generatedAt }) {
  const entries = feedEntries(incidents, serviceNames);
  const updated = entries[0]?.at ?? generatedAt ?? new Date(0).toISOString();
  return [
    '<?xml version="1.0" encoding="utf-8"?>',
    '<feed xmlns="http://www.w3.org/2005/Atom">',
    `  <title>${escape(site.title)}</title>`,
    `  <subtitle>${escape(site.feedSubtitle)}</subtitle>`,
    `  <id>${escape(site.url)}</id>`,
    `  <link href="${escape(site.url)}"/>`,
    `  <link rel="self" type="application/atom+xml" href="${escape(site.url)}feed.xml"/>`,
    `  <updated>${escape(updated)}</updated>`,
    `  <author><name>${escape(site.title)}</name></author>`,
    ...entries.flatMap((entry) => [
      '  <entry>',
      `    <id>${escape(`${site.url}#${entry.id}`)}</id>`,
      `    <title>${escape(entry.title)}</title>`,
      `    <updated>${escape(entry.at)}</updated>`,
      `    <link href="${escape(site.url)}"/>`,
      `    <category term="${escape(entry.services)}"/>`,
      `    <content type="text">${escape(`${entry.services}\n\n${entry.body}`)}</content>`,
      '  </entry>',
    ]),
    '</feed>',
    '',
  ].join('\n');
}
