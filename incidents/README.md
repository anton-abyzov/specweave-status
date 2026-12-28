# Written incidents

One file per incident. A push to `main` publishes it on the next workflow run, a few minutes later. Files stay here for good; the page lists them for 90 days.

## From a phone

In the GitHub app open this folder, add a file named `<year>-<month>-<day>-<short-name>.md` (lower case, dashes), and commit to `main`:

```
---
title: Sign-in is failing for new accounts
services: signin
level: outage
---

## 2026-12-28 14:05 UTC - Investigating
New accounts cannot finish sign-in. Existing sessions keep working.
What to do: stay signed in; do not sign out.
```

To add an update, edit the file and append another `## <date> <time> UTC - <stage>` block. The last block's stage is the incident's state; `Resolved` closes it.

- `services`: ids from `config/services.json`, separated by commas. Each one shows the incident and takes its level while it is open.
- `level`: `attention`, `partial`, `outage` or `maintenance`.
- Stages: `Investigating`, `Identified`, `Monitoring`, `Resolved`.
- In each update say what is broken, what still works and what the reader should do.

## From the workflow form

Actions, "Collect and publish status", Run workflow. Fill in the message and stage. For a new incident also give the title, services and level. To update an open one, put its file name (or its short name) in "Incident".

A file the page cannot read is skipped and named in the workflow log; `npm test` fails on it too.
