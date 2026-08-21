/**
 * Config parsing is a trust boundary: it decides the row cap, the statement
 * timeout, and which file gets read off disk and injected into every tool
 * description. A silent default here is a silent policy change.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { loadConfig } from '../src/config.js';

const REQUIRED = { QUESTDB_URL: 'postgresql://u:p@localhost:8812/qdb' };

let saved: NodeJS.ProcessEnv;

beforeEach(() => {
  saved = process.env;
  // Start from a clean slate so a developer's real .env can't change results,
  // but keep the vars the OS needs for temp-file creation (TEMP/TMP on Windows).
  const { TEMP, TMP, TMPDIR, PATH, SystemRoot } = process.env;
  process.env = { ...REQUIRED, TEMP, TMP, TMPDIR, PATH, SystemRoot } as NodeJS.ProcessEnv;
});

afterEach(() => {
  process.env = saved;
  vi.restoreAllMocks();
});

describe('loadConfig — required input', () => {
  it('refuses to start without QUESTDB_URL', () => {
    delete process.env.QUESTDB_URL;
    expect(() => loadConfig()).toThrow(/QUESTDB_URL/);
  });

  it('rejects a QUESTDB_URL that is not a URL at all', () => {
    process.env.QUESTDB_URL = 'not a url';
    expect(() => loadConfig()).toThrow(/Invalid configuration/);
  });

  it('rejects a URL whose scheme is not the PG wire protocol', () => {
    // QuestDB is reached over the PostgreSQL wire protocol on 8812. Pasting the
    // REST/console URL (:9000) is the classic setup mistake, and `z.string().url()`
    // alone happily accepts it -- so it must be caught here with a clear message
    // rather than surfacing later as an opaque connection failure.
    process.env.QUESTDB_URL = 'http://localhost:9000';
    expect(() => loadConfig()).toThrow(/postgresql/i);
  });

  it.each(['postgresql://u:p@h:8812/qdb', 'postgres://u:p@h:8812/qdb'])(
    'accepts %s',
    (url) => {
      process.env.QUESTDB_URL = url;
      expect(loadConfig().questdbUrl).toBe(url);
    }
  );
});

describe('loadConfig — limits', () => {
  it('applies documented defaults when unset', () => {
    const c = loadConfig();
    expect(c.maxRows).toBe(1000);
    expect(c.queryTimeoutMs).toBe(30000);
    expect(c.schemaRefreshIntervalMs).toBe(300000);
  });

  it('honours explicit overrides', () => {
    process.env.MAX_ROWS = '50';
    process.env.QUERY_TIMEOUT_MS = '5000';
    const c = loadConfig();
    expect(c.maxRows).toBe(50);
    expect(c.queryTimeoutMs).toBe(5000);
  });

  it.each([
    ['MAX_ROWS', '0'],
    ['MAX_ROWS', '-1'],
    ['MAX_ROWS', 'lots'],
    ['QUERY_TIMEOUT_MS', '0'],
    ['QUERY_TIMEOUT_MS', '-5'],
    ['SCHEMA_REFRESH_INTERVAL_MS', 'never'],
  ])('rejects %s=%s rather than silently falling back', (key, value) => {
    process.env[key] = value;
    // A non-positive row cap or timeout must not quietly become the default —
    // that would hand out a limit the operator never chose.
    expect(() => loadConfig()).toThrow(/Invalid configuration/);
  });

  it('truncates a fractional limit rather than accepting a non-integer', () => {
    process.env.MAX_ROWS = '10.9';
    // parseInt gives 10; the point is it stays an integer and stays positive.
    expect(loadConfig().maxRows).toBe(10);
  });
});

describe('loadConfig — domain context', () => {
  let dir: string;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ql-ctx-'));
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('reads DOMAIN_CONTEXT_FILE from disk', () => {
    const f = path.join(dir, 'context.md');
    fs.writeFileSync(f, '# Telemetry\nPartitioned by DAY.');
    process.env.DOMAIN_CONTEXT_FILE = f;
    expect(loadConfig().domainContext).toContain('Partitioned by DAY');
  });

  it('prefers the file over the inline string when both are set', () => {
    const f = path.join(dir, 'context.md');
    fs.writeFileSync(f, 'from-file');
    process.env.DOMAIN_CONTEXT_FILE = f;
    process.env.DOMAIN_CONTEXT = 'from-inline';
    expect(loadConfig().domainContext).toBe('from-file');
  });

  it('falls back to the inline string when the file is missing', () => {
    process.env.DOMAIN_CONTEXT_FILE = path.join(dir, 'nope.md');
    process.env.DOMAIN_CONTEXT = 'inline';
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(loadConfig().domainContext).toBe('inline');
  });

  it('warns rather than throwing when the file is missing and there is no fallback', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    process.env.DOMAIN_CONTEXT_FILE = path.join(dir, 'nope.md');
    expect(loadConfig().domainContext).toBeUndefined();
    expect(warn).toHaveBeenCalled();
  });

  it('refuses a context file over the 1MB cap instead of injecting it', () => {
    const f = path.join(dir, 'huge.md');
    fs.writeFileSync(f, 'x'.repeat(1024 * 1024 + 1));
    process.env.DOMAIN_CONTEXT_FILE = f;
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    // This text goes into every tool description on every request; an
    // unbounded file would blow the context window of every caller.
    expect(loadConfig().domainContext).toBeUndefined();
    expect(warn).toHaveBeenCalledWith(expect.stringMatching(/exceeds 1MB/));
  });

  it('leaves domainContext undefined when neither source is set', () => {
    expect(loadConfig().domainContext).toBeUndefined();
  });
});
