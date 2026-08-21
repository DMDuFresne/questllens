/**
 * Get Sample Data tool — return N rows from a QuestDB table
 *
 * If `latest` is true and the table has a designated timestamp, returns the most
 * recent rows by timestamp. The optional `columns` projection avoids dragging
 * wide tables through markdown; the optional `where` clause is run through the
 * same keyword scanner that protects `query`.
 */

import { query as executeQuery, checkPredicateFragment } from '../database/client.js';
import { getTable } from '../database/schema-loader.js';
import { quoteIdent } from './_util.js';

interface GetSampleDataToolInput {
  table: string;
  limit: number;
  latest?: boolean;
  columns?: string[];
  where?: string;
}

export async function executeGetSampleDataTool(
  input: GetSampleDataToolInput
): Promise<{ content: Array<{ type: 'text'; text: string }>; isError?: boolean }> {
  try {
    const table = await getTable(input.table);
    if (!table) {
      return {
        content: [{ type: 'text', text: `Table \`${input.table}\` not found.` }],
        isError: true,
      };
    }

    const limit = Math.max(1, Math.min(20, input.limit ?? 5));

    let projection = '*';
    if (input.columns && input.columns.length > 0) {
      const known = new Set(table.columns.map((c) => c.columnName.toLowerCase()));
      const unknown = input.columns.filter((c) => !known.has(c.toLowerCase()));
      if (unknown.length > 0) {
        return {
          content: [{ type: 'text', text: `Unknown column(s): ${unknown.join(', ')}` }],
          isError: true,
        };
      }
      projection = input.columns.map((c) => quoteIdent(c)).join(', ');
    }

    let whereClause = '';
    if (input.where && input.where.trim()) {
      const verdict = checkPredicateFragment(input.where);
      if (!verdict.ok) {
        return {
          content: [{ type: 'text', text: `Predicate rejected: ${verdict.reason}` }],
          isError: true,
        };
      }
      whereClause = ` WHERE ${input.where}`;
    }

    let orderClause = '';
    if (input.latest && table.designatedTimestamp) {
      orderClause = ` ORDER BY ${quoteIdent(table.designatedTimestamp)} DESC`;
    }

    const sql = `SELECT ${projection} FROM ${quoteIdent(table.tableName)}${whereClause}${orderClause} LIMIT ${limit}`;
    const result = await executeQuery(sql);

    if (result.rows.length === 0) {
      return { content: [{ type: 'text', text: 'No rows matched.' }] };
    }

    const lines: string[] = [];
    lines.push('| ' + result.columns.join(' | ') + ' |');
    lines.push('|' + result.columns.map(() => '---').join('|') + '|');
    for (const row of result.rows) {
      const cells = result.columns.map((c) => {
        const v = row[c];
        if (v === null || v === undefined) return 'NULL';
        const s = typeof v === 'object' ? JSON.stringify(v) : String(v);
        return s.replace(/\|/g, '\\|').replace(/\n/g, ' ');
      });
      lines.push('| ' + cells.join(' | ') + ' |');
    }
    lines.push('');
    lines.push(`*${result.rowCount} row(s) from \`${table.tableName}\`*`);

    return { content: [{ type: 'text', text: lines.join('\n') }] };
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unknown error';
    return {
      content: [{ type: 'text', text: `Error sampling data: ${message}` }],
      isError: true,
    };
  }
}
