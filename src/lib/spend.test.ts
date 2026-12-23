import { test } from "node:test";
import assert from "node:assert/strict";
import {
  addDays, breakdowns, buildSpend, classifyCeError, daysBetween, daysInMonth, envForTag, fixFor, nextMonthStart, prevMonthStart, projectMonthEnd,
  sameSetup, samePoint, serviceLabel, spikes, sumDays, windowOf, type EnvRef, type SpendSnapshot,
} from "./spend.ts";

// Build a daily map from per-service functions of the day.
const fill = (from: string, toExclusive: string, per: Record<string, (d: string) => number>) =>
  Object.fromEntries(daysBetween(from, toExclusive).map((d) => [d, Object.fromEntries(Object.entries(per).map(([s, f]) => [s, f(d)]))]));

const ENVS: EnvRef[] = [
  { id: "staging", label: "Staging", cluster: "acme-staging", protected: false },
  { id: "production", label: "Production", cluster: "acme-production", protected: true },
];

test("date helpers: month edges, leap years, the snapshot window", () => {
  assert.equal(nextMonthStart("2026-12-15"), "2027-01-01");
  assert.equal(prevMonthStart("2026-01-31"), "2025-12-01");
  assert.equal(daysInMonth("2024-02-10"), 29);
  assert.equal(daysInMonth("2026-02-10"), 28);
  assert.equal(addDays("2026-02-28", 1), "2026-03-01");
  assert.deepEqual(daysBetween("2026-09-29", "2026-10-02"), ["2026-09-29", "2026-09-30", "2026-10-01"]);
  const w = windowOf("2026-03-01");
  assert.deepEqual(w, { today: "2026-03-01", tomorrow: "2026-03-02", month: "2026-03-01", nextMonth: "2026-04-01", lastMonth: "2026-02-01", dailyFrom: "2026-01-25", anomaliesFrom: "2026-01-30" });
  assert.equal(windowOf("2026-09-26").dailyFrom, "2026-08-01", "start of last month when that is further back than 35 days");
});

test("Cost Explorer errors map to a fix", () => {
  assert.equal(classifyCeError("AccessDeniedException", "User: arn:aws:sts::123456789012:assumed-role/console is not authorized to perform: ce:GetCostAndUsage"), "denied");
  assert.equal(classifyCeError("AccessDeniedException", "User not enabled for cost explorer access"), "not-enabled");
  assert.equal(classifyCeError("LimitExceededException", "Rate exceeded"), "throttled");
  assert.equal(classifyCeError("DataUnavailableException", "Insufficient amount of historical data"), "error");
  assert.match(fixFor("denied", "costs").join(" "), /ce:GetCostAndUsage/);
  assert.match(fixFor("not-enabled", "costs")[0], /Enable Cost Explorer/);
});

test("same point last month: full days only, clipped to a shorter last month, null on the 1st", () => {
  const daily = fill("2026-08-01", "2026-09-27", { EC2: (d) => (d < "2026-09-01" ? 10 : 12) });
  assert.deepEqual(samePoint(daily, "2026-09-26"), { days: 25, thisMonth: 300, lastMonth: 250, changePct: 20 });
  assert.equal(samePoint(daily, "2026-09-01"), null);
  const march = fill("2026-02-01", "2026-04-01", { EC2: () => 1 });
  assert.equal(samePoint(march, "2026-03-31")!.lastMonth, 28, "February has only 28 days to compare");
  assert.equal(samePoint(fill("2026-09-01", "2026-09-27", { EC2: () => 1 }), "2026-09-26")!.changePct, null, "no spend last month → no percentage");
});

test("month-end projection: AWS forecast for the rest of the month, else the 7-day run rate", () => {
  const daily = fill("2026-08-01", "2026-09-27", { EC2: () => 10 });
  assert.deepEqual(projectMonthEnd(daily, "2026-09-26", { status: "ok", amount: 55 }), { monthEnd: 250 + 55, method: "aws" });
  const rr = projectMonthEnd(daily, "2026-09-26", { status: "ok", amount: null })!;
  assert.equal(rr.method, "run-rate");
  assert.equal(rr.monthEnd, 250 + 10 * 5, "25 full days done, 5 left including today");
  assert.match(rr.note!, /enough history/);
  assert.match(projectMonthEnd(daily, "2026-09-26", { status: "unavailable", code: "denied", reason: "AccessDenied" })!.note!, /AccessDenied/);
  assert.equal(projectMonthEnd({}, "2026-09-26", { status: "ok", amount: null }), null);
  // Services scaled to zero mid-month: AWS's forecast still assumes the old rate; the 7-day run rate comes along.
  const dropped = fill("2026-08-01", "2026-09-27", { EC2: (d: string) => (d >= "2026-09-19" ? 1 : 10) });
  const f = projectMonthEnd(dropped, "2026-09-26", { status: "ok", amount: 50 })!;
  assert.equal(f.method, "aws");
  assert.equal(f.monthEnd, 18 * 10 + 7 * 1 + 50);
  assert.equal(f.runRate, 18 * 10 + 7 * 1 + 5 * 1);
  assert.match(f.note!, /assumes \$10\.00\/day .* averaged \$1\.00\/day/);
  // Pennies a day never warn, however far apart.
  assert.equal(projectMonthEnd(fill("2026-09-01", "2026-09-27", { EC2: () => 0.05 }), "2026-09-26", { status: "ok", amount: 1 })!.runRate, undefined);
});

test("spikes: last 7 days vs the 21 before, with a threshold and a floor", () => {
  const today = "2026-09-26";
  const recent = (d: string) => d >= addDays(today, -7);
  const daily = fill("2026-08-01", "2026-09-27", {
    AmazonCloudWatch: (d) => (recent(d) ? 5 : 1),
    "Tiny service": (d) => (recent(d) ? 0.05 : 0.02),
    "New service": (d) => (recent(d) ? 3 : 0),
    Steady: (d) => (recent(d) ? 12 : 10),
    Cheaper: (d) => (recent(d) ? 1 : 10),
  });
  const s = spikes(daily, today, 30);
  assert.deepEqual(s.map((x) => x.service), ["AmazonCloudWatch", "New service"]);
  assert.equal(s[0].label, "CloudWatch");
  assert.equal(s[0].changePct, 400);
  assert.equal(Math.round(s[0].extraMonthly), Math.round(4 * (730 / 24)));
  assert.equal(s[1].changePct, null, "new spend has no baseline percentage");
  assert.ok(spikes(daily, today, 10).some((x) => x.service === "Steady"), "+20 % passes a 10 % threshold");
  const partialToday = { ...daily, [today]: { AmazonCloudWatch: 1000 } };
  assert.equal(spikes(partialToday, today, 30)[0].recentDaily, 5, "today's partial numbers are ignored");
});

test("tags map to environments; untagged spend and unknown clusters stay visible", () => {
  const rows = [
    { tag: "acme-production", service: "api", amount: 40 },
    { tag: "acme-production", service: "worker", amount: 10 },
    { tag: "acme-staging", service: "api", amount: 5 },
    { tag: "legacy-batch", service: "", amount: 3 },
    { tag: "", service: "", amount: 100 },
  ];
  const { envs, ecs } = breakdowns({ tagKey: "aws:ecs:clusterName", tags: { status: "ok", rows } }, ENVS, { "production/api": "Storefront API" });
  assert.equal(envs.status, "ok");
  assert.equal(envs.untagged, 100);
  assert.deepEqual(envs.rows.map((r) => [r.label, r.env, r.amount]), [["Production", "production", 50], ["Staging", "staging", 5], ["legacy-batch", undefined, 3]]);
  assert.equal(envs.rows[0].protected, true);
  assert.deepEqual(ecs.rows.map((r) => [r.name, r.envLabel, r.amount]), [["Storefront API", "Production", 40], ["worker", "Production", 10], ["api", "Staging", 5]]);

  const none = breakdowns({ tagKey: "aws:ecs:clusterName", tags: { status: "ok", rows: [{ tag: "", service: "", amount: 90 }] } }, ENVS, {});
  assert.equal(none.envs.status, "no-data");
  assert.match(none.envs.fix!.join(" "), /split cost allocation/i);
  assert.equal(none.ecs.status, "no-data");

  const denied = breakdowns({ tagKey: "aws:ecs:clusterName", tags: { status: "unavailable", code: "denied", reason: "AccessDenied" } }, ENVS, {});
  assert.equal(denied.envs.status, "unavailable");
  assert.equal(denied.envs.reason, "AccessDenied");
});

test("a user-defined tag matches env id, label or cluster; the cluster tag matches clusters only", () => {
  assert.equal(envForTag("Production", ENVS, "env")?.id, "production");
  assert.equal(envForTag("acme-staging", ENVS, "env")?.id, "staging");
  assert.equal(envForTag("staging", ENVS, "aws:ecs:clusterName"), undefined);
  assert.equal(envForTag("", ENVS, "env"), undefined);
});

test("buildSpend assembles the view from one snapshot", () => {
  const today = "2026-09-26";
  const snap: SpendSnapshot = {
    v: 2, fetchedAt: 1_000, today, source: "mock", requests: 4, estimated: true,
    daily: fill("2026-08-01", "2026-09-27", { "Amazon Relational Database Service": () => 6, AmazonCloudWatch: (d) => (d >= "2026-09-19" ? 5 : 1) }),
    tagKey: "aws:ecs:clusterName",
    tags: { status: "ok", rows: [{ tag: "acme-production", service: "api", amount: 20 }] },
    forecast: { status: "ok", amount: 40 },
    anomalies: { status: "ok", items: [{ id: "a1", start: "2026-09-19", service: "AmazonCloudWatch", impact: 28, score: 0.9 }, { id: "a0", start: "2026-09-02", end: "2026-09-03", service: "AWS Lambda", impact: 2, score: 0.4 }] },
  };
  const v = buildSpend(snap, { envs: ENVS, names: {}, spikePercent: 30, ttlMs: 6 * 3600_000 });
  assert.equal(v.expiresAt, 1_000 + 6 * 3600_000);
  assert.equal(v.monthToDate, sumDays(snap.daily, "2026-09-01", "2026-09-27"));
  assert.equal(v.lastMonth, 31 * 7);
  assert.equal(v.daily.length, 30);
  assert.deepEqual([v.daily[0].date, v.daily.at(-1)!.date, v.daily.at(-1)!.partial, v.daily[0].partial], ["2026-08-28", today, true, false]);
  assert.deepEqual(v.services.map((s) => s.label), ["RDS", "CloudWatch"]);
  assert.equal(v.forecast!.method, "aws");
  assert.equal(v.forecast!.monthEnd, sumDays(snap.daily, "2026-09-01", today) + 40);
  assert.equal(v.anomalies.status === "ok" && v.anomalies.items.map((a) => [a.id, a.open, a.label]).join("|"), "a1,true,CloudWatch|a0,false,Lambda");
  assert.deepEqual(v.spikes.map((s) => s.service), ["AmazonCloudWatch"]);
  assert.equal(serviceLabel("Amazon Elastic Compute Cloud - Compute"), "EC2 instances");
});

// A real month's shape: tax is 18 % of usage, booked on the 1st and growing with it; 350.36 spent in 21 full days, and
// 147.58 forecast for the ten days left.
const TAXED = (() => {
  const usage = { nov: 433.26 / 30, dec: 296.91 / 21 };
  const daily = fill("2026-11-01", "2026-12-23", { EC2: (d) => (d < "2026-12-01" ? usage.nov : d < "2026-12-22" ? usage.dec : 0) });
  daily["2026-11-01"].Tax = 77.99;
  daily["2026-12-01"].Tax = 53.45;
  return daily;
})();
// The same history as it looked earlier in the month, with `share` of today's usage recorded: tax booked so far is 18 % of
// the usage so far, today's included.
const taxedAt = (today: string, share: number) => {
  const daily = Object.fromEntries(Object.entries(TAXED).filter(([d]) => d <= today).map(([d, v]) => [d, { ...v }]));
  daily[today].EC2 *= share;
  daily["2026-12-01"].Tax = 0.18 * sumDays(daily, "2026-12-01", addDays(today, 1), "EC2");
  return daily;
};

test("the forecast adds the remaining days to what is spent, once", () => {
  const f = projectMonthEnd(TAXED, "2026-12-22", { status: "ok", amount: 147.58 })!;
  assert.equal(f.monthEnd.toFixed(2), "497.94");
  assert.equal(f.runRate, undefined, "AWS's rate and the last week's agree, so there is nothing to explain");
});

test("tax booked on the 1st is not a day's usage: no false drop, no false spike, no inflated run rate", () => {
  const sp = samePoint(TAXED, "2026-12-22")!;
  assert.equal(sp.thisMonth.toFixed(2), "296.91");
  assert.ok(Math.abs(sp.changePct!) < 3, `${sp.changePct}% with tax left out of both sides`);
  const none = { status: "ok", amount: null } as const;
  for (let day = 2; day <= 9; day++) {
    const today = `2026-12-0${day}`;
    for (const share of [0, 0.5, 0.9]) {
      const daily = taxedAt(today, share);
      assert.deepEqual(spikes(daily, today, 30), [], today);
      const f = projectMonthEnd(daily, today, none)!;
      assert.ok(f.monthEnd > 505 && f.monthEnd < 530, `${today}, ${share} of the day in: ${f.monthEnd}`); // 31 days at about $14.30, plus 18 %
    }
  }
  // Early on the 1st nothing of this month is booked yet: last month's tax rate stands in.
  for (const share of [0, 0.5]) {
    const first = projectMonthEnd(taxedAt("2026-12-01", share), "2026-12-01", none)!;
    assert.equal(first.monthEnd.toFixed(1), ((433.26 / 30) * 31 * 1.18).toFixed(1));
  }
});

test("a fee booked once a month is not a spike and does not run on; a rise that starts on the 1st is", () => {
  const daily = fill("2026-11-01", "2026-12-06", {
    EC2: () => 10,
    "AWS Support (Business)": (d) => (d.endsWith("-01") ? 100 : 0),
    "AWS Lambda": (d) => (d >= "2026-12-01" ? 12 : 1),
  });
  assert.deepEqual(spikes(daily, "2026-12-05", 30).map((s) => s.label), ["Lambda"]);
  const f = projectMonthEnd(daily, "2026-12-05", { status: "ok", amount: null })!;
  const week = 10 + (4 * 12 + 3 * 1) / 7;
  assert.equal(f.monthEnd.toFixed(2), (4 * 22 + 100 + week * 27).toFixed(2), "the fee counts once");
});

test("a one-day charge on any date is not a rate; a weekly job and a rise are", () => {
  const today = "2026-12-18";
  const daily = fill("2026-11-01", "2026-12-19", {
    EC2: () => 14,
    "AWS Marketplace": (d) => (d.endsWith("-15") ? 100 : 0),
    "Amazon Registrar": (d) => (d === "2026-12-15" ? 60 : 0),
  });
  assert.deepEqual(spikes(daily, today, 30), []);
  assert.equal(projectMonthEnd(daily, today, { status: "ok", amount: null })!.monthEnd, 31 * 14 + 100 + 60, "each counts once");

  // The day after it is booked there is only today's partial day to compare with: still not a rate.
  assert.deepEqual(spikes(daily, "2026-12-16", 30), []);

  // $70 every Monday is $10 a day, and stays in the run rate.
  const weekly = fill("2026-11-01", "2026-12-19", { Glue: (d) => (new Date(d).getUTCDay() === 1 ? 70 : 0) });
  assert.equal(projectMonthEnd(weekly, today, { status: "ok", amount: null })!.monthEnd, 2 * 70 + 10 * 14);

  // A rise counts from its second day, and today's partial numbers can be that second day.
  const rise = (from: string) => spikes(fill("2026-11-01", "2026-12-19", { Lambda: (d) => (d >= from ? 30 : 1) }), today, 30).map((s) => s.label);
  assert.deepEqual([rise("2026-12-16"), rise("2026-12-17")], [["Lambda"], ["Lambda"]]);
});

test("buildSpend: tax is shown apart, and anomalies under a dollar are folded away", () => {
  const today = "2026-12-22";
  const impacts = [0.78, 0.51, 0.4, 0.13, 0.08, 0.08, 0.07, 0.01];
  const snap: SpendSnapshot = {
    v: 2, fetchedAt: 1_000, today, source: "mock", requests: 4, estimated: true, daily: TAXED, tagKey: "aws:ecs:clusterName",
    tags: { status: "ok", rows: [{ tag: "", service: "", amount: 350.36 }] }, forecast: { status: "ok", amount: 147.58 },
    anomalies: { status: "ok", items: impacts.map((impact, i) => ({ id: `a${i}`, start: "2026-12-17", end: "2026-12-21", impact, score: 0.2 })) },
  };
  const ctx = { envs: ENVS, names: {}, spikePercent: 30, ttlMs: 6 * 3600_000 };
  const v = buildSpend(snap, ctx);
  assert.equal(v.monthToDate.toFixed(2), "350.36");
  assert.deepEqual([v.tax.monthToDate, v.tax.lastMonth], [53.45, 77.99]);
  const first = v.daily.find((d) => d.date === "2026-12-01")!;
  assert.equal(first.tax, 53.45);
  assert.equal(first.amount.toFixed(2), (296.91 / 21 + 53.45).toFixed(2), "the day's total still has it");
  assert.ok(v.daily.every((d) => d === first || d.tax === 0));
  assert.deepEqual(v.anomalies.status === "ok" && [v.anomalies.items.length, v.anomalies.smaller.length], [0, 8]);
  const edge = [{ id: "x", impact: 0.99, score: 0 }, { id: "y", impact: 1, score: 0 }];
  const one = buildSpend({ ...snap, anomalies: { status: "ok", items: edge } }, ctx);
  assert.deepEqual(one.anomalies.status === "ok" && one.anomalies.items.map((a) => a.id), ["y"]);
});

test("one missing setup is explained once: same steps for environments and ECS services, unless the tag is your own", () => {
  const rows = [{ tag: "", service: "", amount: 90 }];
  const at = (tagKey: string, tags: SpendSnapshot["tags"]) => sameSetup(breakdowns({ tagKey, tags }, ENVS, {}));
  assert.equal(at("aws:ecs:clusterName", { status: "ok", rows }), true);
  assert.equal(at("env", { status: "ok", rows }), false, "a tag of your own has other steps than the ECS service tag");
  assert.equal(at("env", { status: "unavailable", code: "denied", reason: "AccessDenied" }), true, "one query failed for both");
  assert.equal(at("aws:ecs:clusterName", { status: "ok", rows: [{ tag: "acme-staging", service: "", amount: 5 }] }), false);
  assert.equal(at("aws:ecs:clusterName", { status: "ok", rows: [{ tag: "acme-staging", service: "api", amount: 5 }] }), false);
});
