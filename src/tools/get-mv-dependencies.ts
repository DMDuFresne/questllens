/**
 * Get MV Dependencies tool — materialized view dependency graph
 *
 * Returns each materialized view with its base table and last refresh time.
 * If a `view` filter is provided, returns just that view; otherwise returns
 * the full graph plus a reverse index ("which views depend on table X?").
 *
 * Requires QuestDB 8.x — degrades to an empty result on older versions.
 */

import { getSchemaMetadata, getMaterializedView } from '../database/schema-loader.js';

interface GetMvDependenciesToolInput {
  view?: string;
}

export async function executeGetMvDependenciesTool(
  input: GetMvDependenciesToolInput
): Promise<{ content: Array<{ type: 'text'; text: string }>; isError?: boolean }> {
  try {
    if (input.view) {
      const mv = await getMaterializedView(input.view);
      if (!mv) {
        return {
          content: [{ type: 'text', text: `Materialized view \`${input.view}\` not found.` }],
          isError: true,
        };
      }
      const lines: string[] = [];
      lines.push(`# ${mv.viewName}`);
      lines.push('');
      lines.push(`- Base table: \`${mv.baseTableName}\``);
      lines.push(`- Refresh type: ${mv.refreshType}`);
      lines.push(`- Last refresh: ${mv.lastRefreshTimestamp ?? '—'}`);
      lines.push('');
      lines.push('## Definition');
      lines.push('```sql');
      lines.push(mv.definition);
      lines.push('```');
      return { content: [{ type: 'text', text: lines.join('\n') }] };
    }

    const schema = await getSchemaMetadata();
    if (schema.materializedViews.length === 0) {
      return {
        content: [
          {
            type: 'text',
            text: 'No materialized views found. Materialized views require QuestDB 8.x and the `materialized_views()` system function.',
          },
        ],
      };
    }

    const lines: string[] = [];
    lines.push('# Materialized View Dependencies');
    lines.push('');
    lines.push('| View | Base Table | Refresh Type | Last Refresh |');
    lines.push('|---|---|---|---|');
    for (const mv of schema.materializedViews) {
      lines.push(
        `| ${mv.viewName} | \`${mv.baseTableName}\` | ${mv.refreshType} | ${mv.lastRefreshTimestamp ?? '—'} |`
      );
    }

    const reverse = new Map<string, string[]>();
    for (const mv of schema.materializedViews) {
      const arr = reverse.get(mv.baseTableName) ?? [];
      arr.push(mv.viewName);
      reverse.set(mv.baseTableName, arr);
    }

    if (reverse.size > 0) {
      lines.push('');
      lines.push('## Tables With Dependent Views');
      lines.push('');
      for (const [base, views] of reverse) {
        lines.push(`- \`${base}\` → ${views.map((v) => `\`${v}\``).join(', ')}`);
      }
    }

    return { content: [{ type: 'text', text: lines.join('\n') }] };
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unknown error';
    return {
      content: [{ type: 'text', text: `Error getting MV dependencies: ${message}` }],
      isError: true,
    };
  }
}
