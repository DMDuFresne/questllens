/**
 * Search Columns tool — find columns by name pattern across all QuestDB tables
 */

import { getSchemaMetadata } from '../database/schema-loader.js';

interface SearchColumnsToolInput {
  pattern: string;
}

export async function executeSearchColumnsTool(
  input: SearchColumnsToolInput
): Promise<{ content: Array<{ type: 'text'; text: string }>; isError?: boolean }> {
  try {
    const schema = await getSchemaMetadata();
    const needle = input.pattern.toLowerCase();

    const matches: Array<{ table: string; column: string; type: string; designated: boolean }> = [];

    for (const table of schema.tables) {
      for (const col of table.columns) {
        if (col.columnName.toLowerCase().includes(needle)) {
          matches.push({
            table: table.tableName,
            column: col.columnName,
            type: col.dataType,
            designated: col.isDesignatedTimestamp,
          });
        }
      }
    }

    if (matches.length === 0) {
      return {
        content: [{ type: 'text', text: `No columns matching "${input.pattern}".` }],
      };
    }

    const lines: string[] = [];
    lines.push(`# Columns matching "${input.pattern}"`);
    lines.push('');
    lines.push('| Table | Column | Type | Designated TS |');
    lines.push('|---|---|---|---|');
    for (const m of matches) {
      lines.push(`| ${m.table} | ${m.column} | ${m.type} | ${m.designated ? 'yes' : ''} |`);
    }
    lines.push('');
    lines.push(`*${matches.length} match(es) across ${new Set(matches.map((m) => m.table)).size} table(s)*`);

    return { content: [{ type: 'text', text: lines.join('\n') }] };
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unknown error';
    return {
      content: [{ type: 'text', text: `Error searching columns: ${message}` }],
      isError: true,
    };
  }
}
