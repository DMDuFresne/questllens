/**
 * Get WAL Status tool — sequencer/writer txn, apply lag, suspended state
 *
 * Sourced from QuestDB's `wal_tables()` system function. Highlights tables
 * where the writer is falling behind the sequencer, or has been suspended
 * because of an apply error.
 */

import { rawQuery } from '../database/client.js';

interface WalRow {
  name: string;
  suspended: boolean | null;
  writerTxn: number;
  writerLagTxn: number;
  sequencerTxn: number;
}

export async function executeGetWalStatusTool(
  _input: Record<string, never>
): Promise<{ content: Array<{ type: 'text'; text: string }>; isError?: boolean }> {
  try {
    const result = await rawQuery<WalRow>(`SELECT * FROM wal_tables()`, undefined, { internal: true });

    if (result.rows.length === 0) {
      return {
        content: [
          {
            type: 'text',
            text: 'No WAL-enabled tables found. WAL became the default in QuestDB 7.4 — older tables may still use the legacy non-WAL writer.',
          },
        ],
      };
    }

    const lines: string[] = [];
    lines.push('# WAL Status');
    lines.push('');
    lines.push('| Table | Suspended | Sequencer Txn | Writer Txn | Lag |');
    lines.push('|---|---|---|---|---|');

    let suspendedCount = 0;
    let laggingCount = 0;

    for (const r of result.rows) {
      const lag = Number(r.writerLagTxn ?? 0);
      if (r.suspended) suspendedCount++;
      if (lag > 0) laggingCount++;

      const suspendedCell = r.suspended ? '⚠️ yes' : '';
      const lagCell = lag > 0 ? `⚠️ ${lag}` : '0';

      lines.push(
        `| ${r.name} | ${suspendedCell} | ${r.sequencerTxn} | ${r.writerTxn} | ${lagCell} |`
      );
    }

    lines.push('');
    lines.push(`**${result.rows.length}** WAL table(s) · **${suspendedCount}** suspended · **${laggingCount}** lagging`);

    return { content: [{ type: 'text', text: lines.join('\n') }] };
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unknown error';
    return {
      content: [{ type: 'text', text: `Error getting WAL status: ${message}` }],
      isError: true,
    };
  }
}
