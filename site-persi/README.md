# Persi Status

The page at [status.persi.dev](https://status.persi.dev/): live status of [Persi](https://persi.dev/) and the providers it runs on.

This branch is published as it is. It holds one commit, replaced after every round of checks, so do not edit it here. The checks, the page and the incident files live in [anton-abyzov/specweave-status](https://github.com/anton-abyzov/specweave-status).

## Get told about incidents

- **GitHub:** every incident opens an [issue](https://github.com/anton-abyzov/persi-status/issues?q=label%3Aincident) here, gets a comment for each update and is closed when it is resolved. Watch this repository (Watch, Custom, Issues) to get GitHub's email and phone notifications.
- **Feed:** [status.persi.dev/feed.xml](https://status.persi.dev/feed.xml) is an Atom feed of incidents and their updates.

## How often

Checks run about every 10 minutes from GitHub Actions. A run can start late, so a gap of 20 minutes is normal. An incident opens after two failed checks in a row and closes after two good ones. The page updates a few minutes after each check and is cached for up to 10 minutes.

## status.json

`https://status.persi.dev/status.json` can be read from any origin (`access-control-allow-origin: *`).

```json
{
  "schemaVersion": 2,
  "generatedAt": "2026-12-28T06:00:00.000Z",
  "staleAfterSeconds": 2700,
  "page": "https://status.persi.dev/",
  "level": "operational",
  "services": [
    {
      "id": "connect",
      "name": "Connect relay",
      "group": "persi",
      "level": "operational",
      "detail": "All 2 checks passing",
      "components": [{ "id": "relay", "name": "Relay", "level": "operational", "detail": "Responding in 120 ms", "ms": 120 }]
    }
  ],
  "incidents": []
}
```

| Field | Meaning |
|---|---|
| `schemaVersion` | `2`. A change that breaks readers raises it. New fields may appear without a change. |
| `generatedAt` | When the checks ran. |
| `staleAfterSeconds` | If `generatedAt` is older than this, treat every level as `unknown`: the checks are late and the file may be out of date. |
| `level` | The worst level among Persi's own services. Providers and files still being attached to a new release do not change it. |
| `services[].group` | `persi` for our services, `dependencies` for providers. |
| `services[].level` | See the levels below. |
| `services[].detail` | One line a person can read. |
| `services[].components` | The single checks behind a service, or a provider's components. |
| `incidents` | Open incidents only: `id`, `serviceId`, `serviceIds` (written ones and late releases), `title`, `level`, `stage`, `origin` (`probe`, `written`, `upstream`, or `release` for a release that is late for some platform), `startedAt`, `updatedAt`, `url`. |

Levels, best to worst: `operational`, `pending` (a file is not attached to the newest release yet; counts as up for 2 hours; after that the row is `degraded` with the detail "Serving v<earlier version>" while an earlier release still serves the file, and an outage only when none does), `maintenance`, `unknown` (not checked), `degraded` (needs attention), `partial_outage`, `major_outage`.

Service ids are stable. `history.json` holds 90 days of daily counts per service; `incidents.json` holds open and past incidents with their written updates.
