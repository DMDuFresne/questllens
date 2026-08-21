/**
 * Type definitions for the QuestDB MCP Server
 */

/**
 * Column information from QuestDB introspection
 *
 * Sourced from `table_columns('<table>')` and the `columns` SHOW endpoint.
 * QuestDB has no foreign keys; nullability rules differ from standard SQL.
 */
export interface ColumnInfo {
  columnName: string;
  dataType: string;          // INT, LONG, DOUBLE, SYMBOL, STRING, TIMESTAMP, …
  isDesignatedTimestamp: boolean;
  isIndexed: boolean;        // SYMBOL columns can carry an index
  // SYMBOL-specific metadata (null on non-symbol columns)
  symbolCapacity: number | null;
  symbolCached: boolean | null;
  ordinalPosition: number;
}

/**
 * Table information from QuestDB introspection
 *
 * Sourced from `tables()`. QuestDB has no views in the traditional sense —
 * materialized views are tracked separately via `materialized_views()`.
 */
export interface TableInfo {
  tableName: string;
  designatedTimestamp: string | null;  // Column name of the designated timestamp
  partitionBy: string;                  // 'NONE' | 'HOUR' | 'DAY' | 'WEEK' | 'MONTH' | 'YEAR'
  walEnabled: boolean;
  dedupEnabled: boolean;
  dedupKeys: string[];                  // UPSERT KEYS columns
  columns: ColumnInfo[];
  rowCount?: number;
}

/**
 * Materialized view information (QuestDB 8.x+)
 */
export interface MaterializedViewInfo {
  viewName: string;
  baseTableName: string;
  refreshType: string;
  lastRefreshTimestamp: string | null;
  definition: string;
}

/**
 * Partition information from `table_partitions('<table>')`
 */
export interface PartitionInfo {
  tableName: string;
  partitionName: string;
  minTimestamp: string | null;
  maxTimestamp: string | null;
  numRows: number;
  diskSize: number;          // bytes
  isAttached: boolean;
  isReadOnly: boolean;
  isActive: boolean;
}

/**
 * WAL status from `wal_tables()`
 */
export interface WalStatus {
  tableName: string;
  walEnabled: boolean;
  sequencerTxn: number;
  writerTxn: number;
  writerLagTxn: number;
  isSuspended: boolean;
}

/**
 * Complete schema metadata
 */
export interface SchemaMetadata {
  tables: TableInfo[];
  materializedViews: MaterializedViewInfo[];
  lastRefreshed: Date;
}

/**
 * Query result with metadata
 */
export interface QueryResult {
  columns: string[];
  rows: Record<string, unknown>[];
  rowCount: number;
  truncated: boolean;
}

/**
 * Tool execution result
 */
export interface ToolResult {
  success: boolean;
  data?: unknown;
  error?: string;
}

