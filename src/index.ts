#!/usr/bin/env node
/**
 * QuestLLens MCP Server
 *
 * A self-documenting QuestDB MCP server that provides rich schema documentation
 * and read-only query access to any QuestDB instance — with first-class awareness
 * of partitions, symbols, dedup keys, and WAL state.
 *
 * Usage:
 *   npm start              - Run with .env file
 *   npm run start:oauth    - Run with OAuth enabled
 */

import 'dotenv/config';

import { startServer } from './server.js';

startServer().catch((error) => {
  console.error('Fatal error starting server:', error);
  process.exit(1);
});
