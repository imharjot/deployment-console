// CloudWatch metric specs for the panels and Metrics page, as pure data (F16, F70). Each spec names the chart it
// belongs to, its series label, the scale to apply to raw values and the unit after scaling. Callers add an `id`
// and pass them to Cloud.metrics(); values are multiplied by `scale` (default 1).
//
// Units: RDS reports bytes for memory and storage; they are shown in binary units (MiB, GiB) so 20 GiB of storage
// reads as 20, not 21.5. Sum statistics are per bucket: multiply by perMinuteScale(period) to show "/min".


export type MetricStat = "Average" | "Maximum" | "Minimum" | "Sum" | "p50" | "p90" | "p95" | "p99";

export interface ChartMetricSpec {
  chart: string; // series with the same chart id are drawn together
  label: string;
  namespace: string;
  metric: string;
  dims: Record<string, string>;
  stat: MetricStat;
  scale?: number;
  unit: string; // after scaling
}

const MIB = 1 / 1024 ** 2;
const GIB = 1 / 1024 ** 3;

// A Sum over a `periodSec` bucket → per minute.
export const perMinuteScale = (periodSec: number) => 60 / periodSec;

// A bucket in words: "1 min", "5 min", "hour". Counts are shown per bucket ("3 /5 min"), never as a bare number whose
// size depends on the window.
export const bucketText = (periodSec: number) =>
  (periodSec % 3600 ? `${Math.round(periodSec / 60)} min` : periodSec === 3600 ? "hour" : `${periodSec / 3600} h`);

// One ECS service's CPU and memory, as a share of what its tasks reserve.
export function ecsSpecs(cluster: string, service: string, label?: string): ChartMetricSpec[] {
  const s = (chart: string, x: string, metric: string): ChartMetricSpec => ({
    chart, label: label ?? x, namespace: "AWS/ECS", metric, dims: { ClusterName: cluster, ServiceName: service }, stat: "Average", unit: "%",
  });
  return [s("cpu", "CPU", "CPUUtilization"), s("mem", "Memory", "MemoryUtilization")];
}

// One EC2 instance: CPU, the burst credits left (t3, t4g) and network. Network sums are per bucket, in MB.
export function ec2Specs(id: string, label?: string): ChartMetricSpec[] {
  const l = (x: string) => (label ? `${label} ${x}` : x);
  const s = (chart: string, x: string, metric: string, stat: MetricStat, unit: string, scale?: number): ChartMetricSpec => ({
    chart, label: l(x), namespace: "AWS/EC2", metric, dims: { InstanceId: id }, stat, unit, ...(scale !== undefined ? { scale } : {}),
  });
  return [
    s("boxcpu", "CPU", "CPUUtilization", "Average", "%"), s("boxcred", "Credit balance", "CPUCreditBalance", "Minimum", ""),
    s("boxnet", "In", "NetworkIn", "Sum", "MB/min", 1 / 1e6), s("boxnet", "Out", "NetworkOut", "Sum", "MB/min", 1 / 1e6),
  ];
}

export function rdsSpecs(id: string, label?: string): ChartMetricSpec[] {
  const dims = { DBInstanceIdentifier: id };
  const l = (x: string) => (label ? `${label} ${x}` : x);
  const s = (chart: string, x: string, metric: string, stat: MetricStat, unit: string, scale?: number): ChartMetricSpec => ({
    chart, label: l(x), namespace: "AWS/RDS", metric, dims, stat, unit, ...(scale !== undefined ? { scale } : {}),
  });
  return [
    s("dbcpu", "CPU", "CPUUtilization", "Average", "%"),
    s("dbconn", "Connections", "DatabaseConnections", "Average", ""),
    s("dblat", "Read", "ReadLatency", "Average", "ms", 1000),
    s("dblat", "Write", "WriteLatency", "Average", "ms", 1000),
    s("dbiops", "Read", "ReadIOPS", "Average", "IOPS"),
    s("dbiops", "Write", "WriteIOPS", "Average", "IOPS"),
    s("dbmem", "Freeable memory", "FreeableMemory", "Minimum", "MiB", MIB),
    s("dbdisk", "Free storage", "FreeStorageSpace", "Minimum", "GiB", GIB),
  ];
}

// Per node: CacheClusterId is a node group member ("acme-redis-001"), not the replication group id.
export function elasticacheSpecs(cacheClusterId: string, label?: string): ChartMetricSpec[] {
  const dims = { CacheClusterId: cacheClusterId };
  const l = (x: string) => (label ? `${label} ${x}` : x);
  const s = (chart: string, x: string, metric: string, stat: MetricStat, unit: string): ChartMetricSpec => ({
    chart, label: l(x), namespace: "AWS/ElastiCache", metric, dims, stat, unit,
  });
  return [
    s("cachecpu", "CPU", "CPUUtilization", "Average", "%"),
    s("cacheengine", "Engine CPU", "EngineCPUUtilization", "Average", "%"),
    s("cachemem", "Memory used", "DatabaseMemoryUsagePercentage", "Average", "%"),
    s("cacheconn", "Connections", "CurrConnections", "Average", ""),
    s("cacheevict", "Evictions", "Evictions", "Sum", "/min"),
  ];
}

// Load balancer traffic for one target group (tgDim "targetgroup/<name>/<id>") on its OWN load balancer (lbDim
// "app/<name>/<id>"), R22: RequestCount (not RequestCountPerTarget, which is divided by the number of targets).
// Without a target group: the load balancer as a whole. Without a load balancer nothing is queryable — ALB metrics
// for a target group are published only together with its LoadBalancer dimension — so the result is empty.
// Sum series are per bucket; scale them with perMinuteScale(period) for "/min".
export function albSpecs(tgDim: string | undefined, lbDim?: string, label?: string): ChartMetricSpec[] {
  if (!lbDim) return [];
  const dims: Record<string, string> = tgDim ? { TargetGroup: tgDim, LoadBalancer: lbDim } : { LoadBalancer: lbDim };
  const ns = "AWS/ApplicationELB";
  const l = (x: string) => label ?? x;
  return [
    { chart: "req", label: l("Requests"), namespace: ns, metric: "RequestCount", dims, stat: "Sum", unit: "/min" },
    { chart: "5xx", label: l("Target 5xx"), namespace: ns, metric: "HTTPCode_Target_5XX_Count", dims, stat: "Sum", unit: "/min" },
    { chart: "p95", label: l("Latency p95"), namespace: ns, metric: "TargetResponseTime", dims, stat: "p95", scale: 1000, unit: "ms" },
  ];
}

// The errors a load balancer answers itself, which no target ever sees: 502 the target closed the connection or
// crashed, 503 no healthy target, 504 the target timed out, 500 the load balancer's own; plus all 5xx together and all
// 4xx. CloudWatch publishes them per load balancer only (no TargetGroup dimension), and only for minutes that had some:
// a missing point is zero.
export function elbErrorSpecs(lbDim: string): ChartMetricSpec[] {
  const s = (chart: string, label: string, code: string): ChartMetricSpec => ({
    chart, label, namespace: "AWS/ApplicationELB", metric: `HTTPCode_ELB_${code}_Count`, dims: { LoadBalancer: lbDim }, stat: "Sum", unit: "/min",
  });
  return [...["500", "502", "503", "504"].map((c) => s("elb5xx", c, c)), s("elb5xxall", "All 5xx", "5XX"), s("elb4xx", "All 4xx", "4XX")];
}

// Every averaged gauge followed by its maximum: an average over 5 minutes or an hour hides a CPU that was at 100 %.
export const withMaximum = (specs: ChartMetricSpec[]): ChartMetricSpec[] =>
  specs.flatMap((s) => (s.stat === "Average" ? [s, { ...s, label: `${s.label} max`, stat: "Maximum" }] : [s]));
