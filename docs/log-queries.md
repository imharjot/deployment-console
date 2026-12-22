# Log filters

What you type in the filter on the Logs page, and in a saved log query. The same filter runs on the lines in your
browser (Live) and in CloudWatch Logs Insights (a time range), and selects the same lines in both. `where` in an
[advanced query](logs.md#your-own-logs-insights-queries) takes it too.

| Type | Finds lines |
| --- | --- |
| `timeout` | containing the word, in any case |
| `"request completed"` | containing the phrase |
| `/order (create\|update) failed/i` | matching the regular expression; flags after the closing slash |
| `time*out` | with anything in place of `*` |
| `level:error` · `level:>=warn` · `level:warn..error` | of that level |
| `status:500` · `method:POST` · `user.id:42` | where the field has the value; a dot goes into a nested object |
| `status:>=500` · `status:500..599` | where the number compares |
| `duration:>1.5s` · `took:50ms..2s` | where the duration compares |
| `path:/api/orders/:n` | of one route: `:n`, `:id`, `:uuid` and `:lot` stand for the parts that differ |
| `service:api` | of one service |
| `a b` · `a OR b` · `-a` · `NOT a` · `( )` | combined; operators are in capitals |

`and` and `or` in lower case are words to search for, because pasted sentences contain them. A field takes one value: write
`(status:500 OR status:502)`, not `status:(500 OR 502)`.

## Text you paste

`/api/users`, `localhost:5432`, `http://api.example.com/x`, `orders.ts:42` and `handler(ctx, req)` are text and find the
lines that contain them. A `/…/` is a regular expression only when the second slash ends the term.

`key:value` reads the field called `key`, from JSON or from `key=value`. A line without that field matches when it
contains the text `key:value`. `key:=value` is the field only, taken exactly as typed: that is what a click on a
common value or a field adds, so it selects the lines that were counted.

A path matches with or without its query string. `msg:` finds any part of the message; every other value has to match
whole, or use `*`.

## Durations

`250ms`, `2s`, `1m30s`, `350us` and `45ns` all work. A number without a unit means milliseconds, or the unit in the
field's own name (`uptime_seconds:>60`).

When a log line has a bare number, its unit is taken from the field's name (`responseTime`, `elapsed_ms`, `durationNs`), else
from the logger: whole numbers in `took`, `duration`, `elapsed` and `latency` are nanoseconds on lines written by Go's
slog, and seconds in Caddy's access log. Everything else is milliseconds. The readable view always shows the unit it used.

## Levels

A line has the level it declares: its own `level` or `severity` field, `level=…`, or a level word printed at the start,
as in `[error]` or `2026-01-02 03:04:05 ERROR`. The first line of an uncaught error counts as an error. The word "error"
inside a message doesn't. A JSON line keeps its level behind a prefix such as `app-1 | ` or `api: `.

Lines without a level stay visible down to Info and disappear from Warnings up.

The other lines of a stack trace declare no level. Live shows them with the error they follow, but doesn't count them.
A time range can't: CloudWatch looks at each line alone, so it returns the error, and the error's context shows the rest.

## Limits of a time range

CloudWatch can't run every filter exactly. These are refused with a message rather than answered differently:
look-behind (`(?<=…)`), back-references (`\1`), flags inside a pattern (`(?i:…)`), Unicode properties other than the short
categories and scripts (`\p{L}`, `\p{Lu}`, `\p{Script=Greek}`), and a filter that compares so many fields that it passes
10,000 characters.

Fields of a JSON line are read with patterns, in both places, and a pattern can't follow every depth. A line counts as
having no level when objects nested more than four deep stand before its level and more than six deep after it, and
`user.id:42` doesn't find an `id` that stands behind such an object inside `user`.
