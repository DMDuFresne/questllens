/**
 * Get Table Params tool — per-table ingestion knobs
 *
 * Reads from QuestDB's `tables()` system function, which exposes per-table
 * parameters that govern out-of-order tolerance, commit lag, retention TTL,
 * and dedup state. Critical for diagnosing ingestion lag and o3 behavior.
 *
 * Available columns vary by QuestDB version; we project everything and let
 * the markdown output reflect what the server returned.
 */

import { rawQuery } from '../database/client.js';
import { getTable } from '../database/schema-loader.js';

interface GetTableParamsToolInput {
  table: string;
}

const PARAM_KEYS_OF_INTEREST = [
  'maxUncommittedRows',
  'o3MaxLag',
  'commitLag',
  'ttlValue',
  'ttlUnit',
  'walEnabled',
  'dedup',
  'partitionBy',
  'designatedTimestamp',
  'directoryName',
];

export async function executeGetTableParamsTool(
  input: GetTableParamsToolInput
): Promise<{ content: Array<{ type: 'text'; text: string }>; isError?: boolean }> {
  try {
    const table = await getTable(input.table);
    if (!table) {
      return {
        content: [{ type: 'text', text: `Table \`${input.table}\` not found.` }],
        isError: true,
      };
    }

    const result = await rawQuery<Record<string, unknown>>(
      `SELECT * FROM tables() WHERE table_name = $1`,
      [table.tableName],
      { internal: true }
    );

    if (result.rows.length === 0) {
      return {
        content: [{ type: 'text', text: `No metadata row found for \`${table.tableName}\`.` }],
      };
    }

    const row = result.rows[0];
    const lines: string[] = [];
    lines.push(`# Table Params — \`${table.tableName}\``);
    lines.push('');

    const known = new Set(PARAM_KEYS_OF_INTEREST.map((k) => k.toLowerCase()));
    const orderedKeys = [
      ...PARAM_KEYS_OF_INTEREST.filter((k) =>
        Object.keys(row).some((rk) => rk.toLowerCase() === k.toLowerCase())
      ),
      ...Object.keys(row).filter((k) => !known.has(k.toLowerCase())),
    ];

    for (const key of orderedKeys) {
      const actualKey = Object.keys(row).find((rk) => rk.toLowerCase() === key.toLowerCase());
      if (!actualKey) continue;
      const value = row[actualKey];
      lines.push(`- **${actualKey}**: ${formatValue(value)}`);
    }

    return { content: [{ type: 'text', text: lines.join('\n') }] };
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unknown error';
    return {
      content: [{ type: 'text', text: `Error getting table params: ${message}` }],
      isError: true,
    };
  }
}

function formatValue(value: unknown): string {
  if (value === null || value === undefined) return '_null_';
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (typeof value === 'number') return String(value);
  return `\`${String(value)}\``;
}
