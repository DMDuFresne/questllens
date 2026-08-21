/**
 * Suggest Sample By tool — recommend a SAMPLE BY interval for a given range
 *
 * Given a table, optional from/to bounds, and a target bucket count, picks the
 * tightest standard QuestDB interval (1s, 5s, 15s, 30s, 1m, 5m, 15m, 30m, 1h,
 * 6h, 12h, 1d, 7d, 30d) that produces ≤ target_buckets buckets across the range.
 *
 * Saves agents from picking 1m on a year of data and getting 525,600 buckets.
 */

import { rawQuery } from '../database/client.js';
import { getTable } from '../database/schema-loader.js';
import { quoteIdent } from './_util.js';

interface SuggestSampleByToolInput {
  table: string;
  from?: string;
  to?: string;
  target_buckets?: number;
}

interface IntervalChoice {
  expression: string;
  millis: number;
}

const INTERVALS: IntervalChoice[] = [
  { expression: '1s', millis: 1_000 },
  { expression: '5s', millis: 5_000 },
  { expression: '15s', millis: 15_000 },
  { expression: '30s', millis: 30_000 },
  { expression: '1m', millis: 60_000 },
  { expression: '5m', millis: 5 * 60_000 },
  { expression: '15m', millis: 15 * 60_000 },
  { expression: '30m', millis: 30 * 60_000 },
  { expression: '1h', millis: 60 * 60_000 },
  { expression: '6h', millis: 6 * 60 * 60_000 },
  { expression: '12h', millis: 12 * 60 * 60_000 },
  { expression: '1d', millis: 24 * 60 * 60_000 },
  { expression: '7d', millis: 7 * 24 * 60 * 60_000 },
  { expression: '30d', millis: 30 * 24 * 60 * 60_000 },
];

export async function executeSuggestSampleByTool(
  input: SuggestSampleByToolInput
): Promise<{ content: Array<{ type: 'text'; text: string }>; isError?: boolean }> {
  try {
    const table = await getTable(input.table);
    if (!table) {
      return {
        content: [{ type: 'text', text: `Table \`${input.table}\` not found.` }],
        isError: true,
      };
    }

    if (!table.designatedTimestamp) {
      return {
        content: [
          {
            type: 'text',
            text: `Table \`${table.tableName}\` has no designated timestamp; SAMPLE BY is undefined.`,
          },
        ],
        isError: true,
      };
    }

    const targetBuckets = Math.max(10, Math.min(10_000, input.target_buckets ?? 200));

    const { fromTs, toTs, source } = await resolveRange(table.tableName, table.designatedTimestamp, input.from, input.to);
    if (fromTs == null || toTs == null) {
      return {
        content: [{ type: 'text', text: `Could not determine time range for \`${table.tableName}\` (no rows or unbounded).` }],
        isError: true,
      };
    }

    const rangeMs = Math.max(1, toTs - fromTs);
    const choice = pickInterval(rangeMs, targetBuckets);
    const expectedBuckets = Math.ceil(rangeMs / choice.millis);

    const lines: string[] = [];
    lines.push(`# SAMPLE BY suggestion — \`${table.tableName}\``);
    lines.push('');
    lines.push(`- Designated timestamp: \`${table.designatedTimestamp}\``);
    lines.push(`- Range source: ${source}`);
    lines.push(`- From: ${new Date(fromTs).toISOString()}`);
    lines.push(`- To:   ${new Date(toTs).toISOString()}`);
    lines.push(`- Span: ${formatDuration(rangeMs)}`);
    lines.push(`- Target buckets: ${targetBuckets}`);
    lines.push('');
    lines.push(`## Suggestion: \`SAMPLE BY ${choice.expression}\` → ~${expectedBuckets.toLocaleString()} buckets`);
    lines.push('');
    lines.push('```sql');
    lines.push(
      `SELECT ${quoteIdent(table.designatedTimestamp)}, count() FROM ${quoteIdent(table.tableName)}`
    );
    if (input.from || input.to) {
      const where: string[] = [];
      if (input.from) where.push(`${quoteIdent(table.designatedTimestamp)} >= '${input.from}'`);
      if (input.to) where.push(`${quoteIdent(table.designatedTimestamp)} < '${input.to}'`);
      lines.push(`WHERE ${where.join(' AND ')}`);
    }
    lines.push(`SAMPLE BY ${choice.expression}`);
    lines.push(`ALIGN TO CALENDAR;`);
    lines.push('```');

    return { content: [{ type: 'text', text: lines.join('\n') }] };
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unknown error';
    return {
      content: [{ type: 'text', text: `Error suggesting SAMPLE BY: ${message}` }],
      isError: true,
    };
  }
}

async function resolveRange(
  tableName: string,
  tsColumn: string,
  fromInput?: string,
  toInput?: string
): Promise<{ fromTs: number | null; toTs: number | null; source: string }> {
  const explicitFrom = fromInput ? Date.parse(fromInput) : null;
  const explicitTo = toInput ? Date.parse(toInput) : null;

  if (explicitFrom != null && !Number.isNaN(explicitFrom) && explicitTo != null && !Number.isNaN(explicitTo)) {
    return { fromTs: explicitFrom, toTs: explicitTo, source: 'caller-provided from/to' };
  }

  const result = await rawQuery<{ min_ts: string | null; max_ts: string | null }>(
    `SELECT min(${quoteIdent(tsColumn)}) AS min_ts, max(${quoteIdent(tsColumn)}) AS max_ts FROM ${quoteIdent(tableName)}`,
    undefined,
    { internal: true }
  );
  const row = result.rows[0];
  const dbMin = row?.min_ts ? Date.parse(row.min_ts) : null;
  const dbMax = row?.max_ts ? Date.parse(row.max_ts) : null;

  return {
    fromTs: explicitFrom ?? dbMin,
    toTs: explicitTo ?? dbMax,
    source:
      explicitFrom != null || explicitTo != null
        ? 'partial caller input + table min/max'
        : 'derived from table min/max',
  };
}

function pickInterval(rangeMs: number, targetBuckets: number): IntervalChoice {
  for (const candidate of INTERVALS) {
    if (rangeMs / candidate.millis <= targetBuckets) {
      return candidate;
    }
  }
  return INTERVALS[INTERVALS.length - 1];
}

function formatDuration(ms: number): string {
  const seconds = ms / 1000;
  if (seconds < 60) return `${seconds.toFixed(1)}s`;
  const minutes = seconds / 60;
  if (minutes < 60) return `${minutes.toFixed(1)}m`;
  const hours = minutes / 60;
  if (hours < 48) return `${hours.toFixed(1)}h`;
  const days = hours / 24;
  return `${days.toFixed(1)}d`;
}
