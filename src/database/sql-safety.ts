/**
 * SQL safety: tokenizer + allowlist for the read-only path
 *
 * The keyword scanner this replaces was a denylist applied to a regex-stripped
 * string. It had three classes of bypass:
 *   1. `'don''t INSERT'` — the doubled-quote escape inside a literal terminated
 *      the simple `'[^']*'` regex early, leaving `INSERT` exposed.
 *   2. Multi-statement injection via `;` — node-postgres' simple-query path
 *      executes every statement, but the scanner only ever found one verb.
 *   3. Missing verbs — `SET`, `RESUME`, `SUSPEND`, `CHECKPOINT`, `CANCEL`,
 *      `SQUASH`, `CONVERT`, `KILL` were never on the denylist.
 *
 * The replacement is a real lexer that understands single-quoted literals
 * with `''` escapes, dollar-quoted strings (`$$…$$`, `$tag$…$tag$`),
 * double-quoted identifiers, line comments, and block comments. It then
 *   - rejects any trailing statement after a `;`,
 *   - returns the first non-comment token (the leading verb),
 *   - emits a tokenized stream with literals/comments stripped, on which the
 *     denylist runs as belt-and-braces.
 *
 * Per QuestDB convention this module accepts only **read-only** statements.
 * The leading verb must be one of `SELECT`, `WITH`, `EXPLAIN`, `SHOW`, or
 * `TABLES` (the `tables()` system function is sometimes called bare).
 */

const READ_ONLY_VERBS = new Set(['SELECT', 'WITH', 'EXPLAIN', 'SHOW', 'TABLES']);

/**
 * Quote a value as a SQL string literal with single-quote escaping.
 *
 * Required for QuestDB system functions like `table_columns()` and
 * `table_partitions()`, which reject bind parameters and demand a STRING
 * constant. We can't pass `$1` so the table name has to be inlined; this
 * helper makes the inlining safe by doubling embedded quotes.
 */
export function quoteSqlString(s: string): string {
  return `'${s.replace(/'/g, "''")}'`;
}

/**
 * Verbs that must never appear anywhere in a tokenized read-only query — even
 * inside CTEs or subqueries. Not exhaustive of every possible QuestDB DDL
 * keyword, but covers every verb that opens a write/admin path. The tokenizer
 * has already stripped string-literal contents, so `WHERE name = 'INSERT'`
 * does not trip these.
 */
const FORBIDDEN_VERBS = new Set([
  'INSERT',
  'UPDATE',
  'DELETE',
  'DROP',
  'CREATE',
  'ALTER',
  'TRUNCATE',
  'RENAME',
  'REINDEX',
  'VACUUM',
  'BACKUP',
  'SNAPSHOT',
  'COPY',
  'ATTACH',
  'DETACH',
  'GRANT',
  'REVOKE',
  'SET',
  'RESET',
  'RESUME',
  'SUSPEND',
  'CHECKPOINT',
  'CANCEL',
  'KILL',
  'SQUASH',
  'CONVERT',
  'DEDUP',
  'REFRESH',
  'CALL',
  'EXECUTE',
  'PREPARE',
  'DEALLOCATE',
]);

export interface SafetyVerdict {
  ok: boolean;
  /** Reason for rejection (only set when `ok` is false). */
  reason?: string;
  /** Forbidden token that triggered rejection (only set when `ok` is false and a denylist hit was the cause). */
  blockedKeyword?: string;
}

/**
 * Validate that `sql` is a single read-only statement.
 *
 * Returns `{ ok: true }` if the input passes. Otherwise `ok` is `false` and
 * `reason` carries a human-readable description suitable for surfacing back
 * to the caller (so an agent can correct the query).
 */
export function checkReadOnlySql(sql: string): SafetyVerdict {
  let tokens: string[];
  let trailing: string;
  try {
    const result = tokenize(sql);
    tokens = result.tokens;
    trailing = result.trailing;
  } catch (err) {
    return { ok: false, reason: (err as Error).message };
  }

  if (trailing.length > 0) {
    return {
      ok: false,
      reason: 'Multi-statement input is not allowed; remove anything after `;`.',
    };
  }

  const firstWord = tokens.find((t) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(t));
  if (!firstWord) {
    return { ok: false, reason: 'Query is empty or contains no SQL keywords.' };
  }

  const verb = firstWord.toUpperCase();
  if (!READ_ONLY_VERBS.has(verb)) {
    return {
      ok: false,
      reason: `Only read-only statements are allowed (must start with one of: ${[...READ_ONLY_VERBS].join(', ')}). Got: ${verb}.`,
    };
  }

  for (const tok of tokens) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(tok)) continue;
    const upper = tok.toUpperCase();
    if (FORBIDDEN_VERBS.has(upper)) {
      return {
        ok: false,
        reason: `Query contains forbidden keyword \`${upper}\`. The read-only path rejects it even inside CTEs and subqueries.`,
        blockedKeyword: upper,
      };
    }
  }

  return { ok: true };
}

/**
 * Validate that a fragment intended to slot into an internally-built query
 * (e.g. a user-supplied WHERE predicate) does not introduce write/admin verbs
 * or terminate the surrounding statement.
 */
export function checkPredicateFragment(fragment: string): SafetyVerdict {
  let tokens: string[];
  let trailing: string;
  try {
    const result = tokenize(fragment);
    tokens = result.tokens;
    trailing = result.trailing;
  } catch (err) {
    return { ok: false, reason: (err as Error).message };
  }

  if (trailing.length > 0) {
    return {
      ok: false,
      reason: 'Predicate must not contain `;` or trailing statements.',
    };
  }

  for (const tok of tokens) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(tok)) continue;
    const upper = tok.toUpperCase();
    if (FORBIDDEN_VERBS.has(upper)) {
      return {
        ok: false,
        reason: `Predicate contains forbidden keyword \`${upper}\`.`,
        blockedKeyword: upper,
      };
    }
  }

  return { ok: true };
}

/**
 * Internal tokenizer. Emits a flat list of token strings (identifiers, numbers,
 * operators) with string literals, dollar-quoted strings, and comments stripped
 * out. Splits on the first `;` and returns whatever followed it as `trailing`.
 *
 * Throws on unterminated literals or comments — those are an attacker shape,
 * not something a benign agent emits.
 */
function tokenize(sql: string): { tokens: string[]; trailing: string } {
  const tokens: string[] = [];
  const len = sql.length;
  let i = 0;
  let buf = '';

  const flush = () => {
    if (buf.length > 0) {
      tokens.push(buf);
      buf = '';
    }
  };

  while (i < len) {
    const ch = sql[i];

    if (ch === ';') {
      flush();
      const trailing = sql.slice(i + 1).trim();
      return { tokens, trailing };
    }

    if (ch === "'") {
      flush();
      i = skipSingleQuoted(sql, i);
      continue;
    }

    if (ch === '"') {
      flush();
      i = skipDoubleQuoted(sql, i);
      continue;
    }

    if (ch === '$') {
      const advance = tryDollarQuoted(sql, i);
      if (advance !== null) {
        flush();
        i = advance;
        continue;
      }
    }

    if (ch === '-' && sql[i + 1] === '-') {
      flush();
      i = skipLineComment(sql, i);
      continue;
    }

    if (ch === '/' && sql[i + 1] === '*') {
      flush();
      i = skipBlockComment(sql, i);
      continue;
    }

    if (/[A-Za-z0-9_]/.test(ch)) {
      buf += ch;
      i++;
      continue;
    }

    flush();
    i++;
  }

  flush();
  return { tokens, trailing: '' };
}

function skipSingleQuoted(sql: string, start: number): number {
  let i = start + 1;
  while (i < sql.length) {
    if (sql[i] === "'") {
      if (sql[i + 1] === "'") {
        i += 2;
        continue;
      }
      return i + 1;
    }
    i++;
  }
  throw new Error('Unterminated string literal.');
}

function skipDoubleQuoted(sql: string, start: number): number {
  let i = start + 1;
  while (i < sql.length) {
    if (sql[i] === '"') {
      if (sql[i + 1] === '"') {
        i += 2;
        continue;
      }
      return i + 1;
    }
    i++;
  }
  throw new Error('Unterminated quoted identifier.');
}

function skipLineComment(sql: string, start: number): number {
  let i = start + 2;
  while (i < sql.length && sql[i] !== '\n') i++;
  return i;
}

function skipBlockComment(sql: string, start: number): number {
  let i = start + 2;
  while (i < sql.length - 1) {
    if (sql[i] === '*' && sql[i + 1] === '/') return i + 2;
    i++;
  }
  throw new Error('Unterminated block comment.');
}

/**
 * Recognize a dollar-quoted string opening at `start`. Returns the index just
 * past the closing tag, or `null` if the dollar sign is not opening a
 * dollar-quoted string (e.g., it's a positional parameter `$1`).
 */
function tryDollarQuoted(sql: string, start: number): number | null {
  let i = start + 1;
  let tag = '';
  while (i < sql.length) {
    const ch = sql[i];
    if (ch === '$') {
      const closer = '$' + tag + '$';
      const opener = '$' + tag + '$';
      const bodyStart = i + 1;
      const closeAt = sql.indexOf(closer, bodyStart);
      if (closeAt === -1) {
        throw new Error('Unterminated dollar-quoted string.');
      }
      void opener;
      return closeAt + closer.length;
    }
    if (!/[A-Za-z0-9_]/.test(ch)) {
      // Not a tag character — this `$` was something else (like `$1`).
      return null;
    }
    tag += ch;
    i++;
  }
  return null;
}
