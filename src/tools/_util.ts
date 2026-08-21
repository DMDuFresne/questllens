/**
 * Shared utilities for tool implementations
 */

/**
 * Quote a QuestDB identifier (table or column name) for safe interpolation
 * into dynamic SQL. Rejects names that contain characters which could break
 * out of the quoted identifier.
 */
export function quoteIdent(name: string): string {
  if (!/^[A-Za-z0-9_\-. ]+$/.test(name)) {
    throw new Error(`Invalid identifier: ${name}`);
  }
  return `"${name}"`;
}
