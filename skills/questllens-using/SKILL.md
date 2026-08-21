---
name: questllens-using
description: Use when working with a QuestDB instance through the questllens MCP server — at the start of any time-series database task (writing SQL, exploring a schema, sizing a SAMPLE BY, checking WAL lag or ingestion health, inspecting partitions or storage, general DBA work), or when unsure which questllens tool or companion skill fits. Triggers on QuestDB, time-series, SAMPLE BY, LATEST ON, ASOF JOIN, designated timestamp, partition, SYMBOL, dedup, WAL, ingestion, materialized view.
---

# questllens-using

## Overview

questllens is a **read-only** lens onto a QuestDB instance: schema, partitions, storage,
sample data, execution plans, and live ingestion diagnostics — 18 tools, all read-only. It
cannot create a table, alter a parameter, resume a suspended WAL, cancel a query, or write a
single row. This shapes every answer: questllens reports what is true of the database now; a
human operator is the one who acts on it. This skill orients you and routes you to the right
companion skill.

The read-only boundary is enforced by a SQL lexer, not a keyword filter. `query` accepts only
`SELECT`, `WITH`, `EXPLAIN`, `SHOW`, and `TABLES`, refuses anything after a `;`, and rejects
write and admin verbs even inside CTEs and subqueries. Don't try to route around it — a
rejection is telling you to change the question, not the phrasing.

## Time-series first, relational second

QuestDB is not Postgres with a timestamp column. Four concepts change how you write every
query, and getting them wrong is the most common failure mode:

- **Designated timestamp** — the one column QuestDB partitions and orders by. `SAMPLE BY`,
  `LATEST ON`, and `ASOF JOIN` are all undefined without it. `list_tables` shows which tables
  have one; `describe_table` names it.
- **Partitions** — data lives in per-DAY/HOUR/MONTH directories. A query without a time
  predicate scans all of them. Always bound the time range first, then filter.
- **SYMBOL columns** — interned strings, cheap to filter on and the intended way to express
  device/sensor/instrument identity. They have a *capacity*; exceeding it degrades
  performance silently. `describe_table` with `with_symbol_stats=true` reports distinct counts
  against capacity.
- **WAL** — writes land in a write-ahead log and are applied asynchronously. A table can be
  accepting data while queries see stale rows. "The data isn't there" is often WAL lag, not
  missing data.

## Discovery before guessing

Never write a query against a schema you haven't looked at:

1. `list_tables` — what exists, which tables have a designated timestamp, partitioning, WAL.
2. `describe_table` — columns, types, the designated timestamp, dedup keys. Add
   `with_time_range=true` to learn what period the table actually covers before you filter on it.
3. `suggest_sample_by` — before any aggregate over time. It picks the interval, so you don't
   ask for 1m buckets across a year and get 525,600 of them.
4. Only then `query` — and `explain_query` first for anything nontrivial.

`search_columns` is the shortcut when you know a column name but not its table.

## Read the domain context

The operator may have supplied a `context.md` describing what the tables mean, the expected
`SAMPLE BY` patterns, retention rules, and gotchas. questllens injects it into tool
descriptions. If it's present, it outranks your inference from column names — a column called
`value` or `status` or `flag` tells you nothing on its own.

## Bounded output is not the whole table

`query` caps rows at `MAX_ROWS` (default 1000) and statements at `QUERY_TIMEOUT_MS` (default
30s). `get_sample_data` returns at most 20 rows. When you hit a cap you are seeing a
**prefix**, not the result set — say so rather than drawing a conclusion from a truncated
answer. Aggregate in SQL (`count()`, `SAMPLE BY`) instead of pulling rows and counting them
yourself.

## Which skill / tool

| The user wants… | Reach for |
|---|---|
| To get oriented in an unfamiliar QuestDB instance, or understand what tables mean | **questllens-explore-a-database** |
| A slow query fixed, or to understand why a query is slow | **questllens-tune-a-query** |
| A general "is ingestion healthy" sweep — WAL lag, staleness, storage, running queries | **questllens-health-check** |
| One value or a quick lookup | `query` directly |
| The exact DDL, to reproduce a table elsewhere | `get_create_table` |
| Which materialized views depend on a base table | `get_mv_dependencies` |
| Server version and feature detection | `server_info` |

When a task spans several of these, start with the most specific skill.
