/**
 * Get Ingestion Health tool — composite ingestion diagnostic
 *
 * One round-trip view of:
 *   - WAL apply lag and suspended state per table (from wal_tables())
 *   - Most recent designated-timestamp per table (from a min cost MAX scan
 *     against the latest partition only)
 *
 * Surfaces tables that are silently behind on ingest, plus tables whose latest
 * row is stale relative to wall-clock — both common ingest failure modes.
 */

import { rawQuery } from '../database/client.js';
import { getSchemaMetadata } from '../database/schema-loader.js';
import { quoteIdent } from './_util.js';

interface WalRow {
  name: string;
  suspended: boolean | null;
  writerTxn: number;
  writerLagTxn: number;
  sequencerTxn: number;
}

interface TableHealth {
  table: string;
  walEnabled: boolean;
  suspended: boolean;
  lag: number;
  sequencerTxn: number;
  writerTxn: number;
  latestTs: string | null;
  stalenessMs: number | null;
}

export async function executeGetIngestionHealthTool(
  _input: Record<string, never>
): Promise<{ content: Array<{ type: 'text'; text: string }>; isError?: boolean }> {
  try {
    const schema = await getSchemaMetadata();

    const walResult = await rawQuery<WalRow>(`SELECT * FROM wal_tables()`, undefined, { internal: true }).catch(() => null);
    const walByName = new Map<string, WalRow>();
    for (const row of walResult?.rows ?? []) {
      walByName.set(row.name, row);
    }

    const now = Date.now();
    const health: TableHealth[] = [];

    for (const t of schema.tables) {
      const wal = walByName.get(t.tableName);
      let latestTs: string | null = null;
      let stalenessMs: number | null = null;

      if (t.designatedTimestamp) {
        const result = await rawQuery<{ max_ts: string | null }>(
          `SELECT max(${quoteIdent(t.designatedTimestamp)}) AS max_ts FROM ${quoteIdent(t.tableName)}`,
          undefined,
          { internal: true }
        ).catch(() => null);
        const value = result?.rows[0]?.max_ts ?? null;
        if (value) {
          latestTs = value;
          const parsed = Date.parse(value);
          if (!Number.isNaN(parsed)) stalenessMs = now - parsed;
        }
      }

      health.push({
        table: t.tableName,
        walEnabled: t.walEnabled,
        suspended: !!wal?.suspended,
        lag: Number(wal?.writerLagTxn ?? 0),
        sequencerTxn: Number(wal?.sequencerTxn ?? 0),
        writerTxn: Number(wal?.writerTxn ?? 0),
        latestTs,
        stalenessMs,
      });
    }

    health.sort((a, b) => {
      if (a.suspended !== b.suspended) return a.suspended ? -1 : 1;
      if (a.lag !== b.lag) return b.lag - a.lag;
      return (b.stalenessMs ?? 0) - (a.stalenessMs ?? 0);
    });

    const suspended = health.filter((h) => h.suspended).length;
    const lagging = health.filter((h) => h.lag > 0).length;
    const noTs = health.filter((h) => h.latestTs == null && !h.walEnabled).length;

    const lines: string[] = [];
    lines.push('# Ingestion Health');
    lines.push('');
    lines.push(
      `Across **${health.length}** tables: **${suspended}** suspended · **${lagging}** lagging · **${noTs}** no designated timestamp`
    );
    lines.push('');
    lines.push('| Table | WAL | Suspended | Lag | Latest TS | Staleness |');
    lines.push('|---|---|---|---|---|---|');
    for (const h of health) {
      lines.push(
        `| ${h.table} | ${h.walEnabled ? 'yes' : 'no'} | ${h.suspended ? '⚠️ yes' : ''} | ${h.lag > 0 ? `⚠️ ${h.lag}` : '0'} | ${h.latestTs ?? '—'} | ${h.stalenessMs == null ? '—' : formatStaleness(h.stalenessMs)} |`
      );
    }

    return { content: [{ type: 'text', text: lines.join('\n') }] };
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unknown error';
    return {
      content: [{ type: 'text', text: `Error getting ingestion health: ${message}` }],
      isError: true,
    };
  }
}

function formatStaleness(ms: number): string {
  if (ms < 0) return `+${formatDuration(-ms)} ahead`;
  return formatDuration(ms);
}

function formatDuration(ms: number): string {
  const seconds = ms / 1000;
  if (seconds < 60) return `${seconds.toFixed(0)}s`;
  const minutes = seconds / 60;
  if (minutes < 60) return `${minutes.toFixed(0)}m`;
  const hours = minutes / 60;
  if (hours < 48) return `${hours.toFixed(1)}h`;
  const days = hours / 24;
  return `${days.toFixed(1)}d`;
}
