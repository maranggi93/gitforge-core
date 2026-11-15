// HTTP helpers shared by every surface: request bodies, JSON replies and
// GitHub-style pagination.

import type { IncomingMessage, ServerResponse } from 'node:http';

/** Read a whole request body. */
export function readBody(req: IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

/** Read a request body and parse it as JSON. Throws (SyntaxError) on a malformed body. */
export async function readJson(req: IncomingMessage): Promise<any> {
  const body = await readBody(req);
  return JSON.parse(body.toString('utf8'));
}

/** Answer with a JSON body and an application/json content type. */
export function sendJson(res: ServerResponse, status: number, obj: unknown): void {
  const text = `${JSON.stringify(obj)}\n`;
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(text),
  });
  res.end(text);
}

/** Answer with GitHub's error shape: {"message": ...}. */
export function sendError(res: ServerResponse, status: number, message: string): void {
  sendJson(res, status, { message });
}

export interface Pagination {
  page: number;
  per_page: number;
}

/**
 * GitHub's pagination parameters: `page` defaults to 1, `per_page` to 30 and
 * is capped at 100; unparsable or out-of-range values fall back to the defaults.
 */
export function parsePagination(url: URL): Pagination {
  const rawPage = Number.parseInt(url.searchParams.get('page') ?? '', 10);
  const rawPerPage = Number.parseInt(url.searchParams.get('per_page') ?? '', 10);
  const page = Number.isNaN(rawPage) || rawPage < 1 ? 1 : rawPage;
  let perPage = Number.isNaN(rawPerPage) || rawPerPage < 1 ? 30 : rawPerPage;
  if (perPage > 100) perPage = 100;
  return { page, per_page: perPage };
}

/**
 * GitHub's Link header for one page of a list: rel="next" and rel="last" while
 * pages remain, rel="first" and rel="prev" once past the first page, each URL
 * the request URL with `page`/`per_page` set. Empty when there is only one
 * page (GitHub sends no Link header then).
 */
export function linkHeader(url: URL | string, page: number, perPage: number, total: number): string {
  const lastPage = Math.max(1, Math.ceil(total / perPage));
  if (lastPage <= 1) return '';
  const withPage = (target: number): string => {
    const copy = new URL(String(url));
    copy.searchParams.set('page', String(target));
    copy.searchParams.set('per_page', String(perPage));
    return copy.toString();
  };
  const parts: string[] = [];
  if (page < lastPage) {
    parts.push(`<${withPage(page + 1)}>; rel="next"`, `<${withPage(lastPage)}>; rel="last"`);
  }
  if (page > 1) {
    parts.push(`<${withPage(1)}>; rel="first"`, `<${withPage(page - 1)}>; rel="prev"`);
  }
  return parts.join(', ');
}
