/**
 * Server Info tool — QuestDB version, build hash, edition, uptime
 *
 * Surfaces the information an agent needs to know which features are available
 * (materialized views require 8.x, parquet conversion requires recent 8.x, etc.)
 * without trial-and-error.
 */

import { rawQuery } from '../database/client.js';
import { getSchemaMetadata } from '../database/schema-loader.js';

export async function executeServerInfoTool(
  _input: Record<string, never>
): Promise<{ content: Array<{ type: 'text'; text: string }>; isError?: boolean }> {
  try {
    const lines: string[] = [];
    lines.push('# QuestDB Server');
    lines.push('');

    const version = await fetchScalar('SELECT pg_catalog.version() AS v');
    if (version) lines.push(`- Version string: \`${version}\``);

    const build = await rawQuery<Record<string, unknown>>(`SELECT * FROM build()`, undefined, { internal: true }).catch(() => null);
    if (build && build.rows[0]) {
      const row = build.rows[0];
      for (const [k, v] of Object.entries(row)) {
        if (v !== null && v !== undefined && String(v).length > 0) {
          lines.push(`- ${k}: \`${String(v)}\``);
        }
      }
    }

    const mvSupported = await checkFunctionExists('materialized_views');
    const queryActivitySupported = await checkFunctionExists('query_activity');
    lines.push('');
    lines.push('## Feature Detection');
    lines.push(`- \`materialized_views()\`: ${mvSupported ? 'available' : 'not available (requires QuestDB 8.x)'}`);
    lines.push(`- \`query_activity()\`: ${queryActivitySupported ? 'available' : 'not available'}`);

    const schema = await getSchemaMetadata();
    lines.push('');
    lines.push('## Schema Cache');
    lines.push(`- Tables loaded: ${schema.tables.length}`);
    lines.push(`- Materialized views loaded: ${schema.materializedViews.length}`);
    lines.push(`- Last refreshed: ${schema.lastRefreshed.toISOString()}`);

    return { content: [{ type: 'text', text: lines.join('\n') }] };
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unknown error';
    return {
      content: [{ type: 'text', text: `Error getting server info: ${message}` }],
      isError: true,
    };
  }
}

async function fetchScalar(sql: string): Promise<string | null> {
  const result = await rawQuery<Record<string, unknown>>(sql, undefined, { internal: true }).catch(() => null);
  if (!result || result.rows.length === 0) return null;
  const first = result.rows[0];
  const value = Object.values(first)[0];
  return value == null ? null : String(value);
}

async function checkFunctionExists(name: string): Promise<boolean> {
  const result = await rawQuery(`SELECT * FROM ${name}() LIMIT 0`, undefined, { internal: true }).catch(() => null);
  return result !== null;
}
