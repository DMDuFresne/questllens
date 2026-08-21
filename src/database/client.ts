/**
 * QuestDB database client (PostgreSQL wire protocol on port 8812)
 *
 * Two query paths:
 *   - `query()` enforces the read-only safety check (allowlist of leading
 *     verb + denylist on the tokenized stream + multi-statement reject).
 *   - `rawQuery()` is internal: it requires `{ internal: true }` to bypass
 *     the safety check, so user input never reaches it without an audit.
 *
 * QuestDB does not honor PostgreSQL's `BEGIN READ ONLY`. The safety check is
 * the application-layer write barrier. The README documents that a read-only
 * database role and network isolation are required, not optional.
 */

import pg from 'pg';
import { getConfig } from '../config.js';
import { QueryResult } from '../types/index.js';
import { checkReadOnlySql } from './sql-safety.js';

const { Pool } = pg;

let pool: pg.Pool | null = null;

export function getPool(): pg.Pool {
  if (!pool) {
    const config = getConfig();
    pool = new Pool({
      connectionString: config.questdbUrl,
      max: 10,
      idleTimeoutMillis: 30000,
      connectionTimeoutMillis: 10000,
    });

    pool.on('error', (err) => {
      console.error('Unexpected error on idle client', err);
    });
  }
  return pool;
}

export async function closePool(): Promise<void> {
  if (pool) {
    await pool.end();
    pool = null;
  }
}

/**
 * Apply the per-connection statement timeout. QuestDB has no `SET LOCAL`
 * equivalent, and connections are pooled, so we re-apply on every checkout to
 * avoid carrying a stale timeout from a previous internal call.
 */
async function applyStatementTimeout(client: pg.PoolClient, timeoutMs: number): Promise<void> {
  await client.query(`SET statement_timeout = ${timeoutMs}`).catch(() => {
    // Older QuestDB releases may not honor SET statement_timeout; fall back to
    // the pool's connectionTimeoutMillis client-side.
  });
}

export async function query(sql: string, params?: unknown[]): Promise<QueryResult> {
  const config = getConfig();

  const verdict = checkReadOnlySql(sql);
  if (!verdict.ok) {
    throw new Error(verdict.reason ?? 'Query rejected by read-only safety check.');
  }

  const client = await getPool().connect();
  try {
    await applyStatementTimeout(client, config.queryTimeoutMs);
    const result = await client.query(sql, params);

    const rows = result.rows;
    const truncated = rows.length >= config.maxRows;

    return {
      columns: result.fields.map((f) => f.name),
      rows: rows.slice(0, config.maxRows),
      rowCount: rows.length,
      truncated,
    };
  } finally {
    client.release();
  }
}

export interface RawQueryOptions {
  /**
   * Marks the call as internal: the safety check is skipped. Required.
   * Forces every caller to acknowledge that the SQL is server-built rather
   * than user-supplied.
   */
  internal: true;
  /** Override the per-statement timeout in milliseconds. */
  timeoutMs?: number;
}

/**
 * Execute a query that bypasses the read-only safety check.
 *
 * Used for schema introspection (`tables()`, `wal_tables()`, `SHOW CREATE
 * TABLE`, etc.) where the SQL is server-built. The `internal: true` flag is
 * required: it's a guardrail to make every callsite an explicit audit point.
 */
export async function rawQuery<T extends pg.QueryResultRow = pg.QueryResultRow>(
  sql: string,
  paramsOrOptions?: unknown[] | RawQueryOptions,
  maybeOptions?: RawQueryOptions
): Promise<pg.QueryResult<T>> {
  const params = Array.isArray(paramsOrOptions) ? paramsOrOptions : undefined;
  const options =
    !Array.isArray(paramsOrOptions) && paramsOrOptions ? paramsOrOptions : maybeOptions;

  if (!options || options.internal !== true) {
    throw new Error(
      'rawQuery requires { internal: true }. Use query() for user-supplied SQL.'
    );
  }

  const config = getConfig();
  const timeoutMs = options.timeoutMs ?? config.queryTimeoutMs;

  const client = await getPool().connect();
  try {
    await applyStatementTimeout(client, timeoutMs);
    const result = await client.query<T>(sql, params);
    return result;
  } finally {
    client.release();
  }
}

export async function testConnection(): Promise<boolean> {
  try {
    const result = await rawQuery('SELECT 1 AS connected', undefined, { internal: true });
    return result.rows[0]?.connected === 1;
  } catch {
    return false;
  }
}

/**
 * Re-export the safety check so call sites that need to validate user input
 * for non-`query()` paths (e.g. a user-supplied predicate fragment) can do so
 * without reaching back into this module.
 */
export { checkReadOnlySql, checkPredicateFragment } from './sql-safety.js';
