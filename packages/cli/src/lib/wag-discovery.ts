/**
 * Discovery for Workload Authorization Grant (WAG) sign-in to a third-party
 * service. WAG is an IETF Internet-Draft (draft-carleton-workload-authz-grant)
 * by Anthropic, OpenAI, Okta, Defakto Security and Ping Identity.
 *
 * Chain: resource URL -> protected resource metadata (RFC 9728) -> authorization
 * server metadata (RFC 8414, then OIDC) -> token endpoint.
 *
 * Everything here talks to hosts the user typed or those hosts advertised, so
 * it never carries Moltbot Den credentials: thirdPartyFetch refuses auth
 * headers, never follows redirects and times out after 10 s.
 */

import { CliError } from './errors.js';
import { USER_AGENT } from './version.js';

export const WAG_PROFILE = 'urn:ietf:params:oauth:grant-profile:wag';
export const JWT_BEARER = 'urn:ietf:params:oauth:grant-type:jwt-bearer';
export const OUTBOUND_TIMEOUT_MS = 10_000;

const SECRET_HEADERS = ['x-api-key', 'authorization', 'cookie', 'proxy-authorization'];

/** https only; plain http just for loopback so tests and local services work. */
export function checkOutboundUrl(raw: string, what = 'URL'): URL {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new CliError(`${what} is not a valid URL: ${raw}`);
  }
  const loopback = u.hostname === 'localhost' || u.hostname === '127.0.0.1' || u.hostname === '[::1]';
  if (u.protocol !== 'https:' && !(u.protocol === 'http:' && loopback)) {
    throw new CliError(`${what} must be https (http is allowed only for localhost): ${raw}`);
  }
  return u;
}

/**
 * The only fetch used for hosts other than the Moltbot Den API. Refuses any
 * credential header so the API key cannot leave by mistake, and never follows
 * redirects (a redirect could carry a grant to another host).
 */
export async function thirdPartyFetch(url: string, init: { method?: string; headers?: Record<string, string>; body?: string } = {}): Promise<Response> {
  checkOutboundUrl(url);
  const headers: Record<string, string> = { 'User-Agent': USER_AGENT, ...init.headers };
  for (const name of Object.keys(headers)) {
    if (SECRET_HEADERS.includes(name.toLowerCase())) {
      throw new Error(`Refusing to send ${name} to ${new URL(url).origin}`);
    }
  }
  return fetch(url, { ...init, headers, redirect: 'manual', signal: AbortSignal.timeout(OUTBOUND_TIMEOUT_MS) });
}

export interface Findings {
  url: string;
  resourceMetadataUrl?: string;
  resourceMetadataSource?: 'WWW-Authenticate header' | 'well-known (with path)' | 'well-known (origin)';
  resource?: string;
  authorizationServer?: string;
  metadataUrl?: string;
  metadataIssuer?: string;
  issuerMatches?: boolean;
  tokenEndpoint?: string;
  jwtBearer?: boolean;
  wagProfile?: boolean;
  failure?: { step: 'resource' | 'metadata'; message: string };
}

interface Fetched {
  status: number;
  headers: Headers;
  json?: Record<string, unknown>;
}

async function getJson(url: string): Promise<Fetched> {
  let res: Response;
  try {
    res = await thirdPartyFetch(url, { headers: { Accept: 'application/json' } });
  } catch (err) {
    const e = err as Error;
    const timedOut = e.name === 'TimeoutError' || e.name === 'AbortError';
    throw new Error(timedOut ? `${url} did not answer within 10 seconds` : `cannot reach ${url} (${e.cause instanceof Error ? e.cause.message : e.message})`);
  }
  let json: Record<string, unknown> | undefined;
  if (res.status === 200) {
    try {
      const parsed: unknown = await res.json();
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) json = parsed as Record<string, unknown>;
    } catch {
      json = undefined;
    }
  } else {
    await res.body?.cancel().catch(() => undefined);
  }
  return { status: res.status, headers: res.headers, json };
}

/** resource_metadata="..." from a WWW-Authenticate header. */
export function parseResourceMetadataParam(header: string | null): string | undefined {
  const m = header?.match(/resource_metadata\s*=\s*"([^"]+)"/i);
  return m?.[1];
}

/** RFC 9728 well-known URLs for a resource: with its path, then origin only. */
export function protectedResourceWellKnowns(url: URL): Array<[string, Findings['resourceMetadataSource']]> {
  const path = url.pathname.replace(/\/+$/, '');
  const out: Array<[string, Findings['resourceMetadataSource']]> = [];
  if (path) out.push([`${url.origin}/.well-known/oauth-protected-resource${path}`, 'well-known (with path)']);
  out.push([`${url.origin}/.well-known/oauth-protected-resource`, 'well-known (origin)']);
  return out;
}

/** RFC 8414 puts the well-known segment between host and path; OIDC appends. */
export function authServerMetadataUrls(issuer: string): string[] {
  const u = new URL(issuer);
  const path = u.pathname.replace(/\/+$/, '');
  return [
    `${u.origin}/.well-known/oauth-authorization-server${path}`,
    `${issuer.replace(/\/+$/, '')}/.well-known/openid-configuration`,
  ];
}

const str = (v: unknown): string | undefined => (typeof v === 'string' && v ? v : undefined);
const strs = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);

/**
 * Steps a and b. Never throws for a bad service: the first problem lands in
 * `failure` and whatever was learned before it stays in the findings, so
 * `wag doctor` can report it and `wag exchange` can refuse.
 */
export async function discover(rawUrl: string): Promise<Findings> {
  const target = checkOutboundUrl(rawUrl, 'The service URL');
  const f: Findings = { url: rawUrl };
  const fail = (step: 'resource' | 'metadata', message: string): Findings => {
    f.failure = { step, message };
    return f;
  };

  // a. protected resource metadata
  const candidates: Array<[string, Findings['resourceMetadataSource']]> = [];
  try {
    const probe = await getJson(rawUrl);
    if (probe.status >= 300 && probe.status < 400) {
      return fail('resource', `${rawUrl} redirects (HTTP ${probe.status}) to ${probe.headers.get('location') ?? 'elsewhere'}; use the final URL, redirects are not followed`);
    }
    const advertised = parseResourceMetadataParam(probe.headers.get('www-authenticate'));
    if (advertised) candidates.push([advertised, 'WWW-Authenticate header']);
  } catch (err) {
    return fail('resource', (err as Error).message);
  }
  candidates.push(...protectedResourceWellKnowns(target));

  let meta: Record<string, unknown> | undefined;
  for (const [candidate, source] of candidates) {
    try {
      checkOutboundUrl(candidate, 'resource_metadata');
      const r = await getJson(candidate);
      if (r.json) {
        meta = r.json;
        f.resourceMetadataUrl = candidate;
        f.resourceMetadataSource = source;
        break;
      }
    } catch {
      // try the next location
    }
  }
  if (!meta) return fail('resource', 'no protected resource metadata (RFC 9728) found: not in a WWW-Authenticate challenge and not at /.well-known/oauth-protected-resource');

  const servers = strs(meta.authorization_servers);
  if (servers.length === 0) return fail('resource', 'the protected resource metadata lists no authorization_servers');
  f.resource = str(meta.resource);
  if (f.resource) {
    let resOrigin: string | undefined;
    try {
      resOrigin = new URL(f.resource).origin;
    } catch {
      resOrigin = undefined;
    }
    if (resOrigin !== target.origin) return fail('resource', `the metadata names resource ${f.resource}, which is not ${target.origin}; a client must not trust it`);
  }
  f.authorizationServer = servers[0];

  // b. authorization server metadata
  try {
    checkOutboundUrl(f.authorizationServer, 'authorization server');
  } catch (err) {
    return fail('metadata', (err as Error).message);
  }
  let asMeta: Record<string, unknown> | undefined;
  for (const candidate of authServerMetadataUrls(f.authorizationServer)) {
    try {
      const r = await getJson(candidate);
      if (r.json) {
        asMeta = r.json;
        f.metadataUrl = candidate;
        break;
      }
    } catch {
      // try the next location
    }
  }
  if (!asMeta) return fail('metadata', `no authorization server metadata at ${authServerMetadataUrls(f.authorizationServer).join(' or ')}`);

  f.metadataIssuer = str(asMeta.issuer);
  f.issuerMatches = f.metadataIssuer === f.authorizationServer;
  f.jwtBearer = strs(asMeta.grant_types_supported).includes(JWT_BEARER);
  f.wagProfile = strs(asMeta.authorization_grant_profiles_supported).includes(WAG_PROFILE);
  if (!f.issuerMatches) {
    return fail('metadata', `the metadata says issuer ${f.metadataIssuer ?? '(missing)'} but it was fetched for ${f.authorizationServer}; refusing it (RFC 8414 section 3.3)`);
  }
  f.tokenEndpoint = str(asMeta.token_endpoint);
  if (!f.tokenEndpoint) return fail('metadata', 'the authorization server metadata has no token_endpoint');
  try {
    checkOutboundUrl(f.tokenEndpoint, 'token_endpoint');
  } catch (err) {
    return fail('metadata', (err as Error).message);
  }
  return f;
}
