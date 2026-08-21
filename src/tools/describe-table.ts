/**
 * Describe Table tool — one-stop description for a QuestDB table or materialized view
 */

import { generateTableDescription } from '../descriptions/generator.js';

interface DescribeTableToolInput {
  table: string;
  with_time_range?: boolean;
  with_symbol_stats?: boolean;
}

export async function executeDescribeTableTool(
  input: DescribeTableToolInput
): Promise<{ content: Array<{ type: 'text'; text: string }>; isError?: boolean }> {
  try {
    const description = await generateTableDescription(input.table, {
      withTimeRange: input.with_time_range,
      withSymbolStats: input.with_symbol_stats,
    });
    return { content: [{ type: 'text', text: description }] };
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unknown error';
    return {
      content: [{ type: 'text', text: `Error describing table: ${message}` }],
      isError: true,
    };
  }
}
