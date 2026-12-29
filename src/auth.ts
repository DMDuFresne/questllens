/**
 * Auth mode selection, and Okta resource-server mode.
 *
 * In okta mode QuestLLens is NOT an authorization server: it issues nothing,
 * stores no credential, and serves no /oauth/* route. It verifies an access
 * token the Okta tenant minted, against that tenant's published signing keys.
 */

import type { NextFunction, Request, Response } from 'express';
import { createRemoteJWKSet, jwtVerify } from 'jose';

export const SCOPE_READ = 'questllens.read';

// Clock skew allowance on exp/nbf. A constant rather than a setting: raising it
// weakens a security control.
const LEEWAY_S = 60;

export type AuthMode = 'none' | 'password' | 'okta';

export interface OktaConfig {
  issuer: string;
  audience: string;
  jwksUrl: string;
}

/**
 * MCP_AUTH_MODE decides. `--oauth` predates it and still means password mode,
 * but only while MCP_AUTH_MODE is unset or `none`: docker-compose.yml passes
 * the flag, and it must not override an explicit choice.
 */
export function resolveAuthMode(argv: string[], env: NodeJS.ProcessEnv): AuthMode {
  const mode = env.MCP_AUTH_MODE?.trim() || 'none';
  if (mode !== 'none' && mode !== 'password' && mode !== 'okta') {
    // Fail closed: a typo must never start an unauthenticated server.
    throw new Error(`MCP_AUTH_MODE must be none, password or okta (got "${mode}")`);
  }
  if (mode === 'password' && !env.MCP_AUTH_PASSWORD) {
    throw new Error('MCP_AUTH_MODE=password requires MCP_AUTH_PASSWORD');
  }
  return mode === 'none' && argv.includes('--oauth') ? 'password' : mode;
}

export function loadOktaConfig(env: NodeJS.ProcessEnv): OktaConfig {
  const issuer = env.OKTA_ISSUER?.trim();
  const audience = env.OKTA_AUDIENCE?.trim();
  if (!issuer) throw new Error('MCP_AUTH_MODE=okta requires OKTA_ISSUER');
  if (!audience) throw new Error('MCP_AUTH_MODE=okta requires OKTA_AUDIENCE');
  return {
    issuer,
    audience,
    jwksUrl: env.OKTA_JWKS_URL_OVERRIDE?.trim() || `${issuer.replace(/\/+$/, '')}/v1/keys`,
  };
}

/** RFC 9728: points MCP clients at Okta as the authorization server. */
export function protectedResourceMetadata(baseUrl: string, issuer: string) {
  return {
    resource: baseUrl,
    authorization_servers: [issuer],
    bearer_methods_supported: ['header'],
    // offline_access: Okta only mints a refresh token when asked for one.
    scopes_supported: [SCOPE_READ, 'offline_access'],
  };
}

function hasReadScope(claims: Record<string, unknown>): boolean {
  // Okta sends `scp` as an array; `scope` as a space-separated string is the RFC 9068 form.
  const raw = claims.scp ?? claims.scope;
  const scopes = typeof raw === 'string' ? raw.split(' ') : raw;
  return Array.isArray(scopes) && scopes.includes(SCOPE_READ);
}

/**
 * Bearer gate for /mcp in okta mode.
 *
 * Fetches the signing keys once before returning and rejects if it can't, so
 * a wrong issuer stops the server at boot. After that jose caches the keys and
 * rate-limits the refetch an unknown `kid` triggers, so forged key ids can't
 * turn this server into a request flood aimed at the tenant.
 */
export async function createOktaMiddleware(okta: OktaConfig, resourceMetadataUrl: string) {
  const jwks = createRemoteJWKSet(new URL(okta.jwksUrl));
  try {
    await jwks.reload();
  } catch (error) {
    throw new Error(`JWKS fetch from ${okta.jwksUrl} failed: ${(error as Error).message}`);
  }

  const reject = (res: Response, status: number, error: string, description: string, challenge = '') => {
    res
      .status(status)
      .set('WWW-Authenticate', `Bearer ${challenge}resource_metadata="${resourceMetadataUrl}"`)
      .json({ error, error_description: description });
  };

  return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    // RFC 6750: the scheme is case-insensitive, the token is not.
    const token = /^bearer +(\S+)$/i.exec(req.headers.authorization?.trim() ?? '')?.[1];
    if (!token) {
      reject(res, 401, 'invalid_request', 'Bearer token required');
      return;
    }

    let claims: Record<string, unknown>;
    try {
      // Pinning RS256 refuses alg=none and HS256 signed with the public key.
      // The audience check stops a token minted for another API in the tenant
      // from being replayed here.
      ({ payload: claims } = await jwtVerify(token, jwks, {
        algorithms: ['RS256'],
        issuer: okta.issuer,
        audience: okta.audience,
        clockTolerance: LEEWAY_S,
        requiredClaims: ['exp', 'sub'],
      }));
    } catch (error) {
      // The reason is logged, never returned; the token appears in neither.
      console.warn(`Okta token rejected: ${(error as Error).message}`);
      const description = 'Invalid or expired token';
      reject(res, 401, 'invalid_token', description, `error="invalid_token", error_description="${description}", `);
      return;
    }

    if (!hasReadScope(claims)) {
      // 403, not 401: the token is valid, it is just not entitled.
      const description = `This server requires the ${SCOPE_READ} scope`;
      console.warn(`Okta token rejected: missing scope ${SCOPE_READ}`);
      reject(res, 403, 'insufficient_scope', description, `error="insufficient_scope", scope="${SCOPE_READ}", `);
      return;
    }

    next();
  };
}
