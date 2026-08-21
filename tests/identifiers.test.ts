/**
 * `quoteIdent` is the other half of the injection boundary. QuestDB system
 * functions reject bind parameters, so table and column names are interpolated
 * into SQL as text — this is the only thing standing between a crafted name
 * and a broken-out statement.
 */

import { describe, it, expect } from 'vitest';
import { quoteIdent } from '../src/tools/_util.js';
import { checkReadOnlySql } from '../src/database/sql-safety.js';

describe('quoteIdent — accepts real QuestDB identifiers', () => {
  it.each([
    // Hyphens are safe: the result is "t--x", so `--` sits inside a quoted
    // identifier and is never read as a comment.
    't--x',
    'trades',
    'sensor_readings',
    'my-table',
    'schema.table',
    'with space',
    'Mixed_Case123',
  ])('%s', (name) => {
    expect(quoteIdent(name)).toBe(`"${name}"`);
  });
});

describe('quoteIdent — rejects anything that could break out', () => {
  it.each([
    ['embedded double quote', 't"x'],
    ['statement terminator', 't; DROP TABLE users'],
    ['single quote', "t'x"],
    ['block comment open', 't/*x'],
    ['parenthesis', 't(x)'],
    ['newline', 't\nx'],
    ['backslash', 't\\x'],
    ['empty', ''],
    ['comma', 'a,b'],
    ['star', 't*'],
  ])('%s', (_label, name) => {
    // Rejecting is the only safe option: there is no escaping scheme here,
    // so a name that can't be represented must not reach the query.
    expect(() => quoteIdent(name)).toThrow(/Invalid identifier/);
  });
});

describe('quoteIdent output survives the read-only checker', () => {
  it('produces SQL the safety layer still accepts', () => {
    const sql = `SELECT * FROM ${quoteIdent('my-table')} WHERE ${quoteIdent('device id')} = 'a'`;
    expect(checkReadOnlySql(sql)).toEqual({ ok: true });
  });

  it('keeps a quoted identifier from being read as a keyword', () => {
    // "DROP" as a column name is inert once quoted — the tokenizer strips
    // double-quoted spans before the denylist runs.
    expect(checkReadOnlySql(`SELECT ${quoteIdent('DROP')} FROM t`)).toEqual({ ok: true });
  });
});
