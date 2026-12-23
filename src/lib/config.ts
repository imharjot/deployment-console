// Timing and size knobs. Everything about *what* exists (environments, services, databases, connections) is
// discovered from AWS — see src/lib/server/discovery.ts and the optional console.config.json.
export const REGION = process.env.AWS_REGION || process.env.AWS_DEFAULT_REGION || "us-east-1";

export const LIMITS = {
  staleMs: 30_000,
  deployStuckMs: 15 * 60_000,
  boxBootGraceMs: 5 * 60_000, // after an EC2 host starts, ECS needs a few minutes to place tasks
  rolloutGapGraceMs: 3 * 60_000, // a rollout that stops the old task first may run nothing for this long before it is an outage
  restartWindowMs: 15 * 60_000, // tasks that crashed this recently, and how many of them make a service degraded
  restartsToDegrade: 2,
  stoppedTasksKept: 10, // stopped tasks kept per service, newest first
  probeFailuresToFail: 2,
  awsTimeoutMs: 5_000,
  githubTimeoutMs: 5_000,
  probeTimeoutMs: 3_000,
  logPageMax: 10_000, // lines in one page of logs, whatever reader it comes from
  awsWriteTimeoutMs: 20_000, // writes get longer than reads: a timed-out write is "outcome unknown", never retried blindly
  logQuotaShare: 0.8, // of the account's FilterLogEvents quota (5 or 10 calls a second by region), leaving room for others
  logEventsTps: 8, // GetLogEvents (a line's context): the quota is 10/s in some regions, 25/s in the others
  logLiveEveryMs: 1_500, // a followed service is read at most this often, however many people follow it
  logFirstBudgetMs: 3_000, // how long a page of logs may look for lines before it answers with what it has: the first,
  logPageBudgetMs: 8_000, // and any later one
  logDirectMaxMs: 6 * 60 * 60_000, // an unfiltered range up to this long is read directly; a longer one with Logs Insights
  logInsightsLagMs: 2 * 60_000, // Logs Insights sees the newest lines late: they are read directly
  logSettleMs: 10_000, // a line is taken to have reached CloudWatch this long after its time (measured: 4 s at most)
  logQueriesMax: 8, // Logs Insights queries the console's own readers run at once for people who wait
  logQueriesOpen: 20, // and with those CloudWatch still works on although nobody waits (an account may run 30 or more at once)
  logQueryMs: 60_000, // how long someone may wait for one
  logRawQueriesMax: 5, // queries people wrote, running at once, and how many one person may start in 5 minutes
  logRawQueriesPerUser: 10,
  capacityGraceMs: 5 * 60_000, // running < desired with no rollout: "starting" for this long, then "short" (R11)
  samplerStaleIntervals: 3, // a sampled overview older than this many sampler intervals is stale (R21)
  activityMetricsPerHour: 5_000, // CloudWatch metric reads per hour for idle detection (cost bound)
};
