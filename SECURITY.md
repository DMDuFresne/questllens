# Security Policy

## Reporting a vulnerability

Report security issues privately via
[GitHub Security Advisories](https://github.com/DMDuFresne/questllens/security/advisories/new),
or by email to **security@abelara.com**.

Please don't open a public issue for a vulnerability. Include the version or commit,
the configuration involved (OAuth on or off, behind a proxy or not), and the smallest
input that reproduces it. Expect an acknowledgement within a few business days.

This is a small project with no bug bounty. Credit in the release notes is offered
unless you'd rather stay anonymous.

## Supported versions

Fixes land on `main` and ship in the next tagged release. Only the latest release is
supported; there are no backport branches.

## What is in scope

The security boundary this project claims:

- **The read-only guarantee.** Any input to the `query` tool, or to any tool's
  free-text argument, that causes a write, DDL, or admin statement to execute is a
  vulnerability. So is any input that executes a second statement.
- **Identifier and predicate injection.** Table and column names are interpolated into
  SQL as text because QuestDB's system functions reject bind parameters. Breaking out of
  `quoteIdent` or the `where` / predicate validation is in scope.
- **The OAuth flow**, when `--oauth` is enabled: authorization-code or token issuance to
  a party that shouldn't get one, PKCE bypass, redirect-URI validation bypass, rate-limit
  evasion, or timing leaks in password comparison.
- **Okta mode**, `MCP_AUTH_MODE=okta`: accepting a token that is forged, expired, minted for
  another audience or issuer, or without the `questllens.read` scope.
- **Unauthenticated access** to `/mcp` or any tool while OAuth is enabled.
- **Secret disclosure** — the connection string, tokens, or the auth password appearing
  in a response, a log line, or an error message.

## What is out of scope

- **Anything reachable with legitimately granted read access.** This is a lens onto a
  database. If the configured role can read a table, so can the agent, by design. Restrict
  it with a read-only least-privilege database role — see the README's Security section.
- **Running without `--oauth` or Okta mode on an exposed network.** Without either there is no
  authentication; that is documented, not a defect. Don't expose it publicly that way.
- **Resource exhaustion via expensive-but-valid queries.** `QUERY_TIMEOUT_MS` and
  `MAX_ROWS` are guardrails, not a scheduler. A read-only role plus QuestDB-side limits is
  the answer.
- **`TRUST_PROXY_HEADERS=true` with no trusted proxy in front.** Setting it means you have
  asserted a proxy you control is the only route in; spoofed `X-Forwarded-For` in that
  configuration is the documented consequence of the setting, not a bug.
- **Vulnerabilities in QuestDB itself.** Report those to
  [QuestDB](https://github.com/questdb/questdb/security).
- Missing hardening headers on the `/health` endpoint, or version disclosure via
  `server_info`.

## Deployment notes that prevent most issues

1. Give the server a **read-only database role**. The application-layer read-only path is
   defense-in-depth, not a substitute for database permissions.
2. Use `MCP_AUTH_MODE=okta` for anything on the internet. On a private network, at least
   enable `--oauth` and set `MCP_AUTH_PASSWORD`.
3. Set `MCP_ALLOWED_ORIGINS` explicitly rather than relying on the localhost default.
4. Set `TRUST_PROXY_HEADERS=true` **only** behind a proxy you control — otherwise the
   login rate limiter counts the proxy as the sole client and one attacker can lock
   everyone out.
5. Keep `.env` out of version control. It holds the connection string and auth password.
