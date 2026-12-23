import { test } from "node:test";
import assert from "node:assert/strict";
import type { RawMetricAlarm } from "./inventory/alarms.ts";
import { alarmSignal, buildIssues, firingAlarms, type EnvLook } from "./issues.ts";
import type { ResourceView, State } from "./types.ts";

const NOW = 1_800_000_000_000;
const ACCOUNT = "123456789012";
const view = (key: string, state: State, o: Partial<ResourceView> = {}): ResourceView => ({
  key, kind: key.split(":")[0] as ResourceView["kind"], env: "production", id: key.split(":")[1], name: key.split(":")[1], subtitle: "", state, reasons: [`is ${state}`], checkedAt: NOW, stats: [], properties: [], actions: [], tabs: ["overview"], ...o,
});
const look = (id: string, views: ResourceView[], o: Partial<EnvLook> = {}): EnvLook => ({ env: { id, label: id, protected: id === "production" }, status: { stale: false, sampledAt: NOW }, overview: { services: views, infra: [] }, ...o });
const list = (looks: EnvLook[], ...rest: Partial<[Parameters<typeof buildIssues>[1], Parameters<typeof buildIssues>[2]]>) => buildIssues(looks, rest[0] ?? [], rest[1] ?? [], () => ({ seenSince: 7 }));

const alarm = (name: string, state: string, o: Partial<RawMetricAlarm>): RawMetricAlarm => ({
  AlarmName: name, AlarmArn: `arn:aws:cloudwatch:us-east-1:${ACCOUNT}:alarm:${name}`, StateValue: state, StateTransitionedTimestamp: new Date(NOW - 60_000), Threshold: 80, ComparisonOperator: "GreaterThanThreshold", ...o,
});
const rdsCpu = { Namespace: "AWS/RDS", MetricName: "CPUUtilization", Dimensions: [{ Name: "DBInstanceIdentifier", Value: "acme-pg" }] };
const scaling = { Namespace: "AWS/ECS", MetricName: "CPUUtilization", Dimensions: [{ Name: "ClusterName", Value: "acme-production" }, { Name: "ServiceName", Value: "api" }] };

test("alarms: only those that fire, with what they watch; a scaling alarm in ALARM is normal", () => {
  const got = firingAlarms({
    region: "us-east-1", accountId: ACCOUNT, home: "us-east-1", now: NOW, composite: [{ AlarmName: "shop", StateValue: "ALARM", AlarmRule: "ALARM(pg-cpu)" }],
    metric: [alarm("pg-cpu", "ALARM", rdsCpu), alarm("pg-cpu-2", "OK", rdsCpu), alarm("no-data", "INSUFFICIENT_DATA", rdsCpu), alarm("TargetTracking-service/acme-production/api-AlarmLow-1", "ALARM", scaling)],
  });
  assert.deepEqual(got.map((a) => [a.name, a.text, a.since, a.watches]), [
    ["pg-cpu", "alarm pg-cpu: CPUUtilization > 80", NOW - 60_000, [`arn:aws:rds:us-east-1:${ACCOUNT}:db:acme-pg`]],
    ["shop", "alarm shop", undefined, [`arn:aws:cloudwatch:us-east-1:${ACCOUNT}:alarm:pg-cpu`]],
  ]);
  assert.deepEqual(alarmSignal(got[0]), { source: "alarm", text: "alarm pg-cpu: CPUUtilization > 80", since: NOW - 60_000 });
});

const rows: [name: string, looks: EnvLook[], want: unknown[]][] = [
  ["nothing wrong", [look("staging", [view("service:api", "UP"), view("service:old", "STOPPED"), view("service:new", "DEPLOYING")])], []],
  ["an alarm on a database that is up", [look("staging", [view("database:pg", "UP", { signals: [{ source: "alarm", text: "alarm pg-cpu", since: 5 }] })])], [["staging", "database:pg", "DEGRADED", "alarm", ["alarm pg-cpu"], 5]]],
  ["one entry per resource: state, then alarms, then requests", [look("staging", [view("service:api", "DOWN", { signals: [{ source: "requests", text: "12% of 340 requests answered 5xx" }] })])], [["staging", "service:api", "DOWN", "state", ["is DOWN", "12% of 340 requests answered 5xx"], 7]]],
  ["not looked at lately: one entry, not its last states", [look("staging", [view("service:api", "DOWN")], { status: { stale: true, reason: "last checked 3h ago", sampledAt: 3 } })], [["staging", "env", "UNKNOWN", "state", ["last checked 3h ago"], 3]]],
  ["not looked at yet", [look("staging", [], { overview: undefined })], []],
  ["worst first, production before staging, unreadable last", [
    look("staging", [view("service:a", "DEGRADED"), view("service:b", "DOWN")]),
    look("production", [view("service:c", "UNKNOWN"), view("service:d", "DEGRADED"), view("service:e", "DOWN")]),
  ], [["production", "service:e", "DOWN", "state", ["is DOWN"], 7], ["production", "service:d", "DEGRADED", "state", ["is DEGRADED"], 7], ["staging", "service:b", "DOWN", "state", ["is DOWN"], 7], ["staging", "service:a", "DEGRADED", "state", ["is DEGRADED"], 7], ["production", "service:c", "UNKNOWN", "state", ["is UNKNOWN"], 7]]],
];
for (const [name, looks, want] of rows) {
  test(`issues: ${name}`, () => assert.deepEqual(list(looks).map((i) => [i.env, i.key, i.state, i.source, i.reasons, i.since ?? i.seenSince]), want));
}

test("issues: a host that never joined, and an alarm on something no environment shows", () => {
  const got = list([look("staging", [])], [{ env: "staging", id: "i-1", reason: "never joined", at: 2 }, { env: "gone", id: "i-2", reason: "", at: 2 }], [{ arn: "arn:x:alarm:dlq", name: "dlq", region: "us-east-1", text: "alarm dlq: messages > 0", watches: [] }]);
  assert.deepEqual(got.map((i) => [i.env, i.key, i.kind, i.href]), [["staging", "box:i-1", "box", undefined], ["", "arn:x:alarm:dlq", "alarm", "/map?r=arn%3Ax%3Aalarm%3Adlq"]]);
});
