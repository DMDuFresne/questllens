/**
 * Get Table Stats tool — row counts, null %, distinct counts per column
 *
 * Cost note: a full pass with `count_distinct` per column scans the entire
 * table. On large tables, pass `sample_rows` to scope the stats to a recent
 * window. Distinct counts on huge tables without a sample can take minutes.
 */

import { rawQuery } from '../database/client.js';
import { getTable } from '../database/schema-loader.js';
import { quoteIdent } from './_util.js';
import { TableInfo } from '../types/index.js';

interface GetTableStatsToolInput {
  table: string;
  sample_rows?: number;
}

export async function executeGetTableStatsTool(
  input: GetTableStatsToolInput
): Promise<{ content: Array<{ type: 'text'; text: string }>; isError?: boolean }> {
  try {
    const table = await getTable(input.table);
    if (!table) {
      return {
        content: [{ type: 'text', text: `Table \`${input.table}\` not found.` }],
        isError: true,
      };
    }

    const ident = quoteIdent(table.tableName);
    const sampleRows = input.sample_rows && input.sample_rows > 0 ? Math.floor(input.sample_rows) : null;
    const source = sampleRows
      ? buildSampleSource(table, sampleRows)
      : ident;

    const countResult = await rawQuery<{ count: number }>(
      `SELECT count() AS count FROM ${ident}`,
      undefined,
      { internal: true }
    );
    const totalRows = Number(countResult.rows[0]?.count ?? 0);

    let sampleCount = totalRows;
    if (sampleRows) {
      const sampleCountResult = await rawQuery<{ count: number }>(
        `SELECT count() AS count FROM ${source}`,
        undefined,
        { internal: true }
      ).catch(() => null);
      sampleCount = Number(sampleCountResult?.rows[0]?.count ?? 0);
    }

    const lines: string[] = [];
    lines.push(`# Stats for \`${table.tableName}\``);
    lines.push('');
    lines.push(`- Total rows in table: **${totalRows.toLocaleString()}**`);
    if (sampleRows) {
      lines.push(`- Stats sampled from latest: **${sampleCount.toLocaleString()}** rows`);
    } else {
      lines.push(`- Stats source: full table scan (pass \`sample_rows\` to limit cost)`);
    }
    lines.push('');
    lines.push('## Per-Column Stats');
    lines.push('');
    lines.push('| Column | Type | Null % | Distinct |');
    lines.push('|---|---|---|---|');

    const projections = table.columns
      .flatMap((c, i) => [
        `sum(case when ${quoteIdent(c.columnName)} is null then 1 else 0 end) AS n${i}`,
        `count_distinct(${quoteIdent(c.columnName)}) AS d${i}`,
      ])
      .join(', ');

    const statsResult = await rawQuery<Record<string, number>>(
      `SELECT ${projections} FROM ${source}`,
      undefined,
      { internal: true }
    ).catch((err) => {
      lines.push(`| _error_ | | | ${(err as Error).message} |`);
      return null;
    });

    if (statsResult) {
      const row = statsResult.rows[0] ?? {};
      table.columns.forEach((col, i) => {
        const nulls = Number(row[`n${i}`] ?? 0);
        const distinctCount = Number(row[`d${i}`] ?? 0);
        const denom = sampleCount;
        const nullPct = denom > 0 ? ((nulls / denom) * 100).toFixed(2) : '—';
        lines.push(`| ${col.columnName} | ${col.dataType} | ${nullPct}% | ${distinctCount.toLocaleString()} |`);
      });
    }

    return { content: [{ type: 'text', text: lines.join('\n') }] };
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unknown error';
    return {
      content: [{ type: 'text', text: `Error getting table stats: ${message}` }],
      isError: true,
    };
  }
}

function buildSampleSource(table: TableInfo, sampleRows: number): string {
  const ident = quoteIdent(table.tableName);
  if (table.designatedTimestamp) {
    return `(SELECT * FROM ${ident} ORDER BY ${quoteIdent(table.designatedTimestamp)} DESC LIMIT ${sampleRows})`;
  }
  return `(SELECT * FROM ${ident} LIMIT ${sampleRows})`;
}
