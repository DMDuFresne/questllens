/**
 * Get Partitions tool — list every partition for a QuestDB table
 *
 * Uses QuestDB's `table_partitions('<table>')` system function to surface
 * partition name, time range, row count, on-disk size, attached/detached/active
 * state, and parquet flag.
 *
 * On long-retention tables this can return thousands of rows; pass `from`/`to`
 * to bound the listing or `summary=true` for a single-row roll-up.
 */

import { rawQuery } from '../database/client.js';
import { quoteSqlString } from '../database/sql-safety.js';
import { getTable } from '../database/schema-loader.js';

interface GetPartitionsToolInput {
  table: string;
  from?: string;
  to?: string;
  summary?: boolean;
}

interface PartitionRow {
  index: number;
  partitionBy: string;
  name: string;
  minTimestamp: string | null;
  maxTimestamp: string | null;
  numRows: number;
  diskSize: number;
  diskSizeHuman: string;
  readOnly: boolean | null;
  active: boolean | null;
  attached: boolean | null;
  detached: boolean | null;
  attachable: boolean | null;
  isParquet: boolean | null;
}

export async function executeGetPartitionsTool(
  input: GetPartitionsToolInput
): Promise<{ content: Array<{ type: 'text'; text: string }>; isError?: boolean }> {
  try {
    const table = await getTable(input.table);
    if (!table) {
      return {
        content: [{ type: 'text', text: `Table \`${input.table}\` not found.` }],
        isError: true,
      };
    }

    if (table.partitionBy === 'NONE') {
      return {
        content: [
          {
            type: 'text',
            text: `Table \`${table.tableName}\` is not partitioned (PARTITION BY NONE).`,
          },
        ],
      };
    }

    const result = await rawQuery<PartitionRow>(
      `SELECT * FROM table_partitions(${quoteSqlString(table.tableName)})`,
      undefined,
      { internal: true }
    );

    const filtered = filterByTimeBounds(result.rows, input.from, input.to);

    if (filtered.length === 0) {
      const bound = input.from || input.to ? ` in the requested range` : '';
      return {
        content: [{ type: 'text', text: `No partitions found for \`${table.tableName}\`${bound}.` }],
      };
    }

    if (input.summary) {
      return { content: [{ type: 'text', text: renderSummary(table.tableName, table.partitionBy, filtered) }] };
    }

    return { content: [{ type: 'text', text: renderTable(table.tableName, table.partitionBy, filtered) }] };
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unknown error';
    return {
      content: [{ type: 'text', text: `Error listing partitions: ${message}` }],
      isError: true,
    };
  }
}

function filterByTimeBounds(rows: PartitionRow[], from?: string, to?: string): PartitionRow[] {
  if (!from && !to) return rows;
  const fromTs = from ? Date.parse(from) : Number.NEGATIVE_INFINITY;
  const toTs = to ? Date.parse(to) : Number.POSITIVE_INFINITY;
  return rows.filter((p) => {
    const min = p.minTimestamp ? Date.parse(p.minTimestamp) : Number.NEGATIVE_INFINITY;
    const max = p.maxTimestamp ? Date.parse(p.maxTimestamp) : Number.POSITIVE_INFINITY;
    return max >= fromTs && min <= toTs;
  });
}

function renderTable(tableName: string, partitionBy: string, rows: PartitionRow[]): string {
  const lines: string[] = [];
  lines.push(`# Partitions for \`${tableName}\``);
  lines.push('');
  lines.push(`Partitioned by **${partitionBy}**`);
  lines.push('');
  lines.push('| # | Name | Min TS | Max TS | Rows | Size | Active | RO | Parquet |');
  lines.push('|---|---|---|---|---|---|---|---|---|');

  let totalRows = 0;
  let totalSize = 0;

  for (const p of rows) {
    totalRows += Number(p.numRows ?? 0);
    totalSize += Number(p.diskSize ?? 0);
    lines.push(
      `| ${p.index} | ${p.name} | ${p.minTimestamp ?? '—'} | ${p.maxTimestamp ?? '—'} | ${Number(p.numRows ?? 0).toLocaleString()} | ${p.diskSizeHuman ?? p.diskSize} | ${p.active ? 'yes' : ''} | ${p.readOnly ? 'yes' : ''} | ${p.isParquet ? 'yes' : ''} |`
    );
  }

  lines.push('');
  lines.push(`**${rows.length} partition(s)** · ${totalRows.toLocaleString()} rows · ${formatBytes(totalSize)}`);
  return lines.join('\n');
}

function renderSummary(tableName: string, partitionBy: string, rows: PartitionRow[]): string {
  const totalRows = rows.reduce((acc, p) => acc + Number(p.numRows ?? 0), 0);
  const totalSize = rows.reduce((acc, p) => acc + Number(p.diskSize ?? 0), 0);
  const parquet = rows.filter((p) => p.isParquet);
  const native = rows.filter((p) => !p.isParquet);
  const parquetSize = parquet.reduce((acc, p) => acc + Number(p.diskSize ?? 0), 0);
  const nativeSize = native.reduce((acc, p) => acc + Number(p.diskSize ?? 0), 0);
  const active = rows.filter((p) => p.active);
  const readOnly = rows.filter((p) => p.readOnly);

  const sorted = [...rows].sort((a, b) => {
    const aTs = a.minTimestamp ? Date.parse(a.minTimestamp) : 0;
    const bTs = b.minTimestamp ? Date.parse(b.minTimestamp) : 0;
    return aTs - bTs;
  });
  const first = sorted[0];
  const last = sorted[sorted.length - 1];

  const lines: string[] = [];
  lines.push(`# Partition Summary — \`${tableName}\``);
  lines.push('');
  lines.push(`Partitioned by **${partitionBy}**`);
  lines.push('');
  lines.push(`- Partitions: **${rows.length}** (${active.length} active, ${readOnly.length} read-only)`);
  lines.push(`- Total rows: **${totalRows.toLocaleString()}**`);
  lines.push(`- Total size: **${formatBytes(totalSize)}**`);
  lines.push(`- Native: ${native.length} partitions, ${formatBytes(nativeSize)}`);
  lines.push(`- Parquet: ${parquet.length} partitions, ${formatBytes(parquetSize)}`);
  lines.push(`- First partition: \`${first?.name ?? '—'}\` (${first?.minTimestamp ?? '—'})`);
  lines.push(`- Last partition:  \`${last?.name ?? '—'}\` (${last?.maxTimestamp ?? '—'})`);
  return lines.join('\n');
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
  return `${(bytes / 1024 / 1024 / 1024).toFixed(2)} GB`;
}
