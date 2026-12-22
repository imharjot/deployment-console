# Deployment Console

One place for your team to see and operate everything you run on **Amazon ECS**, without the AWS console, SSH or
tribal knowledge. Point it at an AWS account and it **discovers** your environments, services, databases, caches and
load balancers and how they connect. Your team signs in to the console, and each person gets the buttons their role
allows.

These docs are for the people who try it, run it and use it: developers, platform engineers and whoever looks after
the AWS account.

## Start here

| I want to… | Page | Time |
|---|---|---|
| See it working, no AWS account needed | [Quickstart](quickstart.md) | 2 min |
| Connect my AWS account, read-only first | [Connect AWS](connect-aws.md) | 10 min |
| Run it for my team on ECS, with HTTPS and sign-in | [Deploy the console](deploy.md) | 1 hour |
| Invite people and pick their roles | [Sign-in & roles](auth.md) | 5 min |
| Let people restart services and roll back | [Actions & safety](actions.md) | |
| Let people see and edit environment variables | [Environment variables](environment-variables.md) | |
| Copy, scale and add capacity | [Create & scale](provisioning.md) | |
| See what AWS charges | [Costs & usage](costs.md) | |
| Connect an AI agent or a script | [Agents & API](automation.md) | 10 min |
| Know what it can and can't do to my account | [Security model](security.md) | |
| Fix something that doesn't work | [Troubleshooting](troubleshooting.md) | |
| Get quick answers | [Common questions](faq.md) | |

## What it does

- **An overview for whoever is on call**: what is wrong now, then every service on one line with its state and reason,
  tasks, requests, errors, p99, CPU and memory, version and when it was deployed.
- **A live map** of every environment: services, data stores, ingress and external systems, with arrows for real dependencies.
- **Status you can trust**: one set of rules turns ECS deployments, task health, load-balancer targets and optional HTTP probes into UP, DEGRADED, DOWN, DEPLOYING or STOPPED. A service is never shown UP while any of those signals fails.
- **Safe actions**: restart, stop/start, roll back or forward to a recent revision, start/stop EC2 hosts and databases. Each one is guarded, confirmed, role-checked and written to an audit log.
- **Environment variables**: every variable of a service wherever it lives, masked until someone with the right role reveals it.
- **Fast logs**: [Logs](logs.md) of every service in one view, live or over any window up to 30 days, with one filter
  language, counts by level over the whole window, the lines around a line, all lines of a request, links to a line,
  and your own Logs Insights queries.
- **[Metrics](metrics.md)**: requests, latency percentiles and errors per service, including the load balancer's own
  502, 503 and 504; CPU and memory with their peaks; databases, caches and hosts; deploy markers. Any window up to 30
  days.
- **Create & scale**: copy a service into any environment, scale it, run one-off tasks and add EC2 hosts, with a plan and a monthly estimate first. It only ever deletes what it created.
- **Costs & usage**: month to date, forecast, daily spend by service and environment, anomalies, and a free estimate of what runs now.
- **CI & releases**: GitHub Actions runs with steps, test results and logs, and what each environment runs compared with the next.
- **Teams and integrations**: passwords or your SSO, four roles, notifications to Slack or webhooks, tickets in GitHub Issues, Jira, Linear, ClickUp or Asana.
- **Ready for AI agents**: typed operations, API tokens, an approvals inbox, a live event stream and an MCP endpoint.

## Getting around

| Menu | What is there |
|---|---|
| **Overview** | what is wrong and how every service of an environment does; **Dashboards** is beside its title |
| **Logs** · **Metrics** | one environment's |
| **Changes** | four tabs: **Timeline** (deployments, problems, actions), **Releases**, **CI**, **Audit** |
| **Resources** | three tabs: **Table** (everything in the account), **Map**, **Notes** |
| **Costs** · **Settings** | |
| **Automation** | for people who can approve what an agent asks for. Everyone else finds it under **Settings** |

The menu under your name has the theme, the keyboard shortcuts and these docs.

Press **g** then a letter to jump: **o** Overview, **h** Dashboards, **g** Cloud map, **e** Resources, **m** Metrics,
**l** Logs, **c** CI, **a** Activity (the timeline), **r** Releases, **n** Notes, **b** Costs, **u** Audit, **t**
Automation, **i** Assistant, **s** Settings, **d** Docs. The home page can be a dashboard or the Incident view
([Dashboards](dashboards.md)); the sidebar's Overview always opens the environments overview.

The **environment switch** in the header is there on the pages that show one environment: Overview, Logs, Metrics,
Timeline and CI, and on the home page only while that is the Overview. The map, the resources table, Notes and Audit
show all of them and have a filter of their own, whose *All* never becomes the console's environment.

### The Overview

Above everything, the current issues of every environment, worst first; each opens where you deal with it. When the
console can't refresh them, it says so, how old the list is and why. Nothing stands there when everything was checked
and is fine. For an hour after monitoring was paused, it says from when to when nobody was watching.

Then one line per service, what needs a look first, with its reason:

- **Tasks**, **CPU / mem**, **Version** and **Deployed** come with the state, every few seconds. The version is the commit in
  the image's tag, else the revision. It opens the service's revisions, which name each commit; the commit's title is in the
  tooltip, and written out on a phone.
- **Req/min**, **5xx** and **p99** are of one hour, from the load balancer, or from the proxy's access log where there is
  none. The line under the table says up to when. They are read once per environment and 5 minutes while someone has the
  Overview open, however many do ([what that costs](metrics.md#what-the-overview-reads)).
- A service's **5xx** are the ones it answered itself. The load balancer's own 502, 503 and 504, sent when a service crashed,
  had no healthy task or was too slow, are not counted by service in AWS: when there were any, the line under the table says
  how many, and the load balancer's row includes them.
- **Uptime 2 h** is the state over the last two hours; its numbers are in the tooltip. A narrower window (a small
  laptop with the sidebar open) leaves this column out and shows how long ago a service was deployed under its
  version.
- The icons at the end open the service's **Logs** and **Restart** it (or start it, when it is stopped), after the usual
  confirmation. The name opens the panel with everything else.

**Hosts and data** lists the EC2 hosts, databases, caches and the load balancer the same way, with start and stop for
hosts and databases. **Map** shows the same environment as a diagram; the console remembers which of the two you used last.

**⌘K (Ctrl+K)** opens the palette: pages, settings sections, automation tabs, environments, services, everything on
the cloud map, saved views and dashboards. Type words in any order (`production billing`); an environment's name lists
its services. It also finds what you can do to a service (`restart billing`): those rows name the environment, come
after every place to go, and only open the usual confirmation. **Save this view** (in the palette) keeps the page with
its filters under a name you can find again with ⌘K.

**The address bar is the view.** `?env=` chooses the environment on every link you follow, not only when the page first
loads, and becomes the one the console opens with next time. A link without it keeps the environment this tab shows,
whatever another tab does, also after a reload, and the pages that show one environment (Overview, Metrics, Logs, CI,
Activity) put it in the address, so a saved view or a copied link names it. `?r=` is the open resource panel, so Back
closes it, and `?tab=` its tab. On the cloud map, the resources table, Notes and Audit, `?env=` is that page's own filter. An
environment that doesn't exist, or that disappears while you look at it, is named in a banner: the console shows another
one, closes the open panel, and offers the first one again when it is back.

**Logs** opens on the services you read last in that environment, else on one that is down or degraded, else on the
first; a link that names services (`/logs?env=staging&service=api,worker`) opens on those.

**Issues** in the header lists what is down or degraded, firing CloudWatch alarms and failing requests in every
environment ([what counts](actions.md#states-and-issues)). It says **All clear** only after a recent check of every
environment that found nothing, with the age of the oldest one; **Checking…** until there is one; **unreadable** or
**Partly checked** when AWS refused or missed a read; and **Issues unknown**, with the error and a Retry button, when the
console couldn't look. Nothing is checked, and no alert sent, while nobody uses the console.

## What you need

| Need | Why |
|---|---|
| Services on **Amazon ECS** (Fargate, EC2, or both) | The console's unit of work is an ECS service. |
| An **IAM role or credentials** with the read-only policy that ships in the repo | That policy can only read, so the console can't change anything until you add write permissions — one feature at a time. |
| The **awslogs** log driver on your containers | Logs are read from CloudWatch Logs. |
| Optional: a **GitHub token** | CI runs, commits, release diffs and migration checks. |

Nothing is installed in your services, and nothing about your company is hardcoded: the same build runs against
anyone's account.

## Words used in these docs

| Term | Meaning |
|---|---|
| **Environment** | One ECS cluster, for example *staging* or *production*. See [How discovery works](discovery.md). |
| **Service** | An ECS service in an environment. |
| **Host** | An EC2 container instance in an ECS-on-EC2 cluster. |
| **Protected environment** | A production-like environment. Changes there need a typed confirmation, a reason and a higher role. Production is protected by default. |
| **Action** | A change made through the console, such as a restart. Every action is guarded and audited. |
| **Role** | What a person may do: *viewer*, *developer*, *operator* or *admin*. See [Sign-in & roles](auth.md). |
| **Operation** | One capability with a stable name, such as `services.restart`, that agents and scripts can call. See [Operations reference](operations.md). |
| **API token** | A key that lets an agent or script act on behalf of the person who created it. |
| **Approval** | A change an agent asked for, waiting for a person to accept or reject it. |
