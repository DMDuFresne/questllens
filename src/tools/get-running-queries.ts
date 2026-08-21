/**
 * Get Running Queries tool — visibility into currently executing queries
 *
 * Wraps QuestDB's `query_activity()` system function. Returns the queries
 * the database is currently executing, with their start time, duration, and
 * source. The schemas of `query_activity()` differ slightly between QuestDB
 * versions; we project everything and let the markdown reflect what came back.
 */

import { rawQuery } from '../database/client.js';

interface GetRunningQueriesToolInput {
  min_duration_ms?: number;
}

export async function executeGetRunningQueriesTool(
  input: GetRunningQueriesToolInput
): Promise<{ content: Array<{ type: 'text'; text: string }>; isError?: boolean }> {
  try {
    const result = await rawQuery<Record<string, unknown>>(
      `SELECT * FROM query_activity()`,
      undefined,
      { internal: true }
    ).catch((err) => {
      throw new Error(
        `query_activity() failed — likely unsupported on this QuestDB version. Underlying error: ${(err as Error).message}`
      );
    });

    if (!result || result.rows.length === 0) {
      return { content: [{ type: 'text', text: 'No queries currently running.' }] };
    }

    const minDuration = input.min_duration_ms ?? 0;
    const rows = minDuration > 0 ? filterByDuration(result.rows, minDuration) : result.rows;

    if (rows.length === 0) {
      return {
        content: [{ type: 'text', text: `No queries running ≥ ${minDuration}ms.` }],
      };
    }

    const columns = Object.keys(rows[0]);
    const lines: string[] = [];
    lines.push('# Running Queries');
    lines.push('');
    lines.push('| ' + columns.join(' | ') + ' |');
    lines.push('|' + columns.map(() => '---').join('|') + '|');

    for (const row of rows) {
      const cells = columns.map((c) => {
        const v = row[c];
        if (v === null || v === undefined) return '';
        const s = String(v).replace(/\|/g, '\\|').replace(/\n/g, ' ');
        return s.length > 200 ? s.slice(0, 200) + '…' : s;
      });
      lines.push('| ' + cells.join(' | ') + ' |');
    }

    lines.push('');
    lines.push(`*${rows.length} active query/queries*`);

    return { content: [{ type: 'text', text: lines.join('\n') }] };
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unknown error';
    return {
      content: [{ type: 'text', text: `Error fetching running queries: ${message}` }],
      isError: true,
    };
  }
}

function filterByDuration(
  rows: Array<Record<string, unknown>>,
  minMs: number
): Array<Record<string, unknown>> {
  const candidates = ['execution_micros', 'executionMicros', 'duration_us', 'duration', 'elapsed_us'];
  const sample = rows[0];
  const key = candidates.find((c) => c in sample);
  if (!key) return rows;

  return rows.filter((r) => {
    const v = Number(r[key] ?? 0);
    if (key.includes('micro') || key.endsWith('_us')) return v >= minMs * 1000;
    return v >= minMs;
  });
}
