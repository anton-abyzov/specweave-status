// Builds the static pages for GitHub Pages from one data set:
//   dist/        status.spec-weave.com
//   dist-persi/  status.persi.dev (Persi and the providers it runs on)
import { cp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { rollup } from '../public/model.mjs';
import { atomFeed } from './feed.mjs';

const link = (href, text) => `<a href="${href}">${text}</a>`;

export const SITES = {
  specweave: {
    key: 'specweave',
    out: 'dist',
    url: 'https://status.spec-weave.com/',
    dataBase: 'data/',
    groups: ['vskill', 'specweave', 'dependencies'],
    providers: ['github', 'cloudflare', 'npm', 'claude', 'openai'],
    title: 'SpecWeave Status',
    feedSubtitle: 'Incidents on vskill and the SpecWeave CLI',
    description: 'Live status of vskill (verified-skill.com, API, registry, crawl workers) and the SpecWeave CLI.',
    brand: { name: 'SpecWeave', href: 'https://spec-weave.com', logo: 'assets/logo.svg', icon: 'favicon.svg' },
    nav: [['https://spec-weave.com/docs/overview/introduction/', 'Docs'], ['https://github.com/anton-abyzov/specweave', 'GitHub'], ['https://status.persi.dev/', 'Persi status']],
    notice: `Looking for Persi? Its status has its own page: ${link('https://status.persi.dev/', 'status.persi.dev')}.`,
    format: null,
    omit: [],
  },
  persi: {
    key: 'persi',
    out: 'dist-persi',
    url: 'https://status.persi.dev/',
    dataBase: '',
    groups: ['persi', 'dependencies'],
    providers: null,
    title: 'Persi Status',
    feedSubtitle: 'Incidents on Persi services',
    description: 'Live status of Persi: the Connect relay, sign-in, the website, downloads for macOS, Windows and Linux, and updates.',
    brand: { name: 'Persi', href: 'https://persi.dev/', logo: 'assets/persi.svg', icon: 'assets/persi.svg' },
    nav: [['https://persi.dev/docs/', 'Docs'], ['https://persi.dev/download/', 'Download'], ['feed.xml', 'Feed']],
    notice: '',
    format: 'https://github.com/anton-abyzov/persi-status#statusjson',
    omit: ['assets/logo.svg', 'favicon.svg'],
    // The repository that serves this page gets its workflow, its notifier and its README with every push.
    extra: [['site-persi/', ''], ['scripts/notify.mjs', '.github/notify.mjs']],
  },
};

const footnote = (site) => [
  'Checks run about every 10 minutes from GitHub Actions. A run can start late, so a gap of 20 minutes is normal;',
  'the page updates a few minutes after each check. An incident opens after two failed checks in a row and closes after two good ones.',
  'Each bar is one UTC day in the worst status seen that day; a single failed check among many shows as Needs attention.',
  'Providers show their own public status pages.',
  `Data: ${link(`${site.dataBase}status.json`, 'status.json')}${site.format ? ` (${link(site.format, 'format')})` : ''},`,
  `${link(`${site.dataBase}history.json`, 'history.json')}, ${link(`${site.dataBase}incidents.json`, 'incidents.json')}, ${link('feed.xml', 'incident feed')}.`,
].join(' ');

/** The services, status, history and incidents one site shows. Pure. */
export function siteData(site, { config, status, history, incidents }) {
  const groups = config.groups.filter((group) => site.groups.includes(group.id));
  const shown = config.services.filter((service) => site.groups.includes(service.group)
    && (service.group !== 'dependencies' || !site.providers || site.providers.includes(service.id)));
  const ids = new Set(shown.map((service) => service.id));
  const groupOf = new Map(shown.map((service) => [service.id, service.group]));
  // `usedBy` may differ by site: { persi: [...], specweave: [...] }.
  const usedBy = (list) => (Array.isArray(list) ? list : list?.[site.key] ?? []);
  const services = shown.map((service) => ({ ...service, usedBy: usedBy(service.usedBy), dependsOn: service.dependsOn?.filter((id) => ids.has(id)) }));
  const mine = (incident) => (incident.serviceIds ?? [incident.serviceId]).some((id) => ids.has(id));
  const kept = (incidents?.incidents ?? []).filter(mine);

  let siteStatus = null;
  if (status) {
    const rows = status.services.filter((service) => ids.has(service.id)).map((service) => ({ ...service, group: groupOf.get(service.id) }));
    // The headline level is our own services only: a provider's trouble or a file still being attached is not an outage of ours.
    const own = rows.filter((service) => service.group !== 'dependencies').map((service) => (service.level === 'pending' ? 'operational' : service.level));
    siteStatus = {
      schemaVersion: 2,
      generatedAt: status.generatedAt,
      staleAfterSeconds: 45 * 60,
      page: site.url,
      level: rollup(own),
      services: rows,
      incidents: kept.filter((incident) => !incident.resolvedAt).map(({ updates, ...incident }) => incident),
    };
  }
  const days = Object.fromEntries(Object.entries(history?.days ?? {}).map(([date, day]) => [date, Object.fromEntries(Object.entries(day).filter(([id]) => ids.has(id)))]));
  const streaks = Object.fromEntries(Object.entries(history?.streaks ?? {}).filter(([id]) => ids.has(id)));
  return {
    services: { schemaVersion: config.schemaVersion, groups, services },
    status: siteStatus,
    history: { schemaVersion: 1, days, streaks },
    incidents: { schemaVersion: 1, incidents: kept },
    feed: atomFeed({ site, incidents: kept, serviceNames: new Map(services.map((s) => [s.id, s.name])), generatedAt: status?.generatedAt }),
  };
}

export function renderPage(template, site) {
  const values = {
    title: site.title,
    description: site.description,
    brandName: site.brand.name,
    brandHref: site.brand.href,
    logo: site.brand.logo,
    icon: site.brand.icon,
    dataBase: site.dataBase,
    nav: site.nav.map(([href, text]) => link(href, text)).join('\n        '),
    notice: site.notice ? `<p class="notice">${site.notice}</p>` : '',
    footnote: footnote(site),
  };
  return template.replace(/\{\{(\w+)\}\}/g, (_, key) => {
    if (!(key in values)) throw new Error(`index.html names an unknown value: ${key}`);
    return values[key];
  });
}

async function readJson(path, fallback) {
  try { return JSON.parse(await readFile(path, 'utf8')); } catch { return fallback; }
}

export async function build(root = new URL('../', import.meta.url)) {
  const at = (path) => new URL(path, root);
  const input = {
    config: await readJson(at('config/services.json')),
    status: await readJson(at('data/status.json'), null),
    history: await readJson(at('data/history.json'), { schemaVersion: 1, days: {}, streaks: {} }),
    incidents: await readJson(at('data/incidents.json'), { schemaVersion: 1, incidents: [] }),
  };
  const template = await readFile(at('public/index.html'), 'utf8');
  for (const site of Object.values(SITES)) {
    const out = at(`${site.out}/`);
    await rm(out, { recursive: true, force: true });
    await cp(at('public/'), out, { recursive: true });
    for (const path of site.omit) await rm(new URL(path, out), { force: true });
    const data = siteData(site, input);
    const dataDir = new URL(site.dataBase, out);
    await mkdir(dataDir, { recursive: true });
    for (const name of ['services', 'status', 'history', 'incidents']) await writeFile(new URL(`${name}.json`, dataDir), JSON.stringify(data[name]));
    await writeFile(new URL('feed.xml', out), data.feed);
    await writeFile(new URL('index.html', out), renderPage(template, site));
    await writeFile(new URL('.nojekyll', out), '');
    for (const [from, to] of site.extra ?? []) await cp(at(from), new URL(to, out), { recursive: true });
    console.log(`Built ${site.out}/`);
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) await build();
