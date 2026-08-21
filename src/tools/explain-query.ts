/**
 * Explain Query tool — return QuestDB's execution plan for a query
 */

import { rawQuery, checkReadOnlySql } from '../database/client.js';

interface ExplainQueryToolInput {
  sql: string;
}

export async function executeExplainQueryTool(
  input: ExplainQueryToolInput
): Promise<{ content: Array<{ type: 'text'; text: string }>; isError?: boolean }> {
  const verdict = checkReadOnlySql(input.sql);
  if (!verdict.ok) {
    return {
      content: [
        {
          type: 'text',
          text: `Cannot explain: ${verdict.reason}`,
        },
      ],
      isError: true,
    };
  }

  try {
    const result = await rawQuery<{ 'QUERY PLAN': string }>(
      `EXPLAIN ${input.sql}`,
      undefined,
      { internal: true }
    );
    const plan = result.rows.map((r) => r['QUERY PLAN']).join('\n');

    return {
      content: [{ type: 'text', text: '```\n' + plan + '\n```' }],
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unknown error';
    return {
      content: [{ type: 'text', text: `Error explaining query: ${message}` }],
      isError: true,
    };
  }
}
