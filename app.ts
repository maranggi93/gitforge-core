// The forge's HTTP surface, wired: one in-memory store behind four surfaces — git smart HTTP,
// REST v3, GraphQL v4 and MCP — so an object created on one surface reads back identically on
// the others.
//
// app.ts is deliberately separate from main.ts: this is the server, the file you grow; main.ts is
// the entry <-> env lifecycle and stays as it is.
//
// Auth: the suite presents one bearer token (MAKEFUN_SHOP_TOKEN in this process's env, the same
// value the env gives its clients). The token names one fixed login — the scenario viewer — so
// every authenticated request runs as that login, repositories belong to it, and the same name
// under another owner is a 404, never a 403. No token (or a wrong one) is a 401. Determinism:
// the only per-request value minted here is the X-GitHub-Request-Id, a plain counter, so two
// runs that receive the same requests answer byte for byte the same.

import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';

import { Store } from './src/store.ts';
import { handleGit } from './src/routes-git.ts';
import { handleRest } from './src/routes-rest.ts';
import { handleGraphQL } from './src/routes-graphql.ts';
import { handleMcp } from './src/routes-mcp.ts';

/** The login the suite's token names: the scenario viewer, constant across every trial. */
const LOGIN = 'adaiversen';

const JSON_TYPE = 'application/json; charset=utf-8';

/** Answer one request with a JSON body. */
function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const text = `${JSON.stringify(body)}\n`;
  res.writeHead(status, { 'content-type': JSON_TYPE, 'content-length': Buffer.byteLength(text) });
  res.end(text);
}

/**
 * The request URL, parsed against the request's own Host header so absolute URLs the surfaces
 * hand back (pagination Link headers, resource url fields) stay on the origin the caller used;
 * '/' against a placeholder host when it does not parse.
 */
function urlOf(req: IncomingMessage): URL {
  const host = req.headers.host ?? 'entry';
  try {
    return new URL(req.url ?? '/', `http://${host}`);
  } catch {
    return new URL('/', `http://${host}`);
  }
}

/**
 * Whether the request is authenticated: a Bearer token that equals MAKEFUN_SHOP_TOKEN when the
 * environment sets one, and any non-empty Bearer token when it does not (local runs).
 */
function authenticated(req: IncomingMessage): boolean {
  const header = req.headers.authorization;
  if (typeof header !== 'string') return false;
  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  if (match === null) return false;
  const token = match[1].trim();
  if (token === '') return false;
  const expected = process.env.MAKEFUN_SHOP_TOKEN;
  if (expected !== undefined && expected !== '') return token === expected;
  return true;
}

/** Route one request to its surface; answers 404 JSON when no surface claims the path. */
async function dispatch(req: IncomingMessage, res: ServerResponse, store: Store): Promise<void> {
  const url = urlOf(req);
  const path = url.pathname;
  const method = req.method ?? 'GET';

  // The env's boot check calls this twice: 200 {"ok":true}. No auth.
  if (method === 'GET' && path === '/healthz') {
    sendJson(res, 200, { ok: true });
    return;
  }

  if (!authenticated(req)) {
    req.resume(); // drain any body so the connection can close cleanly
    sendJson(res, 401, { message: 'Bad credentials' });
    return;
  }

  const ctx = { store, login: LOGIN, url };

  if (path === '/api/v3' || path.startsWith('/api/v3/')) {
    if (await handleRest(req, res, ctx)) return;
  } else if (path === '/api/graphql') {
    if (await handleGraphQL(req, res, ctx)) return;
  } else if (path === '/mcp') {
    if (await handleMcp(req, res, ctx)) return;
  }

  // Git smart HTTP: /{owner}/{repo}.git/... — the handler matches the path itself.
  if (await handleGit(req, res, { store, login: LOGIN })) return;

  sendJson(res, 404, { message: 'Not Found' });
}

/** Build the server. It binds nothing until the caller listens; the entry listens on an ephemeral port. */
export function createApp(): Server {
  const store = new Store();
  let requestCounter = 0;
  return createServer((req: IncomingMessage, res: ServerResponse) => {
    requestCounter += 1;
    res.setHeader('x-github-request-id', `req-${requestCounter}`);
    // Pin the Date header to a fixed value: Node otherwise stamps the wall clock into every
    // response, and two runs of the same trial must answer byte for byte the same.
    res.setHeader('date', 'Thu, 01 Jan 2026 00:00:00 GMT');
    dispatch(req, res, store).catch((err: unknown) => {
      // A handler bug must never take the server down: answer 500 JSON and stay up.
      process.stderr.write(`[app] ${req.method ?? '?'} ${req.url ?? '?'}: ${err instanceof Error ? err.message : String(err)}\n`);
      if (!res.headersSent) sendJson(res, 500, { message: 'Internal Server Error' });
      else res.end();
    });
  });
}
