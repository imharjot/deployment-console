# Logs

How to use the Logs page, which lines the console reads, how far back, and what it tells you when some are missing. What you
type in the filter is in [Log filters](log-queries.md).

## The page

One row chooses what you see: the **services**, a **filter**, the least severe **level**, and the **time**: Live, the last
minutes to 30 days, or a from and to. Changing one keeps the others. A service's panel has the same view for that service.

- **The line under it says what is covered**: "Live · 3 services · all lines since 14:02 IST", or "12,431 of 48,220 lines ·
  21 Dec 14:00 to 15:00 IST · older lines load as you scroll up", and "all read" once nothing is left ("all that is still kept" when CloudWatch has
  already deleted the beginning of the range). Lines a filter hides
  are counted, with *Clear filters* beside them. A service that couldn't be read and minutes Live missed are named there too.
- **The bars** count errors, warnings and the rest: over the whole range, or over the lines loaded in Live. Drag over them
  to read just those moments; *Back to …* returns.
- **The lines** run from oldest to newest. Older ones load as you scroll up. In Live the newest stay in view until you scroll
  away, and then a button counts what is new.
- **A click opens a line**: its fields, each with *only these* and *leave these out*; the text as it was written; and the
  *lines around it*, from the same task or from all chosen services. *All lines of this request* appears when the line has a
  request or trace id, and finds it in every chosen service: over the chosen range, or a quarter of an hour either side in
  Live.
- **Take it along**: copy the line, a link that opens it for someone else, or a ticket; the download button copies or saves
  every line shown, as text or as JSON lines.
- **Common values** lists the most frequent levels, services, statuses, methods and paths; a click filters by one. *Only
  these* and *leave these out* on the same value replace each other.
- **Saved filters** keep the environment, the services (*All services* includes those added later) and the length of time, up to
  30 days. Live is kept as the last hour.

| Key | Does |
|---|---|
| `/` | go to the filter |
| Up, Down | move through the lines, open or not |
| Enter | open the line; in the filter: search now |
| Escape | close the line; leave the filter, over a range with the one in use put back |

In Live the filter works as you type, on the lines loaded: *Search the last 24 hours* and the time control look
further back with the same filter. Over a range CloudWatch does the search and bills it, so there only Enter or
*Search* starts it: leaving the box doesn't.

The address holds all of it, so a link, a reload, Back and a saved view show the same thing:
`/logs?env=staging&service=api,worker&q=timeout&level=error&range=6h`, or `from=` and `to=` for fixed moments. Without a time
it is Live. `service=all` follows every service. Switching the environment keeps everything but the open line, which
belongs to the environment it was written in.

## Which lines

A service's logs are the lines of **every container of every task** that uses the `awslogs` log driver: the running tasks, a
new one as soon as it writes, and those that stopped, back to the start of what CloudWatch keeps (the log group's
retention). A range that begins before that names the services and how long they keep their lines, so a deleted hour doesn't
read like a silent one. `/logs?service=billing` shows all its containers and `service=billing/pdf` one of them. A container with another
log driver is named with the reason. When several services are shown every row names its service, and when one service with
several containers is shown, its container; the open line names the stream, which holds the container and the task.

Services can share a log group when each has a stream prefix (`awslogs-stream-prefix`). Two services that write to one group
without a prefix are shown as one source under both names. A group that also holds a hidden service's lines, with nothing to
tell them apart, isn't shown; *All services* names what it leaves out for that reason.

**Other log groups**: *Open logs* on the [cloud map](cloud-map.md) opens the group of a Lambda function, a CodeBuild
project or any log group in the inventory. Only groups the inventory lists can be opened.

## How they are read

| View | Reads | Reaches |
|---|---|---|
| Live, and scrolling back from it | CloudWatch's FilterLogEvents, newest first | usually 3 to 8 seconds behind (a line takes up to 5 seconds to reach CloudWatch); back to the start of retention, at most to 1 January 2024 |
| A time range up to 6 hours, without a filter | the same | the whole range |
| A longer range, one with a filter or a level, one that begins before 2024, or an Infrequent Access log group | Logs Insights (billed by CloudWatch per GB scanned) | up to 30 days at a time, with the true number of matches |
| The lines around a line | GetLogEvents, or FilterLogEvents for the whole service | as far as you go, both ways |

All of them return the same lines. Pages are newest first, up to 10,000 lines each, and every service on a page covers the
same time; a service that wrote nothing in it says when it last did.

- **The newest moments.** Logs Insights sees new lines late, so the last two minutes of a range that ends now are read
  directly. A line still needs a few seconds to reach CloudWatch: what a range covers ends 10 seconds before now, and Live
  brings the rest. When those two minutes can't be read for a service, or only through Logs Insights, the page says so.
- **Services that can't be listed.** When ECS doesn't answer, the page says so instead of "no services", asks again
  a few seconds later, and keeps the lines on screen.
- **One service that fails** (no permission, no such log group, CloudWatch too busy) is named, and the others stay. Scrolling
  back asks for it again: once CloudWatch answers, its lines are put where their time belongs and the notice goes. One that
  still can't be read stays named to the last page.
- **Slow queries.** 60 seconds after CloudWatch got a query the console stops waiting and asks for a shorter range. Eight
  searches run at once for people who wait; the next one says that it waits for its turn. Leaving the page is enough to
  cancel: a search nobody waits for gives its turn to the next one.

## Live, with many services or people

One read of a service feeds everyone who follows it, so more viewers cost nothing. AWS allows an account 10 FilterLogEvents
calls a second in a region, 5 in a few (Frankfurt, Osaka, Jakarta, Calgary and Tel Aviv), and it can't be raised. The console
uses at most 80 % of that and shares it evenly:

| Services followed | New lines every, at 10 calls/s | at 5 calls/s |
|---|---|---|
| 1 | 2 s | 2 s |
| 5 | 2 s | 2.5 s |
| 20 | 5 s | 10 s |

Nothing is read while nobody looks. When a page was away too long to catch up completely, Live says which minutes are
missing.

## Your own Logs Insights queries

*Advanced query* on the Logs page runs a query on the chosen services and time range, over up to 30 days, in
[CloudWatch's own language](https://docs.aws.amazon.com/AmazonCloudWatch/latest/logs/CWL_QuerySyntax.html). Rows that are log
lines are shown as lines; anything else is a table, with bars when it counts over time. `SOURCE` and `join` aren't available: they could read other log
groups. A query without a `limit` returns 1,000 rows, one with it up to 10,000, and the page says when matching lines were left
out ("1,000 of 8,280 matching lines").

One command of a query can be `where` with a filter as you type it on the page. An error then means the same in both:

```
where level:>=error timeout
| stats count(*) as errors by bin(5m)
```

The filter ends at the next `|` or at the end of the line, so the query can also stand on one line. Put text that holds a `|`
in quotes: `where "a | b"`. When it isn't clear where the filter ends, the page says so and runs nothing.

What you write stays while the Logs page is open, also when you close the query or change the services; closing it returns to
Live or the range you came from. Each person can start 10 queries in 5 minutes, and 5 run at once across the console. A query
CloudWatch refuses doesn't count.
