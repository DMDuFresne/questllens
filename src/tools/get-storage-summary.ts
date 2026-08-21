/**
 * Get Storage Summary tool — top-N tables by disk size
 *
 * Aggregates `table_partitions()` across every table in the cached schema and
 * returns the heaviest tables with a parquet vs native breakdown. Saves the
 * agent from fanning out `get_partitions` per table to find disk hotspots.
 */

import { rawQuery } from '../database/client.js';
import { quoteSqlString } from '../database/sql-safety.js';
import { getSchemaMetadata } from '../database/schema-loader.js';

interface GetStorageSummaryToolInput {
  top_n?: number;
}

interface PartitionRow {
  numRows: number;
  diskSize: number;
  isParquet: boolean | null;
  active: boolean | null;
}

interface TableTotals {
  table: string;
  partitions: number;
  rows: number;
  bytes: number;
  parquetBytes: number;
  nativeBytes: number;
  activePartitions: number;
}

export async function executeGetStorageSummaryTool(
  input: GetStorageSummaryToolInput
): Promise<{ content: Array<{ type: 'text'; text: string }>; isError?: boolean }> {
  try {
    const schema = await getSchemaMetadata();
    const topN = Math.max(1, Math.min(200, input.top_n ?? 20));

    const totals: TableTotals[] = [];

    for (const t of schema.tables) {
      if (t.partitionBy === 'NONE') {
        const sizeRow = await rawQuery<{ rows: number }>(
          `SELECT count() AS rows FROM "${t.tableName.replace(/"/g, '""')}"`,
          undefined,
          { internal: true }
        ).catch(() => null);
        totals.push({
          table: t.tableName,
          partitions: 0,
          rows: Number(sizeRow?.rows[0]?.rows ?? 0),
          bytes: 0,
          parquetBytes: 0,
          nativeBytes: 0,
          activePartitions: 0,
        });
        continue;
      }

      const result = await rawQuery<PartitionRow>(
        `SELECT numRows, diskSize, isParquet, active FROM table_partitions(${quoteSqlString(t.tableName)})`,
        undefined,
        { internal: true }
      ).catch(() => null);

      if (!result) continue;

      let rows = 0;
      let bytes = 0;
      let parquetBytes = 0;
      let nativeBytes = 0;
      let active = 0;

      for (const p of result.rows) {
        const r = Number(p.numRows ?? 0);
        const b = Number(p.diskSize ?? 0);
        rows += r;
        bytes += b;
        if (p.isParquet) parquetBytes += b;
        else nativeBytes += b;
        if (p.active) active += 1;
      }

      totals.push({
        table: t.tableName,
        partitions: result.rows.length,
        rows,
        bytes,
        parquetBytes,
        nativeBytes,
        activePartitions: active,
      });
    }

    totals.sort((a, b) => b.bytes - a.bytes);
    const ranked = totals.slice(0, topN);
    const grandBytes = totals.reduce((acc, t) => acc + t.bytes, 0);
    const grandRows = totals.reduce((acc, t) => acc + t.rows, 0);

    const lines: string[] = [];
    lines.push(`# Storage Summary — top ${ranked.length} tables`);
    lines.push('');
    lines.push(`Across **${totals.length}** tables: ${grandRows.toLocaleString()} rows · ${formatBytes(grandBytes)}`);
    lines.push('');
    lines.push('| Table | Partitions | Rows | Total | Native | Parquet |');
    lines.push('|---|---|---|---|---|---|');

    for (const t of ranked) {
      lines.push(
        `| ${t.table} | ${t.partitions.toLocaleString()} | ${t.rows.toLocaleString()} | ${formatBytes(t.bytes)} | ${formatBytes(t.nativeBytes)} | ${formatBytes(t.parquetBytes)} |`
      );
    }

    return { content: [{ type: 'text', text: lines.join('\n') }] };
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unknown error';
    return {
      content: [{ type: 'text', text: `Error getting storage summary: ${message}` }],
      isError: true,
    };
  }
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
  return `${(bytes / 1024 / 1024 / 1024).toFixed(2)} GB`;
}
