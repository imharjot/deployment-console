# Metrics

The Metrics page shows one environment over a window you choose, from CloudWatch. The most urgent questions come first:
how many requests, how many failed and why, how long they took. Below them are the services, the database, the cache and
the hosts.

## The window

The range control offers 5 minutes to 30 days, or any from and to within 30 days. It is in the address
(`?range=6h`, `?from=…&to=…`), like the resource and the percentile you picked, so a copied link or a saved view shows the
same thing. **Drag across a chart** to zoom in; Back returns. **Logs for this window** opens the logs of exactly the
window the charts show.

Everything on the page describes that window, tiles and tables included. It is made of whole buckets on the clock and ends
at the last one CloudWatch has finished, about 90 seconds after its last minute, so a line never ends in a drop that didn't
happen:

| Window | Bucket |
|---|---|
| up to 3 hours | 1 minute |
| up to 24 hours | 5 minutes |
| longer | 1 hour |

CloudWatch keeps 1-minute data for 15 days and 5-minute data for 63, so an older window has wider buckets. With 1-hour
buckets the newest hour appears when it is over; choose a shorter range for what is happening now.

## Requests

Behind an Application Load Balancer:

- **Requests**: per second, one line per target and their total. A service whose containers have target groups of their
  own (an API and a sidecar) is several targets, each named by its container.
- **Latency**: one line per target, for the average or a percentile. Tiles, legend and table show the percentile of all
  requests in the window, asked of CloudWatch as one bucket; percentiles of buckets are never averaged. The tiles for all
  requests name the slowest target, because one endpoint that holds requests open raises the p99 of everything.
- **5xx errors**: how many per bucket, from your services and from the load balancer:

| Code | Who answered | What it means |
|---|---|---|
| any 5xx under a service's name | the service | its own error |
| 502 | load balancer | the service closed the connection or crashed |
| 503 | load balancer | no healthy target to send to |
| 504 | load balancer | the service took longer than the idle timeout |
| 500 | load balancer | an error of the load balancer itself |

- **4xx responses**: per target, and those of the load balancer (malformed requests, clients that gave up). The share counts
  the load balancer's own as requests too: AWS leaves them out of the request count.

AWS counts the load balancer's own errors for the load balancer as a whole, so they are not shown when the page is narrowed
to one service. The error share is all 5xx over all requests, including those refused with 503.

Without a load balancer the same numbers come from Caddy's JSON access log, through Logs Insights (billed by data
scanned, so a window that follows the clock is scanned again no more often than every hundredth of its length). There
the tiles show the slowest bucket's percentile, and 4xx isn't counted. Several hosts of one service are one line. Of
the hosts that belong to no service the busiest eight are shown, the rest together as *Other hosts*.

A log group keeps its lines for as long as its retention says. A longer window starts where the log does: the page says from
when it counts, and rates are over that part. *Partial data* above the requests names the retention.

A bucket in which nothing was requested is zero, so *on average* is over the whole window. The exception is the newest
five minutes behind a load balancer that went quiet: CloudWatch may not have published them yet, so the line stops
there.

## Averages and peaks

CPU, memory, connections and database latency are drawn as the average of each bucket, with the highest single sample as a
thin line of the same colour. A CPU that was at 100 % for a minute averages 13 % over an hour: the thin line shows it. Free
storage, freeable memory and CPU credits show their lowest value.

Counts that CloudWatch publishes only when something happened (errors, evictions) are zero in between. Where CloudWatch has
no data at all, the line stops, and pointing there shows a dash.

## One resource

**Everything** narrows the page to one service, database, cache or host (`?r=service:api`). *Open metrics* on the cloud map
and *Open in Metrics* in a resource's panel do the same. The panel's own Metrics tab shows the same series and takes
the same range.

## What the page reads

CloudWatch bills `GetMetricData` by metric, $0.01 per 1,000 in most regions. The page asks for 4 per service, 14 per
database, 9 per cache node and 5 per host, and for requests 19 per load balancer and 13 per target group. Four
services with five target groups, one load balancer, one database and one cache node are 123 metrics, $0.00123 a read.
Answers are shared by everyone with the same page open, and kept for one to five minutes:

| Range | Reads an hour, at most | An hour with the page open |
|---|---|---|
| up to 3 hours | 60 | $0.074 |
| up to 24 hours | 24 | $0.030 |
| longer | 12 | $0.015 |

A tab in the background doesn't ask, and a window that has ended isn't refreshed.

## What the Overview reads

The Overview's *Req/min*, *5xx* and *p99* are one hour of the numbers above. An environment is read once per 5 minutes while
someone has its Overview open, and that read serves everyone; nothing is read while nobody looks.

- **With a load balancer**: 2 `GetMetricData` requests for 19 series per load balancer and 13 per target group. One load
  balancer and four services are 71 series, 852 an hour. At $0.01 per 1,000 metrics, CloudWatch's list price in most
  regions, that is less than a cent an hour.
- **From Caddy's access log**: 2 or 3 Logs Insights queries over the newest hour of that log, 12 times an hour, billed by the
  data scanned.

## API

| Route | Answer |
|---|---|
| `GET /api/overview/requests?env=` | the Overview's numbers: requests a minute, 5xx share and p99 per resource, over the last hour. It takes no range |
| `GET /api/performance?env=` | requests: totals, one row per target, and the charts |
| `GET /api/observability?env=` | services, databases, caches and hosts, with deployments |
| `GET /api/metrics?env=&key=service:api` | every series of one resource |

The others take `range=6h`, `from=` and `to=` (ISO times), or `minutes=`, up to 30 days, and an hour without any. A
range that can't be used is a `400` with the reason. Answers carry the `window` they were read for.
