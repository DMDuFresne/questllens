/**
 * Static descriptions for QuestDB tools
 *
 * Domain-specific documentation should be supplied via:
 *   - DOMAIN_CONTEXT_FILE: Path to a markdown file with domain documentation
 *   - DOMAIN_CONTEXT: Inline domain context text
 */

export const DOMAIN_CONCEPTS = '';
export const SCHEMA_OVERVIEW = '';

export const QUERY_TOOL_DESCRIPTION = `Execute read-only SQL queries against the QuestDB instance.

## Security
- Only SELECT queries are allowed (writes blocked at the application layer)
- QuestDB has no equivalent of \`BEGIN READ ONLY\`; the keyword scanner is the primary write barrier
- Statement timeout prevents long-running queries
- Results are capped to prevent memory issues

## Time-Series Best Practices
- Filter on the **designated timestamp** column first; QuestDB prunes partitions by it
- Use \`SAMPLE BY\` for downsampling instead of \`GROUP BY\` on truncated timestamps
- Use \`LATEST ON ts PARTITION BY <symbol>\` to fetch the most recent row per series
- Use \`ASOF JOIN\` to align rows from two tables on time
- Always filter SYMBOL columns before time predicates — QuestDB indexes symbols separately

## Discovery
- \`list_tables\` — every table with designated timestamp, partitioning, WAL flag
- \`describe_table\` — columns, SYMBOL config, dedup keys, optional time range and symbol stats
- \`get_partitions\` — disk layout (pass \`summary=true\` for a roll-up)
- \`suggest_sample_by\` — pick the right SAMPLE BY interval before writing the query
- \`server_info\` — version + feature detection (call once per session)`;
