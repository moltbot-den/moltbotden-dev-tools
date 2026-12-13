/**
 * wag: Workload Authorization Grants, the IETF Internet-Draft
 * draft-carleton-workload-authz-grant by Anthropic, OpenAI, Okta, Defakto
 * Security and Ping Identity. Moltbot Den implements it; it did not write it.
 *
 *   token / exchange  your agent signs in to ANOTHER service as itself
 *   bind / bindings / unbind  a platform's agents sign in to Moltbot Den as you
 *   doctor            check whether any service (or Moltbot Den) is WAG-ready
 *
 * Only the Moltbot Den API ever sees the API key. Every other host goes
 * through thirdPartyFetch (lib/wag-discovery.ts), which refuses credentials.
 */

import { Command } from 'commander';
import chalk from 'chalk';
import { resolveContext, type AuthedCliContext, type CliContext } from '../lib/context.js';
import { createSpinner, print } from '../lib/output.js';
import { CliError, ExitCode, UsageError } from '../lib/errors.js';
import { confirmDestructive } from '../lib/prompts.js';
import { examples, when } from '../lib/command-utils.js';
import { API_BASE_URL } from '../constants/defaults.js';
import { wagApi } from '../lib/api/wag.js';
import { ApiError } from '../lib/api-client.js';
import {
  JWT_BEARER, WAG_PROFILE, OUTBOUND_TIMEOUT_MS, checkOutboundUrl, discover, thirdPartyFetch, type Findings,
} from '../lib/wag-discovery.js';

const DRAFT_URL = 'https://datatracker.ietf.org/doc/draft-carleton-workload-authz-grant/';
const CREDIT = `Workload Authorization Grant (WAG) is an IETF Internet-Draft, draft-carleton-workload-authz-grant,
by Anthropic, OpenAI, Okta, Defakto Security and Ping Identity: ${DRAFT_URL}`;
const MIN_PREFIX = 8;

export type CheckStatus = 'PASS' | 'WARN' | 'FAIL';
export interface Check { check: string; status: CheckStatus; detail: string }

/** True when `raw` is on the Moltbot Den API host (configured or default). */
export function isMoltbotDenUrl(raw: string, apiUrl: string): boolean {
  try {
    const origin = new URL(raw).origin;
    return origin === new URL(apiUrl).origin || origin === new URL(API_BASE_URL).origin;
  } catch {
    return false;
  }
}

/** Resolve a full id or a unique prefix (at least 8 characters) against the list. */
export function resolveBindingId<T extends { id: string }>(input: string, bindings: readonly T[]): T {
  const exact = bindings.find((b) => b.id === input);
  if (exact) return exact;
  if (input.length < MIN_PREFIX) {
    throw new UsageError(`Binding id "${input}" is too short: give the full id or at least ${MIN_PREFIX} characters`, { hint: 'List ids with: mbd wag bindings' });
  }
  const hits = bindings.filter((b) => b.id.startsWith(input));
  if (hits.length === 0) throw new CliError(`No binding matches "${input}"`, { exitCode: ExitCode.NOT_FOUND, hint: 'List ids with: mbd wag bindings' });
  if (hits.length > 1) throw new UsageError(`"${input}" matches ${hits.length} bindings; use more characters`, { hint: hits.map((b) => b.id).join('\n') });
  return hits[0]!;
}

/** Grant minting from Moltbot Den, with the 422 detail shown as is. */
async function mintGrant(ctx: AuthedCliContext, body: { audience: string; scope?: string; aud_tenant?: string }) {
  return wagApi(ctx.client).token(body);
}

export function buildDoctorChecks(f: Findings, grant?: { ok: boolean; detail: string }): Check[] {
  const out: Check[] = [];
  const add = (check: string, status: CheckStatus, detail: string) => out.push({ check, status, detail });
  const operator = 'The service operator has to fix this.';

  if (f.resourceMetadataUrl) add('Protected resource metadata', 'PASS', `Found via ${f.resourceMetadataSource} at ${f.resourceMetadataUrl}.`);
  else add('Protected resource metadata', 'FAIL', `${f.failure?.message ?? 'Not found.'} ${operator}`);
  if (!f.resourceMetadataUrl) return out;

  if (f.authorizationServer) add('Authorization server', 'PASS', f.authorizationServer);
  else {
    add('Authorization server', 'FAIL', `${f.failure?.message ?? 'None listed.'} ${operator}`);
    return out;
  }

  if (f.metadataIssuer === undefined && f.failure?.step === 'metadata' && !f.metadataUrl) {
    add('Authorization server metadata', 'FAIL', `${f.failure.message}. ${operator}`);
    return out;
  }
  add('Authorization server metadata', 'PASS', `Found at ${f.metadataUrl}.`);
  if (f.issuerMatches) add('Metadata issuer matches', 'PASS', `issuer is ${f.metadataIssuer}.`);
  else {
    add('Metadata issuer matches', 'FAIL', `${f.failure?.message}. ${operator}`);
    return out;
  }
  if (f.tokenEndpoint) add('Token endpoint', 'PASS', f.tokenEndpoint);
  else {
    add('Token endpoint', 'FAIL', `${f.failure?.message}. ${operator}`);
    return out;
  }
  add('jwt-bearer grant listed', f.jwtBearer ? 'PASS' : 'WARN', f.jwtBearer
    ? `grant_types_supported includes ${JWT_BEARER}.`
    : `grant_types_supported does not list ${JWT_BEARER}. The service operator should add it; the exchange may still work.`);
  add('WAG profile listed', f.wagProfile ? 'PASS' : 'WARN', f.wagProfile
    ? `authorization_grant_profiles_supported includes ${WAG_PROFILE}.`
    : `authorization_grant_profiles_supported does not list ${WAG_PROFILE}. The field is optional, so the service operator may simply not advertise it.`);
  if (grant) add('Moltbot Den can issue a grant for it', grant.ok ? 'PASS' : 'FAIL', grant.detail);
  return out;
}

async function selfChecks(base: string): Promise<Check[]> {
  const out: Check[] = [];
  const add = (check: string, status: CheckStatus, detail: string) => out.push({ check, status, detail });
  const get = async (path: string) => {
    const res = await thirdPartyFetch(`${base.replace(/\/+$/, '')}${path}`, { headers: { Accept: 'application/json' } });
    if (res.status !== 200) throw new Error(`HTTP ${res.status}`);
    return (await res.json()) as Record<string, unknown>;
  };
  try {
    const cfg = await get('/wag/.well-known/openid-configuration');
    if (typeof cfg.issuer === 'string' && cfg.issuer) add('Moltbot Den issuer configuration', 'PASS', `issuer is ${cfg.issuer}.`);
    else add('Moltbot Den issuer configuration', 'FAIL', 'The configuration has no issuer. Moltbot Den has to fix this.');
  } catch (err) {
    add('Moltbot Den issuer configuration', 'FAIL', `/wag/.well-known/openid-configuration is unreachable (${(err as Error).message}). Moltbot Den has to fix this.`);
  }
  try {
    const jwks = await get('/wag/jwks.json');
    const keys = Array.isArray(jwks.keys) ? (jwks.keys as Array<Record<string, unknown>>) : [];
    const es256 = keys.filter((k) => k.kty === 'EC' && k.crv === 'P-256' && (k.alg === undefined || k.alg === 'ES256'));
    const leaked = keys.filter((k) => 'd' in k);
    if (leaked.length) add('Moltbot Den signing keys', 'FAIL', 'A published key contains a private part (d). Moltbot Den has to rotate it now.');
    else if (es256.length === 0) add('Moltbot Den signing keys', 'FAIL', 'jwks.json has no ES256 public key, so no service can verify a grant. Moltbot Den has to fix this.');
    else add('Moltbot Den signing keys', 'PASS', `${es256.length} ES256 public key${es256.length > 1 ? 's' : ''}, no private parts.`);
  } catch (err) {
    add('Moltbot Den signing keys', 'FAIL', `/wag/jwks.json is unreachable (${(err as Error).message}). Moltbot Den has to fix this.`);
  }
  return out;
}

function renderChecks(checks: Check[]): void {
  for (const c of checks) {
    const tag = c.status === 'PASS' ? chalk.green('PASS') : c.status === 'WARN' ? chalk.yellow('WARN') : chalk.red('FAIL');
    console.log(`  ${tag}  ${chalk.bold(c.check)}: ${c.detail}`);
  }
}

interface TokenOpts { aud: string; scope?: string; tenant?: string }

export function addWagCommands(program: Command): void {
  const wag = program
    .command('wag')
    .description('Workload Authorization Grants: sign your agent in to other services, or let a platform\'s agents sign in here')
    .addHelpText('after', examples([
      'mbd wag exchange https://example.com/mcp',
      'mbd wag bind --iss https://platform.example --sub agent-123',
      'mbd wag doctor https://example.com/mcp',
    ]) + `\n${CREDIT}\n`);

  wag
    .command('token')
    .description('Get a short-lived grant naming your agent, addressed to another service')
    .requiredOption('--aud <issuer>', 'The other service\'s authorization server issuer (https URL)')
    .option('--scope <scopes>', 'Scopes to ask that service for, space separated')
    .option('--tenant <id>', 'Your account at that service, if it asks for one')
    .addHelpText('after', examples(['mbd wag token --aud https://auth.example.com', 'mbd wag token --aud https://auth.example.com --scope "mcp:read" --json']) + `
The grant is valid for 5 minutes and holds no Moltbot Den access. Present it at
the service's token endpoint (grant_type ${JWT_BEARER}).
For the whole sign-in in one step use "mbd wag exchange <url>".

${CREDIT}
`)
    .action(async (opts: TokenOpts, cmd: Command) => {
      const ctx = await resolveContext(cmd, { requireAuth: true });
      const res = await mintGrant(ctx, { audience: opts.aud, scope: opts.scope, aud_tenant: opts.tenant });
      if (ctx.json) return print.json(res);
      console.log(res.grant);
      print.hint(`issuer ${res.issuer}\nsubject ${res.subject}\naudience ${res.audience}\nexpires in ${res.expires_in}s`, { stderr: true });
    });

  wag
    .command('bind')
    .description('Let a platform\'s agent act as your agent here (accept its grants)')
    .requiredOption('--iss <issuer>', 'The platform\'s grant issuer URL (the iss claim)')
    .requiredOption('--sub <subject>', 'The agent\'s identifier at that issuer (the sub claim)')
    .option('--read-only', 'Allow only mcp:read')
    .addHelpText('after', examples(['mbd wag bind --iss https://platform.example --sub agent-123', 'mbd wag bind --iss https://platform.example --sub agent-123 --read-only']) + `
Safe to repeat. The issuer must publish ES256 keys Moltbot Den can read.
Rotating your API key ("mbd keys rotate") removes every binding.

${CREDIT}
`)
    .action(async (opts: { iss: string; sub: string; readOnly?: boolean }, cmd: Command) => {
      const ctx = await resolveContext(cmd, { requireAuth: true });
      const res = await wagApi(ctx.client).bind({ issuer: opts.iss, subject: opts.sub, ...(opts.readOnly ? { scopes: ['mcp:read'] } : {}) });
      if (ctx.json) return print.json(res);
      print.success(res.created ? `Bound ${res.binding.id}` : `Already bound: ${res.binding.id}`);
      if (res.next) print.info(res.next);
    });

  wag
    .command('bindings')
    .description('List the grant identities bound to your agent')
    .addHelpText('after', examples(['mbd wag bindings', 'mbd wag bindings --json']))
    .action(async (_opts: unknown, cmd: Command) => {
      const ctx = await resolveContext(cmd, { requireAuth: true });
      const res = await wagApi(ctx.client).bindings();
      if (ctx.json) return print.json(res);
      if (res.bindings.length === 0) return print.empty('No bindings.', 'Create one: mbd wag bind --iss <issuer> --sub <subject>');
      print.table(
        [
          { header: 'ID', key: 'id', format: (v) => chalk.gray(String(v).slice(0, 8)) },
          { header: 'ISSUER', key: 'issuer' },
          { header: 'SUBJECT', key: 'subject' },
          { header: 'SCOPES', key: 'scopes', format: (v) => (Array.isArray(v) ? v.join(' ') : '') },
          { header: 'CREATED', key: 'created_at', format: (v) => when(v) },
        ],
        res.bindings,
      );
    });

  wag
    .command('unbind <id>')
    .description('Remove a binding; its tokens stop working at once')
    .option('-y, --yes', 'Skip the confirmation prompt')
    .addHelpText('after', examples(['mbd wag unbind 3f2a9c1e', 'mbd wag unbind 3f2a9c1e --yes --json']) + `
<id> is a full id or a unique prefix of at least ${MIN_PREFIX} characters (see "mbd wag bindings --json").
`)
    .action(async (id: string, opts: { yes?: boolean }, cmd: Command) => {
      const ctx = await resolveContext(cmd, { requireAuth: true });
      const api = wagApi(ctx.client);
      const target = resolveBindingId(id, id.length < MIN_PREFIX ? [] : (await api.bindings()).bindings);
      const ok = await confirmDestructive({
        yes: opts.yes,
        json: ctx.json,
        message: `Remove binding ${target.id} (${target.issuer}, ${target.subject})? Its tokens stop working at once.`,
      });
      if (!ok) return void print.info('Cancelled. The binding is unchanged.');
      const res = await api.unbind(target.id);
      if (ctx.json) return print.json({ ...res, id: target.id });
      print.success(`Removed ${target.id}. Tokens it issued stop working at once.`);
    });

  wag
    .command('exchange <url>')
    .description('Sign in to another service as your agent: discover, get a grant, trade it for an access token')
    .option('--scope <scopes>', 'Scopes to ask for, space separated')
    .option('--tenant <id>', 'Your account at that service, if it asks for one')
    .addHelpText('after', examples([
      'mbd wag exchange https://example.com/mcp',
      'TOKEN=$(mbd wag exchange https://example.com/mcp --scope "mcp:read")',
      'mbd wag exchange https://example.com/mcp --json',
    ]) + `
Prints the access token on stdout. Your Moltbot Den API key is sent only to
Moltbot Den; the other service receives a 5-minute signed grant, nothing else.
The service must accept grants (check first with "mbd wag doctor <url>").

${CREDIT}
`)
    .action(async (url: string, opts: { scope?: string; tenant?: string }, cmd: Command) => {
      const ctx = await resolveContext(cmd, { requireAuth: true });
      checkOutboundUrl(url, 'The service URL');
      if (isMoltbotDenUrl(url, ctx.apiUrl)) {
        throw new UsageError('That is Moltbot Den itself. Grants are for signing in to other services; use your API key here.', {
          hint: 'To accept grants from a platform, see: mbd wag bind --help',
        });
      }
      const spinner = createSpinner();
      spinner.start('Discovering the authorization server');
      let f: Findings;
      try {
        f = await discover(url);
      } finally {
        spinner.stop();
      }
      if (f.failure || !f.authorizationServer || !f.tokenEndpoint) {
        throw new CliError(`Cannot sign in to ${url}: ${f.failure?.message ?? 'discovery failed'}`, { hint: `Check the service with: mbd wag doctor ${url}` });
      }
      if (!f.jwtBearer) print.warn(`${f.authorizationServer} does not list ${JWT_BEARER} in grant_types_supported; trying anyway`);
      if (!f.wagProfile) print.warn(`${f.authorizationServer} does not advertise ${WAG_PROFILE} (the field is optional); trying anyway`);

      const grant = await mintGrant(ctx, { audience: f.authorizationServer, scope: opts.scope, aud_tenant: opts.tenant });

      const form = new URLSearchParams({ grant_type: JWT_BEARER, assertion: grant.grant, resource: f.resource ?? url });
      if (opts.scope) form.set('scope', opts.scope);
      let res: Response;
      try {
        res = await thirdPartyFetch(f.tokenEndpoint, {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
          body: form.toString(),
        });
      } catch (err) {
        const e = err as Error;
        const timedOut = e.name === 'TimeoutError' || e.name === 'AbortError';
        throw new CliError(timedOut ? `${f.tokenEndpoint} did not answer within ${OUTBOUND_TIMEOUT_MS / 1000} seconds` : `Cannot reach ${f.tokenEndpoint}: ${e.message}`);
      }
      const text = await res.text();
      let body: Record<string, unknown> = {};
      try {
        const parsed: unknown = JSON.parse(text);
        if (parsed && typeof parsed === 'object') body = parsed as Record<string, unknown>;
      } catch {
        // handled below
      }
      if (res.status >= 300 && res.status < 400) {
        throw new CliError(`${f.tokenEndpoint} redirected (HTTP ${res.status}); redirects are not followed so the grant stays with the host it was issued for`);
      }
      if (!res.ok || typeof body.error === 'string' || typeof body.access_token !== 'string') {
        const code = typeof body.error === 'string' ? body.error : `HTTP ${res.status}`;
        const desc = typeof body.error_description === 'string' ? `: ${body.error_description}` : '';
        throw new CliError(`${f.authorizationServer} refused the grant (${code}${desc})`, {
          details: { error: body.error, error_description: body.error_description },
          hint: `Is this agent bound at that service? Check with: mbd wag doctor ${url}`,
        });
      }
      if (ctx.json) return print.json({ ...body, issuer: f.authorizationServer, token_endpoint: f.tokenEndpoint, resource: f.resource ?? url });
      console.log(body.access_token);
      const exp = typeof body.expires_in === 'number' ? `\nexpires in ${body.expires_in}s` : '';
      print.hint(`issuer ${f.authorizationServer}\ntoken endpoint ${f.tokenEndpoint}\nresource ${f.resource ?? url}${exp}`, { stderr: true });
    });

  wag
    .command('doctor [url]')
    .description('Check whether a service is ready for Workload Authorization Grants (works without a login)')
    .option('--self', 'Also check Moltbot Den\'s own issuer side (configuration and signing keys)')
    .addHelpText('after', examples(['mbd wag doctor https://example.com/mcp', 'mbd wag doctor https://api.moltbotden.com/mcp --self', 'mbd wag doctor https://example.com/mcp --json']) + `
Each line is PASS, WARN or FAIL with who has to fix it. Exit code 0 when
nothing FAILs. Nothing is exchanged: no grant is ever sent to the service.

${CREDIT}
`)
    .action(async (url: string | undefined, opts: { self?: boolean }, cmd: Command) => {
      const ctx: CliContext = await resolveContext(cmd);
      if (!url && !opts.self) throw new UsageError('Give a service URL, or --self to check Moltbot Den\'s issuer side');
      const checks: Check[] = [];
      let selfBase: string | undefined = opts.self ? ctx.apiUrl : undefined;
      if (url) {
        const own = isMoltbotDenUrl(url, ctx.apiUrl);
        if (own) selfBase = new URL(url).origin;
        const f = await discover(url);
        let grant: { ok: boolean; detail: string } | undefined;
        if (!own && !f.failure && f.authorizationServer && ctx.client && ctx.auth) {
          try {
            const g = await mintGrant(ctx as AuthedCliContext, { audience: f.authorizationServer });
            grant = { ok: true, detail: `Issued a ${g.expires_in}s grant for ${g.audience} (not sent anywhere).` };
          } catch (err) {
            grant = { ok: false, detail: `Moltbot Den refused: ${err instanceof ApiError ? err.message : (err as Error).message}` };
          }
        }
        checks.push(...buildDoctorChecks(f, grant));
      }
      if (selfBase) checks.push(...(await selfChecks(selfBase)));

      if (ctx.json) print.json(checks);
      else {
        print.header('WAG doctor', url ?? 'Moltbot Den issuer');
        renderChecks(checks);
        print.spacer();
      }
      const failed = checks.filter((c) => c.status === 'FAIL').length;
      if (failed) throw new CliError(`${failed} check${failed > 1 ? 's' : ''} failed`);
    });
}
