/**
 * List Tables tool — list all QuestDB tables with their time-series anchor and storage layout
 */

import { generateTableListDescription } from '../descriptions/generator.js';

export async function executeListTablesTool(
  _input: Record<string, never>
): Promise<{ content: Array<{ type: 'text'; text: string }>; isError?: boolean }> {
  try {
    const description = await generateTableListDescription();
    return { content: [{ type: 'text', text: description }] };
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unknown error';
    return {
      content: [{ type: 'text', text: `Error listing tables: ${message}` }],
      isError: true,
    };
  }
}
