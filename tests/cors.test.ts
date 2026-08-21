/**
 * Regression test for the bug that made `--oauth` unusable out of the box:
 * native MCP clients send the literal header `Origin: null`, which is truthy,
 * so a `!origin` check let it fall through to the allowlist and refuse every
 * one of them. The default configuration must work for a native client with no
 * MCP_ALLOWED_ORIGINS set at all.
 */

import { describe, it, expect } from 'vitest';
import { isOpaqueOrigin } from '../src/server.js';

describe('isOpaqueOrigin — callers with no web origin', () => {
  it('treats a missing Origin header as opaque', () => {
    expect(isOpaqueOrigin(undefined)).toBe(true);
  });

  it('treats the literal string "null" as opaque', () => {
    // This is the case that was broken. Claude Code sends it.
    expect(isOpaqueOrigin('null')).toBe(true);
  });

  it('treats an empty Origin as opaque', () => {
    expect(isOpaqueOrigin('')).toBe(true);
  });
});

describe('isOpaqueOrigin — real web origins are not opaque', () => {
  it.each([
    'https://evil.com',
    'http://localhost:3000',
    'http://127.0.0.1:3000',
    'https://claude.ai',
    // Must not be fooled by an origin that merely contains or resembles "null".
    'https://null.example.com',
    'https://example.com/null',
    'NULL',
    'Null',
    'null.com',
    'https://null',
  ])('%s', (origin) => {
    expect(isOpaqueOrigin(origin)).toBe(false);
  });
});
