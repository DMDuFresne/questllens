/**
 * Configuration module for the QuestDB MCP Server
 * Parses and validates environment variables
 */

import { z } from 'zod';
import * as fs from 'node:fs';
import * as path from 'node:path';

const configSchema = z.object({
  questdbUrl: z
    .string()
    .url()
    .refine((u) => /^postgres(ql)?:\/\//i.test(u), {
      // QuestDB is reached over the PG wire protocol (port 8812), not the REST
      // API / web console (9000). Pasting the console URL is the common setup
      // mistake, and `.url()` alone accepts it -- catching it here turns an
      // opaque connect failure into a message that names the fix.
      message: 'must use the postgresql:// scheme (QuestDB PG wire protocol, default port 8812)',
    })
    .describe('QuestDB connection URL (PostgreSQL wire protocol)'),
  schemaRefreshIntervalMs: z.number().int().positive().default(300000),
  queryTimeoutMs: z.number().int().positive().default(30000),
  maxRows: z.number().int().positive().default(1000),
  domainContext: z.string().optional().describe('Inline domain context text'),
  domainContextFile: z.string().optional().describe('Path to domain context markdown file'),
});

export type Config = z.infer<typeof configSchema>;

function loadDomainContextFile(filePath: string | undefined): string | undefined {
  if (!filePath) return undefined;

  try {
    const resolvedPath = path.isAbsolute(filePath)
      ? filePath
      : path.resolve(process.cwd(), filePath);

    if (fs.existsSync(resolvedPath)) {
      const stats = fs.statSync(resolvedPath);
      const MAX_FILE_SIZE = 1 * 1024 * 1024; // 1MB
      if (stats.size > MAX_FILE_SIZE) {
        console.warn(`Domain context file exceeds 1MB limit (${(stats.size / 1024 / 1024).toFixed(2)}MB): ${resolvedPath}`);
        return undefined;
      }
      return fs.readFileSync(resolvedPath, 'utf-8');
    } else {
      console.warn(`Domain context file not found: ${resolvedPath}`);
      return undefined;
    }
  } catch (error) {
    console.warn(`Failed to load domain context file: ${error}`);
    return undefined;
  }
}

export function loadConfig(): Config {
  const questdbUrl = process.env.QUESTDB_URL;

  if (!questdbUrl) {
    throw new Error('QUESTDB_URL environment variable is required');
  }

  const domainContextFromFile = loadDomainContextFile(process.env.DOMAIN_CONTEXT_FILE);
  const domainContext = domainContextFromFile || process.env.DOMAIN_CONTEXT;

  const rawConfig = {
    questdbUrl,
    schemaRefreshIntervalMs: process.env.SCHEMA_REFRESH_INTERVAL_MS
      ? parseInt(process.env.SCHEMA_REFRESH_INTERVAL_MS, 10)
      : undefined,
    queryTimeoutMs: process.env.QUERY_TIMEOUT_MS
      ? parseInt(process.env.QUERY_TIMEOUT_MS, 10)
      : undefined,
    maxRows: process.env.MAX_ROWS
      ? parseInt(process.env.MAX_ROWS, 10)
      : undefined,
    domainContext,
    domainContextFile: process.env.DOMAIN_CONTEXT_FILE,
  };

  const result = configSchema.safeParse(rawConfig);

  if (!result.success) {
    const errors = result.error.issues
      .map(issue => `${issue.path.join('.')}: ${issue.message}`)
      .join(', ');
    throw new Error(`Invalid configuration: ${errors}`);
  }

  return result.data;
}

let cachedConfig: Config | null = null;

export function getConfig(): Config {
  if (!cachedConfig) {
    cachedConfig = loadConfig();
  }
  return cachedConfig;
}
