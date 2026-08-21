/**
 * Get Create Table tool — return round-trippable DDL for a table or materialized view
 *
 * QuestDB exposes the original DDL via `SHOW CREATE TABLE` (and
 * `SHOW CREATE MATERIALIZED VIEW` on 8.x). Useful when an agent needs to
 * mirror a schema in code, diff against a desired state, or recreate
 * a table elsewhere.
 */

import { rawQuery } from '../database/client.js';
import { getTable, getMaterializedView } from '../database/schema-loader.js';
import { quoteIdent } from './_util.js';

interface GetCreateTableToolInput {
  table: string;
}

export async function executeGetCreateTableTool(
  input: GetCreateTableToolInput
): Promise<{ content: Array<{ type: 'text'; text: string }>; isError?: boolean }> {
  try {
    const table = await getTable(input.table);
    const mv = table ? null : await getMaterializedView(input.table);

    if (!table && !mv) {
      return {
        content: [{ type: 'text', text: `Table or materialized view \`${input.table}\` not found.` }],
        isError: true,
      };
    }

    const canonical = (table?.tableName ?? mv!.viewName);
    const ident = quoteIdent(canonical);
    const showSql = mv
      ? `SHOW CREATE MATERIALIZED VIEW ${ident}`
      : `SHOW CREATE TABLE ${ident}`;

    const result = await rawQuery<Record<string, unknown>>(showSql, undefined, { internal: true });
    if (result.rows.length === 0) {
      return { content: [{ type: 'text', text: `No DDL returned for \`${canonical}\`.` }] };
    }

    const ddl = result.rows
      .map((r) => {
        const value = Object.values(r)[0];
        return value == null ? '' : String(value);
      })
      .join('\n');

    return {
      content: [{ type: 'text', text: '```sql\n' + ddl + '\n```' }],
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unknown error';
    return {
      content: [{ type: 'text', text: `Error fetching DDL: ${message}` }],
      isError: true,
    };
  }
}
