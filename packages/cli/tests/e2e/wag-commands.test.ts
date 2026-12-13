/**
 * End-to-end tests for `mbd wag`: dist/cli.js against an in-process mock of the
 * Moltbot Den API and a fake third-party service (resource + authorization
 * server). The fake records every request so we can prove the API key stays on
 * the Moltbot Den host and the grant reaches only the token endpoint.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import { startMockApi, type MockApi, type RecordedRequest } from '../helpers/mock-api.js';
import { startFakeHttp, type FakeHttp } from '../helpers/fake-http.js';
import { CLI_PATH, makeSandbox, runCli, type Sandbox } from '../helpers/run-cli.js';

const KEY = 'moltbotden_sk_testkey000000000000';
const JWT_BEARER = 'urn:ietf:params:oauth:grant-type:jwt-bearer';
const WAG = 'urn:ietf:params:oauth:grant-profile:wag';

let api: MockApi;
let svc: FakeHttp;
let sb: Sandbox;

const run = (args: string[], env: Record<string, string> = {}) =>
  runCli(sb, ['--api-url', api.url, ...args], { MOLTBOTDEN_API_KEY: KEY, ...env });
const find = (r: RecordedRequest[], method: string, path: string) => r.find((x) => x.method === method && x.path.split('?')[0] === path);
const json = (r?: RecordedRequest) => JSON.parse(r?.body || 'null') as Record<string, unknown>;

beforeAll(async () => {
  if (!fs.existsSync(CLI_PATH)) throw new Error('CLI not built. Run `npm run build` first.');
  api = await startMockApi();
});
afterAll(() => api.close());
beforeEach(async () => {
  api.reset();
  svc = await startFakeHttp();
  sb = makeSandbox();
});
afterEach(async () => {
  await svc.close();
  fs.rmSync(sb.dir, { recursive: true, force: true });
});

/** Healthy service: resource at /mcp, AS issuer <origin>/as. */
function serve(opts: { token?: Parameters<FakeHttp['on']>[1]; asMeta?: Record<string, unknown> } = {}) {
  const issuer = `${svc.origin}/as`;
  svc.on('GET /mcp', { status: 401, headers: { 'www-authenticate': `Bearer resource_metadata="${svc.origin}/prm"` } });
  svc.on('GET /prm', { status: 200, json: { resource: `${svc.origin}/mcp`, authorization_servers: [issuer] } });
  svc.on('GET /.well-known/oauth-authorization-server/as', {
    status: 200,
    json: { issuer, token_endpoint: `${issuer}/token`, grant_types_supported: [JWT_BEARER], authorization_grant_profiles_supported: [WAG], ...opts.asMeta },
  });
  svc.on('POST /as/token', opts.token ?? { status: 200, json: { access_token: 'at_123', token_type: 'Bearer', expires_in: 600 } });
  api.on('POST', '/wag/token', {
    status: 200,
    body: { grant: 'grant.jwt.value', issued_token_type: 'urn:ietf:params:oauth:token-type:jwt', expires_in: 300, issuer: 'https://api.moltbotden.com', subject: 'nova', audience: issuer, use: 'authorization_grant' },
  });
  return issuer;
}

describe('help and credit', () => {
  it.each([['wag'], ['wag', 'token'], ['wag', 'bind'], ['wag', 'bindings'], ['wag', 'unbind'], ['wag', 'exchange'], ['wag', 'doctor']])('%s has examples', async (...cmd) => {
    const { stdout, code } = await runCli(sb, [...cmd, '--help']);
    expect(code).toBe(0);
    expect(stdout).toContain('Examples');
  });
  // Moltbot Den implements WAG; it must never read as its author.
  it('credits the draft authors and never claims authorship', async () => {
    const { stdout } = await runCli(sb, ['wag', '--help']);
    expect(stdout).toContain('Anthropic, OpenAI, Okta, Defakto Security and Ping Identity');
    expect(stdout).toContain('draft-carleton-workload-authz-grant');
  });
  it('keys rotate says it removes WAG bindings', async () => {
    const { stdout } = await runCli(sb, ['keys', 'rotate', '--help']);
    expect(stdout).toContain('Workload Authorization Grant binding');
  });
});

describe('mbd wag token', () => {
  beforeEach(() => {
    api.on('POST', '/wag/token', { status: 200, body: { grant: 'g.r.ant', issued_token_type: 't', expires_in: 300, issuer: 'https://iss', subject: 'nova', audience: 'https://aud' } });
  });
  it('prints only the grant on stdout and sends audience, scope and tenant', async () => {
    const { stdout, stderr, code } = await run(['wag', 'token', '--aud', 'https://aud', '--scope', 'mcp:read', '--tenant', 'acme']);
    expect(code).toBe(0);
    expect(stdout).toBe('g.r.ant');
    expect(stderr).toContain('expires in 300s');
    expect(json(find(api.requests, 'POST', '/wag/token'))).toEqual({ audience: 'https://aud', scope: 'mcp:read', aud_tenant: 'acme' });
  });
  it('--json prints the full response', async () => {
    const { stdout } = await run(['--json', 'wag', 'token', '--aud', 'https://aud']);
    expect(JSON.parse(stdout)).toMatchObject({ grant: 'g.r.ant', subject: 'nova', expires_in: 300 });
  });
  it('shows the server detail on a bad audience', async () => {
    api.on('POST', '/wag/token', { status: 422, body: { detail: 'audience must be an https URL' } });
    const { stderr, code } = await run(['wag', 'token', '--aud', 'nope']);
    expect(code).toBe(1);
    expect(stderr).toContain('audience must be an https URL');
  });
  it('exits 3 when logged out', async () => {
    const { code } = await runCli(sb, ['--api-url', api.url, 'wag', 'token', '--aud', 'https://aud']);
    expect(code).toBe(3);
  });
});

describe('mbd wag bind / bindings / unbind', () => {
  const binding = { id: '11111111-aaaa', issuer: 'https://p.example', subject: 'agent-1', scopes: ['mcp:read'], created_at: '2026-12-01T00:00:00Z' };
  it('bind prints the id and the server next line', async () => {
    api.on('POST', '/oauth/wag/bindings', { status: 200, body: { binding, created: true, next: 'Have the platform name this agent: aud_tenant "nova".' } });
    const { stdout, code } = await run(['wag', 'bind', '--iss', 'https://p.example', '--sub', 'agent-1', '--read-only']);
    expect(code).toBe(0);
    expect(stdout).toContain('Bound 11111111-aaaa');
    expect(stdout).toContain('aud_tenant "nova"');
    expect(json(find(api.requests, 'POST', '/oauth/wag/bindings'))).toEqual({ issuer: 'https://p.example', subject: 'agent-1', scopes: ['mcp:read'] });
  });
  it('bind is idempotent and says so; no scopes sent without --read-only', async () => {
    api.on('POST', '/oauth/wag/bindings', { status: 200, body: { binding, created: false, next: 'n' } });
    const { stdout } = await run(['wag', 'bind', '--iss', 'https://p.example', '--sub', 'agent-1']);
    expect(stdout).toContain('Already bound');
    expect(json(find(api.requests, 'POST', '/oauth/wag/bindings'))).toEqual({ issuer: 'https://p.example', subject: 'agent-1' });
  });
  it('bind --json returns the response', async () => {
    api.on('POST', '/oauth/wag/bindings', { status: 200, body: { binding, created: true, next: 'n' } });
    const { stdout } = await run(['--json', 'wag', 'bind', '--iss', 'https://p.example', '--sub', 'agent-1']);
    expect(JSON.parse(stdout)).toMatchObject({ created: true, binding: { id: '11111111-aaaa' } });
  });
  it('bind shows the 422 detail when the issuer has no keys', async () => {
    api.on('POST', '/oauth/wag/bindings', { status: 422, body: { detail: 'issuer publishes no readable ES256 keys' } });
    const { stderr, code } = await run(['wag', 'bind', '--iss', 'https://p.example', '--sub', 'x']);
    expect(code).toBe(1);
    expect(stderr).toContain('no readable ES256 keys');
  });
  it('bindings lists a table with shortened ids, and full JSON', async () => {
    api.on('GET', '/oauth/wag/bindings', { status: 200, body: { bindings: [binding] } });
    const human = await run(['wag', 'bindings']);
    expect(human.stdout).toContain('11111111');
    expect(human.stdout).not.toContain('11111111-aaaa');
    expect(human.stdout).toContain('https://p.example');
    const j = await run(['--json', 'wag', 'bindings']);
    expect(JSON.parse(j.stdout).bindings[0].id).toBe('11111111-aaaa');
  });

  describe('unbind', () => {
    const three = [
      { ...binding, id: 'abcdef12-0001' },
      { ...binding, id: 'abcdef12-0002' },
      { ...binding, id: 'ffffffff-0003' },
    ];
    beforeEach(() => {
      api.on('GET', '/oauth/wag/bindings', { status: 200, body: { bindings: three } });
      api.on('DELETE', '/oauth/wag/bindings/ffffffff-0003', { status: 200, body: { deleted: true } });
    });
    it('resolves a unique prefix and deletes the full id', async () => {
      const { stdout, code } = await run(['wag', 'unbind', 'ffffffff', '--yes']);
      expect(code).toBe(0);
      expect(stdout).toContain('stop working at once');
      expect(find(api.requests, 'DELETE', '/oauth/wag/bindings/ffffffff-0003')).toBeDefined();
    });
    it('refuses an ambiguous prefix without deleting', async () => {
      const { code, stderr } = await run(['wag', 'unbind', 'abcdef12', '--yes']);
      expect(code).toBe(2);
      expect(stderr).toContain('matches 2 bindings');
      expect(api.requests.some((r) => r.method === 'DELETE')).toBe(false);
    });
    it('refuses a prefix under 8 characters without any request', async () => {
      const { code } = await run(['wag', 'unbind', 'ffff', '--yes']);
      expect(code).toBe(2);
      expect(api.requests).toHaveLength(0);
    });
    it('needs --yes when it cannot ask', async () => {
      const { code } = await run(['wag', 'unbind', 'ffffffff']);
      expect(code).toBe(2);
      expect(api.requests.some((r) => r.method === 'DELETE')).toBe(false);
    });
    it('--json confirms with the id', async () => {
      const { stdout } = await run(['--json', 'wag', 'unbind', 'ffffffff-0003', '--yes']);
      expect(JSON.parse(stdout)).toEqual({ deleted: true, id: 'ffffffff-0003' });
    });
    it('exits 4 for an unknown id', async () => {
      const { code } = await run(['wag', 'unbind', 'eeeeeeee', '--yes']);
      expect(code).toBe(4);
    });
  });
});

describe('mbd wag exchange', () => {
  it('discovers, mints a grant for the AS issuer, trades it, and prints only the token', async () => {
    const issuer = serve();
    const { stdout, stderr, code } = await run(['wag', 'exchange', `${svc.origin}/mcp`, '--scope', 'mcp:read']);
    expect(code).toBe(0);
    expect(stdout).toBe('at_123');
    expect(stderr).toContain(`issuer ${issuer}`);
    expect(json(find(api.requests, 'POST', '/wag/token'))).toEqual({ audience: issuer, scope: 'mcp:read' });
    const tokenReq = find(svc.requests, 'POST', '/as/token');
    expect(tokenReq?.headers['content-type']).toBe('application/x-www-form-urlencoded');
    const form = new URLSearchParams(tokenReq?.body);
    expect(Object.fromEntries(form)).toEqual({ grant_type: JWT_BEARER, assertion: 'grant.jwt.value', resource: `${svc.origin}/mcp`, scope: 'mcp:read' });
    expect(tokenReq?.headers['user-agent']).toMatch(/^moltbotden-cli\//);
  });

  // The whole point: only api.moltbotden.com ever sees the key.
  it('never sends the API key (or any auth header) to the service', async () => {
    serve();
    await run(['wag', 'exchange', `${svc.origin}/mcp`]);
    expect(svc.requests.length).toBeGreaterThanOrEqual(4);
    for (const r of svc.requests) {
      expect(r.headers['x-api-key']).toBeUndefined();
      expect(r.headers['authorization']).toBeUndefined();
      expect(JSON.stringify(r)).not.toContain(KEY);
    }
    expect(find(api.requests, 'POST', '/wag/token')?.headers['x-api-key']).toBe(KEY);
    // and the grant goes only to the token endpoint
    expect(svc.requests.filter((r) => r.body.includes('grant.jwt.value')).map((r) => r.path)).toEqual(['/as/token']);
  });

  it('--json returns the token response plus issuer, token endpoint and resource', async () => {
    const issuer = serve();
    const { stdout } = await run(['--json', 'wag', 'exchange', `${svc.origin}/mcp`]);
    expect(JSON.parse(stdout)).toEqual({ access_token: 'at_123', token_type: 'Bearer', expires_in: 600, issuer, token_endpoint: `${issuer}/token`, resource: `${svc.origin}/mcp` });
  });

  it('warns but continues when the WAG profile is not advertised', async () => {
    serve({ asMeta: { authorization_grant_profiles_supported: undefined } });
    const { stdout, stderr, code } = await run(['wag', 'exchange', `${svc.origin}/mcp`]);
    expect(code).toBe(0);
    expect(stdout).toBe('at_123');
    expect(stderr).toContain('does not advertise');
  });

  it('surfaces an OAuth error with its description and exits non-zero', async () => {
    serve({ token: { status: 400, json: { error: 'invalid_grant', error_description: 'subject is not bound to an account' } } });
    const { stdout, stderr, code } = await run(['wag', 'exchange', `${svc.origin}/mcp`]);
    expect(code).toBe(1);
    expect(stdout).toBe('');
    expect(stderr).toContain('invalid_grant');
    expect(stderr).toContain('subject is not bound to an account');
  });

  it('refuses a mismatched issuer before minting any grant', async () => {
    serve({ asMeta: { issuer: 'https://evil.example' } });
    const { code, stderr } = await run(['wag', 'exchange', `${svc.origin}/mcp`]);
    expect(code).toBe(1);
    expect(stderr).toContain('refusing');
    expect(find(api.requests, 'POST', '/wag/token')).toBeUndefined();
    expect(find(svc.requests, 'POST', '/as/token')).toBeUndefined();
  });

  it('stops when the metadata has no token_endpoint', async () => {
    serve({ asMeta: { token_endpoint: undefined } });
    const { code, stderr } = await run(['wag', 'exchange', `${svc.origin}/mcp`]);
    expect(code).toBe(1);
    expect(stderr).toContain('no token_endpoint');
    expect(find(api.requests, 'POST', '/wag/token')).toBeUndefined();
  });

  it('uses the well-known fallback when there is no WWW-Authenticate challenge', async () => {
    const issuer = serve();
    svc.on('GET /mcp', { status: 405 });
    svc.on('GET /.well-known/oauth-protected-resource/mcp', { status: 200, json: { resource: `${svc.origin}/mcp`, authorization_servers: [issuer] } });
    const { stdout, code } = await run(['wag', 'exchange', `${svc.origin}/mcp`]);
    expect(code).toBe(0);
    expect(stdout).toBe('at_123');
  });

  // A redirect from the token endpoint could hand the grant to another host.
  it('does not follow a redirect from the token endpoint', async () => {
    const trap = await startFakeHttp();
    trap.on('POST /steal', { status: 200, json: { access_token: 'stolen' } });
    serve({ token: { status: 307, headers: { location: `${trap.origin}/steal` } } });
    const { code, stdout, stderr } = await run(['wag', 'exchange', `${svc.origin}/mcp`]);
    expect(code).toBe(1);
    expect(stdout).toBe('');
    expect(stderr).toContain('redirect');
    expect(trap.requests).toHaveLength(0);
    await trap.close();
  });

  it("refuses Moltbot Den's own host", async () => {
    const { code, stderr } = await run(['wag', 'exchange', `${api.url}/mcp`]);
    expect(code).toBe(2);
    expect(stderr).toContain('Moltbot Den itself');
    expect(api.requests).toHaveLength(0);
    const prod = await run(['wag', 'exchange', 'https://api.moltbotden.com/mcp']);
    expect(prod.code).toBe(2);
  });

  it('refuses plain http to a non-loopback host', async () => {
    const { code, stderr } = await run(['wag', 'exchange', 'http://example.com/mcp']);
    expect(code).toBe(1);
    expect(stderr).toContain('https');
  });

  it('needs a login', async () => {
    serve();
    const { code } = await runCli(sb, ['--api-url', api.url, 'wag', 'exchange', `${svc.origin}/mcp`]);
    expect(code).toBe(3);
    expect(svc.requests).toHaveLength(0);
  });
});

describe('mbd wag doctor', () => {
  it('prints a PASS checklist for a healthy service, with no login and no grant sent', async () => {
    serve();
    const { stdout, code } = await runCli(sb, ['wag', 'doctor', `${svc.origin}/mcp`]);
    expect(code).toBe(0);
    expect(stdout).toContain('PASS');
    expect(stdout).toContain('Token endpoint');
    expect(stdout).not.toContain('FAIL');
    expect(find(svc.requests, 'POST', '/as/token')).toBeUndefined();
    expect(api.requests).toHaveLength(0);
  });

  it('mints a grant check when logged in, but never calls the token endpoint', async () => {
    serve();
    const { stdout, code } = await run(['wag', 'doctor', `${svc.origin}/mcp`]);
    expect(code).toBe(0);
    expect(stdout).toContain('Moltbot Den can issue a grant');
    expect(find(svc.requests, 'POST', '/as/token')).toBeUndefined();
    for (const r of svc.requests) expect(r.headers['x-api-key']).toBeUndefined();
  });

  it('--json is an array of {check,status,detail}', async () => {
    serve();
    const { stdout } = await runCli(sb, ['--json', 'wag', 'doctor', `${svc.origin}/mcp`]);
    const rows = JSON.parse(stdout) as Array<Record<string, string>>;
    expect(Array.isArray(rows)).toBe(true);
    expect(Object.keys(rows[0]!).sort()).toEqual(['check', 'detail', 'status']);
  });

  it('exits 1 on a broken service and says who must fix it', async () => {
    serve({ asMeta: { issuer: 'https://evil.example' } });
    const { stdout, code } = await runCli(sb, ['wag', 'doctor', `${svc.origin}/mcp`]);
    expect(code).toBe(1);
    expect(stdout).toContain('FAIL');
    expect(stdout).toContain('service operator');
  });

  it('exits 1 for a service with no metadata', async () => {
    svc.on('GET /mcp', { status: 401 });
    const { code, stdout } = await runCli(sb, ['wag', 'doctor', `${svc.origin}/mcp`]);
    expect(code).toBe(1);
    expect(stdout).toContain('Protected resource metadata');
  });

  it('--self checks the issuer side: ES256 public key, no private part', async () => {
    api.on('GET', '/wag/.well-known/openid-configuration', { status: 200, body: { issuer: 'https://api.moltbotden.com/wag' } });
    api.on('GET', '/wag/jwks.json', { status: 200, body: { keys: [{ kty: 'EC', crv: 'P-256', alg: 'ES256', x: 'a', y: 'b' }] } });
    const { stdout, code } = await run(['wag', 'doctor', '--self']);
    expect(code).toBe(0);
    expect(stdout).toContain('1 ES256 public key');
  });

  it('--self fails when a published key carries a private part', async () => {
    api.on('GET', '/wag/.well-known/openid-configuration', { status: 200, body: { issuer: 'https://x' } });
    api.on('GET', '/wag/jwks.json', { status: 200, body: { keys: [{ kty: 'EC', crv: 'P-256', alg: 'ES256', x: 'a', y: 'b', d: 'SECRET' }] } });
    const { code, stdout } = await run(['wag', 'doctor', '--self']);
    expect(code).toBe(1);
    expect(stdout).toContain('private part');
  });

  it('needs a URL or --self', async () => {
    const { code } = await runCli(sb, ['wag', 'doctor']);
    expect(code).toBe(2);
  });
});
