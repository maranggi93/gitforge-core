// Smart-HTTP routing for the forge's git surface:
//
//   GET  /{owner}/{repo}.git/info/refs?service=git-upload-pack|git-receive-pack
//   POST /{owner}/{repo}.git/git-upload-pack     (protocol v2 when asked, else v0)
//   POST /{owner}/{repo}.git/git-receive-pack    (protocol v0)
//
// `handleGit` returns true when the path is a git path (and has been answered, one way or
// another) and false when it is not, so the integrator's router can fall through to the
// REST/GraphQL/MCP surfaces. Authentication is the integrator's job and has already
// happened when this is called; `ctx.login` is the authenticated user's login. A
// repository that does not exist — or that lives under another owner than the login —
// answers 404 JSON, never 403 (the rules' words), and a push can never invent a repo:
// creation is REST-only, so receive-pack on a missing repo is the same 404.

import type { IncomingMessage, ServerResponse } from 'node:http';

import { RepoBackend, repoInfo, type StoreLike } from './git/backend.ts';
import { serveReceivePack } from './git/receivepack.ts';
import { advertiseV0, advertiseV2, serveFetchV0, serveFetchV2, serveLsRefs } from './git/uploadpack.ts';
import { consumePackets } from './git/pktline.ts';

export interface GitContext {
  readonly store: StoreLike;
  /** The authenticated user's login (auth itself is the integrator's job). */
  readonly login: string;
}

const JSON_TYPE = 'application/json; charset=utf-8';
const GIT_PATH = /^\/([^/]+)\/([^/]+)\.git(?:\/(.*))?$/;

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const text = `${JSON.stringify(body)}\n`;
  res.writeHead(status, { 'content-type': JSON_TYPE, 'content-length': Buffer.byteLength(text) });
  res.end(text);
}

function sendBuffer(res: ServerResponse, status: number, contentType: string, body: Buffer): void {
  res.writeHead(status, {
    'content-type': contentType,
    'content-length': body.length,
    'cache-control': 'no-cache, max-age=0, must-revalidate',
    pragma: 'no-cache',
    expires: 'Fri, 01 Jan 1980 00:00:00 GMT',
  });
  res.end(body);
}

function sendError(res: ServerResponse, status: number, message: string): void {
  if (res.headersSent) {
    res.end();
    return;
  }
  const text = `${message}\n`;
  res.writeHead(status, { 'content-type': 'text/plain; charset=utf-8', 'content-length': Buffer.byteLength(text) });
  res.end(text);
}

async function readBody(req: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array));
  }
  return Buffer.concat(chunks);
}

function decodeSegment(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

/** The v2 command a git-upload-pack POST body opens with ('ls-refs', 'fetch', or ''). */
function uploadPackCommand(body: Buffer): string {
  const { packets } = consumePackets(body);
  for (const packet of packets) {
    if (packet.kind !== 'data') continue;
    const line = packet.payload.toString('utf8');
    if (line.startsWith('command=ls-refs')) return 'ls-refs';
    if (line.startsWith('command=fetch')) return 'fetch';
    return '';
  }
  return '';
}

/**
 * Answer one request if it belongs to the git surface. Resolves true when the request
 * was a git path (answered, including with a 404 or an error), false when it was not.
 */
export async function handleGit(req: IncomingMessage, res: ServerResponse, ctx: GitContext): Promise<boolean> {
  let url: URL;
  try {
    url = new URL(req.url ?? '/', 'http://entry');
  } catch {
    return false;
  }
  const match = GIT_PATH.exec(url.pathname);
  if (!match) return false;
  const owner = decodeSegment(match[1]);
  const name = decodeSegment(match[2]);
  const sub = (match[3] ?? '').replace(/\/+$/, '');
  const method = req.method ?? 'GET';

  try {
    // A repo under another owner than the login is 404, never 403; a missing repo the same.
    if (typeof ctx.login === 'string' && ctx.login !== '' && ctx.login !== owner) {
      sendJson(res, 404, { message: 'Not Found' });
      return true;
    }
    const repo = repoInfo(await ctx.store.getRepo(owner, name), owner, name);
    if (!repo) {
      sendJson(res, 404, { message: 'Not Found' });
      return true;
    }
    const be = new RepoBackend(ctx.store, repo);
    const wantsV2 = (req.headers['git-protocol'] ?? '').toString().includes('version=2');

    if (method === 'GET' && sub === 'info/refs') {
      const service = url.searchParams.get('service');
      if (service !== 'git-upload-pack' && service !== 'git-receive-pack') {
        sendJson(res, 404, { message: 'Not Found' });
        return true;
      }
      if (service === 'git-upload-pack' && wantsV2) {
        sendBuffer(res, 200, 'application/x-git-upload-pack-advertisement', advertiseV2());
        return true;
      }
      sendBuffer(res, 200, `application/x-${service}-advertisement`, await advertiseV0(be, service));
      return true;
    }

    if (method === 'POST' && sub === 'git-upload-pack') {
      const body = await readBody(req);
      if (wantsV2) {
        const command = uploadPackCommand(body);
        if (command === 'ls-refs') {
          sendBuffer(res, 200, 'application/x-git-upload-pack-result', await serveLsRefs(be, body));
          return true;
        }
        if (command === 'fetch') {
          sendBuffer(res, 200, 'application/x-git-upload-pack-result', await serveFetchV2(be, body));
          return true;
        }
        sendError(res, 400, 'unsupported git-upload-pack command');
        return true;
      }
      sendBuffer(res, 200, 'application/x-git-upload-pack-result', await serveFetchV0(be, body));
      return true;
    }

    if (method === 'POST' && sub === 'git-receive-pack') {
      const body = await readBody(req);
      sendBuffer(res, 200, 'application/x-git-receive-pack-result', await serveReceivePack(be, body));
      return true;
    }

    sendJson(res, 404, { message: 'Not Found' });
    return true;
  } catch (err) {
    // A malformed body or an unsatisfiable request must never take the server down
    // (the repo-survives-errors check): answer plainly and stay up.
    process.stderr.write(`[git] ${method} ${url.pathname}: ${err instanceof Error ? err.message : String(err)}\n`);
    sendError(res, 400, `error: ${err instanceof Error ? err.message : String(err)}`);
    return true;
  }
}
