/**
 * The read-only guarantee is the whole security promise of this server, and
 * `checkReadOnlySql` is the only thing enforcing it. These cases are the
 * bypasses the tokenizer was written to close — each one defeated the previous
 * regex-based keyword scanner.
 *
 * ponytail: one file, no fixtures. It fails if the boundary breaks; that's the
 * bar. Add per-tool tests when a tool grows logic of its own.
 */

import { describe, it, expect } from 'vitest';
import {
  checkReadOnlySql,
  checkPredicateFragment,
  quoteSqlString,
} from '../src/database/sql-safety.js';

describe('checkReadOnlySql — accepts', () => {
  const allowed = [
    'SELECT * FROM trades',
    'select ts, price from trades where symbol = \'BTC-USD\'',
    'WITH recent AS (SELECT * FROM trades) SELECT count() FROM recent',
    'EXPLAIN SELECT * FROM trades',
    'SHOW TABLES',
    'TABLES()',
    // A doubled-quote escape inside a literal must not end the literal.
    "SELECT * FROM t WHERE note = 'don''t INSERT'",
    // Write verbs inside literals and quoted identifiers are inert.
    'SELECT * FROM t WHERE msg = \'DROP TABLE users\'',
    'SELECT "DROP" FROM t',
    // Comments are stripped, not scanned.
    'SELECT 1 -- INSERT INTO t VALUES (1)',
    'SELECT 1 /* DELETE FROM t */ FROM trades',
    // Trailing semicolon on a single statement is fine.
    'SELECT * FROM trades;',
    'SELECT * FROM trades SAMPLE BY 1h ALIGN TO CALENDAR',
  ];

  for (const sql of allowed) {
    it(sql.slice(0, 60), () => {
      expect(checkReadOnlySql(sql)).toEqual({ ok: true });
    });
  }
});

describe('checkReadOnlySql — rejects', () => {
  const denied: Array<[string, string]> = [
    ['INSERT INTO t VALUES (1)', 'leading write verb'],
    ['DROP TABLE trades', 'leading DDL'],
    ['UPDATE t SET x = 1', 'leading UPDATE'],
    // Verbs QuestDB has that a naive denylist misses.
    ['SET foo = 1', 'SET'],
    ['CHECKPOINT CREATE', 'CHECKPOINT'],
    ['CANCEL QUERY 1', 'CANCEL'],
    ['ALTER TABLE t DEDUP DISABLE', 'ALTER/DEDUP'],
    // Multi-statement injection — node-postgres' simple query path would run
    // both halves, so anything after `;` is refused outright.
    ['SELECT 1; DROP TABLE trades', 'multi-statement'],
    ["SELECT * FROM t WHERE a = 'x'; DELETE FROM t", 'multi-statement via literal'],
    // Write verbs hidden inside a CTE or subquery.
    ['WITH x AS (DELETE FROM t RETURNING 1) SELECT * FROM x', 'verb in CTE'],
    ['SELECT * FROM (INSERT INTO t VALUES (1))', 'verb in subquery'],
    // Attacker shapes: unbalanced quoting used to smuggle text past a lexer.
    ["SELECT * FROM t WHERE a = 'unterminated", 'unterminated literal'],
    ['SELECT * FROM t /* unterminated', 'unterminated block comment'],
    ['SELECT $$ unterminated', 'unterminated dollar-quote'],
    ['', 'empty'],
    ['   ', 'whitespace only'],
  ];

  for (const [sql, label] of denied) {
    it(label, () => {
      const verdict = checkReadOnlySql(sql);
      expect(verdict.ok).toBe(false);
      expect(verdict.reason).toBeTruthy();
    });
  }

  it('reports the blocked keyword so an agent can self-correct', () => {
    expect(checkReadOnlySql('SELECT * FROM (INSERT INTO t VALUES (1))').blockedKeyword).toBe(
      'INSERT'
    );
  });

  it('does not mistake a positional parameter for a dollar-quote', () => {
    expect(checkReadOnlySql('SELECT * FROM t WHERE id = $1')).toEqual({ ok: true });
  });

  it('strips dollar-quoted bodies rather than scanning them', () => {
    expect(checkReadOnlySql("SELECT $tag$ DROP TABLE t $tag$ FROM x")).toEqual({ ok: true });
  });
});

describe('checkPredicateFragment', () => {
  it('accepts a bare predicate', () => {
    expect(checkPredicateFragment("symbol = 'BTC-USD' AND price > 100")).toEqual({ ok: true });
  });

  it('rejects statement termination', () => {
    expect(checkPredicateFragment("1=1; DROP TABLE t").ok).toBe(false);
  });

  it('rejects a write verb', () => {
    expect(checkPredicateFragment('x IN (SELECT 1) OR DELETE').ok).toBe(false);
  });
});

describe('quoteSqlString', () => {
  it('wraps and doubles embedded quotes', () => {
    expect(quoteSqlString('trades')).toBe("'trades'");
    expect(quoteSqlString("o'brien")).toBe("'o''brien'");
  });

  it('neutralizes an injection attempt in a table name', () => {
    // table_columns() rejects bind params, so names are inlined — this is the
    // only thing standing between a crafted name and a broken-out statement.
    const quoted = quoteSqlString("t'); DROP TABLE users; --");
    expect(quoted).toBe("'t''); DROP TABLE users; --'");
    expect(checkReadOnlySql(`SELECT * FROM table_columns(${quoted})`)).toEqual({ ok: true });
  });
});
