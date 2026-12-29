/**
 * QuestDB MCP Server with Streamable HTTP Transport + OAuth Support
 *
 * A self-documenting QuestDB MCP server that surfaces partitions, symbols,
 * dedup keys, and WAL state alongside standard SQL discovery.
 *
 * Run modes:
 *   npm start          - No auth (local development)
 *   npm run start:oauth - With OAuth (Claude Desktop compatible)
 *   MCP_AUTH_MODE=okta  - Accept access tokens from an Okta tenant
 */

import { randomUUID, timingSafeEqual, createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import express, { Request, Response, NextFunction } from 'express';
import cors from 'cors';
import { z } from 'zod';

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { isInitializeRequest } from '@modelcontextprotocol/sdk/types.js';

import { testConnection, closePool } from './database/client.js';
import { getSchemaMetadata, forceRefreshSchema } from './database/schema-loader.js';
import { getConfig } from './config.js';
import {
  createOktaMiddleware,
  loadOktaConfig,
  protectedResourceMetadata,
  resolveAuthMode,
} from './auth.js';

import {
  executeQueryTool,
  executeExplainQueryTool,
  executeListTablesTool,
  executeDescribeTableTool,
  executeSearchColumnsTool,
  executeRefreshSchemaTool,
  executeGetCreateTableTool,
  executeGetTableParamsTool,
  executeGetSampleDataTool,
  executeGetTableStatsTool,
  executeGetPartitionsTool,
  executeGetStorageSummaryTool,
  executeGetWalStatusTool,
  executeGetIngestionHealthTool,
  executeGetRunningQueriesTool,
  executeGetMvDependenciesTool,
  executeServerInfoTool,
  executeSuggestSampleByTool,
} from './tools/index.js';

import {
  getQueryToolDescription,
  getListTablesToolDescription,
  getDescribeTableToolDescription,
} from './descriptions/generator.js';

const SERVER_NAME = 'questllens';
// Read from package.json rather than duplicating it here -- a hardcoded copy
// silently drifts, and this value is what /health and the MCP handshake report.
// package.json is copied into the runtime image next to dist/ for exactly this.
const SERVER_VERSION: string = createRequire(import.meta.url)('../package.json').version;
const MCP_PORT = parseInt(process.env.MCP_PORT || '3000', 10);

const EXTERNAL_BASE_URL = process.env.EXTERNAL_BASE_URL || `http://localhost:${MCP_PORT}`;

const OAUTH_TOKEN_EXPIRES_IN = parseInt(process.env.MCP_OAUTH_TOKEN_EXPIRES_IN || '604800', 10);

const RATE_LIMIT_MAX_ATTEMPTS = parseInt(process.env.MCP_RATE_LIMIT_ATTEMPTS || '5', 10);
const RATE_LIMIT_WINDOW_MS = parseInt(process.env.MCP_RATE_LIMIT_WINDOW_MS || '900000', 10);

const rateLimitState = new Map<string, { attempts: number; lockoutUntil: number }>();

function checkRateLimit(ip: string): string | null {
  const state = rateLimitState.get(ip);
  if (!state) return null;

  if (state.lockoutUntil > Date.now()) {
    const remainingSeconds = Math.ceil((state.lockoutUntil - Date.now()) / 1000);
    return `Too many failed attempts. Try again in ${remainingSeconds} seconds.`;
  }

  if (state.lockoutUntil <= Date.now() && state.attempts >= RATE_LIMIT_MAX_ATTEMPTS) {
    rateLimitState.delete(ip);
  }

  return null;
}

function recordFailedAttempt(ip: string): boolean {
  const state = rateLimitState.get(ip) || { attempts: 0, lockoutUntil: 0 };
  state.attempts++;

  if (state.attempts >= RATE_LIMIT_MAX_ATTEMPTS) {
    state.lockoutUntil = Date.now() + RATE_LIMIT_WINDOW_MS;
    console.warn(`Rate limit triggered for IP: ${ip}`);
  }

  rateLimitState.set(ip, state);
  return state.attempts >= RATE_LIMIT_MAX_ATTEMPTS;
}

function clearRateLimit(ip: string): void {
  rateLimitState.delete(ip);
}

function escapeHtml(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function safeComparePasswords(provided: string, expected: string): boolean {
  if (!provided || !expected) return false;

  const providedBuf = Buffer.from(provided);
  const expectedBuf = Buffer.from(expected);

  if (providedBuf.length !== expectedBuf.length) {
    const paddedProvided = Buffer.alloc(expectedBuf.length);
    providedBuf.copy(paddedProvided);
    timingSafeEqual(paddedProvided, expectedBuf);
    return false;
  }

  return timingSafeEqual(providedBuf, expectedBuf);
}

function base64UrlEncode(buf: Buffer): string {
  return buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/**
 * Verify an RFC 7636 PKCE code verifier against the stored challenge.
 *
 * Returns true only if the SHA-256 hash of `verifier` (base64url-encoded)
 * matches `challenge` byte-for-byte under a constant-time comparison.
 * Only S256 is supported. `plain` is rejected for security.
 */
function verifyPkce(
  verifier: string | undefined,
  challenge: string | undefined,
  method: string | undefined
): boolean {
  if (!challenge) {
    // No challenge was sent at /authorize — treat the flow as non-PKCE.
    return true;
  }
  if (!verifier) return false;
  const normalizedMethod = (method || 'S256').toUpperCase();
  if (normalizedMethod !== 'S256') return false;

  const computed = base64UrlEncode(createHash('sha256').update(verifier).digest());
  const expectedBuf = Buffer.from(challenge);
  const computedBuf = Buffer.from(computed);
  if (expectedBuf.length !== computedBuf.length) return false;
  return timingSafeEqual(expectedBuf, computedBuf);
}

/**
 * Validate that a redirect URI looks like an OAuth-acceptable destination.
 *
 * Allows `https://*` and `http://localhost` / `http://127.0.0.1`. Rejects
 * everything else, including custom schemes and `javascript:` (the obvious
 * exfil path). Registered redirect URIs are trusted on a separate path —
 * this is the floor.
 */
function isAcceptableRedirectUri(uri: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(uri);
  } catch {
    return false;
  }
  if (parsed.protocol === 'https:') return true;
  if (parsed.protocol === 'http:') {
    return parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1' || parsed.hostname === '[::1]';
  }
  return false;
}

const transports: Record<string, StreamableHTTPServerTransport> = {};

interface OAuthClient {
  client_id: string;
  client_secret?: string;
  redirect_uris: string[];
  client_name?: string;
  created_at: number;
}
const oauthClients: Record<string, OAuthClient> = {};

const authCodes: Record<string, {
  client_id: string;
  redirect_uri: string;
  code_challenge?: string;
  code_challenge_method?: string;
  expires: number;
}> = {};

const issuedTokens = new Map<string, { clientId: string; expiresAt: number }>();

const tokenCleanupInterval = setInterval(() => {
  const now = Date.now();
  for (const [token, info] of issuedTokens) {
    if (info.expiresAt <= now) {
      issuedTokens.delete(token);
    }
  }
}, 600000);
tokenCleanupInterval.unref();

/**
 * Create and configure the MCP server with all tools
 */
function createMcpServer(): McpServer {
  const server = new McpServer(
    { name: SERVER_NAME, version: SERVER_VERSION },
    { capabilities: { tools: {}, logging: {} } }
  );

  // ─── Query ────────────────────────────────────────────────────────────────
  server.tool(
    'query',
    getQueryToolDescription(),
    { sql: z.string().min(1).describe('The SQL SELECT query to execute') },
    async ({ sql }) => executeQueryTool({ sql })
  );

  server.tool(
    'explain_query',
    'Return QuestDB\'s execution plan for a SELECT. Use when `query` was slow or returned unexpected results — the plan reveals whether SAMPLE BY, LATEST ON, or ASOF JOIN are using the timestamp index, where filters land, and which join algorithm was chosen.',
    { sql: z.string().min(1).describe('The SQL SELECT query to explain') },
    async ({ sql }) => executeExplainQueryTool({ sql })
  );

  server.tool(
    'suggest_sample_by',
    'Recommend a SAMPLE BY interval for a table over a given range. Pass `target_buckets` (default 200) and the tool picks the tightest standard interval (1s..30d) that produces at most that many buckets. Stops agents from picking 1m on a year of data and getting 525,600 buckets back.',
    {
      table: z.string().min(1).describe('Table name'),
      from: z.string().optional().describe('Range start, ISO-8601 (optional; defaults to table min)'),
      to: z.string().optional().describe('Range end, ISO-8601 (optional; defaults to table max)'),
      target_buckets: z.number().int().min(10).max(10000).default(200).describe('Target bucket count (default: 200)'),
    },
    async (args) => executeSuggestSampleByTool(args)
  );

  // ─── Schema discovery ─────────────────────────────────────────────────────
  server.tool(
    'list_tables',
    getListTablesToolDescription(),
    {},
    async () => executeListTablesTool({})
  );

  server.tool(
    'describe_table',
    getDescribeTableToolDescription(),
    {
      table: z.string().min(1).describe('Table or materialized view name'),
      with_time_range: z.boolean().default(false).describe('Include min/max designated timestamp and total row count (one cheap aggregate)'),
      with_symbol_stats: z.boolean().default(false).describe('Include distinct count per SYMBOL column with capacity warnings (one full scan)'),
    },
    async (args) =>
      executeDescribeTableTool({
        table: args.table,
        with_time_range: args.with_time_range,
        with_symbol_stats: args.with_symbol_stats,
      })
  );

  server.tool(
    'search_columns',
    'Find columns by name pattern across every table. Use to discover where a field like "device_id" or "ts" appears. Case-insensitive substring match.',
    { pattern: z.string().min(1).describe('Search pattern (case-insensitive, partial match)') },
    async ({ pattern }) => executeSearchColumnsTool({ pattern })
  );

  server.tool(
    'get_create_table',
    'Return the original `CREATE TABLE` (or `CREATE MATERIALIZED VIEW`) DDL for a target. Use when you need round-trippable DDL — to mirror the schema in code, diff against a desired state, or recreate the table elsewhere. `describe_table` returns markdown; this returns SQL.',
    { table: z.string().min(1).describe('Table or materialized view name') },
    async ({ table }) => executeGetCreateTableTool({ table })
  );

  server.tool(
    'get_table_params',
    'Per-table ingestion parameters from `tables()`: `o3MaxLag`, `maxUncommittedRows`, `commitLag`, TTL, dedup state, partition unit. Use when diagnosing ingestion lag, out-of-order behavior, or unexpected commit cadence.',
    { table: z.string().min(1).describe('Table name') },
    async ({ table }) => executeGetTableParamsTool({ table })
  );

  server.tool(
    'refresh_schema',
    'Manually force-refresh the MCP server\'s schema cache. Normally not needed — `describe_table` and other lookups auto-refresh on cache miss. Use only when you ran out-of-band DDL and want the cache reloaded immediately.',
    {},
    async () => executeRefreshSchemaTool({})
  );

  // ─── Data exploration ─────────────────────────────────────────────────────
  server.tool(
    'get_sample_data',
    'Return up to 20 sample rows from a table. Pass `latest=true` for the most recent rows by designated timestamp. Use `columns` to project a narrow subset on wide tables, and `where` to filter to a slice of interest. The `where` parameter is restricted to read-only filter expressions (same keyword scanner as `query`).',
    {
      table: z.string().min(1).describe('Table name'),
      limit: z.number().int().min(1).max(20).default(5).describe('Number of rows (1-20, default: 5)'),
      latest: z.boolean().default(false).describe('Return most recent rows by designated timestamp (default: false)'),
      columns: z.array(z.string()).optional().describe('Optional column projection (defaults to all columns)'),
      where: z.string().optional().describe('Optional read-only WHERE predicate (no INSERT/UPDATE/DELETE/etc.)'),
    },
    async (args) => executeGetSampleDataTool(args)
  );

  server.tool(
    'get_table_stats',
    'Row counts, null percentages, and distinct counts per column. **Cost**: a full unqualified call scans the whole table. On large tables, pass `sample_rows` to bound the stats to a recent window (uses LATEST N rows by designated timestamp when one exists). Distinct counts are batched into a single SQL.',
    {
      table: z.string().min(1).describe('Table name'),
      sample_rows: z.number().int().min(1).optional().describe('Limit stats to the latest N rows (highly recommended on large tables)'),
    },
    async (args) => executeGetTableStatsTool(args)
  );

  // ─── Storage & partitions ─────────────────────────────────────────────────
  server.tool(
    'get_partitions',
    'Per-partition listing: name, time range, row count, size, active/read-only/parquet flags. Pass `from`/`to` to bound the listing on long-retention tables. Pass `summary=true` for a roll-up (counts, first/last partition, parquet vs native split) instead of the full list.',
    {
      table: z.string().min(1).describe('Table name'),
      from: z.string().optional().describe('Filter to partitions overlapping at or after this timestamp (ISO-8601)'),
      to: z.string().optional().describe('Filter to partitions overlapping at or before this timestamp (ISO-8601)'),
      summary: z.boolean().default(false).describe('Return roll-up totals instead of per-partition rows'),
    },
    async (args) => executeGetPartitionsTool(args)
  );

  server.tool(
    'get_storage_summary',
    'Top-N tables by disk size with parquet vs native split. Use to find disk hotspots without fanning out `get_partitions` per table. Default top_n = 20.',
    {
      top_n: z.number().int().min(1).max(200).default(20).describe('How many tables to return (default: 20)'),
    },
    async (args) => executeGetStorageSummaryTool(args)
  );

  // ─── Operations ───────────────────────────────────────────────────────────
  server.tool(
    'get_wal_status',
    'Per-table WAL apply state: sequencer txn, writer txn, lag, suspended flag. Surfaces tables silently falling behind on ingest. For a richer composite (lag + recency of latest row), use `get_ingestion_health`.',
    {},
    async () => executeGetWalStatusTool({})
  );

  server.tool(
    'get_ingestion_health',
    'Composite ingestion diagnostic across every table: WAL lag, suspended state, latest designated-timestamp value, and wall-clock staleness in one call. Use as the first stop when debugging "why is data not arriving?" — flags both lagging-but-active tables and silently-stalled streams.',
    {},
    async () => executeGetIngestionHealthTool({})
  );

  server.tool(
    'get_running_queries',
    'Currently executing queries (wraps `query_activity()`). Pass `min_duration_ms` to surface only long-running queries. Use when "the system feels slow" or you suspect a runaway query is holding resources. Requires a QuestDB version that exposes `query_activity()`.',
    {
      min_duration_ms: z.number().int().min(0).optional().describe('Only return queries running ≥ this many ms (default: all)'),
    },
    async (args) => executeGetRunningQueriesTool(args)
  );

  server.tool(
    'get_mv_dependencies',
    'Materialized view dependency graph. With no args, returns every MV with its base table plus a reverse index ("which views depend on table X?"). Pass `view` to drill into a single view including its SQL definition. Requires QuestDB 8.x.',
    {
      view: z.string().optional().describe('Optional MV name to drill into; omit for the full graph'),
    },
    async (args) => executeGetMvDependenciesTool(args)
  );

  server.tool(
    'server_info',
    'QuestDB server identity: version string, build metadata, edition, uptime, plus feature-detection for `materialized_views()` and `query_activity()`. Call early in a session — it tells the agent which optional features are available without trial-and-error.',
    {},
    async () => executeServerInfoTool({})
  );

  return server;
}

function createAuthMiddleware() {
  return (req: Request, res: Response, next: NextFunction) => {
    const authHeader = req.headers.authorization;

    if (!authHeader || !authHeader.startsWith('Bearer ')) {
      res.status(401).json({
        error: 'unauthorized',
        error_description: 'Bearer token required',
      });
      return;
    }

    const token = authHeader.substring(7);

    const tokenInfo = issuedTokens.get(token);
    if (!token || !tokenInfo || tokenInfo.expiresAt <= Date.now()) {
      if (tokenInfo) {
        issuedTokens.delete(token);
      }
      res.status(401).json({
        error: 'invalid_token',
        error_description: 'Invalid or expired token',
      });
      return;
    }

    res.locals.auth = {
      clientId: tokenInfo.clientId,
      tokenPrefix: token.substring(0, 8) + '...',
    };
    next();
  };
}

/**
 * True when the caller has no web origin.
 *
 * A missing `Origin` header and the literal header `Origin: null` mean the same
 * thing: the request did not come from a web page. Native MCP clients (Claude
 * Code, Claude Desktop), `file://` pages, and sandboxed contexts send the
 * literal string `null`, which is *truthy* -- so checking only `!origin` refused
 * every native client whenever an allowlist was in effect, including the
 * localhost default. That is the whole reason this helper exists.
 *
 * Admitting it does not weaken what CORS protects here. The threat is a page at
 * https://evil.com probing a locally-bound server; that request carries its own
 * origin and is still refused. Every tool route sits behind a Bearer token
 * rather than a cookie, so a cross-origin caller has no ambient credential to
 * ride on even when a preflight succeeds.
 */
export function isOpaqueOrigin(origin: string | undefined): boolean {
  return !origin || origin === 'null';
}

export async function startServer(): Promise<void> {
  const authMode = resolveAuthMode(process.argv, process.env);
  const useOAuth = authMode === 'password';
  const resourceMetadataUrl = `${EXTERNAL_BASE_URL}/.well-known/oauth-protected-resource`;
  const okta = authMode === 'okta' ? loadOktaConfig(process.env) : null;
  if (okta && !process.env.EXTERNAL_BASE_URL) {
    console.warn(`EXTERNAL_BASE_URL is not set: clients will be sent to ${EXTERNAL_BASE_URL}`);
  }
  const oktaMiddleware = okta ? await createOktaMiddleware(okta, resourceMetadataUrl) : null;

  console.log('Testing QuestDB connection...');
  const connected = await testConnection();

  if (!connected) {
    console.error('Failed to connect to QuestDB. Check QUESTDB_URL.');
    process.exit(1);
  }
  console.log('QuestDB connection successful.');

  console.log('Loading schema metadata...');
  try {
    const schema = await getSchemaMetadata();
    console.log(
      `Schema loaded: ${schema.tables.length} tables, ${schema.materializedViews.length} materialized views`
    );
  } catch (error) {
    console.error('Warning: Failed to pre-load schema metadata:', error);
  }

  const config = getConfig();
  const refreshIntervalMs = config.schemaRefreshIntervalMs;

  const schemaRefreshInterval = setInterval(async () => {
    try {
      const summary = await forceRefreshSchema();
      console.log(
        `Schema refreshed: ${summary.tables} tables, ${summary.walTables} WAL, ${summary.materializedViews} MVs`
      );
    } catch (error) {
      console.error('Background schema refresh failed:', error);
    }
  }, refreshIntervalMs);

  schemaRefreshInterval.unref();
  console.log(`Background schema refresh enabled (interval: ${refreshIntervalMs / 1000}s)`);

  const app = express();

  // MCP_ALLOWED_ORIGINS and --oauth are independent knobs: authentication is
  // one decision, which browser origins may call the server is another. Empty
  // or `*` allows any origin; a list restricts browser origins to it. Native
  // MCP clients send `Origin: null` and are always allowed, since there is no
  // URL that could be listed for them.
  const allowedOrigins = (process.env.MCP_ALLOWED_ORIGINS ?? '')
    .split(',')
    .map((o) => o.trim())
    .filter(Boolean);

  let corsOrigin: cors.CorsOptions['origin'];
  if (allowedOrigins.length > 0 && !allowedOrigins.includes('*')) {
    corsOrigin = (origin, callback) => {
      if (isOpaqueOrigin(origin) || allowedOrigins.includes(origin!)) {
        callback(null, true);
        return;
      }
      callback(new Error(`Origin ${origin} not allowed by MCP_ALLOWED_ORIGINS`));
    };
    console.log(`CORS: restricted to ${allowedOrigins.join(', ')} (native clients always allowed)`);
  } else {
    corsOrigin = '*';
    console.log('CORS: all origins allowed (set MCP_ALLOWED_ORIGINS to restrict)');
  }

  app.use(cors({
    origin: corsOrigin,
    methods: ['GET', 'POST', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization', 'Mcp-Session-Id', 'Last-Event-Id'],
    exposedHeaders: ['Mcp-Session-Id'],
  }));
  // Behind a reverse proxy or tunnel, every request arrives from the proxy's
  // own address, so `req.ip` collapses to one value and the OAuth rate limiter
  // becomes global — one attacker locks out every client. Trusting
  // X-Forwarded-For restores per-client limiting, but only set this when a
  // proxy you control is the sole path to this server: otherwise the header is
  // caller-supplied and the limiter is trivially evaded by spoofing it.
  if (process.env.TRUST_PROXY_HEADERS === 'true') {
    app.set('trust proxy', true);
    console.log('TRUST_PROXY_HEADERS=true: deriving client IP from X-Forwarded-For');
  }

  app.disable('x-powered-by');

  // ponytail: hand-rolled instead of helmet — these five headers are all this
  // server's surface needs (JSON API + two self-contained HTML pages). Add
  // helmet if the HTML surface ever grows scripts or embeds.
  app.use((_req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
    // The consent page carries inline <style> and no scripts or remote assets.
    //
    // Deliberately no `form-action`: the consent form POSTs here and the server
    // answers with a 302 to the client's registered redirect_uri, which for a
    // native MCP client is http://localhost:<ephemeral-port>/callback -- a
    // different origin. Browsers enforce form-action across that redirect, so
    // `form-action 'self'` silently blocked the navigation and the client never
    // received its authorization code (the grant succeeded server-side, so the
    // only symptom was a client retry loop). The redirect target is already
    // constrained server-side: it must exactly match a URI the client
    // registered, and the scheme is restricted to https or http on loopback.
    res.setHeader(
      'Content-Security-Policy',
      "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'"
    );
    next();
  });

  app.use(express.json({ limit: '1mb' }));
  app.use(express.urlencoded({ extended: true, limit: '1mb' }));

  const authMiddleware = oktaMiddleware ?? (useOAuth ? createAuthMiddleware() : null);

  app.get('/health', (_req, res) => {
    res.json({ status: 'healthy', server: SERVER_NAME, version: SERVER_VERSION });
  });

  if (okta) {
    app.get('/.well-known/oauth-protected-resource', (_req, res) => {
      res.json(protectedResourceMetadata(EXTERNAL_BASE_URL, okta.issuer));
    });
  }

  if (useOAuth) {
    app.get('/.well-known/oauth-protected-resource', (_req, res) => {
      res.json({
        resource: EXTERNAL_BASE_URL,
        authorization_servers: [EXTERNAL_BASE_URL],
        bearer_methods_supported: ['header'],
      });
    });

    app.get('/.well-known/oauth-authorization-server', (_req, res) => {
      res.json({
        issuer: EXTERNAL_BASE_URL,
        authorization_endpoint: `${EXTERNAL_BASE_URL}/oauth/authorize`,
        token_endpoint: `${EXTERNAL_BASE_URL}/oauth/token`,
        registration_endpoint: `${EXTERNAL_BASE_URL}/oauth/register`,
        response_types_supported: ['code'],
        grant_types_supported: ['authorization_code', 'client_credentials'],
        code_challenge_methods_supported: ['S256'],
        token_endpoint_auth_methods_supported: ['none'],
      });
    });

    const handleClientRegistration = (req: Request, res: Response) => {
      const { redirect_uris, client_name } = req.body;

      if (!redirect_uris || !Array.isArray(redirect_uris) || redirect_uris.length === 0) {
        res.status(400).json({
          error: 'invalid_client_metadata',
          error_description: 'redirect_uris is required',
        });
        return;
      }

      const client_id = randomUUID();
      const client: OAuthClient = {
        client_id,
        redirect_uris,
        client_name: client_name || 'Unknown Client',
        created_at: Date.now(),
      };

      oauthClients[client_id] = client;
      console.log(`OAuth client registered: ${client_id} (${client.client_name})`);

      res.status(201).json({
        client_id,
        client_id_issued_at: Math.floor(client.created_at / 1000),
        redirect_uris,
        client_name: client.client_name,
        token_endpoint_auth_method: 'none',
      });
    };

    app.post('/oauth/register', handleClientRegistration);
    app.post('/register', handleClientRegistration);

    const authPassword = process.env.MCP_AUTH_PASSWORD;

    const getLoginPage = (error?: string, redirect_uri?: string, state?: string, client_id?: string, code_challenge?: string, code_challenge_method?: string) => `
<!DOCTYPE html>
<html>
<head>
  <title>QuestLLens - Authorization</title>
  <meta name="referrer" content="no-referrer">
  <style>
    :root { --sans: system-ui, -apple-system, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; }
    body { font-family: var(--sans);
           display: flex; justify-content: center; align-items: center; height: 100vh;
           margin: 0; background: #252525; color: #fff; }
    .container { background: #1e1e1e; padding: 2.5rem; border-radius: 8px;
                 box-shadow: 0 4px 24px rgba(0,0,0,0.4); width: 340px;
                 border-top: 3px solid; border-image: linear-gradient(90deg, #D4FDB1, #B3E6E1) 1; }
    .brand { text-align: center; margin-bottom: 1.5rem; }
    .brand h1 { margin: 0; font-size: 1.6rem; font-weight: 700; color: #fff; }
    .brand h1 span { background: linear-gradient(90deg, #D4FDB1, #B3E6E1);
                     -webkit-background-clip: text; -webkit-text-fill-color: transparent;
                     background-clip: text; }
    .subtitle { font-family: var(--sans); font-weight: 500;
                text-transform: uppercase; letter-spacing: 0.075em;
                font-size: 0.7rem; color: #888; margin: 0.5rem 0 0 0; }
    p { margin: 0 0 1.5rem 0; color: #999; font-size: 0.9rem; text-align: center; }
    label { font-family: var(--sans); font-weight: 500;
            text-transform: uppercase; letter-spacing: 0.075em;
            font-size: 0.7rem; color: #888; display: block; margin-bottom: 0.4rem; }
    input[type="password"] { width: 100%; padding: 0.75rem; margin-bottom: 1.25rem;
            border: 1px solid #3a3a3a; border-radius: 4px; background: #252525;
            color: #fff; box-sizing: border-box; font-family: var(--sans);
            font-size: 0.95rem; transition: border-color 0.2s; }
    input[type="password"]:focus { outline: none; border-color: #B3E6E1; }
    button { width: 100%; padding: 0.75rem; border: none; border-radius: 4px;
             cursor: pointer; font-weight: 700; font-size: 0.95rem;
             font-family: var(--sans);
             background: linear-gradient(90deg, #D4FDB1, #B3E6E1); color: #252525;
             transition: opacity 0.2s; }
    button:hover { opacity: 0.88; }
    .error { color: #F5602B; margin-bottom: 1rem; font-size: 0.85rem; text-align: center; }
    .footer { text-align: center; margin-top: 1.5rem; }
    .footer a { font-family: var(--sans); font-weight: 500;
                text-transform: uppercase; letter-spacing: 0.075em;
                font-size: 0.65rem; color: #555; text-decoration: none; }
    .footer a:hover { color: #B3E6E1; }
  </style>
</head>
<body>
  <div class="container">
    <div class="brand">
      <h1><span>QuestLLens</span></h1>
      <p class="subtitle">MCP Authorization</p>
    </div>
    <p>Enter password to continue</p>
    ${error ? `<div class="error">${escapeHtml(error)}</div>` : ''}
    <form method="POST">
      <input type="hidden" name="redirect_uri" value="${escapeHtml(redirect_uri || '')}" />
      <input type="hidden" name="state" value="${escapeHtml(state || '')}" />
      <input type="hidden" name="client_id" value="${escapeHtml(client_id || '')}" />
      <input type="hidden" name="code_challenge" value="${escapeHtml(code_challenge || '')}" />
      <input type="hidden" name="code_challenge_method" value="${escapeHtml(code_challenge_method || '')}" />
      <label for="password">Password</label>
      <input type="password" id="password" name="password" placeholder="Enter passphrase" autofocus required />
      <button type="submit">Authorize</button>
    </form>
    <div class="footer">
      <a href="https://abelara.com" target="_blank" rel="noopener">Abelara</a>
    </div>
  </div>
</body>
</html>`;

    const validateAuthorizeRequest = (
      client_id: unknown,
      redirect_uri: unknown
    ): { ok: true; client: OAuthClient; redirect: string } | { ok: false; status: number; error: string; description: string } => {
      if (typeof client_id !== 'string' || !client_id) {
        return { ok: false, status: 400, error: 'invalid_request', description: 'client_id is required. Register via /oauth/register first.' };
      }
      const client = oauthClients[client_id];
      if (!client) {
        return { ok: false, status: 400, error: 'invalid_client', description: 'Unknown client_id. Register via /oauth/register first.' };
      }
      if (typeof redirect_uri !== 'string' || !redirect_uri) {
        return { ok: false, status: 400, error: 'invalid_request', description: 'redirect_uri is required.' };
      }
      if (!client.redirect_uris.includes(redirect_uri)) {
        return { ok: false, status: 400, error: 'invalid_request', description: 'redirect_uri does not match any registered redirect URI for this client.' };
      }
      if (!isAcceptableRedirectUri(redirect_uri)) {
        return { ok: false, status: 400, error: 'invalid_request', description: 'redirect_uri scheme is not allowed (only https, or http://localhost).' };
      }
      return { ok: true, client, redirect: redirect_uri };
    };

    const buildRedirect = (target: string, code: string, state: unknown): string => {
      const url = new URL(target);
      url.searchParams.set('code', code);
      if (typeof state === 'string' && state.length > 0) {
        url.searchParams.set('state', state);
      }
      return url.toString();
    };

    app.get('/oauth/authorize', (req, res) => {
      const { redirect_uri, state, client_id, code_challenge, code_challenge_method } = req.query;

      const validation = validateAuthorizeRequest(client_id, redirect_uri);
      if (!validation.ok) {
        res.status(validation.status).json({
          error: validation.error,
          error_description: validation.description,
        });
        return;
      }

      if (!authPassword) {
        const code = randomUUID();
        authCodes[code] = {
          client_id: validation.client.client_id,
          redirect_uri: validation.redirect,
          code_challenge: typeof code_challenge === 'string' ? code_challenge : undefined,
          code_challenge_method:
            typeof code_challenge_method === 'string' ? code_challenge_method : undefined,
          expires: Date.now() + 60000,
        };
        res.redirect(buildRedirect(validation.redirect, code, state));
        return;
      }

      res.send(
        getLoginPage(
          undefined,
          validation.redirect,
          state as string,
          validation.client.client_id,
          code_challenge as string,
          code_challenge_method as string
        )
      );
    });

    app.post('/oauth/authorize', (req, res) => {
      const { redirect_uri, state, client_id, code_challenge, code_challenge_method, password } = req.body;
      const clientIp = req.ip || req.socket.remoteAddress || 'unknown';

      const validation = validateAuthorizeRequest(client_id, redirect_uri);
      if (!validation.ok) {
        res.status(validation.status).json({
          error: validation.error,
          error_description: validation.description,
        });
        return;
      }

      const rateLimitError = checkRateLimit(clientIp);
      if (rateLimitError) {
        res
          .status(429)
          .send(
            getLoginPage(
              rateLimitError,
              validation.redirect,
              state,
              validation.client.client_id,
              code_challenge,
              code_challenge_method
            )
          );
        return;
      }

      if (!safeComparePasswords(password, authPassword!)) {
        recordFailedAttempt(clientIp);
        res
          .status(401)
          .send(
            getLoginPage(
              'Invalid password',
              validation.redirect,
              state,
              validation.client.client_id,
              code_challenge,
              code_challenge_method
            )
          );
        return;
      }

      clearRateLimit(clientIp);

      const code = randomUUID();
      authCodes[code] = {
        client_id: validation.client.client_id,
        redirect_uri: validation.redirect,
        code_challenge: typeof code_challenge === 'string' ? code_challenge : undefined,
        code_challenge_method:
          typeof code_challenge_method === 'string' ? code_challenge_method : undefined,
        expires: Date.now() + 60000,
      };

      console.log(`Authorization granted for client: ${validation.client.client_id}`);
      res.redirect(buildRedirect(validation.redirect, code, state));
    });

    app.post('/oauth/token', (req, res) => {
      const clientIp = req.ip || req.socket.remoteAddress || 'unknown';

      const rateLimitError = checkRateLimit(clientIp);
      if (rateLimitError) {
        res.status(429).json({
          error: 'too_many_requests',
          error_description: rateLimitError,
        });
        return;
      }

      const { code, grant_type, client_id, code_verifier, redirect_uri } = req.body;

      if (grant_type === 'client_credentials') {
        if (!client_id || !oauthClients[client_id]) {
          recordFailedAttempt(clientIp);
          res.status(401).json({
            error: 'invalid_client',
            error_description: 'Unknown client_id. Register via /oauth/register first.',
          });
          return;
        }

        clearRateLimit(clientIp);
        const accessToken = randomUUID();
        issuedTokens.set(accessToken, {
          clientId: client_id,
          expiresAt: Date.now() + OAUTH_TOKEN_EXPIRES_IN * 1000,
        });

        res.json({
          access_token: accessToken,
          token_type: 'Bearer',
          expires_in: OAUTH_TOKEN_EXPIRES_IN,
        });
        return;
      }

      if (grant_type === 'authorization_code') {
        const authCode = authCodes[code];
        if (!authCode || authCode.expires < Date.now()) {
          delete authCodes[code];
          recordFailedAttempt(clientIp);
          res.status(400).json({
            error: 'invalid_grant',
            error_description: 'Invalid or expired authorization code',
          });
          return;
        }

        // Single-use: drop the code regardless of validation outcome below.
        delete authCodes[code];

        if (typeof client_id !== 'string' || client_id !== authCode.client_id) {
          recordFailedAttempt(clientIp);
          res.status(400).json({
            error: 'invalid_grant',
            error_description: 'client_id does not match the client this code was issued to.',
          });
          return;
        }

        if (typeof redirect_uri === 'string' && redirect_uri !== authCode.redirect_uri) {
          recordFailedAttempt(clientIp);
          res.status(400).json({
            error: 'invalid_grant',
            error_description: 'redirect_uri does not match the value used at /authorize.',
          });
          return;
        }

        if (!verifyPkce(code_verifier, authCode.code_challenge, authCode.code_challenge_method)) {
          recordFailedAttempt(clientIp);
          res.status(400).json({
            error: 'invalid_grant',
            error_description: 'PKCE verification failed.',
          });
          return;
        }

        clearRateLimit(clientIp);
        const accessToken = randomUUID();
        issuedTokens.set(accessToken, {
          clientId: authCode.client_id,
          expiresAt: Date.now() + OAUTH_TOKEN_EXPIRES_IN * 1000,
        });

        res.json({
          access_token: accessToken,
          token_type: 'Bearer',
          expires_in: OAUTH_TOKEN_EXPIRES_IN,
        });
        return;
      }

      res.status(400).json({
        error: 'unsupported_grant_type',
        error_description: 'Supported grant types: authorization_code, client_credentials',
      });
    });
  }

  const mcpPostHandler = async (req: Request, res: Response) => {
    try {
      const sessionId = req.headers['mcp-session-id'] as string | undefined;
      let transport: StreamableHTTPServerTransport;

      if (sessionId && transports[sessionId]) {
        transport = transports[sessionId];
      } else if (!sessionId && isInitializeRequest(req.body)) {
        transport = new StreamableHTTPServerTransport({
          sessionIdGenerator: () => randomUUID(),
          onsessioninitialized: (sid) => {
            console.log(`Session initialized: ${sid}`);
            transports[sid] = transport;
          },
        });

        transport.onclose = () => {
          const sid = transport.sessionId;
          if (sid && transports[sid]) {
            console.log(`Session closed: ${sid}`);
            delete transports[sid];
          }
        };

        const server = createMcpServer();
        await server.connect(transport);

        await transport.handleRequest(req, res, req.body);
        return;
      } else {
        res.status(400).json({
          jsonrpc: '2.0',
          error: { code: -32000, message: 'Bad Request: No valid session ID' },
          id: null,
        });
        return;
      }

      await transport.handleRequest(req, res, req.body);
    } catch (error) {
      console.error('Error handling MCP request:', error);
      if (!res.headersSent) {
        res.status(500).json({
          jsonrpc: '2.0',
          error: { code: -32603, message: 'Internal server error' },
          id: null,
        });
      }
    }
  };

  const mcpGetHandler = async (req: Request, res: Response) => {
    const sessionId = req.headers['mcp-session-id'] as string | undefined;

    if (!sessionId || !transports[sessionId]) {
      res.status(400).send('Invalid or missing session ID');
      return;
    }

    const transport = transports[sessionId];
    await transport.handleRequest(req, res);
  };

  const mcpDeleteHandler = async (req: Request, res: Response) => {
    const sessionId = req.headers['mcp-session-id'] as string | undefined;

    if (!sessionId || !transports[sessionId]) {
      res.status(400).send('Invalid or missing session ID');
      return;
    }

    const transport = transports[sessionId];
    await transport.handleRequest(req, res);
  };

  if (authMiddleware) {
    app.post('/mcp', authMiddleware, mcpPostHandler);
    app.get('/mcp', authMiddleware, mcpGetHandler);
    app.delete('/mcp', authMiddleware, mcpDeleteHandler);
  } else {
    app.post('/mcp', mcpPostHandler);
    app.get('/mcp', mcpGetHandler);
    app.delete('/mcp', mcpDeleteHandler);
  }

  const httpServer = app.listen(MCP_PORT, () => {
    console.log(`\n${SERVER_NAME} v${SERVER_VERSION} running on port ${MCP_PORT}`);
    console.log(`  MCP endpoint: http://localhost:${MCP_PORT}/mcp`);
    console.log(`  Health check: http://localhost:${MCP_PORT}/health`);
    if (useOAuth) {
      console.log(`  OAuth enabled: http://localhost:${MCP_PORT}/.well-known/oauth-protected-resource`);
    } else if (okta) {
      console.log(`  OAuth enabled: tokens from ${okta.issuer}`);
    } else {
      console.log(`  OAuth: disabled (use --oauth flag to enable)`);
    }
    console.log('');
  });

  const shutdown = async () => {
    console.log('\nShutting down...');

    for (const sessionId in transports) {
      try {
        await transports[sessionId].close();
        delete transports[sessionId];
      } catch (error) {
        console.error(`Error closing session ${sessionId}:`, error);
      }
    }

    await closePool();

    httpServer.close(() => {
      console.log('Server shutdown complete.');
      process.exit(0);
    });
  };

  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}
