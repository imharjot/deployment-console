// Shared types. Raw* shapes are what a Cloud source returns (AWS or mock); *View shapes are what the UI renders.
import type { Freshness } from "./freshness.ts";
import type { MetricWindow } from "./metric-window.ts";
import type { RevisionDiff } from "./revision-diff.ts";
export type { Completeness, EvidenceState, Freshness } from "./freshness.ts";

// Environments are discovered (one per ECS cluster, or as mapped in console.config.json), so any slug is valid here.
export type EnvName = string;

export interface EnvInfo {
  id: EnvName; // url-safe slug
  label: string;
  protected: boolean; // production-like: typed confirmations, reasons, operator role
  region: string;
  cluster: string; // ECS cluster name ("" for a compose env: it has no cluster, so it has no ECS services)
  clusterArn?: string;
  kind: "fargate" | "ec2" | "mixed" | "compose" | "unknown"; // compose: apps run by docker compose on one EC2 box
  host?: string; // compose envs: the box's EC2 instance id
  branch?: string; // git branch that deploys here (tag console:branch or config)
  order: number; // promotion order: lower deploys first (staging before production)
  source: "discovered" | "config";
}
export type State = "UP" | "DEGRADED" | "DOWN" | "DEPLOYING" | "STOPPED" | "BOX_STOPPED" | "UNKNOWN";
export type ResourceKind = "service" | "box" | "database" | "cache" | "loadbalancer" | "external";
export type ActionName = "restart" | "stop" | "start" | "switch";
export type BoxAction = "start" | "stop";

// ---------- raw data from a Cloud source ----------

export interface RawDeployment {
  id: string;
  status: "PRIMARY" | "ACTIVE" | "INACTIVE";
  rolloutState?: "IN_PROGRESS" | "COMPLETED" | "FAILED";
  rolloutReason?: string;
  taskDefinition: string;
  desired: number;
  running: number;
  pending: number;
  failedTasks: number;
  createdAt: number;
  updatedAt: number;
}

export interface RawTask {
  id: string;
  taskDefinition: string;
  lastStatus: string;
  desiredStatus: string;
  health: "HEALTHY" | "UNHEALTHY" | "UNKNOWN";
  hasHealthcheck: boolean;
  startedAt?: number;
  stoppedAt?: number;
  stoppedReason?: string;
  stopCode?: string; // EssentialContainerExited | ServiceSchedulerInitiated | UserInitiated | TaskFailedToStart …
  containerReason?: string; // the container's own ("OutOfMemoryError: …"), which the task's reason leaves out
  startedBy?: string; // the deployment that started it ("ecs-svc/123")
  exitCode?: number;
  cpu?: string;
  memory?: string;
  privateIp?: string; // awsvpc ENI address (for "who talks to this IP")
  imageDigests?: Record<string, string>; // container name → image digest the task actually runs (F68)
  host?: string; // EC2 launch type: the instance id it runs on (its container instance's), when read
}

export interface RawCluster {
  name: string;
  arn: string;
  status: string;
  tags: Record<string, string>;
  activeServices: number;
  runningTasks: number;
  containerInstances: number;
  capacityProviders: string[];
}

export interface RawContainer {
  name: string;
  image: string;
  essential: boolean;
  ports: number[];
  portNames?: Record<string, string>; // port → its port mapping's name, for the named ones
  logGroup?: string; // awslogs driver only
  logRegion?: string; // awslogs-region, when the group lives in another region than the service
  logStreamPrefix?: string; // streams are "<prefix>/<container>/<task-id>"
  logDriver?: string; // when it isn't awslogs: where its output goes instead
  healthcheck?: string; // its health check command, when it has one
  envHosts: { host: string; port?: number; via: string }[]; // hostnames named in environment values (never the values)
  cpu?: number; // its own CPU units, memory limit and reservation (MiB), when it has them
  memory?: number;
  memoryReservation?: number;
}

export interface RawTaskDef {
  arn: string;
  family: string;
  revision: number;
  image: string;
  cpu?: string;
  memory?: string; // the task's, or the main container's own limit when the task sets none
  memoryLimit?: number; // the main container's own hard limit (MiB); unset = it may use all the task has
  memoryReservation?: number;
  arch?: "arm64"; // runtimePlatform.cpuArchitecture ARM64 (Graviton); unset = x86_64 — Fargate prices differ
  networkMode?: string;
  launchTypes: string[];
  healthcheck?: string;
  ports: number[];
  logGroup?: string;
  registeredAt?: number;
  containers: RawContainer[];
  main: string; // name of the container that is "the service" (ports, logs, image)
  taskRoleArn?: string;
  executionRoleArn?: string;
  volumes?: { name: string; efs?: { fileSystemId: string; accessPointId?: string } }[];
}

export interface RawService {
  name: string;
  cluster: string;
  status: string;
  desired: number;
  running: number;
  pending: number;
  launchType: "EC2" | "FARGATE" | "UNKNOWN";
  deployments: RawDeployment[];
  tasks: RawTask[];
  taskDef: RawTaskDef | null;
  targetGroupArns: string[];
  servedBy?: Record<string, { container: string; port: number }>; // target group ARN → the container behind it
  circuitBreaker: boolean;
  minHealthyPercent?: number; // share of `desired` ECS keeps running through a rollout; 0 = it may stop every old task first
  circuitBreakerRollback?: boolean; // false = it stops a failing rollout but doesn't go back to the last good one
  createdAt?: number;
  tags: Record<string, string>;
  securityGroups: string[]; // awsvpc services only
  subnets: string[];
  events?: RawEvent[]; // newest first, as DescribeServices returns them (never put into the overview payload)
  serviceRegistries?: { registryArn: string; containerName?: string; containerPort?: number }[];
  deploymentController?: string; // ECS | CODE_DEPLOY | EXTERNAL
  capacityProviderStrategy?: { provider: string; weight?: number; base?: number }[];
  assignPublicIp?: boolean;
  serviceConnect?: { discoveryName?: string; clientAliases: { dnsName: string; port?: number }[] }[];
  scalable?: { min: number; max: number; policies: string[] }; // Application Auto Scaling target, when one exists (CC-20)
  // How complete the task evidence is (R13): tasksComplete is false only when the cluster's RUNNING listing hit its page
  // cap and this service has fewer tasks than DescribeServices counts; stoppedComplete is false when more stopped tasks
  // existed than the one page read. Absent = complete.
  tasksComplete?: boolean;
  stoppedComplete?: boolean;
}

export interface RawBox {
  id: string;
  name: string;
  state: string; // pending | running | stopping | stopped | shutting-down | terminated
  type: string;
  launchedAt?: number;
  privateIp?: string;
  publicIp?: string;
  az?: string;
  platform?: string;
  vpcId?: string;
  securityGroups: string[];
  tags: Record<string, string>;
  asg?: string; // Auto Scaling group — stopping such an instance just gets it replaced
  agentConnected?: boolean;
}

// An EC2 instance the console launched for a cluster (tags console:created + console:cluster), counted before it
// registers with ECS so the host cap holds while instances boot (R23).
export interface RawTaggedHost {
  id: string;
  state: string; // pending | running
  launchedAt?: number;
}

export interface RawDb {
  id: string;
  status: string;
  engine: string;
  engineVersion: string;
  instanceClass: string;
  storageGb: number;
  multiAz: boolean;
  endpoint?: string;
  port?: number;
  vpcId?: string;
  securityGroups: string[];
  tags: Record<string, string>;
  aurora?: string; // DB cluster id — Aurora instances can't be stopped one by one
  // Posture (F16): what a reviewer checks before trusting a database.
  kmsKeyId?: string;
  publiclyAccessible?: boolean;
  subnetIds?: string[];
  caCertificate?: string; // CA identifier, e.g. rds-ca-rsa2048-g1
  caValidTill?: number; // ms
  createdAt?: number;
  storageEncrypted?: boolean;
  backupRetentionDays?: number; // 0 = automated backups off
  deletionProtection?: boolean;
  backupWindow?: string;
  parameterGroup?: string;
  maintenanceWindow?: string; // PreferredMaintenanceWindow
  optionGroup?: string; // OptionGroupMemberships[0]
  subnetGroup?: string; // DBSubnetGroup name
}

export interface RawCache {
  id: string;
  status: string;
  engine: string;
  engineVersion?: string;
  nodeType?: string;
  nodes: number;
  endpoint?: string;
  port?: number;
  securityGroups: string[];
  arn?: string;
  kmsKeyId?: string;
  memberClusters?: string[]; // replication group members (CC-22: each is an alias of the group)
  vpcId?: string;
  subnetIds?: string[];
  subnetGroup?: string;
  createdAt?: number;
  transitEncryption?: boolean;
  atRestEncryption?: boolean;
  authToken?: boolean; // AUTH enabled (never the token)
  tags?: Record<string, string>;
  snapshotRetentionDays?: number; // SnapshotRetentionLimit
  snapshotWindow?: string;
  maintenanceWindow?: string; // from a member cluster
  parameterGroup?: string; // from a member cluster
  automaticFailover?: string; // enabled | disabled | enabling | disabling
  multiAz?: boolean;
}

export interface RawSecurityGroup {
  id: string;
  name: string;
  vpcId?: string;
  // description: the first one; notes: each source group's own (connect.ts tells the console's rules by theirs).
  inbound: { fromPort?: number; toPort?: number; groups: string[]; cidrs?: string[]; prefixLists?: string[]; description?: string; notes?: Record<string, string> }[];
  tags?: Record<string, string>;
}

export interface RawTargetHealth {
  targetGroupArn: string;
  healthy: number;
  unhealthy: number;
  initial?: number; // registering, health not settled yet
  draining?: number;
  reasons: string[];
}

export interface RawRevision {
  arn: string;
  revision: number;
  image: string;
  registeredAt?: number;
  status: "ACTIVE" | "INACTIVE";
  cpu?: string;
  memory?: string;
  containers?: { name: string; image: string; essential?: boolean; cpu?: number; memory?: number; memoryReservation?: number }[]; // every container, for image checks and what a switch changes
  older?: true; // on the last of a cut list: the family has older ones
}

export interface RawEvent {
  id: string;
  at: number;
  message: string;
}

// ---------- status derivation input ----------

export interface ProbeResult {
  url: string;
  pass: boolean;
  consecutiveFailures: number;
  status?: number;
  ms?: number;
  error?: string;
}

export type Fetched<T> = { ok: true; value: T } | { ok: false; error: string };

export interface Signals {
  runtime: Fetched<RawService>;
  probe?: ProbeResult; // undefined = no probe for this service
  targets?: RawTargetHealth[]; // undefined = not behind a load balancer
  box?: Fetched<RawBox | null>; // ECS-on-EC2 services only: the host they run on
  fetchedAt: number;
}

export interface Derived {
  state: State;
  reasons: string[];
  serving?: false; // DEPLOYING with nothing answering: expected, but not good uptime
  signals?: ResourceSignal[]; // what stands beside the state: a rollout that failed and is over
}

// ---------- views ----------

export type EditKind = "desired" | "revision" | "power";

export interface PropertyItem {
  label: string;
  value: string; // may be empty when `at` says it all
  at?: number; // a moment that belongs after the value; the browser writes it in the viewer's time zone
  mono?: boolean;
  copy?: boolean;
  href?: string;
  tone?: "ok" | "warn" | "bad" | "muted";
  edit?: EditKind;
}

export interface PropertyGroup {
  title: string;
  items: PropertyItem[];
}

export interface ActionSpec {
  name: ActionName | "boxStart" | "boxStop";
  label: string;
  enabled: boolean;
  why?: string; // shown when disabled
  danger?: boolean;
  warning?: string; // enabled, but say this first ("probably denied by IAM", "autoscaling overrides the count")
}

// What a guarded action returns. "AWS accepted" is not "done": verification follows (REVIEW, durable operations).
export interface ActionResult {
  ok: true;
  requestId: string;
  operationId?: string;
  verification?: "accepted" | "verified" | "failed" | "unknown";
}

export interface CommitInfo {
  sha: string;
  title: string;
  author: string;
  date: string;
  url: string;
}

export interface ResourceView {
  key: string; // "<kind>:<id>" — unique within an env
  kind: ResourceKind;
  env: EnvName;
  id: string;
  name: string;
  subtitle: string;
  state: State;
  reasons: string[];
  checkedAt: number;
  sha?: string;
  commit?: CommitInfo;
  behindBy?: number;
  stats: { label: string; value: string }[];
  trends?: Trend[]; // the live numbers of its card, each with the last hour behind it
  signals?: ResourceSignal[]; // what else says something is wrong with it, whatever its state
  deployedAt?: number; // services: when the current deployment finished (not while one runs)
  runningSince?: number; // services: when the oldest running task started
  properties: PropertyGroup[];
  actions: ActionSpec[];
  tabs: ("overview" | "revisions" | "variables" | "events" | "logs" | "metrics" | "containers")[];
  repo?: string;
  readOnly?: boolean;
  uptime?: UptimeView;
  infra?: boolean; // supporting service (proxy, cache) rather than an app, from discovery metadata (F38)
  fetchedAt?: number; // when the data behind `state` was read (per tile, R21)
  capacity?: { desired: number; running: number; pending: number; shortfallSince?: number }; // services only (R11)
  autoscaling?: { min: number; max: number; policies: string[] }; // services only (CC-20)
  operations?: OperationNote[]; // recent console changes to this resource, newest first, with their verification
  placed?: string[]; // boxes: keys of the services with tasks on this host (its Containers tab)
  maybePlaced?: string[]; // boxes: services whose tasks' hosts weren't read — they may run here
}

export interface Trend {
  label: string; // "CPU"
  value: string; // "2%"
  points: number[];
}

// A firing CloudWatch alarm on a resource, or requests to it that fail.
export interface ResourceSignal {
  source: "alarm" | "requests" | "rollout"; // rollout: the last one failed, and what runs now is judged without it
  text: string;
  since?: number; // when an alarm began to fire, or the rollout failed
}

// Something that needs a look, one per resource (GET /api/issues). `state` UNKNOWN: the console couldn't tell.
export interface Issue {
  env: EnvName; // "" for an alarm that watches nothing in any environment, and for regions that couldn't be read
  envLabel: string;
  protected: boolean;
  key: string;
  kind: string; // a resource's kind; "env" (the whole environment wasn't checked), "alarm" or "region"
  name: string;
  state: State;
  source: "state" | ResourceSignal["source"]; // what raised it; its other reasons follow
  reasons: string[];
  since?: number; // when it began, if the console or CloudWatch saw that
  seenSince?: number; // otherwise: at least since then
  href?: string; // where it opens, when that isn't the resource's panel
}

// A console change and how far its outcome is known: accepted = AWS accepted it and the sampler is verifying.
export interface OperationNote {
  id: string;
  action: string;
  actor: string;
  at: number;
  verification: "accepted" | "verified" | "failed" | "unknown";
  detail?: string;
}

// A service tile is a ResourceView of kind "service"; the name is kept for the contracts that mention it.
export type ServiceView = ResourceView;

// In-memory state history (since the console process started; bounded to the last 2h).
export interface UptimeView {
  pct: number | null; // share of samples that were UP or intentionally stopped; null = no samples yet
  bars: (State | null)[]; // oldest → newest buckets
  since?: number; // when the current state began, only if the console watched it change
  seenSince?: number; // otherwise: it has been in this state at least since the console first looked
  windowMs: number;
  coveredMs: number;
  basis?: string; // what the percentage measures (operational state over observed time, not customer availability)
  gapMs?: number; // time inside the window with no observation, excluded from pct
}

export type EdgeKind = "http" | "sql" | "cache" | "stream" | "api";

export interface TopoNode {
  id: string; // resource key ("service:x", "database:y") or virtual ("ext:stripe", "lb:alb")
  label: string;
  sub: string;
  kind: ResourceKind;
  lane: 0 | 1 | 2 | 3 | 4; // default layout column: sources · ingress · services · data · destinations
  state?: State; // undefined for external systems (not monitored)
  resourceKey?: string; // opens the resource panel
  note?: string;
}

export interface TopoEdge {
  id: string;
  from: string;
  to: string;
  label: string;
  kind: EdgeKind;
  source: string; // where this dependency is documented
  rate?: { value: number; unit: string; from: number; to: number }; // measured over that window traffic, only where a real metric exists
}

export interface EnvOverview {
  env: EnvName;
  checkedAt: number;
  frame: { kind: "box" | "fargate"; title: string; subtitle: string; boxKey?: string };
  services: ResourceView[];
  infra: ResourceView[];
  summary: Record<State, number>;
  source: "aws" | "mock";
  topology: { nodes: TopoNode[]; edges: TopoEdge[] };
  freshness?: Freshness; // age and completeness of this overview as a whole (R21)
  region?: string; // the AWS region this environment's cluster lives in
}

export interface RevisionView {
  arn: string;
  revision: number;
  image: string;
  tag: string;
  sha?: string;
  registeredAt?: number;
  live: boolean;
  imagePresent: boolean;
  commit?: CommitInfo;
  ci?: "success" | "failure" | "cancelled" | "in_progress" | "unknown";
  migrations?: boolean | "unknown"; // vs live revision; "unknown" = the comparison could not be made or was incomplete
  migrationsWhy?: string;
  imageCheck?: "present" | "missing" | "unknown"; // checked per tag/digest for every essential container (R24)
  imageCheckWhy?: string;
  digest?: string; // image digest when known (F68)
  mutableTag?: boolean; // the image is referenced by a tag that can move (latest, v1.2) rather than a sha or digest
  mutableTagWhy?: string;
  diff?: RevisionDiff; // what a switch to it would change; not on the live one
  older?: true; // on the last one listed: there are older ones, which aren't
}

export interface MetricSeries {
  id: string;
  label: string;
  unit: string;
  points: [number, number][]; // [ts, value]
  peak?: [number, number][]; // the highest sample of each bucket, for an averaged gauge
  window?: MetricWindow; // what was asked for: the chart's time axis and bucket size
}

// ---------- CI ----------

export interface CiStep {
  number: number;
  name: string;
  status: string;
  conclusion: string | null;
  startedAt?: string;
  completedAt?: string;
}

export interface CiJob {
  id: number;
  name: string;
  status: string;
  conclusion: string | null;
  startedAt?: string;
  completedAt?: string;
  steps: CiStep[];
  url: string;
}

export interface CiRun {
  id: number;
  repo: string;
  workflow: string;
  branch: string;
  sha: string;
  title: string;
  actor: string;
  event: string;
  status: string; // queued | in_progress | completed
  conclusion: string | null;
  attempt: number;
  createdAt: string;
  startedAt?: string; // when this attempt began; createdAt stays with the first attempt
  updatedAt: string;
  url: string;
  workflowPath?: string; // ".github/workflows/deploy.yml" — binds a run to a deployment target (R03)
  workflowId?: number;
}

export interface TestCase {
  suite: string;
  name: string;
  seconds: number;
  failure?: string;
  skipped?: boolean;
}

export interface TestReport {
  total: number;
  failed: number;
  skipped: number;
  seconds: number;
  failures: TestCase[];
  files: string[];
}

// ---------- logs ----------

// `source` is an index into the page's `sources`.
export type LogLine = [ts: number, source: number, message: string];

// Where lines come from: one log stream. The server says it, because names can't be guessed from the stream: two services
// can both call their container "app".
export interface LogSource {
  service: string; // service id; "a, b" when two services write to the same place; the group's name for a log group opened on its own
  container?: string;
  task?: string; // ECS task id
  group: string;
  stream: string;
}

// Why a service's lines (or some of them) are not in a page. The other services' lines still are.
export interface LogProblem {
  service: string;
  container?: string;
  message: string;
}

export interface LogWindow {
  from: number; // ms, inclusive
  to: number; // ms, inclusive
}

// A query CloudWatch is still working on: ask again with the same filter and the page's `window`.
export interface LogPending {
  elapsedMs: number; // since CloudWatch has it, or since it was asked for while `queued`
  queued?: boolean; // the console runs as many searches as it may; this one waits its turn
  scannedRecords?: number;
  scannedBytes?: number;
}

// One page of log lines, from every reader (live, range, older).
export interface LogPage {
  lines: LogLine[]; // oldest first; every millisecond in it is whole, so pages can be merged by stream, time, text and copy
  sources: LogSource[];
  window: LogWindow; // what was asked for, as fixed moments
  covered: LogWindow; // the part this page holds completely (services in `problems` aside)
  complete: boolean; // nothing older in the window, and no service is missing from it
  older: string | null; // GET /api/logs/older?cursor=; null = the start of the window (or of what CloudWatch keeps)
  cursor: string | null; // live only: GET /api/logs/tail?cursor= for what comes next
  problems: LogProblem[];
  quiet: { service: string; container?: string; lastAt?: number }[]; // no line in `covered`; lastAt: its newest one before that
  kept?: LogRetention[]; // a range: the services whose log group has already deleted the lines of its beginning
  searching?: { service: string; container?: string }[]; // nothing found yet and not all of it looked at: `older` goes on
  matched?: number; // lines in the whole window that match, when CloudWatch counted them
  note?: string; // what the reader should know about the result ("Chosen by level: …")
  pending?: LogPending; // no lines yet
  scannedBytes?: number; // what a range query read (billed)
  more?: boolean; // live: lines are waiting, ask again at once
  gap?: LogWindow; // live: lines of these moments were not read (the page was away too long)
  everyMs?: number; // live: how far apart the reads of the slowest service are, when more than 5 s
}

// How far back a service's log group goes: nothing older than `from` is kept.
export interface LogRetention {
  service: string;
  container?: string;
  days: number;
  from: number;
}

// The lines around one line.
export interface LogContext extends LogPage {
  anchor: number | null; // index of the exact line in `lines`; null on a further page, or when it is gone
  newer: string | null; // GET /api/logs/context?cursor=, like `older`
}

export interface LogHistogram {
  window: LogWindow;
  binMs: number;
  bins: [start: number, counts: number[]][]; // counts by level 0–6 (loglevel.ts); every bar of the window, empty ones too
  matched: number;
  problems: LogProblem[];
  note?: string;
  pending?: LogPending;
  scannedBytes?: number;
}

export interface InsightsResult {
  status: "Scheduled" | "Running" | "Complete" | "Failed" | "Cancelled" | "Timeout" | "Unknown";
  rows: Record<string, string>[];
  stats?: { recordsMatched: number; recordsScanned: number; bytesScanned: number };
}

export interface ActivityItem {
  id: string;
  at: number;
  kind: "deploy" | "problem" | "action" | "ci" | "ecs"; // deploy includes rollbacks; ecs = one raw event, only on request
  tone: "ok" | "bad" | "warn" | "info";
  title: string;
  detail?: string;
  service?: string;
  env?: EnvName;
  url?: string;
  user?: string;
  events?: RawEvent[]; // what ECS said about it, oldest first
}

// One environment's changes in a time range, newest first (GET /api/activity).
export interface ActivityFeed {
  env: EnvName;
  from: number;
  to: number;
  items: ActivityItem[];
  omitted: number; // older items in the range that were left out
  history: { service: string; since: number }[]; // services whose ECS events are missing before this moment in the range
  hint?: string; // why there are no commits or CI runs, when GitHub isn't connected
  freshness: Freshness; // partial, with the reasons, when a source couldn't be read
}

export interface ReleaseCommit {
  sha: string;
  title: string;
  author: string;
  date: string;
}

export interface ReleaseStage {
  env: EnvName;
  label: string;
  protected: boolean;
  sha?: string;
  tag?: string; // the image's tag, when it carries no commit
  revision?: number;
  state: State;
  deployedAt?: number; // when the deployment it runs finished; when it began, if that is all that is known
}

// One deployment in a service's recent history on the Releases page.
export interface ReleaseDeploy {
  id: string;
  at: number;
  title: string; // "Deployed · revision 60 · 1a2b3c4"
  detail?: string;
  tone: "ok" | "bad" | "warn" | "info";
  url?: string;
}

// One hop in the promotion chain (envs in order): what `to` would get if it took what `from` runs.
export interface ReleaseStep {
  from: EnvName;
  to: EnvName;
  aheadBy?: number;
  behindBy?: number;
  commits: ReleaseCommit[];
  migrations: boolean | "unknown";
  migrationsWhy?: string;
  compareUrl?: string;
  note?: string;
}

export interface ReleaseView {
  service: string;
  name: string;
  repo?: string;
  stages: ReleaseStage[]; // envs where the service runs, in promotion order
  steps: ReleaseStep[]; // consecutive pairs of stages
  recent?: ReleaseDeploy[]; // the last deployments, for a service that runs in one environment only: nothing to compare
  note?: string;
}

// GET /api/releases.
export interface ReleasesView {
  items: ReleaseView[];
  unread: string[]; // environments (or regions) that couldn't be read: whether a service runs there is unknown
  freshness: Freshness; // partial, with the reasons, when something couldn't be read
}

export interface ObsSeries {
  id: string;
  label: string;
  points: [number, number][];
  peak?: [number, number][]; // the highest sample of each bucket, for an averaged gauge
  window?: { label: string; value: number; count?: boolean }[]; // what the line comes to over the whole window ("avg", "max", "p99", "total")
  resource?: string; // whose it is: "service:api", "database:acme-db"
  hue?: number; // its place in the palette, when that must not follow from its place in this chart
}

export interface ObsChart {
  id: string;
  title: string;
  unit: string;
  series: ObsSeries[];
  note?: string; // shown instead of an empty chart
  stepSec?: number; // bucket width; Sum values are normalised per displayed unit (F70)
}

export type LatencyKey = "avg" | "p50" | "p90" | "p95" | "p99";
export type ElbError = "500" | "502" | "503" | "504" | "other"; // what a load balancer answers itself

// Requests over the whole window: everything's, or one target's.
export interface PerfRow extends Record<LatencyKey, number | null> { // latency in ms; null = no requests
  id: string;
  label: string;
  resource?: string; // "service:api"
  requests: number;
  rps: number | null; // mean over the window
  peakRps: number | null; // the busiest bucket's
  errors5xx: number; // everything's row includes the load balancer's own
  elb5xx?: number; // the load balancer's own part of errors5xx
  errPct: number | null;
  errors4xx?: number; // absent = not measured (access logs)
  err4xxPct?: number | null; // of the requests and those the load balancer refused itself; absent with errors4xx
}

export interface Performance {
  env: EnvName;
  window: MetricWindow;
  since?: number; // the access log goes back no further: every number starts at this bucket, not with the window
  source: "alb" | "access-logs" | "none";
  note?: string;
  latencyOf: "window" | "worst-bucket"; // what the rows' percentiles are: of all requests in the window, or its worst bucket's
  total: PerfRow;
  targets: PerfRow[]; // one per container and port behind a load balancer, or per host in the access log
  requests: ObsChart; // rps per target, and the total
  latency: Record<LatencyKey, ObsChart>; // one line per target
  errors: ObsChart; // 5xx per bucket: targets', then the load balancer's own by code
  clientErrors?: ObsChart; // 4xx per bucket
  freshness?: Freshness;
}

// One resource's requests over the last hour, as a row of the Overview shows them; null = no requests.
export interface ResourceRequests {
  perMin: number | null; // mean
  errPct: number | null;
  errors: number; // 5xx answers; the load balancer's row counts its own too
  elb5xx?: number; // only on the load balancer's row: the 5xx it answered itself (502, 503, 504), which are in no service's count
  p99: number | null; // ms
}

// GET /api/overview/requests: one read of the last hour per environment, shared by everyone who has the Overview open.
export interface OverviewRequests {
  env: EnvName;
  window: MetricWindow;
  source: Performance["source"];
  latencyOf: Performance["latencyOf"];
  note?: string;
  resources: Record<string, ResourceRequests>; // by resource key: "service:api", "loadbalancer:alb"
  freshness: Freshness;
}

export interface RawLbTarget {
  id: string;
  port?: number;
  az?: string;
  state: string; // healthy | unhealthy | initial | draining | unused | unavailable
  reason?: string;
  description?: string;
}

export interface RawLbTargetGroup {
  arn: string;
  name: string;
  port?: number;
  protocol?: string;
  healthPath?: string;
  healthInterval?: number;
  healthyThreshold?: number;
  unhealthyThreshold?: number;
  matcher?: string;
  targets: RawLbTarget[];
}

export interface RawLbRule {
  priority: string;
  hosts: string[];
  paths: string[];
  action: string; // forward | redirect | fixed-response | authenticate-oidc+forward
  targetGroupArn?: string;
}

export interface RawLb {
  arn: string;
  name: string;
  dns: string;
  scheme: string;
  type: string;
  state: string;
  azs: string[];
  createdAt?: number;
  listeners: { port: number; protocol: string; rules: RawLbRule[] }[];
  targetGroups: RawLbTargetGroup[];
}

export interface Observability {
  env: EnvName;
  window: MetricWindow;
  resources: { key: string; label: string; kind: ResourceKind }[]; // what the page can be narrowed to (?r=)
  sections: { title: string; charts: ObsChart[] }[];
  deploys: { at: number; service: string; sha?: string; title: string; url?: string; source?: "github" | "ecs"; kind?: "deploy" | "rollback" | "failed"; revision?: number }[];
  deploysNote?: string;
  freshness?: Freshness;
}

// ---------- audit ----------

export interface AuditEntry {
  at: number;
  phase: "intent" | "result";
  user: string;
  env: EnvName;
  target: string;
  action: string;
  params: Record<string, unknown>;
  reason?: string;
  result?: "ok" | "error" | "unknown"; // unknown = the request may or may not have taken effect (F31)
  detail?: string;
  ip?: string;
  operationId?: string;
  region?: string;
  verify?: "verified" | "failed" | null; // the operation's verification (ECS operations): null = AWS accepted, verifying
  verifyDetail?: string;
}

// One action in the audit log: its intent and result rows as one. running = no result yet, and too soon to expect one;
// unrecorded = none ever came, so nobody knows whether it took effect.
export interface AuditOperation {
  id: string; // the operation's id, else its first row's
  at: number;
  endedAt?: number;
  user: string;
  env: EnvName;
  region?: string;
  target: string;
  action: string;
  reason?: string;
  outcome: "ok" | "error" | "unknown" | "running" | "unrecorded";
  detail?: string;
  params: Record<string, unknown>;
  operationId?: string;
  verify?: AuditEntry["verify"];
  verifyDetail?: string;
  entries: AuditEntry[]; // the rows as they were written, oldest first
}

// A page of the audit log, newest first (GET /api/audit).
export interface AuditLogPage {
  rows: AuditOperation[];
  next?: string; // the cursor of the page after this one
  earlier?: number; // nothing more in the range, but the filters match something older: when
}

// The safe fields of an operation record (listOperations): never params, input hashes or results.
export interface OperationView {
  id: string;
  action: string;
  target: string;
  env?: EnvName;
  region?: string;
  actorDisplay: string;
  state: "queued" | "running" | "succeeded" | "failed" | "outcome_unknown" | "cancelled";
  verify?: "verified" | "failed" | null; // null/undefined = not verified yet (or not applicable)
  createdAt: number;
  finishedAt?: number;
  verifiedAt?: number;
  detail?: string;
}

// ---------- capability (F06) ----------

// What the console's AWS identity may do: simulated with iam:SimulatePrincipalPolicy, or learned from real calls.
// UI rule: denied disables the control with a reason, probably-denied warns, unknown shows nothing.
export type CapState = "allowed" | "denied" | "probably-denied" | "unknown";

export interface CapabilityView {
  source: "simulated" | "observed" | "none";
  checkedAt?: number;
  readOnly: boolean; // every ECS write is denied or probably denied
  actions: Record<string, CapState>; // IAM action → state
  denied: string[]; // IAM actions known or likely to be denied
  note?: string;
}
