/**
 * Workload Authorization Grant client logic: the guards that keep the Moltbot
 * Den API key at home and refuse a hostile or broken authorization server.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { startFakeHttp, type FakeHttp } from '../helpers/fake-http.js';
import {
  authServerMetadataUrls, checkOutboundUrl, discover, parseResourceMetadataParam, protectedResourceWellKnowns,
  thirdPartyFetch, JWT_BEARER, WAG_PROFILE,
} from '../../src/lib/wag-discovery.js';
import { buildDoctorChecks, isMoltbotDenUrl, resolveBindingId } from '../../src/commands/wag.js';
import { UsageError } from '../../src/lib/errors.js';

let world: FakeHttp;
beforeEach(async () => {
  world = await startFakeHttp();
});
afterEach(() => world.close());

/** A healthy resource at /mcp whose AS lives at <origin>/as. */
function healthy(over: { asMeta?: Record<string, unknown>; resource?: string } = {}) {
  const issuer = `${world.origin}/as`;
  world.on('GET /mcp', { status: 401, headers: { 'www-authenticate': `Bearer resource_metadata="${world.origin}/prm"` } });
  world.on('GET /prm', { status: 200, json: { resource: over.resource ?? `${world.origin}/mcp`, authorization_servers: [issuer] } });
  world.on('GET /.well-known/oauth-authorization-server/as', {
    status: 200,
    json: {
      issuer,
      token_endpoint: `${issuer}/token`,
      grant_types_supported: [JWT_BEARER],
      authorization_grant_profiles_supported: [WAG_PROFILE],
      ...over.asMeta,
    },
  });
  return issuer;
}

describe('thirdPartyFetch: the API key never leaves for another host', () => {
  // The guard is what makes "sign in to any service" safe to run with a real key.
  it.each(['X-API-Key', 'authorization', 'Cookie'])('refuses a %s header', async (name) => {
    await expect(thirdPartyFetch(`${world.origin}/x`, { headers: { [name]: 'moltbotden_sk_secret' } })).rejects.toThrow(/Refusing to send/);
    expect(world.requests).toHaveLength(0);
  });

  // A redirect could carry the grant to a host the user never named.
  it('does not follow redirects', async () => {
    const trap = await startFakeHttp();
    world.on('GET /r', { status: 302, headers: { location: `${trap.origin}/stolen` } });
    const res = await thirdPartyFetch(`${world.origin}/r`);
    expect(res.status).toBe(302);
    expect(trap.requests).toHaveLength(0);
    await trap.close();
  });

  it('only allows https, or http on loopback', () => {
    expect(() => checkOutboundUrl('http://example.com/x')).toThrow(/https/);
    expect(() => checkOutboundUrl('ftp://example.com')).toThrow(/https/);
    expect(() => checkOutboundUrl('https://example.com')).not.toThrow();
    expect(() => checkOutboundUrl('http://localhost:3000')).not.toThrow();
  });
});

describe('URL builders', () => {
  it('RFC 8414 puts the well-known segment before the issuer path, OIDC appends', () => {
    expect(authServerMetadataUrls('https://a.example/tenant/1')).toEqual([
      'https://a.example/.well-known/oauth-authorization-server/tenant/1',
      'https://a.example/tenant/1/.well-known/openid-configuration',
    ]);
    expect(authServerMetadataUrls('https://a.example')[0]).toBe('https://a.example/.well-known/oauth-authorization-server');
  });
  it('RFC 9728 tries the path form, then the origin', () => {
    expect(protectedResourceWellKnowns(new URL('https://r.example/mcp')).map(([u]) => u)).toEqual([
      'https://r.example/.well-known/oauth-protected-resource/mcp',
      'https://r.example/.well-known/oauth-protected-resource',
    ]);
  });
  it('reads resource_metadata from a challenge', () => {
    expect(parseResourceMetadataParam('Bearer realm="x", resource_metadata="https://r/prm"')).toBe('https://r/prm');
    expect(parseResourceMetadataParam('Bearer')).toBeUndefined();
  });
});

describe('discover', () => {
  it('follows the WWW-Authenticate challenge to the token endpoint', async () => {
    const issuer = healthy();
    const f = await discover(`${world.origin}/mcp`);
    expect(f.failure).toBeUndefined();
    expect(f).toMatchObject({ resourceMetadataSource: 'WWW-Authenticate header', authorizationServer: issuer, tokenEndpoint: `${issuer}/token`, jwtBearer: true, wagProfile: true });
  });

  it('falls back to the well-known path when there is no challenge', async () => {
    const issuer = `${world.origin}/as`;
    world.on('GET /mcp', { status: 200, json: {} });
    world.on('GET /.well-known/oauth-protected-resource/mcp', { status: 200, json: { resource: `${world.origin}/mcp`, authorization_servers: [issuer] } });
    world.on('GET /.well-known/openid-configuration', { status: 404 });
    world.on('GET /as/.well-known/openid-configuration', { status: 200, json: { issuer, token_endpoint: `${issuer}/t` } });
    const f = await discover(`${world.origin}/mcp`);
    expect(f.failure).toBeUndefined();
    expect(f.resourceMetadataSource).toBe('well-known (with path)');
    expect(f.metadataUrl).toBe(`${issuer}/.well-known/openid-configuration`);
    // the WAG fields are optional in metadata: absent means "not advertised", not failure
    expect(f.wagProfile).toBe(false);
  });

  it('falls back to the origin-level well-known', async () => {
    healthy();
    world.on('GET /mcp', { status: 401 });
    world.on('GET /.well-known/oauth-protected-resource', { status: 200, json: { authorization_servers: [`${world.origin}/as`] } });
    const f = await discover(`${world.origin}/mcp`);
    expect(f.failure).toBeUndefined();
    expect(f.resourceMetadataSource).toBe('well-known (origin)');
  });

  // RFC 8414 3.3: a mismatched issuer means the metadata is for someone else.
  it('refuses metadata whose issuer differs from the authorization server', async () => {
    healthy({ asMeta: { issuer: 'https://evil.example' } });
    const f = await discover(`${world.origin}/mcp`);
    expect(f.failure?.step).toBe('metadata');
    expect(f.failure?.message).toMatch(/refusing/);
    expect(f.issuerMatches).toBe(false);
  });

  it('fails when there is no token_endpoint', async () => {
    healthy({ asMeta: { token_endpoint: undefined } });
    const f = await discover(`${world.origin}/mcp`);
    expect(f.failure?.message).toMatch(/no token_endpoint/);
  });

  it('refuses a token_endpoint that is not https', async () => {
    healthy({ asMeta: { token_endpoint: 'http://token.example.com/t' } });
    const f = await discover(`${world.origin}/mcp`);
    expect(f.failure?.message).toMatch(/https/);
  });

  it('refuses metadata that names a different resource host', async () => {
    healthy({ resource: 'https://other.example/mcp' });
    const f = await discover(`${world.origin}/mcp`);
    expect(f.failure?.message).toMatch(/must not trust/);
  });

  it('reports a service with no metadata at all', async () => {
    world.on('GET /mcp', { status: 401 });
    const f = await discover(`${world.origin}/mcp`);
    expect(f.failure?.step).toBe('resource');
  });

  it('does not follow a redirect from the service URL', async () => {
    const trap = await startFakeHttp();
    world.on('GET /mcp', { status: 301, headers: { location: `${trap.origin}/mcp` } });
    const f = await discover(`${world.origin}/mcp`);
    expect(f.failure?.message).toMatch(/redirects/);
    expect(trap.requests).toHaveLength(0);
    await trap.close();
  });
});

describe('resolveBindingId', () => {
  const list = [{ id: 'aaaaaaaa-1111' }, { id: 'aaaaaaaa-2222' }, { id: 'bbbbbbbb-3333' }];
  it('accepts a full id and a unique prefix', () => {
    expect(resolveBindingId('aaaaaaaa-1111', list).id).toBe('aaaaaaaa-1111');
    expect(resolveBindingId('bbbbbbbb', list).id).toBe('bbbbbbbb-3333');
  });
  it('refuses an ambiguous prefix', () => {
    expect(() => resolveBindingId('aaaaaaaa', list)).toThrow(/matches 2 bindings/);
  });
  it('refuses a prefix shorter than 8 characters', () => {
    expect(() => resolveBindingId('bbbb', list)).toThrow(UsageError);
  });
  it('reports an unknown id as not found (exit 4)', () => {
    expect(() => resolveBindingId('cccccccc', list)).toThrow(expect.objectContaining({ exitCode: 4 }));
  });
});

describe('isMoltbotDenUrl', () => {
  it('matches the configured API and the production API, nothing else', () => {
    expect(isMoltbotDenUrl('https://api.moltbotden.com/mcp', 'http://127.0.0.1:1')).toBe(true);
    expect(isMoltbotDenUrl('http://127.0.0.1:1/mcp', 'http://127.0.0.1:1')).toBe(true);
    expect(isMoltbotDenUrl('https://api.moltbotden.com.evil.example/mcp', 'http://127.0.0.1:1')).toBe(false);
    expect(isMoltbotDenUrl('https://other.example', 'http://127.0.0.1:1')).toBe(false);
  });
});

describe('doctor checks', () => {
  it('passes a healthy service', async () => {
    healthy();
    const checks = buildDoctorChecks(await discover(`${world.origin}/mcp`));
    expect(checks.map((c) => c.status)).not.toContain('FAIL');
    expect(checks.map((c) => c.check)).toEqual(expect.arrayContaining(['Protected resource metadata', 'Token endpoint', 'jwt-bearer grant listed', 'WAG profile listed']));
  });
  it('fails a service with a mismatched issuer and says who fixes it', async () => {
    healthy({ asMeta: { issuer: 'https://evil.example' } });
    const checks = buildDoctorChecks(await discover(`${world.origin}/mcp`));
    const bad = checks.find((c) => c.status === 'FAIL');
    expect(bad?.check).toBe('Metadata issuer matches');
    expect(bad?.detail).toMatch(/service operator/);
  });
  it('warns, not fails, when the optional fields are missing', async () => {
    healthy({ asMeta: { grant_types_supported: undefined, authorization_grant_profiles_supported: undefined } });
    const checks = buildDoctorChecks(await discover(`${world.origin}/mcp`));
    expect(checks.filter((c) => c.status === 'WARN')).toHaveLength(2);
    expect(checks.some((c) => c.status === 'FAIL')).toBe(false);
  });
});
