/**
 * Refresh Schema tool — force the MCP server's metadata cache to reload from QuestDB
 */

import { forceRefreshSchema } from '../database/schema-loader.js';

export async function executeRefreshSchemaTool(
  _input: Record<string, never>
): Promise<{ content: Array<{ type: 'text'; text: string }>; isError?: boolean }> {
  try {
    const startTime = Date.now();
    const summary = await forceRefreshSchema();
    const elapsed = Date.now() - startTime;

    const lines: string[] = [
      '# Schema Refresh Complete',
      '',
      `Refresh time: ${elapsed}ms`,
      '',
      '## Summary',
      `- **Tables**: ${summary.tables}`,
      `- **WAL-enabled tables**: ${summary.walTables}`,
      `- **Materialized views**: ${summary.materializedViews}`,
      `- **Total columns**: ${summary.totalColumns}`,
    ];

    return { content: [{ type: 'text', text: lines.join('\n') }] };
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unknown error';
    return {
      content: [{ type: 'text', text: `Error refreshing schema: ${message}` }],
      isError: true,
    };
  }
}
