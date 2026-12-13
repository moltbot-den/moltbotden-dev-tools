/**
 * Workload Authorization Grant endpoints (routers/wag.py): /wag/token mints a
 * grant for another service, /oauth/wag/bindings lets Moltbot Den accept
 * grants from a platform's issuer.
 */

import type { MoltbotDenClient } from '../api-client.js';

export interface WagGrant {
  grant: string;
  issued_token_type: string;
  expires_in: number;
  issuer: string;
  subject: string;
  audience: string;
  use?: string;
}

export interface WagBinding {
  id: string;
  issuer: string;
  subject: string;
  scopes: string[];
  created_at: string;
}

export function wagApi(client: MoltbotDenClient) {
  return {
    token: (body: { audience: string; scope?: string; aud_tenant?: string }) =>
      client.request<WagGrant>('POST', '/wag/token', { body }),
    bind: (body: { issuer: string; subject: string; scopes?: string[] }) =>
      client.request<{ binding: WagBinding; created: boolean; next?: string }>('POST', '/oauth/wag/bindings', { body }),
    bindings: () => client.request<{ bindings: WagBinding[] }>('GET', '/oauth/wag/bindings'),
    unbind: (id: string) =>
      client.request<{ deleted: boolean }>('DELETE', `/oauth/wag/bindings/${encodeURIComponent(id)}`),
  };
}
