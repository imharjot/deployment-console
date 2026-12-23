# Dashboards

A **dashboard** is a board of live widgets you arrange yourself: the environments' state, open issues, an alarm list,
a metric chart, the neighbourhood of a resource on the cloud map, a saved log query, deploys and rollbacks, failing
CI, pending approvals, spend, your pinned resources, a note. Keep one per team or per service, share it with the
team, and make one your **home page** so it is the first thing you see.

Dashboards live under **Dashboards** (`/dashboards`), beside the Overview's title or `g` then `h`. The same page lists
the built-in templates and your saved views and log queries.

## Widgets

Every widget reads an API the rest of the console already uses, so it shows exactly what **its viewer** may see — a
teammate with a smaller role sees "Needs operator" on a costs widget instead of the numbers. Each widget says how
fresh its own data is: when a refresh fails, the widget keeps what it had and says "Last refresh failed" (or
"Showing stale data") with the time, instead of quietly showing old values. One widget failing never breaks the
others. A widget with nothing to show, or whose source isn't connected, takes one line and says so; one that couldn't be
read says why and keeps its size.

| Widget | Shows | Settings |
|---|---|---|
| Environment status | Every environment's worst state and how many resources need attention (from the background sampler) | Which environments (all when none chosen) |
| Service status | One ECS service: state, reasons, tasks, revision and its CPU trend | Environment, service |
| Metric chart | One CloudWatch metric of a service, host, database, cache or load balancer | Environment, resource, metric (`cpu`, `mem`, `rps`, `p90`…), window: 1 h, 6 h, 24 h, 7 d, 30 d |
| Requests | Request rate, 5xx errors (the services' and the load balancer's own) and the slowest service's p99 latency of an environment, with the share of requests that failed | Environment, window: 1 h – 30 d |
| CloudWatch alarms | Alarms from the cloud map, firing first, then those without data | Environment, region (optional) |
| Map neighbourhood | A resource and everything one or two hops away on the cloud map, each linking to it on the map | Resource key (an ARN or map key — type its name to pick it), hops |
| Pinned resources | Everything you starred on the overview or the map, newest first; unpin from here | — |
| Log query | The newest lines that match a [log filter](log-queries.md) in the window, and how many match. The filter is the Logs page's own; one that can't run shows why, never "no matches". Opens in Logs on the window it read | A saved query, or its own environment, services, filter and window (15 min – 30 d) |
| Costs | Spend this month, the forecast, last month and the biggest services (Cost Explorer) | — (needs **operator**) |
| Activity | Deploys and rollbacks only, or everything (problems, CI, console actions) | Environment (the first six in view when none), deploys or everything, window: 1 h – 30 d |
| Approvals | Agent requests waiting for a person | — |
| Issues | Everything down, degraded, alarming or unreadable right now, in any environment; each opens its panel on the overview | A list, or a block for each issue as in the [Incident view](#the-incident-view) |
| CI failures | Workflows whose **latest** run failed (one that failed and then passed is not listed) | Repository (all connected ones when none) |
| Text | A note: plain text with `[label](https://…)` links and bare `https://` addresses; console paths such as `/logs` work too. Nothing else is interpreted, and `javascript:` or `//host` links stay text | Text (up to 4,000 characters) |

The **region filter** in the header (with more than one region) applies to every widget: lists drop what is outside
the region, and a widget pinned to one environment in another region says so instead of showing it.

A log widget's filter is a CloudWatch Logs Insights query, billed per GB it scans, each time it refreshes. It refreshes
every two minutes for windows up to two hours, and less often the longer the window: a day every 24 minutes, 30 days every
12 hours. A window ends on the full minute, so people who read the same lines in that minute share one query. A line that
isn't from today shows its day.

In an activity widget each row opens that change on the Activity page, in its own environment. The arrow opens the widget's
environment; with several, the one whose deployment failed last (its tooltip names it).

## One time range

**One time range** on a dashboard shows every chart, request, log and activity widget over the same window (presets,
or a from and to, up to 30 days), and keeps it in the address so a link opens the same thing. The cross next to it
gives each widget its own window again. Nothing about the dashboard changes, and in edit mode each widget shows its
own window.

## Layout

The board is a 12-column grid. A widget is 3, 4, 6, 8 or 12 columns wide and 1–3 rows tall (one row is about 150 px);
each type allows the sizes that suit it. On a tablet narrow widgets take half a row; on a phone everything is one
column, in the same order.

## Making and editing one

- **New dashboard** starts **blank** (it opens in edit mode) or from a template.
- **Edit** (the owner, or an admin for a team dashboard): rename, describe, **Add widget** from the catalogue, then fill
  in its settings — environments, services, resources, metrics, regions, repositories and saved queries are pickers,
  and the form checks the same rules the server does. Each widget gets a toolbar: move up, move down, size,
  configure, remove. **Save** keeps the change; **Cancel** drops it (closing the tab with unsaved changes asks first).
- **Duplicate** makes a private copy you own, of any dashboard you can see.
- **Delete** (owner, or an admin for a team dashboard) asks first.

If someone else saves the same dashboard while you are editing it, your save is refused rather than overwriting
theirs: you choose **Discard mine, load theirs** or **Save mine over theirs**.

## Sharing

| Visibility | Who sees it | Who can change or delete it |
|---|---|---|
| **Only me** (private, the default) | You | You |
| **The team**, from a minimum role | Everyone signed in whose role is at least that role ("Viewer" = everyone) | You, and admins |

Nobody else — admins included — sees a private dashboard. Teammates can view and duplicate a shared one. Sharing a
dashboard, changing who on the team sees it, and deleting a shared one are written to the [audit
log](security.md) (`dashboard.share`, `dashboard.delete`; an intent row in the same transaction as the change, so the
change can't land without it). Personal edits — renames, widgets, layout — are not audited.

A widget shows each viewer only what their role allows, so sharing a dashboard never shares data a teammate couldn't
open themselves. A log-query widget that uses one of your **private** saved queries shows "not found" to others:
share the query too.

## Templates

| Template | Widgets |
|---|---|
| **Team overview** | Environment status, issues, approvals, deploys in the last 24 h, costs |
| **Incident** | A block per issue, the requests of up to three environments, deploys and rollbacks in the last 6 h, CI failures, approvals |

**Use template** makes your own copy to change. The environments whose requests the Incident template charts are chosen when
you copy it: those with issues, else the protected ones.

## The Incident view

**Incident view** (`/incident`, linked from the issues list) is one page for whoever is on call, over every environment and
read-only for everyone. At the top is one block per open issue, worst first. A firing alarm is an issue, so there is one
count, the same as in the header.

| In a block | What it says |
|---|---|
| The mark | The state of the resource, or what else points at one that is up: *Alarm*, *Failing requests*, *Failed rollout*. The same as in the issues list |
| Reason, since when | Every reason the console has. "At least since" means it was already so when the console first looked |
| Last deployment | The service's newest deployment and how it ended |
| Last before it began | The newest deployment that had begun when the issue did, when that is another one. Read back to a week before the issue (30 days at most); "None known since" names the moment it was read from |
| Stopped task | Why the newest task that died stopped, with a link to its logs. ECS forgets a stopped task after about an hour |
| Newest errors | The last five lines at level error since ten minutes before it began (at most the last 6 hours); the count opens all of them in Logs. When a rollout failed less than an hour before the console first saw the issue, the window starts with that rollout |
| **Logs at that time**, **Metrics at that time** | The half hour around the start. When a rollout failed with the issue or during it, they read **of the failed rollout** and open that instead: from ten minutes before it began until 20 minutes after it failed |
| **Compare or switch revision** | The service's revisions, each with what differs from the live one, in its own environment |
| **Restart…** | The usual confirmation; disabled, with the reason, for who may not |

Error lines are read without asking for the first five broken services, because each read is a billed query; the
others have a button for it. They are read again as often as a log widget over the same window: every two minutes for
an issue up to two hours old, every six minutes at most for an older one. Issues that aren't about an ECS service (a
database, an alarm) have no deployment or log rows.

Below are the request rate, 5xx errors and p99 latency of the environments with issues (of the protected ones when
there are none), deploys and rollbacks, failing CI and approvals, all over the time range at the top right (6 hours at
first). An empty list says "No open issues" only when every environment was read recently and in full. **Copy to my
dashboards** turns the page into a dashboard of your own.

Alarms in a region without an environment are only on the [cloud map](cloud-map.md) and in the CloudWatch alarms widget.

## Home page

**Set as my home page** on a dashboard or on the Incident view makes `/` open it instead of the Overview; press it
again (it reads **Home page**) to go back to the Overview. Each person has their own home page.

- Links into the Overview always open it: `/?r=<resource>` (from the palette, notifications and the issues list),
  `/?env=<environment>` and `/?view=overview`. The home dashboard's header links to the Overview too.
- If your home dashboard is deleted or no longer shared with you, `/` shows the Overview with a note, and deleting a
  dashboard clears the home page of everyone who had chosen it.

## Pins

The star on a resource's panel (overview and map) pins it to your workspace; the **Pinned resources** widget lists
them and can unpin. Pins are personal and not audited.

## Saved views and log queries

- **Saved views** remember a page and its filters (`/logs?env=staging&service=api`): ⌘K → "Save this view".
- **Saved log queries** remember a search on the Logs page (environment, services, filter, window): the bookmark in the filter field opens them, and *Save this one* keeps the filter in use.

Both are listed under **Dashboards → Saved views and log queries**, where the owner (or an admin, for a shared one)
can share an item with the team, make it private again or delete it. Sharing and deleting a shared item are audited
(`saved.share`, `saved.delete`). A view always opens a console page — never another site.

## Limits

| What | Limit |
|---|---|
| Dashboards per person | 50 |
| Widgets per dashboard | 24 |
| Dashboard name / description | 80 / 500 characters |
| A dashboard as JSON | 64 KB |
| Pins per person | 200 |
| Saved views and log queries per person | 200 (each at most 8 KB) |

## For scripts

The APIs behind this page are for people signed in to the console; API tokens can't reach them.

| Route | Does |
|---|---|
| `GET /api/dashboards` | `{ dashboards, templates }`: yours and the team's you may see (summaries), and the templates |
| `POST /api/dashboards` | `{ name, description?, visibility?, minRole?, template?, widgets? }` → 201 `{ dashboard }` |
| `GET /api/dashboards/<id>` | `{ dashboard }` (404 when it doesn't exist or isn't shared with you) |
| `PATCH /api/dashboards/<id>` | `{ version, name?, description?, visibility?, minRole?, widgets? }` → `{ dashboard }`; a stale `version` → 409 `{ error, code: "version_conflict", version, dashboard }` |
| `DELETE /api/dashboards/<id>` | `{ ok, id }` |
| `POST /api/dashboards/<id>/duplicate` | `{ name? }` → 201 `{ dashboard }` |
| `GET` / `POST` / `DELETE /api/pins` | `{ pins }`; `{ rkey, name, kind, env?, region? }`; `?rkey=` |
| `GET /api/saved?kind=view\|log-query`, `POST /api/saved` | `{ items }`; `{ kind, name, payload, visibility? }` |
| `GET` / `PATCH` / `DELETE /api/saved/<id>` | `{ item }`; `{ name?, payload?, visibility? }`; `{ ok, id }` |
| `GET` / `PATCH /api/me/prefs` | `{ home?, region?, "dashboards.lastOpened"? }`; `home` is `overview`, `incident` or `dashboard:<id>`; `null` removes a key |

A widget is `{ id, type, title?, config, w, h }`; invalid input answers 400 `{ error, problems }`. Writes need the
`x-console-csrf: 1` header like every other console write.
