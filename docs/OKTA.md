# Okta mode

`MCP_AUTH_MODE=okta` makes QuestLLens an OAuth **resource server**: it checks access tokens your Okta tenant
issued. It issues nothing, stores no credential, and has no `/oauth/*` routes.

## In Okta

You need a **custom authorization server**; the built-in *Org* server can't issue a token for a specific audience.
Okta Integrator Free orgs come with one, named `default`. Production orgs need the API Access Management add-on.

1. **Security > API > Authorization Servers:** open the server and note its **Issuer** and **Audience**.
2. **Scopes:** add `questllens.read`. Leave *Set as a default scope* off, or every token gets it.
3. **Applications:** create an app integration for the MCP client, with the authorization code grant and refresh
   tokens. For Claude, the sign-in redirect URI is `https://claude.ai/api/mcp/auth_callback`. Leave **DPoP** off.
4. **Assign** the people who may use it. This is what decides who gets in.
5. **Access Policies:** add a policy and a rule that allow this app `questllens.read` and `offline_access`. Without
   one, Okta refuses to issue a token.

## In QuestLLens

```bash
MCP_AUTH_MODE=okta
OKTA_ISSUER=https://your-tenant.okta.com/oauth2/default   # exactly as Okta shows it
OKTA_AUDIENCE=api://default                               # exactly as Okta shows it
EXTERNAL_BASE_URL=https://questllens.example.com          # the address clients use, without /mcp
```

The server fetches Okta's signing keys when it starts and needs outbound HTTPS to the tenant.

## In Claude

Add a custom connector with `https://questllens.example.com/mcp`, choose OAuth and your own OAuth client, and enter
the client ID (and secret, if the app has one) from step 3.

## One scope, on purpose

`questllens.read` covers all tools. `get_running_queries` shows other users' SQL, but a separate scope for it would
protect nothing: `query` can read the same `query_activity()` function. Limit that in QuestDB, not here.

Servers that share an authorization server share its audience, and only the scope tells their tokens apart. Give a
client only the scopes of the servers it should reach.

## Troubleshooting

The server logs why it rejected a token, never the token.

| Symptom | Cause |
|---|---|
| Exits at start with `JWKS fetch ... failed` | `OKTA_ISSUER` is wrong, or the tenant can't be reached. |
| Every call is 401 | `OKTA_AUDIENCE` or `OKTA_ISSUER` is not exactly what Okta shows, or the token is from the Org server. |
| 403 `insufficient_scope` | The access policy doesn't grant the client `questllens.read`. |
| `/oauth/authorize` is 404 | Correct. That route exists only in password mode. |
