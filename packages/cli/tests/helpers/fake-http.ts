/**
 * A loopback HTTP server whose routes are functions, for faking third-party
 * services (a protected resource and its authorization server) without the
 * network. Records every request so tests can prove what a host did and did
 * not receive.
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import type { RecordedRequest } from './mock-api.js';

export interface FakeReply {
  status: number;
  headers?: Record<string, string>;
  json?: unknown;
}
export type FakeHandler = (req: RecordedRequest) => FakeReply;

export interface FakeHttp {
  origin: string;
  requests: RecordedRequest[];
  /** "METHOD /path" (no query) -> handler. */
  on(key: string, handler: FakeHandler | FakeReply): void;
  close(): Promise<void>;
}

export async function startFakeHttp(): Promise<FakeHttp> {
  const routes = new Map<string, FakeHandler>();
  const requests: RecordedRequest[] = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c: Buffer) => (body += c.toString('utf-8')));
    req.on('end', () => {
      const rec: RecordedRequest = { method: req.method ?? 'GET', path: req.url ?? '/', headers: req.headers, body };
      requests.push(rec);
      const handler = routes.get(`${rec.method} ${rec.path.split('?')[0]}`);
      const reply = handler ? handler(rec) : { status: 404, json: { error: 'not_found' } };
      res.writeHead(reply.status, { 'content-type': 'application/json', ...reply.headers });
      res.end(reply.json === undefined ? '' : JSON.stringify(reply.json));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    origin,
    requests,
    on: (key, h) => void routes.set(key, typeof h === 'function' ? h : () => h),
    close: () => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); }),
  };
}
