---
name: questllens-health-check
description: Use when asked whether a QuestDB instance is healthy, whether ingestion is working, why data looks stale or missing, or for a general triage sweep through the questllens MCP server. Covers WAL lag and suspension, row staleness, partition anomalies, storage growth, and long-running queries. Triggers on health check, is it healthy, ingestion stopped, data is stale, missing data, no new rows, WAL suspended, disk usage, running queries, triage.
---

# questllens-health-check

Triage order. Each step is cheap and rules out a class of problem, so run them in sequence
rather than jumping to the one that matches your hunch.

## 1. Ingestion first — it explains most "missing data"

**`get_ingestion_health`** is the single highest-value call. One round trip gives you, per
table: WAL lag, suspended state, the latest designated-timestamp value, and staleness against
wall clock — sorted suspended-first, then by lag.

Read it in this order:

- **Suspended tables.** A suspended WAL means writes are accepted but never applied. Queries
  return stale data with no error anywhere. This is the top-priority finding and it is
  invisible from the query path alone.
- **High lag.** Apply is behind. Data is arriving but not yet visible. Often transient under
  load; sustained lag is a real problem.
- **Staleness with zero lag.** WAL is healthy and caught up, and the newest row is still old
  — so nothing is *writing*. The problem is upstream of QuestDB, not inside it.

That last distinction matters more than any other in this skill: **lag is a database problem,
staleness without lag is a producer problem.** Don't report "ingestion is broken" without
saying which.

`get_wal_status` drills into WAL apply state, per-table lag, and sequencer vs writer
transaction numbers when you need the detail behind a finding.

## 2. Is anything actually running

`get_running_queries` — optionally with `min_duration_ms` to filter noise. A long-running
query can starve apply and make lag look like a data problem.

questllens **cannot cancel a query.** Report what's running, its duration, and the impact;
the operator decides.

## 3. Storage and layout

- `get_storage_summary` with `top_n` — largest tables, native vs parquet. Run this before
  anyone asks "why is the disk full".
- `get_partitions` with `summary=true` — roll-up totals per table; drop `summary` and use
  `from`/`to` to inspect a suspicious window. Look for: a missing partition (ingestion gap), a
  partition far larger than its neighbours (backfill or out-of-order write storm), or a
  partition count that doesn't match the retention the operator expects.
- `get_table_params` — `ttl` tells you whether retention is configured at all; `o3MaxLag` and
  `maxUncommittedRows` govern how expensive out-of-order writes are.

## 4. Schema-level sanity

- `describe_table` with `with_symbol_stats=true` on the busiest tables — a SYMBOL column at or
  over its declared capacity degrades quietly and is a common cause of gradual slowdown. Note
  it's a full scan; use it on suspects, not everything.
- `get_mv_dependencies` — a materialized view whose base table is suspended or lagging is
  itself serving stale results, even though nothing about the MV looks wrong.
- `server_info` — version and feature detection. Do this when a tool returns nothing and you
  need to distinguish "not supported on this version" from "nothing to report".

## 5. Confirm the schema view isn't stale

questllens caches schema metadata and refreshes on an interval
(`SCHEMA_REFRESH_INTERVAL_MS`, default 5 min) and on cache miss. If a table was created
moments ago and doesn't appear, call `refresh_schema` before concluding it doesn't exist.

## Reporting back

Lead with the worst finding, not the first one. State clearly for each: what is wrong, what
the evidence was, and whether it needs an operator action questllens cannot perform (resuming
a suspended WAL, restarting a producer, adding disk, changing SYMBOL capacity).

A clean sweep is a real result — say "no suspended tables, lag under N, newest row M ago"
rather than just "looks healthy". And if a tool returned nothing because of a permission or
version gap, report the gap: absence of data is not evidence of health.
