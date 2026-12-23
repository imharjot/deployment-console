# What changed

When something breaks, the first question is what happened just before. **Changes** in the menu has the answers in
four tabs: **Timeline**, the Activity page, answers it for one environment, **Releases** says which version runs
where, and **CI** and **Audit** hold the detail behind them. None of them needs GitHub: a repository only adds
commits, authors and links ([GitHub & CI](github.md)).

## Activity

Newest first, over the range you pick (7 days unless you choose another, up to 30 days at a time):

| View | What it lists |
|---|---|
| **What changed** (the default) | deployments, problems and actions together |
| **Deployments** | one row per deployment or rollback |
| **Problems** | what ECS reported outside a deployment: tasks it couldn't place, targets that turned unhealthy. A spell of them is one row |
| **Actions** | what people and agents did through this console, in the words of the buttons (*Switched to revision 122*, *Changed variables*); *Audit entry* opens the full record |
| **CI** | the runs on the environment's branch, when a repository is connected |
| **All ECS events** | every service event as ECS wrote it, "steady state" included |

A deployment row says the revision, the commit and how long it took, as far as each is known, and whether it finished,
was rolled back, failed, or was replaced by a newer one before it finished. *Outcome not seen* means ECS had already
dropped the events that would tell. Open a row to read what ECS said while it ran.

- **Revision and commit** come from ECS while it lists the deployment (its image tag must carry the commit). ECS's events
  name neither, so a deployment from before the console was watching says only *Deployed*.
- **How long it took** runs from the moment ECS created the deployment. For one the console didn't see, it runs from the
  first event and reads *about*. When the first event is gone, or something was already failing before it, there is no
  duration rather than a wrong one.
- With a repository connected, the GitHub deploy run that caused a deployment lends its commit title, author and link: it
  ended while the deployment went on, or within 10 minutes of it, and the image doesn't carry another commit. The outcome
  is always ECS's. A workflow that doesn't wait for ECS ends first, and the row keeps reading *Deploying*. A deploy run that
  failed before it reached ECS is a row of its own. So is one that succeeded without an ECS deployment: it reads *GitHub deploy
  succeeded, no matching ECS deployment seen* and is not marked on charts. Where ECS can't tell (the service isn't on ECS,
  CodeDeploy deploys it, or its events of that time are gone), a successful run counts as the deployment.
- Up to 350 runs per repository are read for one answer. When the range goes further back than that, the banner says from
  when the runs are listed.

The dashed lines on **Metrics** and the Activity widget are made from the same rows.

### How far back it goes

ECS keeps the newest 100 events of each service, which is one or two weeks for a busy one, and forgets a deployment soon
after the next. The console copies both into its own database: on every background sync, and whenever one of these pages is
open. It keeps them for 180 days, so the history grows from the day the console first sees a service. When older events of a
service may be missing from the range, the foot of the list says where its history starts. A service ECS still lists all
events of has a whole history.

Background sync pauses while nobody uses the console. If ECS dropped events in the meantime, the history is counted as
starting after the gap, and **All ECS events** shows where the gap is.

One answer holds 500 rows. When there are more, CI runs and single ECS events are left out before deployments, problems and
actions, and the foot of the list says how many.

A source that can't be read (ECS, the audit log, GitHub) is named in a banner above the list.

## Releases

Each app service with the version every environment runs, in promotion order: commit or image tag, revision, state and when
it was deployed. Between two environments: how many commits wait, their titles and whether migrations are among them. That
comparison needs a repository. A service that runs in one environment has nothing to compare, so its last deployments are
listed instead. An environment that can't be read is named in a banner and on each service, because nobody can tell then
whether the service runs there.

## CI

The runs of one repository, by branch and status, 25 at a time with **Load older**. A run's time and duration are those of
its latest attempt. If a run's details can't be loaded the panel says so, and re-running stays off until the console knows
where the run deploys.

## Audit

One row per action, with its result, who, why and how long it took. Open a row for what was asked for (the names, counts
and revisions in the plan) and the entries exactly as they were written. The search looks at everything in an entry,
including request ids and variable names, across the whole log. The list covers the last 30 days unless you pick another
range, and offers the next older entry when there is one.

An action whose result was never written is marked **no result recorded** after 10 minutes: the console stopped, or lost
its database, in the middle of it. Nobody knows whether it took effect, so check the resource. What the log records, and
when a change is refused, is in [Security model](security.md#audit-log).
