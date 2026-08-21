/**
 * Description generator
 * Combines static base descriptions with domain context loaded from config.
 */

import { getSchemaMetadata, getTable, getMaterializedView } from '../database/schema-loader.js';
import { rawQuery } from '../database/client.js';
import { getConfig } from '../config.js';
import { TableInfo } from '../types/index.js';
import { QUERY_TOOL_DESCRIPTION, DOMAIN_CONCEPTS } from './static.js';
import { quoteIdent } from '../tools/_util.js';

let cachedDomainContext: string | null = null;

export function getDomainContext(): string {
  if (cachedDomainContext === null) {
    const config = getConfig();
    cachedDomainContext = config.domainContext || '';
  }
  return cachedDomainContext;
}

function withDomainContext(base: string): string {
  const domain = getDomainContext();
  if (domain) return `${domain}\n\n${base}`;
  if (DOMAIN_CONCEPTS) return `${DOMAIN_CONCEPTS}\n\n${base}`;
  return base;
}

export function getQueryToolDescription(): string {
  return withDomainContext(QUERY_TOOL_DESCRIPTION);
}

export function getListTablesToolDescription(): string {
  return withDomainContext(
    `List every table in the QuestDB instance with its time-series anchor and storage layout.

For each table you get:
- Designated timestamp column (the partition key for time-series queries)
- Partition unit (NONE / HOUR / DAY / WEEK / MONTH / YEAR)
- WAL enabled flag
- Deduplication state and UPSERT KEYS columns
- Column count

Use this first to orient yourself before writing queries.`
  );
}

export function getDescribeTableToolDescription(): string {
  return withDomainContext(
    `One-stop description of a QuestDB table or materialized view. Always returns: columns with types, designated timestamp, partition unit, WAL state, dedup keys, SYMBOL capacity per column.

Optional flags expand the output:
- \`with_time_range=true\` — runs min/max/count on the designated timestamp (one cheap aggregate scan)
- \`with_symbol_stats=true\` — distinct counts for every SYMBOL column (warns if approaching capacity; one full scan per symbol column, can be slow)

For materialized views, also returns the underlying SQL definition. Use \`get_create_table\` if you want round-trippable DDL instead.`
  );
}

export function formatColumnInfo(table: TableInfo): string {
  const lines: string[] = [];

  for (const col of table.columns) {
    let line = `  - ${col.columnName}: ${col.dataType}`;

    const modifiers: string[] = [];
    if (col.isDesignatedTimestamp) modifiers.push('DESIGNATED TIMESTAMP');
    if (col.isIndexed) modifiers.push('INDEXED');
    if (col.dataType === 'SYMBOL' && col.symbolCapacity !== null) {
      modifiers.push(
        `SYMBOL capacity=${col.symbolCapacity}${col.symbolCached ? ', cached' : ', uncached'}`
      );
    }

    if (modifiers.length > 0) {
      line += ` [${modifiers.join(', ')}]`;
    }

    lines.push(line);
  }

  return lines.join('\n');
}

export async function generateTableListDescription(): Promise<string> {
  const schema = await getSchemaMetadata();

  const lines: string[] = [];
  lines.push('# QuestDB Tables');
  lines.push('');

  if (schema.tables.length === 0) {
    lines.push('*No tables found.*');
    return lines.join('\n');
  }

  for (const table of schema.tables) {
    const ts = table.designatedTimestamp ?? '_none_';
    const dedup = table.dedupEnabled
      ? ` · dedup on (${table.dedupKeys.join(', ')})`
      : '';
    const wal = table.walEnabled ? ' · WAL' : '';
    lines.push(
      `- **${table.tableName}** — ts: \`${ts}\`, partition: ${table.partitionBy}${wal}${dedup}, ${table.columns.length} cols`
    );
  }

  if (schema.materializedViews.length > 0) {
    lines.push('');
    lines.push('## Materialized Views');
    for (const mv of schema.materializedViews) {
      lines.push(`- **${mv.viewName}** ← ${mv.baseTableName} (${mv.refreshType})`);
    }
  }

  return lines.join('\n');
}

export interface DescribeTableOptions {
  withTimeRange?: boolean;
  withSymbolStats?: boolean;
}

export async function generateTableDescription(
  tableName: string,
  opts: DescribeTableOptions = {}
): Promise<string> {
  const table = await getTable(tableName);

  if (!table) {
    const mv = await getMaterializedView(tableName);
    if (mv) return formatMaterializedView(mv);
    return `Table \`${tableName}\` not found.`;
  }

  const lines: string[] = [];

  lines.push(`# ${table.tableName}`);
  lines.push('');
  lines.push(`- Designated timestamp: \`${table.designatedTimestamp ?? '_none_'}\``);
  lines.push(`- Partition by: ${table.partitionBy}`);
  lines.push(`- WAL enabled: ${table.walEnabled ? 'yes' : 'no'}`);
  lines.push(
    `- Deduplication: ${
      table.dedupEnabled ? `yes (UPSERT KEYS: ${table.dedupKeys.join(', ')})` : 'no'
    }`
  );

  if (opts.withTimeRange && table.designatedTimestamp) {
    const range = await fetchTimeRange(table).catch(() => null);
    if (range) {
      lines.push(`- Earliest \`${table.designatedTimestamp}\`: ${range.min ?? '—'}`);
      lines.push(`- Latest   \`${table.designatedTimestamp}\`: ${range.max ?? '—'}`);
      lines.push(`- Total rows: ${range.total.toLocaleString()}`);
    }
  }

  lines.push('');
  lines.push('## Columns');
  lines.push(formatColumnInfo(table));

  if (opts.withSymbolStats) {
    const symbolBlock = await formatSymbolStats(table).catch(() => null);
    if (symbolBlock) {
      lines.push('');
      lines.push(symbolBlock);
    }
  }

  return lines.join('\n');
}

interface MaterializedViewSummary {
  viewName: string;
  baseTableName: string;
  refreshType: string;
  lastRefreshTimestamp: string | null;
  definition: string;
}

function formatMaterializedView(mv: MaterializedViewSummary): string {
  const lines: string[] = [];
  lines.push(`# ${mv.viewName} (materialized view)`);
  lines.push('');
  lines.push(`- Base table: \`${mv.baseTableName}\``);
  lines.push(`- Refresh type: ${mv.refreshType}`);
  lines.push(`- Last refresh: ${mv.lastRefreshTimestamp ?? '—'}`);
  lines.push('');
  lines.push('## Definition');
  lines.push('```sql');
  lines.push(mv.definition);
  lines.push('```');
  return lines.join('\n');
}

async function fetchTimeRange(
  table: TableInfo
): Promise<{ min: string | null; max: string | null; total: number }> {
  const ident = quoteIdent(table.tableName);
  const tsIdent = quoteIdent(table.designatedTimestamp!);
  const result = await rawQuery<{ min_ts: string | null; max_ts: string | null; total: number }>(
    `SELECT min(${tsIdent}) AS min_ts, max(${tsIdent}) AS max_ts, count() AS total FROM ${ident}`,
    undefined,
    { internal: true }
  );
  const row = result.rows[0];
  return {
    min: row?.min_ts ?? null,
    max: row?.max_ts ?? null,
    total: Number(row?.total ?? 0),
  };
}

async function formatSymbolStats(table: TableInfo): Promise<string | null> {
  const symbolColumns = table.columns.filter((c) => c.dataType === 'SYMBOL');
  if (symbolColumns.length === 0) return null;

  const ident = quoteIdent(table.tableName);
  const projections = symbolColumns
    .map((c, i) => `count_distinct(${quoteIdent(c.columnName)}) AS d${i}`)
    .join(', ');
  const result = await rawQuery<Record<string, number>>(
    `SELECT ${projections} FROM ${ident}`,
    undefined,
    { internal: true }
  );
  const row = result.rows[0] ?? {};

  const lines: string[] = [];
  lines.push('## Symbol Stats');
  lines.push('');
  lines.push('| Column | Distinct | Capacity | Cached | Indexed | Status |');
  lines.push('|---|---|---|---|---|---|');

  symbolColumns.forEach((col, i) => {
    const distinctCount = Number(row[`d${i}`] ?? 0);
    const capacity = col.symbolCapacity ?? 0;
    let status = 'ok';
    if (capacity > 0 && distinctCount > capacity) {
      status = `⚠️ over capacity (${distinctCount} > ${capacity})`;
    } else if (capacity > 0 && distinctCount > capacity * 0.9) {
      status = '⚠️ near capacity';
    }
    lines.push(
      `| ${col.columnName} | ${distinctCount.toLocaleString()} | ${capacity.toLocaleString()} | ${col.symbolCached ? 'yes' : 'no'} | ${col.isIndexed ? 'yes' : 'no'} | ${status} |`
    );
  });

  return lines.join('\n');
}
