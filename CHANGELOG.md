# Changelog

All notable changes to this project are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project will use
[Semantic Versioning](https://semver.org/) from its first release.

## [Unreleased]

First public version (0.1.0). What the console can do today:

### Logs you can rely on
- **Every line of every task and container**, live and back to the start of what CloudWatch keeps. Scrolling back no
  longer stops early or skips lines, and a service with several containers shows which one wrote each line.
- **One page, one state**: services, a filter, a level and a time (Live, presets to 30 days, or a from and to). Changing
  one keeps the others, and the address holds all of it. Logs always says what is on screen: the time covered, lines
  loaded of lines matched, lines a filter hides, and minutes Live missed.
- **A range and Live select the same lines** for the same filter, with the newest matches first and their true number. A
  filter CloudWatch can't run exactly is refused with an explanation instead of answered differently.
- **Counts by level over the whole range** above the lines. Drag over them to look closer, and go back with one click.
- **An open line** shows its fields with *only these* and *leave these out*, the lines around it as far as you like (from
  its task or the whole service), and all lines of the same request in every chosen service. Copy a link that opens
  exactly that line, a line of a stack trace included, or download the lines shown as text or JSON lines.
- **Live** follows all tasks, picks up new ones during a rollout and costs the same however many people watch. A search,
  Logs Insights or a cloud map refresh no longer slows it down.
- **A service whose logs can't be read is named with the reason**, and the others stay on screen. It is asked again as you
  scroll back. When ECS doesn't answer, Logs says so instead of "no services with logs", and asks again by itself.
- **A range older than a log group's retention** says which services no longer keep those lines and since when, instead of
  reading like a silent hour. *All services* names a service it can't show because a hidden one writes to the same log group.
- **Searches over a range** say when they wait for others, and stop holding a place once their page is closed. Log groups of
  the Infrequent Access class can be read over any range.
- **Advanced query**: your own Logs Insights queries over the chosen services, up to 30 days. A `where` command takes the
  page's own filter, so an error means the same in both, and counts match the page's. A query keeps to its own `limit` (up to
  10,000 rows; 1,000 without one) and says when matching lines were left out. One CloudWatch refuses doesn't count against
  your allowance.
- **Security**: an advanced query can no longer name log groups of its own with `SOURCE` or `join`.
- **Log filters** ([docs](docs/log-queries.md)): pasted paths, URLs, `host:port`, `file:line` and calls are searched as
  text; `key:value` reads nested fields (`user.id:42`), `key:=value` a field's exact value, and `path:/orders/:n` one
  route; durations understand ns to h and forms such as `1m30.5s`, including Go's nanoseconds and Caddy's seconds; long
  ids compare exactly.
- **Log levels**: terminal colours, CRITICAL, ALERT, NOTICE, uncaught errors and tracebacks are recognised. A mention of
  an error, or a nested `level` field, no longer counts. Live keeps a stack trace with its error without counting it as
  more errors. Lines without a level stay visible down to Info.
- **The readable view** shows errors logged as text, the logger's name, the unit of every duration and every digit of long
  numbers, and says how many fields it left out.
- **Open logs** on Lambda functions, CodeBuild projects and any other log group in the cloud map.
- Logs opens on the services you read last in that environment, else on one that is down or degraded, never on the
  console's own by default. It no longer waits for the overview. Saved log filters keep up to 30 days (it was 7), can be for
  one container, and one for *All services* includes those added later.
- **Removed** from the log viewer: the separate Search and Insights modes, CloudWatch filter patterns, the Highlight mode
  with `n` / `N`, and the Pause button (scrolling up holds the view still).

### Metrics that describe the window you chose
- **Any window up to 30 days**, or an exact from and to, kept in the address. Drag across a chart to zoom, and open the
  logs of the same window.
- **Load balancer errors (500, 502, 503, 504) are counted and explained**, so a crashing or slow service no longer reads as
  0 % errors. 4xx responses are shown too.
- Tiles, legends and the new table per service describe the whole window, with percentiles CloudWatch computed over it. A
  service that went quiet falls to zero instead of keeping its last busy rate. One line per container behind the load
  balancer, so one endpoint that holds requests open no longer stands for all.
- CPU, memory, connections, database latency and IOPS, and cache charts show the highest sample beside the average.
- Narrow the page to one service, database, cache or host; the charts then mark only that service's deployments. Links from
  the cloud map and resource panels do it for you.
- **From Caddy's access log**: several hosts of one service are one line, hosts of no service are limited to the busiest
  eight, and the page says from when it counts when the log is kept for less than the range.
- **Resource panels**: caches have metrics; databases gain memory, latency and IOPS; services gain requests, latency and
  errors.
- Fixed: past values changed on refresh and lines ended in a false drop. Charts now use whole buckets on the clock and end
  at the last finished one.
- Fixed: pointing at a chart shows the bucket under the pointer with its time (16:30 – 17:30), and a dash where there is no
  data. The second half of every bucket used to show the next one's value.
- Fixed: switching environment or range never shows the previous one's numbers under the new name.

### Status, issues and alerts
- **One look decides**: the header, the issues list, the environment list, uptime and alerts come from the newest look at an
  environment, an open page's or the background sync's, so they can't contradict each other.
- Fixed: an outage during a deployment is DOWN as soon as a task fails to start or crashes with nothing running, or after
  3 minutes without a task, instead of DEPLOYING for 15 minutes. New tasks that fail while old ones serve make the
  service DEGRADED.
- Fixed: a deployment that stops the old task before it starts the new one, or starting a stopped service, no longer marks
  the service or its load balancer as failing or sends an alert, for up to 3 minutes. The gap counts as downtime in the
  uptime bar.
- Fixed: services and docker compose apps on a host that was just started get a few minutes to come up before they count as
  down, and one failed health check no longer changes the state of a docker compose app.
- Fixed: the load balancer is DOWN only when no target group has a healthy target.
- **Tasks that keep crashing** make a service DEGRADED, with how often and why. "Out of memory" is said only when ECS
  reports it. A crashed task links to its last log lines.
- **A failed or rolled-back deployment stays an issue** until another one completes, also after ECS drops it from its list. A
  service that was rolled back is judged by the version that runs, so a later outage is noticed. A circuit breaker without
  rollback is shown as such, also in the plan of an image deploy.
- **Firing CloudWatch alarms and failing requests are issues** and show on the resource they concern (auto scaling's own
  alarms don't count).
- **"All clear" says what was checked** and how old the oldest look is. What couldn't be read is listed apart and not
  counted as broken: a region that stops answering keeps its environments in the list. The console says when monitoring was
  paused, and that no alerts are sent while nobody uses it.
- Fixed: RDS states in which the database keeps serving (storage-optimization, backing-up and others) are no longer DOWN,
  and an unknown RDS or ElastiCache status is UNKNOWN. The overview and the cloud map agree. A denied or failing database
  or cache list shows as UNKNOWN instead of up or absent.
- Fixed: a recovery alert is sent when the fix was a deployment, and says how long the problem lasted. Open problems
  survive a restart of the console, and one failed AWS read alerts nobody.
- **One problem is announced once**, and again only when it gets worse. "Recovered" goes only to a channel that was told of the
  problem. Fixed: an outage that came back within a minute was never announced.
- Fixed: a failing health-check URL is noticed by the background sync alone (it used to need an open page), and stays failing
  until it passes, so a later look no longer sends a false "recovered".
- **Uptime** says how much time was watched, "up since" is said only for a change the console saw, and the panel lists state
  changes over 24 hours, 7 or 14 days.

### Overview, menu and incidents
- **The Overview opens on a table** with every service on one line, what is wrong first: state and reason, tasks, requests a
  minute, 5xx, p99, CPU and memory, version, last deployment and uptime, with Logs and Restart beside it. The version opens
  the service's revisions. Hosts, databases, caches and the load balancer follow, with power actions, and errors the load
  balancer answered itself are named apart. The map is the second view; the card grid is gone.
- **The current issues of every environment** stand above it, each a link to where it is dealt with. When they can't be
  refreshed, the strip says how old they are and why.
- **A shorter menu**: *Changes* holds the timeline, releases, CI and the audit log; *Resources* holds the table, the map and
  notes; Dashboards is beside the Overview's title. Automation is in the menu of people who can approve requests, and
  everyone finds it under Settings. Theme, shortcuts and docs are in the menu under your name. Addresses, bookmarks and
  `g` shortcuts stay the same.
- **The Incident view shows one block per open issue** in any environment: why, since when, the newest deployment and the last
  one before it began, why its task stopped, its newest error lines, and links to the logs and metrics of that moment or of
  the failed rollout, its revisions and Restart. Below are request rate, 5xx and p99 of the environments with issues, over one time range.
- **Dashboards**: a new *Requests* widget; one time range for a whole board; metric, request, log and activity widgets up to
  30 days; metric charts for caches and every other listed resource. Log widgets use the Logs page's filter and say why a
  query can't run instead of "No matches", and an activity row opens that change in its own environment. Widgets with
  nothing to show take one line.
- Fixed: switching the environment on the Overview no longer shows the previous one's services, with working buttons, under the
  new name while it loads.
- Fixed: one failed refresh of the environment list no longer replaces the page with setup instructions or throws away
  variables being edited.
- The overview no longer waits for slow CloudWatch charts or GitHub. Request rates on the map use five complete minutes and
  name them.

### What changed, and who did it
- **Activity shows one row per deployment**: service, revision, commit, how long it took, and whether it finished, was rolled
  back, failed or was replaced, with ECS's own events inside. When the console couldn't see the end it says so.
- **Deployments show up without GitHub.** Activity, Releases, the Activity widget and the markers on charts are made from the
  same rows. A workflow that doesn't wait for ECS and the rollout it started are one deployment. A deploy run that ended green
  without an ECS deployment says so and isn't marked on charts.
- **The console keeps ECS service events and deployments for 180 days**, because ECS keeps only the last 100 events per
  service. Activity covers up to 30 days at a time and says where history or a source is missing.
- **Releases** lists every app service, with or without a repository. A service in one environment shows its recent
  deployments, and an environment that couldn't be read is named.
- **Actions are named in the words of the buttons** ("Switched to revision 122") and link to their audit entry.
- **The audit log shows one row per action**, with what was asked for, the result and how long it took. Search,
  environment, region and time range cover the whole log. An action whose result was never recorded is marked after 10
  minutes. Fixed: existing entries were marked as new when the log opened.
- **CI**: filter runs by status and load older ones; times are those of the latest attempt; a run whose details can't be
  loaded says so and can be retried. Re-running stays off until the console knows where the run deploys.

### Services and their variables
- **Revisions say what differs from the live one**: image, variables by name, CPU and memory, a container's own limits
  included. The switch dialog warns when a rollback also takes those back. The tab says when only the newest 30 are listed.
- Fixed: a revision no longer warns about a moving tag when its image was pushed before it was registered.
- **Variables**: names are shown exactly as they are saved, and values with several lines keep every line, also when pasted.
  *Edit as .env* leaves out, and names, what a line can't hold.
- **Revealed values are hidden again** when the service deploys or restarts, whoever started it. Before, the old values
  stayed on screen as if they were current.
- **Saves and scaling are followed** until the new revision runs, or reported as failed or rolled back with the reason.
- **Unsaved edits and notes** survive a look at another tab, and the console asks before they are lost. A draft started
  before a deploy can't be saved over it.
- *Change* beside the desired count opens Scale instead of Stop, and says why when the count can't be changed now. Memory is
  labelled as the container's limit or the task's; Aurora no longer shows 0 GiB of storage.
- Deleting a service closes its panel, and a service that is being deleted no longer offers Scale, Run task, Copy or
  Delete.
- Events, revisions and map actions stay on screen when a refresh fails, with a line saying so. Fixed: an S3 folder that
  failed to load put its name on the files of the folder before it.

### Cloud map and resources
- **Problems only, Idle only, search and picked kinds look in every layer**, so a failing alarm shows even while its layer is
  off. The map and the table give the same count and pass their filters to each other, and an environment in the table
  also lists the shared resources wired to it.
- **All resources** has an *Idle only* filter with the reason in the row. The map says how many matches it never draws and
  links to them.
- **A link to a resource** turns on its layer, clears the filters that hide it and centres it. Back and Forward restore the
  filters of the page they return to.
- **Connections** that a setting names and a security group or IAM policy allows are *confirmed* and solid; one that is only
  allowed reads *possible*. IP ignore lists, trusted proxies, allowed hosts and CORS origins no longer draw any.
- Resource panels gain charts for load balancers (with their own 4xx responses), Lambda functions and EC2 instances.
- Fixed: long names on the map no longer run into the status dot; their end stays readable.
- S3, ElastiCache and Cloud Map are re-read every 10 minutes instead of every 2 to 5; Refresh still reads them at once.
- Fixed: links from the map and from notes to services, databases, caches and hosts outside the home region opened nothing.

### Links, search and looks
- **Links decide the environment**: a link, saved view, issue or palette entry with `?env=` switches the header, the page and
  its requests together, also when the page is already open. The open panel and its tab are in the address too, and Back
  closes the panel. An environment that disappears while you look at it is named in a banner.
- **⌘K** matches words in any order, ranks names that start with what you typed first, lists an environment's services, and
  finds settings sections, automation tabs and service actions, which open the usual confirmation.
- Fixed: after an outage or a redeploy of the console, open pages ask again within 15 seconds instead of up to several
  minutes, and say that the console didn't answer instead of blaming AWS.
- **One time-range control** everywhere: presets from 5 minutes to 30 days, a from and to, earlier, later and wider. A link
  whose range can't be used says why.
- **Times read the same everywhere**: an age for the last day, then "21 Dec 14:02" on a 24-hour clock, with local time and UTC
  in the tooltip. Settings → Interface has a switch for local time or UTC.
- **A calmer look**: smaller page titles on one row with their actions, green, amber and red only for state and warnings, and
  chart colours that are easier to tell apart for colour-blind readers. Pages, cards and charts no longer animate in.
- Confirmations name the environment in their title, and ignore an Enter key still held down from the previous step.
- The assistant's suggested questions say what is wrong: a failed rollout, a firing alarm, failing requests.
- Fixed: links in the built-in docs to files of the repository open them on GitHub instead of a 404.
- Fixed: Settings, AWS permissions and Automation were wider than a phone screen.

### Costs
- Fixed: the month-end forecast no longer counts this month's spend twice. The stored snapshot is replaced once after the
  upgrade (about $0.04).
- Fixed: tax, which AWS books on the 1st for the whole month, and one-day charges (a support plan, a domain) no longer show
  as a spike or a higher run rate. Tiles say whether tax is included, and the daily chart draws it apart.
- Fixed: a database is priced as its own engine. Engines missing from the price table show "no list price".
- Anomalies under $1 are folded away. When spend can't be split by environment or ECS service, the setup is explained once,
  with list-price estimates in its place.
- Consoles that share a database never buy the same Cost Explorer snapshot twice, and failed attempts back off.

### API changes
- **Changed shape**: `GET /api/activity` answers `{ items, … }`, `GET /api/audit` `{ rows, … }` and `GET /api/releases`
  `{ items, unread, freshness }` instead of bare arrays. `/api/performance`, `/api/observability` and the log routes
  answer in a new shape as well.
- **Ranges**: metrics, performance, observability, activity, audit and logs take `range`, `from` and `to`, or `minutes`, up
  to 30 days. One that can't be used is a 400 with the reason; it used to be replaced by another range.
- **Removed**: `GET /api/logs/search`. Use `GET /api/logs/range`.
- **New**: `/api/logs/range`, `/api/logs/histogram`, `/api/logs/services`, `/api/overview/requests`,
  `/api/overview/history`, and `?group=` on the log routes for any log group in the inventory.
- **Operations**: `logs.recent` and `logs.search` return the newest matches with the time they cover. **`logs.search` now
  reads its query as a log filter**: use `mode: "text"` for literal text, and names in `deleted` the services that no longer
  keep the beginning of the range. `services.revisions` gains `comparedWithLive`. `metrics.get` covers caches and up to 30 days,
  and its `max` is the highest sample.
- JSON answers over 1 KB are gzipped (the demo's cloud map: 406 KB to 47 KB). Event streams, downloads and answers that
  carry secrets are not.

### Simulated account
- A month of logs in the shapes real loggers write, a service with three tasks, a second container with its own log group,
  Lambda logs, load balancer errors and CPU peaks. Default log volume is lower; `MOCK_LOG_RATE_MULT` raises it.

### Earlier additions
- **No false "errors" right after a restart:** the cloud map shows the last saved read while the first new one runs;
  those sources now read as *refreshing* (footer, Settings → AWS permissions, completeness counts) instead of
  "61 errors" and "61 sources failing".
- **Deploy workflow keeps your AWS account out of public logs:** the deploy role and cluster are repository secrets
  (masked by GitHub), the account id is masked wherever it appears, and the workflow is switched on by the
  `DEPLOY_ENABLED` variable. It also refuses a run whose code doesn't come from the repository itself.
- **Polish from the first real use:** charts keep their y-axis labels in a gutter beside the plot (they sat on the
  lines and deploy markers) and no longer jump while you hover (the hover time never wraps the title; legend values
  keep their width). Every password and secret field has a show/hide eye. *Show on the map* from a resource lands on
  it: the request to centre waits for the map to mount, and the map keeps following the node while its layout fills in
  until you pan or zoom. Resources' search keeps a usable width, the Logs query bar takes its own row on narrower
  screens, the map's controls hint shows only where it fits, and segmented choices never wrap mid-word.
- **More polish:** every page uses the same width, so the left edge stays put as you move between pages (Activity,
  Automation, Releases and Notes were narrower). A docker compose environment's Activity shows the CI runs of its
  declared workloads' repositories (it was empty). Environments' health-check URLs truncate with "…" instead of being
  cut at the card's edge, and wide tables scroll. On short screens the sidebar's last items fade out at the edge
  instead of being cut, so it reads as scrollable.
- **Public repository safeguards:** protected `master` requires pull requests, up-to-date CI and resolved reviews;
  force pushes and deletion are blocked. All files have a maintainer code owner, with the branch and review policy
  documented in `CONTRIBUTING.md` and the GitHub ruleset definitions recorded in `.github/rulesets/`.
- **Fargate:** the task definition template and the stack set `HOSTNAME=0.0.0.0`. Fargate sets `HOSTNAME` to the
  task's own name, so the server listened only there and the container health check on `127.0.0.1` failed.
- **AWS permission check without false alarms:** the IAM simulation now carries the context the console's writes always
  send (`console:created=true`, roles passed to ECS tasks) and judges S3 object writes on a real env file. Before, a
  policy that allows them under those conditions (the console's own) showed "probably denied" on the Variables editor,
  New service, Run task and Copy.
- **Deploy with one CloudFormation stack** (`infra/console-stack.yml`): roles, log group, task definition, the
  console's own security group, target group, listener rule, service (one task, circuit breaker), and optionally a
  database ingress rule and a GitHub Actions role. **`.github/workflows/deploy.yml`** deploys the console after CI
  passes on master (OIDC, no keys; idle until `DEPLOY_ENABLED` is `true`). **`CONSOLE_CONFIG_JSON`** carries the
  config file's content in a variable, so containers change it without a new image.
- **Background sync follows who's using the console**: every `CONSOLE_SYNC_MINUTES` (default 5) while someone is signed
  in and active, paused after 15 minutes with nobody, and at once on the first request after that. A change being
  verified still gets its 30-second checks until it settles. **Refresh now** on the overview drops cached AWS reads and
  syncs at once (`POST /api/sync`, once per 15 s); `GET /api/sync` shows the last and next sync. Pages you have open still
  read AWS live. The CI watcher follows the same pace.
- **Cloud map refresh** within 20 s of the last one now says "Refreshed a moment ago" instead of reporting a
  re-discovery that didn't happen (the server answers the current map inside that gap).
- **Two-step sign-in with an authenticator app**, on by default (`CONSOLE_MFA=required`): every password sign-in also
  needs a 6-digit code (RFC 6238), set up with a QR code at the first sign-in, setup or invite, with 10 single-use
  recovery codes. Codes can't be replayed; wrong codes lock the step (5 per 15 minutes, 20 a day per account); the
  secret is encrypted with `CONSOLE_SECRET_KEY`. Settings → Your account replaces the authenticator or makes new
  recovery codes (current password required); an admin's password reset link also resets it. SSO and load-balancer
  sign-ins rely on the identity provider's MFA.
- **Connect services**: **Connect to** on a service's panel (or a drag from one node to another on the cloud map)
  lets a service reach another service, a database or a cache of its environment. The plan shows both changes first:
  an inbound rule in the other side's security group admitting this service's group on its port, described
  `deployment-console: A to B`, and a variable with the address — a database or cache endpoint, or for a service its
  ECS Service Connect name, turning Service Connect on (and creating the environment's Cloud Map namespace if there is
  none). **Disconnect from** undoes both, and the map draws the connection at once. The IAM policy opens only security
  groups the console created or that are tagged `console:connect=allow`. Fixed on the way: on phones, the map panel's
  actions opened behind the panel.
- **New service from an image**: the overview's **New** menu and the cloud map's toolbar start a service from an ECR
  repository and tag (newest first) or a pasted image, with a port, a Fargate size and a task count, or as a copy of an
  existing service in the same dialog. The plan shows everything first: its own security group in the environment's
  VPC (no inbound rules), a task definition logging to CloudWatch with the execution role and log group of a service
  already there (never its task role or variables), and the service on that service's subnets. Everything is tagged
  `console:created=true`; deleting the service deletes its security group too, and one AWS keeps a moment longer is
  listed under **New → Created by the console** to delete. For agents: `services.create` and `services.deleteGroup`.
- **Controls that look and behave alike**: checkboxes and radios are drawn in the console's accent with a small
  animation instead of the browser's, every on/off setting uses one switch, and number fields lose the browser's
  spinners. Why a button is disabled now shows on a tap and on keyboard focus too, not only as a hover title: re-run
  and redeploy in CI, cost refresh, AWS connection test and save, integration test and save, resource actions and
  provisioning, editing environment variables, the read-only and image chips. Approvals say when your role can't
  decide them, and a release step that couldn't check for migrations says why when opened. Saving a log query asks for its name in the menu instead of a
  browser prompt, and the permissions and resources searches clear with the console's own button.
- **Calmer relative times**: "checked 19s ago" no longer counts up every second and nudges what's beside it. Ages read
  "just now" for the first minute, then whole minutes, hours and days, and each one re-renders only when its words
  change.
- **The console's own dropdowns**: every dropdown was the browser's; now each is the console's (`Select`). On larger
  screens it's an animated menu with a highlight that glides to the option under the pointer or the keys, a check on the
  chosen one, hints and group headings; on phones, the console's bottom sheet. Keys work as in a native select (arrows,
  Home/End, Page Up/Down, typing to jump, Enter, Esc), and the menu flips up near the bottom of the screen.
- **Settings → AWS connection, simpler**: the sign-ins are named by where the console runs (AWS CLI profile on this
  computer, another AWS account with CloudFormation, this server's AWS role), each says how long its login lasts and
  when to sign in again, and the login it shows is labelled as detected from the machine's AWS credentials. A console
  run locally can add a profile with an IAM user's access key, checked with AWS and saved to `~/.aws/credentials` the
  way `aws configure` saves it. The CloudFormation steps are shorter, with the setup file's details behind a link and the AWS screens drawn
  with what to do on each (Upload a template file, a stack name, the IAM acknowledgement, RoleArn under Outputs) and why.
- **ARM64 or x86, your pick**: Deploy the console builds one image for both CPUs (`linux/arm64` and `linux/amd64`),
  so the task definition can name either, and switching needs no rebuild; a single-CPU build is still one command.
  `infra/task-definition.json` now asks for `ARM64` (Graviton), about 20 % cheaper than x86 for the same size, and the
  guide's decisions table lists the choice.
- **Connect an account with CloudFormation**: Settings → AWS connection → Another AWS account, with
  CloudFormation downloads a template with the console's own login and its external ID filled in
  (`infra/connect-aws-role.json` is the generic one, kept in step with the read-only policy by `npm run iam:policy`).
  Run it in the account to connect, paste the role's ARN back, and the console reads that account without keys: the
  role trusts only the console's login (`aws:PrincipalArn`) with the console's external ID, sessions last an hour, and
  deleting the stack cuts it off. A role AWS won't let the console switch into gets a plain answer saying what to check.
- **Settings → AWS connection**: an admin connects the console to an AWS account without editing `.env` or
  restarting. They pick the simulated account or theirs, and the sign-in: a saved profile from `~/.aws`, the machine's
  own login (the default credentials; the page shows who that is), or a role to switch into (no keys are ever stored).
  Each choice says what it means, regions show their names (`ap-south-1 (Mumbai)`), and a user's ARN where a role's
  belongs, or a machine with no AWS login, gets a plain answer saying what to do. **Test connection** shows who AWS
  signs in as and where the ECS clusters are, then suggests the home region; saving switches at once. Every AWS call, Cloud, cache fill and
  background write of the previous connection is retired. A new account or home region forgets what would act on the
  old one's same-named services: remembered task counts, state history, the costs snapshot, pending host launches and
  approvals. An environment variable that is set (`CONSOLE_SOURCE`, `AWS_REGION`, `AWS_PROFILE`, `CONSOLE_REGIONS`)
  still decides its part, read-only on the page. A page loaded before a switch can't act on the new account: its writes
  carry the connection it loaded with and are refused (409) until it reloads. `.env.example` and `docker-compose.yml`
  no longer pin `CONSOLE_SOURCE=mock`.
- **Docker compose environments**: `environments.<id>.host` (an EC2 instance id) makes a box that runs its apps with
  docker compose an environment of its own. Its declared `workloads` become read-only service tiles judged by the box's
  state and their health checks, drawn on the overview map from their `uses`; the box gets power actions and metrics.
- **Settings, reorganised**: grouped side navigation (General, Cloud, Team, Notifications), an overview of every section
  with its live state, a new **Interface** page (theme including *System*, effects, sidebar), *Your account* under
  Settings, and **AWS permissions** in three tabs (Services with filters and search, Coverage, Policy builder).
- **Look and feel**: Manrope, JetBrains Mono and Bricolage Grotesque; higher-contrast text and larger type throughout;
  cascading arrivals for card grids and a hover lift on clickable cards.
- **Lite effects** for weak hardware: detected before first paint (≤ 4 CPU threads, ≤ 4 GB memory, Save-Data or
  reduced motion) or chosen in Settings → Interface — no background blur or looping animations, fades instead of
  movement, and polling at half the rate.
- **Fixed after a first run against a real account** (read-only role, no config file):
  - The generated policies grant `cloudformation:ListStacks`: AWS authorizes the stack listing (`DescribeStacks`
    without a name) as that action, so the read-only policy left CloudFormation empty and flagged as denied.
  - Cloud map: a VPC takes the environment of the workloads in it (shared when they disagree), and children placed by
    their VPC keep it. One security-group rule from production's database to the default VPC's CIDR no longer made the
    default VPC — with its subnets and the security groups named `*-staging-*` — production.
  - A database tagged with a stage that has no ECS cluster here (`env=staging`, only production discovered) is no longer
    placed in another environment by its VPC or name, and isn't listed as unattributed with advice to tag it.
  - Costs: when AWS's forecast assumes a daily spend over twice (or under half) the last 7 days' average, the forecast
    tile also shows the 7-day run-rate month end.
  - `npm run parity` confirms "more on the map than AWS reports" with the service's own list call: Resource Explorer
    doesn't index AWS-managed KMS keys and aliases, Cloud Map namespaces or private hosted zones.
- **Fixed after a second run against a real account** (set up as a newcomer would: read-only role, no config file):
  - Resource Explorer rows that the type's own provider no longer lists (released Elastic IPs it still indexes) are left
    out with a note when the provider matched the rest of that type, instead of being flagged as a key-format bug. A
    Systems Manager managed-instance record folds into its EC2 instance instead of showing as a second resource.
  - A certificate that failed validation is a warning even when unused ("safe to delete"), not unknown.
  - ECS service actions are simulated against a real service in each cluster, and `ecs:RunTask` against its task
    definition: against `*`, a policy scoped to `service/*/*` looked as denied as a read-only one. Denied in every
    cluster now disables the buttons with the reason; allowed in some clusters only stays a warning.
  - The deploys and rollbacks widget counts ECS rollouts that completed, not only deploy runs and console actions.
  - The logs status facet lists HTTP status codes only; `status:` queries still match any field.
  - Cost estimates use the list prices of each resource's region (the AWS Price List for 34 regions in
    `src/lib/list-prices.ts`, refreshed by `scripts/list-prices.mjs`). The run rate also counts environments known only
    from tags, EC2 instances outside a cluster, and databases or caches in no environment.
  - CI says when no repository is mapped yet, instead of "No runs on this branch".
  - `npm run smoke` refuses to run unless the console reports the simulated account, and retries a GET once after a
    dropped connection.
  - Every write that names a resource is simulated against real ones, not only ECS's: EC2 power, RDS start and stop,
    Auto Scaling, Elastic Beanstalk, App Runner, CloudFront, Step Functions, EventBridge, Lambda, SQS and SNS against a
    resource of their type in each environment and region of the cloud map, `ecs:RegisterTaskDefinition` against a
    task definition. A read-only role now sees EC2, RDS and Auto Scaling buttons disabled with the reason; Lambda, SQS,
    SNS and EventBridge stay a warning, as their resources can carry policies of their own.
  - Cloud map labels keep the real name at every zoom: inside environment lanes the overview level dropped the
    environment's word, so `acme-production-pg` and `acme-staging-pg` both read `acme-pg`.
  - Dashboards and the Incident view read `/api/envs` and `/api/issues` from the shell's polls instead of fetching
    each a second time in the same second.
- **Fixed after reading every region of a real account** (`CONSOLE_REGIONS=all-enabled`, caches cleared):
  - A name AWS gave something it created itself (`default.memorydb-redis7.search.preview`, a parameter group in every
    region) no longer places it in an environment by its stage word, so it can't make an environment ("sandbox") of its
    own.
  - An untouched default VPC is hidden with its subnets, internet gateway and default security group (listed in All
    resources, not drawn), so every empty region doesn't add one to the map.
  - Several listener rules into one service are one line labelled with the first rule's hosts and `+N` for the
    others; each rule's evidence now names its hosts.
  - `npm run parity` settles a disagreement either way with the service's own list call (Resource Explorer keeps
    released Elastic IPs for a while), and counts a Systems Manager record as its EC2 instance's alias.
- **Fixed after loading a real config file** (an environment that had moved to a new database):
  - A connection to `db` ends at the first of the environment's `databases` that was found, in config order, and
    `cache` likewise with `caches`; before, it was the first one attributed in the account's order. A stopped old
    database, still production's by its name, kept every declared SQL arrow after the config listed its replacement.

### Cloud map — the whole account
- **Cloud map** (`/map`): every resource the console can find, with the connections between them, grouped by
  environment and laid out Edge & DNS → Compute → Messaging → Databases → Storage → External, across every region the
  console reads. 56 providers: ECS, load balancers, RDS (instances, clusters and proxies), ElastiCache (and Serverless),
  MemoryDB, OpenSearch, Redshift, EFS, EBS, EC2, Auto Scaling, EKS (clusters, nodegroups and Kubernetes workloads), App
  Runner, Elastic Beanstalk, Lambda, SQS, SNS, EventBridge (and Scheduler, Pipes), Step Functions, Kinesis, DynamoDB,
  MSK, Amazon MQ, Data Firehose, SES, API Gateway, S3, CloudFront, Route 53, Cloudflare; the network (VPCs, security
  groups, Cloud Map), security & identity (IAM, KMS, Certificate Manager, Secrets Manager and Parameter Store metadata),
  monitoring (log groups, alarms, Synthetics, CloudTrail, Glue, Athena) and build & delivery (ECR, CloudFormation,
  CodeBuild, CodePipeline, CodeDeploy) layers; a Resource Explorer catch-all for everything else; and **declared
  workloads** (apps AWS can't see as services — docker compose on EC2, another platform — with live health checks, from
  `console.config.json` `workloads`). Cross-resource health rules show an alarm, a dying KMS key, an expiring
  certificate, internet exposure or a stale backup on what it affects; an All-resources table (`/resources`) lists every
  row.
- **Connections with evidence**: read from AWS configuration (event source mappings, subscriptions, rule targets,
  notifications, origins, DNS records, API routes, state machine definitions), allowed by security groups, or named by
  a setting (never showing the value). Environments are assigned from provider hints, tags, names, VPCs and
  connections; resources nobody uses are marked **idle** from CloudWatch activity.
- **Actions on any resource**, each planned (dry run) before it runs, role-checked, locked per resource and audited:
  Lambda deploy code / publish / shift and roll back aliases / invoke / concurrency / variables; SQS send, redrive,
  purge; SNS publish; EventBridge enable/disable; Step Functions start; S3 upload, delete, 5-minute download links;
  CloudFront invalidations; Cloudflare cache purge; EC2 start/stop/reboot; Auto Scaling desired count; EKS nodegroup
  scaling, rollout restart and replica scaling; App Runner deploy/pause/resume; Beanstalk deploy version and restart;
  ECS deploy image. Also available to agents (`cloud.*` operations).
- **Notes** on any resource (tags, pinning, search, `/notes`), audited without their text.
- **Settings → Permissions**: live status per provider (working, missing permissions with the exact actions, not set
  up) and a policy builder; `npm run iam:policy` generates the IAM statements from what each provider declares.
- **Safety**: protection fails safe (any hint of a protected environment, `console:protected`, or no environment at
  all → the careful rules; tags can add protection, never remove it); code/image deploys and test messages are
  *danger* (tokens always need a person); the generated IAM never widens a hand-written scope; the console never
  stops, reboots or scales the instance it runs on (`CONSOLE_SELF_INSTANCE`, tag `console:self=true`, IAM deny).

### Security review (before release)
A code audit, a live attack run against the production image with every role, and an edge-case sweep of every
feature found and fixed:
- **The console never reveals its own variables** (its database URL, `CONSOLE_SECRET_KEY`, GitHub token), admins
  included; reveals return nothing if their audit row can't be written.
- **Self-protection fails closed:** if the console can't tell which service is its own, nothing is changed. The IAM
  policy also denies running or copying the console's task definition and passing its role; one-off tasks must carry
  the `console:created` tag; KMS grants cover customer-managed keys for SSM, Secrets Manager and SSE-KMS env files.
- **Agents:** copying a service, adding hosts and one-off tasks with a command are *danger* — a token's request
  always waits for a person. Approval details are shown only to people who could decide; a stray confirmation can't
  use a request up; requests from revoked tokens or disabled owners are rejected; approving is audited first; optional
  two-person rule (`CONSOLE_APPROVALS_TWO_PERSON`). MCP batches are capped at 20 and every call counts against the
  rate limit. `CONSOLE_API_TOKENS` fails closed on typos.
- **Requests:** a Content-Security-Policy; the CSRF origin check uses `CONSOLE_PUBLIC_URL` when set; client IPs are
  read through `CONSOLE_TRUSTED_PROXIES` hops; valid tokens are never throttled by others' bad attempts; per-address
  limits only apply to known addresses; `Retry-After` on every 429; unknown API routes answer JSON.
- **Inputs:** the schema validator and provisioning parser reject inherited names (`constructor`, `__proto__`); a line
  break in an env-file value is refused (it could smuggle variables past the plan); env files are shown and edited
  literally, untouched lines byte for byte; any provisioning `dryRun` other than `false` only plans; duplicate edits in
  one request are refused; the host cap is re-checked under the lock; optional `provisioning.allowedImageRegistries`.
- **Integrations** never reach link-local (cloud metadata) addresses and don't follow redirects.
- **Accessibility and resilience:** dialogs and sheets trap focus, make the page behind inert and give focus back
  when they close; the service map fits every node on a phone; the Automation tabs are linkable (`#tokens`, …); a
  styled 404; a non-JSON reply from a proxy shows an error instead of crashing a page.
- **Setup:** `package-lock.json` now installs with `npm ci` on Linux (the Docker build failed before); the health
  check fails on fatal misconfiguration (bad `AUTH_MODE`, missing `CONSOLE_SECRET_KEY` with Postgres) so bad deploys
  roll back; a setup token is printed at every boot until the first admin exists; the dev user can set a first
  password before switching to `AUTH_MODE=session`; `CONSOLE_SOURCE` rejects typos; the task-definition template sets
  `CONSOLE_SELF`.

### Agent platform (agents, workflows, assistant)
Off by default against a real account (`CONSOLE_AGENTS`, or the admin switch under Automation → Agents); on with the
simulated account.
- **Agents act as agents, never as you.** Every agent call runs as a server-issued agent principal under a policy
  (read / propose / bounded-act) the model can't change. Hard denials for every policy (variables, approvals, tokens,
  users, integrations, the console itself, IAM). A person's approval is a grant bound to the exact plan hash; the run
  then makes that change as the agent. **Emergency stop** (admins, with a reason): every agent change is refused or
  held at once; reads and verification go on.
- **Durable runs**: steps with leases and fencing survive restarts; budgets (turns, tool calls, time, cost — child
  runs reserve from their parent) pause a run instead of overspending; evidence is cited (E1, E2, … with source and
  age); outcomes keep *AI completed*, *AWS accepted* and *verified healthy* apart — accepted is never reported as
  healthy. `GET/POST /api/agents/runs`, `/api/agents/runs/<id>` (`/cancel`), `/api/agents/metrics`, and
  `/api/events?run=` with replay after a reconnect.
- **Model connections** with who pays: Anthropic, OpenAI, OpenAI-compatible endpoints, Ollama, Amazon Bedrock, your own
  `claude`/`gemini` CLI as an MCP client (the ChatGPT plan behind a flag), and a built-in scripted demo model (no
  provider, no cost). Secrets are write-only.
- **Workflows**: six templates (incident investigator, approved remediation, non-production schedule, daily digest,
  cost review, configuration drift); typed steps, cron in a time zone, state and alarm triggers deduped; publishing
  needs the preview; versions never change.
- **Embedded assistant**: Ask from the header (`g i`), or "Explain this" / "Why is this unhealthy?" on a resource; the
  answer streams with citations and at most one proposed change, approved inline. `POST /api/assistant`; secret-looking
  questions are refused. `/assistant` keeps your history.
- **Automation page**: Approvals, Runs (timeline and release metrics), Workflows, Agents, Connections, Connect your
  agent (token + config for Claude Code, Gemini CLI or any MCP client), API tokens, Operations.
- **Also in this release:** multi-region reads, a mutation coordinator for every change, 60 built cloud-map providers plus
  a Resource Explorer catch-all, dashboards, regenerated IAM policies (they deny the console's own parameters, secrets
  and env file; `--regions`, `--principal`), and `npm run parity` to compare a running console with Resource Explorer.

### Agents & API
- Every capability is a typed **operation** (`GET /api/ops`, `POST /api/ops/<name>`) with a JSON Schema, a risk level
  (read / change / danger), a required role and a dry-run plan; `?format=anthropic|openai|mcp` returns ready-made tool
  definitions. 32 operations: status, services, logs, metrics, variables (names only), CI, audit, releases, costs and
  create & scale. Operations call the same code as the UI, so every guard, lock, confirmation and audit row applies.
- **API tokens** (`dc_…`, only a hash stored) with three modes — *read*, *propose* (default: changes become approval
  requests) and *act* (routine changes run; protected environments and dangerous operations still need a person) —
  capped at the creator's current role, limited to the agent routes, rate-limited, managed under **Automation**.
  `CONSOLE_API_TOKENS=false` turns the whole surface off.
- **Approvals**: agent-requested changes wait for a person, run as the approver, and are audited as
  `<approver> approving token "<name>"`; transitions are atomic, inputs sealed at rest, requests expire after 24 h.
- **Live events** (`GET /api/events`, Server-Sent Events): state changes, action results and approvals.
- **MCP endpoint** (`POST /api/mcp`) so Claude Code or any MCP client can operate the console, and a zero-dependency
  reference agent in `examples/agent/`. No operation can reveal variable values; tokens never manage users, tokens,
  integrations or settings, and never approve.

### Costs & usage
- **Costs** page (operator and up): month to date, month-end forecast, last month, change vs the same point last month,
  30 days of daily spend, and spend by AWS service, environment and ECS service, from AWS Cost Explorer.
- **Extra usage**: Cost Anomaly Detection anomalies plus a built-in spike check (last 7 days vs the 21 before).
- **Free run-rate estimate** per environment and resource at list price (Fargate incl. ARM, EC2, RDS incl. Multi-AZ,
  ElastiCache), independent of Cost Explorer; rates configurable under `pricing`.
- Cost Explorer's $0.01/request is respected: one 4-request snapshot at most every `costs.cacheHours` (6 h), only when
  someone looks, persisted in the console DB; manual refresh limited to once per 5 minutes and audited.

### Create & scale
- **Copy a service** into any environment (another image or Fargate size; networking from the source or a service
  already there), **scale** it, **run a one-off task** with an optional command, and **add EC2 hosts** like existing
  ones — each with a plan (warnings, monthly estimate) before anything happens.
- **Deletes only what it created**: services and hosts tagged `console:created=true` (enforced by the IAM policy too);
  deleting always needs the name and a reason. Never copies the console itself or out of a protected environment.
- New permissions `provision` (operator) / `provision:protected` (admin) and `costs` (operator); caps via
  `provisioning.maxTasks`, `maxHosts`, `allowedInstanceTypes`.

### Setup
- `docker compose up --build` runs the console (simulated account by default; optional Postgres profile).

### Environment variables
- A **Variables** tab per service lists every variable — plain (task definition), SSM, Secrets Manager (incl. one key
  of a JSON secret) and S3 env files — masked until revealed; reveals are audited by name.
- Edit, add and remove with a names-only review: plain changes register a new revision and deploy it; secret values
  and env files are rewritten (keeping type, KMS key and encryption) and the service restarts. Stale edits, rollouts,
  invalid or duplicate names and the console's own service are refused; protected envs need typed confirmation +
  reason. New permissions `env` / `env:protected` (developer / operator).

### Discovery
- Every `ACTIVE` ECS cluster in the region becomes an environment; id, label, protection, promotion order and deploy
  branch come from `console:*` cluster tags, stage words in the cluster name, or an optional `console.config.json`.
- Services, tasks, task definitions (main container, sidecars, ports, health checks, `awslogs` groups), EC2 container
  instances, RDS instances, ElastiCache clusters and the ALB (listeners, rules, target groups, target health).
- RDS and ElastiCache attributed to one environment each (config, tags, reachability, name, VPC).
- Connections inferred from security groups, hostnames in task-definition environment values (values never leave the
  server) and load-balancer target groups, plus declared external systems and dependencies.
- The console recognises its own service and never acts on it. Settings → Environments shows what was found, why,
  and what needs attention.
- Task placement: each live ECS-on-EC2 task's host (task → container instance → EC2 instance). A host shows the
  tasks running and starting on it and their services (stat, Capacity, Containers tab); tasks whose placement wasn't
  read, or that the task listing didn't reach, count as unknown, not absent. The cloud map draws a service "runs on"
  only the instances its tasks are on (candidates while placement is unread, nothing for a service with no live
  task); `localhost:<port>` connects two host-network services unless complete placement shows they never share an
  instance, and says so when that isn't confirmed.
- Main container: tag `console:main`, else the container the load balancer or service registry targets, else an ECR
  image before a public one and both before known sidecars. A task's health check counts any essential container's.
- Fixed: two home-region clusters tagged with one `console:env`, a discovered cluster with a config-pinned id, or a
  generated `<id>-<region>` that another cluster already uses no longer share an environment id (one replaced the
  other's catalog); on the cloud map, a resource whose connections disagree once every hop is placed stays shared
  instead of keeping the environment it was given first.

### Status and overview
- One precedence table turns deployments, task health, target health, optional HTTP probes and EC2 host state into
  UP / DEGRADED / DOWN / DEPLOYING / STOPPED / BOX_STOPPED / UNKNOWN — never UP while any signal fails.
- Background sampler every 30 s: uptime bars for the last 2 hours, a cross-environment issues list, notifications.
- Draggable, zoomable dependency map per environment, ⌘K command palette, one resource panel for services,
  hosts, databases, caches and the load balancer.

### Actions
- Restart, stop/start (remembers the desired count), switch to any task-definition revision, start/stop EC2 hosts and
  RDS instances, re-run GitHub Actions runs.
- Guards shared by the UI and the API: no rollback onto an expired image, acknowledgement when migrations changed,
  typed confirmation plus a reason on protected environments, one in-flight action per service, no power actions on
  protected environments. Every action is audited (intent before the AWS call, result after).

### Logs, metrics and CI
- Live tail across services merged by time, gap-free history paging, a query language (fields, ranges, regex,
  wildcards, boolean logic), histogram, facets, Logs Insights, view-in-context.
- CPU/memory, database and host metrics with deploy markers; request performance (RPS, avg, p50/p90/p99, 5xx) from
  the ALB or from Caddy JSON access logs.
- GitHub Actions runs with steps, job logs and JUnit results; commits behind each revision; a promotion chain showing
  what each environment runs and what the next one would get.

### Teams and integrations
- Email + password and OIDC SSO sign-in (or an ALB `authenticate-oidc` action), invites and password-reset links,
  four roles (viewer, developer, operator, admin), session management, rate-limited logins.
- Own database: SQLite built into Node 24, or Postgres; integration secrets encrypted at rest.
- Notifications to Slack and signed webhooks; tickets in GitHub Issues, Jira Cloud, Linear, ClickUp and Asana from
  resource panels, log lines and CI runs.

### Project
- Simulated AWS account for a fictional shop ("Acme") so every screen and action works without AWS.
- Unit tests (`node:test`), an end-to-end smoke suite, IAM policies checked against the SDK calls in use, in-app
  documentation at `/docs`, a Dockerfile, an ECS task definition and an example GitHub Actions deploy workflow.
