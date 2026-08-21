/**
 * Schema introspection for QuestDB
 *
 * QuestDB exposes its catalog through SQL system functions rather than pg_catalog:
 *   - tables()                       — table list with designated timestamp, partitioning, WAL flag, dedup
 *   - table_columns('<table>')       — column metadata including SYMBOL config and upsertKey membership
 *   - wal_tables()                   — WAL apply state per table
 *   - table_partitions('<table>')    — per-partition metadata (consumed by tools, not cached here)
 *   - materialized_views()           — QuestDB 8.x+; gracefully degrades on older versions
 */

import { rawQuery } from './client.js';
import { quoteSqlString } from './sql-safety.js';
import { getConfig } from '../config.js';
import {
  TableInfo,
  ColumnInfo,
  MaterializedViewInfo,
  SchemaMetadata,
} from '../types/index.js';

let cachedSchema: SchemaMetadata | null = null;
let lastRefreshTime = 0;

interface RawTableRow {
  table_name: string;
  designatedTimestamp: string | null;
  partitionBy: string | null;
  walEnabled: boolean | null;
  dedup: boolean | null;
}

interface RawColumnRow {
  column: string;
  type: string;
  indexed: boolean | null;
  symbolCached: boolean | null;
  symbolCapacity: number | null;
  designated: boolean | null;
  upsertKey: boolean | null;
}

async function loadTables(): Promise<TableInfo[]> {
  const tablesResult = await rawQuery<RawTableRow>(
    `SELECT table_name, designatedTimestamp, partitionBy, walEnabled, dedup FROM tables()`,
    undefined,
    { internal: true }
  );

  const tables: TableInfo[] = [];

  for (const row of tablesResult.rows) {
    const tableName = row.table_name;

    // table_columns() requires a STRING constant; bind parameters are
    // rejected even with `::string` casts. Inline the table name with
    // quoteSqlString for safety.
    const columnsResult = await rawQuery<RawColumnRow>(
      `SELECT "column", "type", indexed, symbolCached, symbolCapacity, designated, upsertKey FROM table_columns(${quoteSqlString(tableName)})`,
      undefined,
      { internal: true }
    ).catch((err) => {
      console.warn(`Failed to load columns for table "${tableName}": ${err}`);
      return null;
    });

    if (!columnsResult) continue;

    const columns: ColumnInfo[] = columnsResult.rows.map((c, idx) => ({
      columnName: c.column,
      dataType: c.type,
      isDesignatedTimestamp: !!c.designated,
      isIndexed: !!c.indexed,
      symbolCapacity: c.type === 'SYMBOL' ? c.symbolCapacity : null,
      symbolCached: c.type === 'SYMBOL' ? c.symbolCached : null,
      ordinalPosition: idx + 1,
    }));

    const dedupKeys = columnsResult.rows
      .filter((c) => c.upsertKey)
      .map((c) => c.column);

    tables.push({
      tableName,
      designatedTimestamp: row.designatedTimestamp,
      partitionBy: row.partitionBy ?? 'NONE',
      walEnabled: !!row.walEnabled,
      dedupEnabled: !!row.dedup,
      dedupKeys,
      columns,
    });
  }

  return tables;
}

async function loadMaterializedViews(): Promise<MaterializedViewInfo[]> {
  try {
    const result = await rawQuery<{
      view_name: string;
      base_table_name: string;
      refresh_type: string;
      last_refresh_timestamp: string | null;
      view_sql: string;
    }>(
      `SELECT view_name, base_table_name, refresh_type, last_refresh_timestamp, view_sql FROM materialized_views()`,
      undefined,
      { internal: true }
    );

    return result.rows.map((r) => ({
      viewName: r.view_name,
      baseTableName: r.base_table_name,
      refreshType: r.refresh_type,
      lastRefreshTimestamp: r.last_refresh_timestamp,
      definition: r.view_sql,
    }));
  } catch {
    // QuestDB < 8.x does not expose materialized_views(). Surface as empty list.
    return [];
  }
}

async function loadSchema(): Promise<SchemaMetadata> {
  const [tables, materializedViews] = await Promise.all([
    loadTables(),
    loadMaterializedViews(),
  ]);

  return {
    tables,
    materializedViews,
    lastRefreshed: new Date(),
  };
}

export async function getSchemaMetadata(): Promise<SchemaMetadata> {
  const config = getConfig();
  const now = Date.now();

  if (cachedSchema && now - lastRefreshTime < config.schemaRefreshIntervalMs) {
    return cachedSchema;
  }

  cachedSchema = await loadSchema();
  lastRefreshTime = now;
  return cachedSchema;
}

export interface RefreshSummary {
  tables: number;
  materializedViews: number;
  walTables: number;
  totalColumns: number;
}

export async function forceRefreshSchema(): Promise<RefreshSummary> {
  cachedSchema = await loadSchema();
  lastRefreshTime = Date.now();

  return {
    tables: cachedSchema.tables.length,
    materializedViews: cachedSchema.materializedViews.length,
    walTables: cachedSchema.tables.filter((t) => t.walEnabled).length,
    totalColumns: cachedSchema.tables.reduce((acc, t) => acc + t.columns.length, 0),
  };
}

export async function getTable(name: string): Promise<TableInfo | null> {
  const schema = await getSchemaMetadata();
  const hit = schema.tables.find((t) => t.tableName.toLowerCase() === name.toLowerCase());
  if (hit) return hit;

  // Auto-refresh once on miss — handles the "DDL ran out-of-band, cache is stale" case
  // without requiring the agent to know about refresh_schema.
  cachedSchema = await loadSchema();
  lastRefreshTime = Date.now();
  return (
    cachedSchema.tables.find((t) => t.tableName.toLowerCase() === name.toLowerCase()) ?? null
  );
}

export async function getMaterializedView(name: string): Promise<MaterializedViewInfo | null> {
  const schema = await getSchemaMetadata();
  return (
    schema.materializedViews.find(
      (v) => v.viewName.toLowerCase() === name.toLowerCase()
    ) ?? null
  );
}
