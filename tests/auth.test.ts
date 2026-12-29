/**
 * Okta mode, tested over real HTTP: a local JWKS endpoint stands in for the
 * tenant, and tokens are signed with real keys, so the checks that matter
 * (signature, issuer, audience, expiry, algorithm, scope) actually run.
 */

import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import express from 'express';
import { exportJWK, exportSPKI, generateKeyPair, SignJWT, UnsecuredJWT } from 'jose';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  createOktaMiddleware,
  loadOktaConfig,
  protectedResourceMetadata,
  resolveAuthMode,
  SCOPE_READ,
} from '../src/auth.js';

const ISSUER = 'https://tenant.example/oauth2/default';
const AUDIENCE = 'api://questllens';
const METADATA_URL = 'https://ql.example/.well-known/oauth-protected-resource';

type Keys = Awaited<ReturnType<typeof generateKeyPair>>;
let good: Keys;
let foreign: Keys;
let jwksServer: Server;
let appServer: Server;
let jwksUrl: string;
let appUrl: string;
let jwksHits = 0;

const listen = async (s: Server) => {
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', r));
  return `http://127.0.0.1:${(s.address() as AddressInfo).port}`;
};

const now = () => Math.floor(Date.now() / 1000);

function sign(over: Record<string, unknown> = {}, key: CryptoKey = good.privateKey, kid = 'k1') {
  const claims: Record<string, unknown> = {
    iss: ISSUER, aud: AUDIENCE, sub: 'someone', exp: now() + 300, scp: [SCOPE_READ], ...over,
  };
  for (const k of Object.keys(claims)) if (claims[k] === undefined) delete claims[k];
  return new SignJWT(claims).setProtectedHeader({ alg: 'RS256', kid }).sign(key);
}

const call = (authorization?: string) =>
  fetch(appUrl, { method: 'POST', headers: authorization ? { authorization } : {} });

beforeAll(async () => {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  good = await generateKeyPair('RS256', { extractable: true });
  foreign = await generateKeyPair('RS256', { extractable: true });
  const jwk = { ...(await exportJWK(good.publicKey)), kid: 'k1', alg: 'RS256', use: 'sig' };
  jwksServer = createServer((_req, res) => {
    jwksHits++;
    res.setHeader('content-type', 'application/json').end(JSON.stringify({ keys: [jwk] }));
  });
  jwksUrl = await listen(jwksServer);

  const app = express();
  app.post('/', await createOktaMiddleware({ issuer: ISSUER, audience: AUDIENCE, jwksUrl }, METADATA_URL),
    (_req, res) => { res.json({ reached: true }); });
  appServer = createServer(app);
  appUrl = await listen(appServer);
});

afterAll(() => {
  vi.restoreAllMocks();
  jwksServer.close();
  appServer.close();
});

describe('okta mode — accepted tokens', () => {
  it.each([
    ['scp array (Okta)', {}],
    ['scope string (RFC 9068)', { scp: undefined, scope: `openid ${SCOPE_READ}` }],
    ['audience list that includes this API', { aud: ['api://other', AUDIENCE] }],
    ['expired within the 60s leeway', { exp: now() - 20 }],
  ])('%s', async (_name, over) => {
    expect((await call(`Bearer ${await sign(over)}`)).status).toBe(200);
  });

  it('matches the scheme case-insensitively', async () => {
    expect((await call(`bearer ${await sign()}`)).status).toBe(200);
  });
});

describe('okta mode — rejected tokens', () => {
  it.each([
    ['wrong issuer', { iss: 'https://evil.example/oauth2/default' }],
    ['no issuer', { iss: undefined }],
    ['another API in the same tenant', { aud: 'api://other' }],
    ['no audience', { aud: undefined }],
    ['expired', { exp: now() - 120 }],
    ['no expiry', { exp: undefined }],
    ['not valid yet', { nbf: now() + 600 }],
    ['no subject', { sub: undefined }],
  ])('401 for %s', async (_name, over) => {
    const res = await call(`Bearer ${await sign(over)}`);
    expect(res.status).toBe(401);
    expect(res.headers.get('www-authenticate')).toContain('error="invalid_token"');
  });

  it('401 for a signature from another key claiming a known key id', async () => {
    expect((await call(`Bearer ${await sign({}, foreign.privateKey)}`)).status).toBe(401);
  });

  it('401 for alg=none', async () => {
    const token = new UnsecuredJWT({ scp: [SCOPE_READ] })
      .setIssuer(ISSUER).setAudience(AUDIENCE).setSubject('someone').setExpirationTime('5m').encode();
    expect((await call(`Bearer ${token}`)).status).toBe(401);
  });

  it('401 for HS256 signed with the public key', async () => {
    const secret = new TextEncoder().encode(await exportSPKI(good.publicKey));
    const token = await new SignJWT({ scp: [SCOPE_READ] }).setProtectedHeader({ alg: 'HS256', kid: 'k1' })
      .setIssuer(ISSUER).setAudience(AUDIENCE).setSubject('someone').setExpirationTime('5m').sign(secret);
    expect((await call(`Bearer ${token}`)).status).toBe(401);
  });

  it.each([undefined, 'Bearer', 'Bearer ', 'Basic abc', 'Bearer not-a-jwt', 'Bearer a b'])(
    '401 with discovery for Authorization %j', async (header) => {
      const res = await call(header);
      expect(res.status).toBe(401);
      expect(res.headers.get('www-authenticate')).toContain(`resource_metadata="${METADATA_URL}"`);
    });

  it.each([
    ['no scope at all', { scp: undefined }],
    ['only another server\'s scope', { scp: ['pgllens.read'] }],
    ['a scope that merely starts the same', { scp: undefined, scope: `${SCOPE_READ}er` }],
  ])('403 for %s', async (_name, over) => {
    const res = await call(`Bearer ${await sign(over)}`);
    expect(res.status).toBe(403);
    expect(res.headers.get('www-authenticate')).toContain(`scope="${SCOPE_READ}"`);
  });

  it('never returns the token', async () => {
    const token = await sign({ aud: 'api://other' });
    const res = await call(`Bearer ${token}`);
    expect((await res.text()) + res.headers.get('www-authenticate')).not.toContain(token);
  });

  it('does not refetch the keys for every forged key id', async () => {
    const before = jwksHits;
    for (let i = 0; i < 20; i++) {
      expect((await call(`Bearer ${await sign({}, foreign.privateKey, `forged-${i}`)}`)).status).toBe(401);
    }
    expect(jwksHits - before).toBeLessThanOrEqual(1);
  });
});

describe('okta mode — startup', () => {
  it('refuses to start when the signing keys cannot be fetched', async () => {
    const down = createServer((_req, res) => { res.statusCode = 500; res.end(); });
    const url = await listen(down);
    await expect(createOktaMiddleware({ issuer: ISSUER, audience: AUDIENCE, jwksUrl: url }, METADATA_URL))
      .rejects.toThrow(/JWKS fetch/);
    down.close();
  });

  it('derives the key URL from the issuer', () => {
    expect(loadOktaConfig({ OKTA_ISSUER: ISSUER, OKTA_AUDIENCE: AUDIENCE }).jwksUrl).toBe(`${ISSUER}/v1/keys`);
    expect(loadOktaConfig({ OKTA_ISSUER: ISSUER, OKTA_AUDIENCE: AUDIENCE, OKTA_JWKS_URL_OVERRIDE: 'https://m/k' }).jwksUrl)
      .toBe('https://m/k');
  });

  it.each([
    [{ OKTA_AUDIENCE: AUDIENCE }, /OKTA_ISSUER/],
    [{ OKTA_ISSUER: ISSUER }, /OKTA_AUDIENCE/],
    [{ OKTA_ISSUER: ISSUER, OKTA_AUDIENCE: ' ' }, /OKTA_AUDIENCE/],
  ])('refuses %j', (env, message) => {
    expect(() => loadOktaConfig(env)).toThrow(message);
  });

  it('advertises Okta as the authorization server', () => {
    expect(protectedResourceMetadata('https://ql.example', ISSUER)).toEqual({
      resource: 'https://ql.example',
      authorization_servers: [ISSUER],
      bearer_methods_supported: ['header'],
      scopes_supported: [SCOPE_READ, 'offline_access'],
    });
  });
});

describe('resolveAuthMode', () => {
  it.each([
    [[], {}, 'none'],
    [['--oauth'], {}, 'password'],
    [['--oauth'], { MCP_AUTH_MODE: 'none' }, 'password'],
    [['--oauth'], { MCP_AUTH_MODE: 'okta' }, 'okta'],
    [[], { MCP_AUTH_MODE: 'okta' }, 'okta'],
    [[], { MCP_AUTH_MODE: '' }, 'none'],
    [[], { MCP_AUTH_MODE: 'password', MCP_AUTH_PASSWORD: 'x' }, 'password'],
  ])('%j %j -> %s', (argv, env, expected) => {
    expect(resolveAuthMode(argv, env)).toBe(expected);
  });

  it('refuses an unknown mode instead of starting without auth', () => {
    expect(() => resolveAuthMode([], { MCP_AUTH_MODE: 'Okta' })).toThrow(/none, password or okta/);
  });

  it('refuses password mode without a password', () => {
    expect(() => resolveAuthMode([], { MCP_AUTH_MODE: 'password' })).toThrow(/MCP_AUTH_PASSWORD/);
  });
});
