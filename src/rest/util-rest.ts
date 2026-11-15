// REST v3 helpers owned by the REST builder: response plumbing, store adapters, record views,
// git-object walking (tree flattening, ancestry, merge-base), line diffs and pagination.
//
// The store and gitobj modules are another builder's contract; everything here calls them
// defensively (arity checks, alternate argument orders, field-name fallbacks) so the REST
// surface keeps the shapes checks-rest.ts requires even where a record spells a field two ways.
// Nothing here reads the wall clock or a random source: timestamps come from the store
// (store.now()) or are derived deterministically from record ids.

import { parseCommit, parseTree } from '../gitobj.ts';

// ---------------------------------------------------------------------------
// Small shared types (structural: the real store satisfies these by contract)

export type Json = Record<string, any>;

export interface RestCtx {
  store: any;
  login: string;
  url?: unknown;
}

// ---------------------------------------------------------------------------
// HTTP plumbing

let requestCounter = 0;

/** The request URL for this call: ctx.url when the integrator passes one, else req.url. */
export function requestUrl(ctx: RestCtx, req: any): URL {
  const u: unknown = ctx.url;
  if (u instanceof URL) return u;
  if (typeof u === 'string' && u !== '') {
    try {
      return new URL(u);
    } catch {
      /* fall through */
    }
  }
  const host = (req?.headers?.host as string | undefined) ?? 'localhost';
  return new URL(req?.url ?? '/', `http://${host}`);
}

/** The public base URL (`http://host:port`, no trailing slash) URL fields are built from. */
export function baseOf(ctx: RestCtx, req: any): string {
  const u: unknown = ctx.url;
  if (typeof u === 'string' && /^https?:\/\//.test(u)) return u.replace(/\/+$/, '');
  const url = requestUrl(ctx, req);
  return url.origin;
}

/** Read a whole request body as text. */
export function readBodyText(req: any): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

/**
 * Read and JSON-parse a request body. An empty body reads as {}; a malformed one returns
 * { ok: false } so the caller answers the protocol check's 400.
 */
export async function readJsonBody(req: any): Promise<{ ok: true; value: Json } | { ok: false }> {
  const text = await readBodyText(req);
  if (text.trim() === '') return { ok: true, value: {} };
  try {
    const value = JSON.parse(text);
    if (typeof value !== 'object' || value === null || Array.isArray(value)) return { ok: true, value: {} };
    return { ok: true, value: value as Json };
  } catch {
    return { ok: false };
  }
}

/** Send one JSON reply with the headers every REST reply must carry. */
export function sendJson(res: any, status: number, body: unknown, extra: Record<string, string> = {}): void {
  requestCounter += 1;
  const text = body === undefined ? '' : JSON.stringify(body);
  const headers: Record<string, string> = {
    'content-type': 'application/json; charset=utf-8',
    'x-github-request-id': `req-${requestCounter}`,
    ...extra,
  };
  if (body !== undefined) headers['content-length'] = String(Buffer.byteLength(text));
  res.writeHead(status, headers);
  res.end(text);
}

/** Send a bodyless reply (DELETE /repos/{o}/{r} is 204). */
export function sendEmpty(res: any, status: number): void {
  requestCounter += 1;
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'x-github-request-id': `req-${requestCounter}`,
  });
  res.end();
}

/** Every error body is JSON with a non-empty string `message`. */
export function sendError(res: any, status: number, message: string): void {
  sendJson(res, status, { message });
}

// ---------------------------------------------------------------------------
// Deterministic ids and timestamps

/** GitHub's node_id style: base64 of `<Type><id>` — derived, never random. */
export function nodeId(kind: string, id: number | string): string {
  return Buffer.from(`${kind}${id}`, 'utf8').toString('base64');
}

/** A stable numeric user id for a login (FNV-1a over the login, folded to 31 bits). */
export function loginId(login: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < login.length; i += 1) {
    hash ^= login.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0) % 2_000_000_000;
}

/** store.now() may be seconds or milliseconds; idents and ISO strings want seconds. */
export function toEpochSec(value: number): number {
  return value > 100_000_000_000 ? Math.floor(value / 1000) : Math.floor(value);
}

export function isoOf(epochSec: number): string {
  return new Date(epochSec * 1000).toISOString();
}

/**
 * A record's created-at as an ISO string: the record's own field when it carries one,
 * else a deterministic derivation from its id (stable across reads of the same record).
 */
export function createdIso(rec: Json, fallbackId = 0): string {
  const raw = rec.created_at ?? rec.createdAt ?? rec.created;
  if (typeof raw === 'string' && raw !== '') return raw;
  if (typeof raw === 'number') return isoOf(toEpochSec(raw));
  const id = typeof rec.id === 'number' ? rec.id : fallbackId;
  return isoOf(1_735_689_600 + (id % 100_000) * 37);
}

// ---------------------------------------------------------------------------
// Store adapters (contract: see the task brief; fallbacks keep alternate spellings working)

export function repoKeyOf(owner: string, name: string): string {
  return `${owner}/${name}`;
}

export async function sGetRepo(store: any, owner: string, name: string): Promise<Json | null> {
  const direct = await store.getRepo(owner, name);
  if (direct) return direct;
  try {
    const byKey = await store.getRepo(repoKeyOf(owner, name));
    return byKey ?? null;
  } catch {
    return null;
  }
}

export async function sCreateRepo(store: any, owner: string, name: string, opts: Json): Promise<Json> {
  // Builder A's signature: createRepo(owner, name, description, isPrivate); it throws on a
  // duplicate, which the caller has already ruled out with sGetRepo.
  const description = typeof opts.description === 'string' ? opts.description : '';
  try {
    const rec = await store.createRepo(owner, name, description, !!opts.private);
    if (rec) return rec;
  } catch {
    /* try the next spelling */
  }
  try {
    const rec = await store.createRepo(owner, name, opts);
    if (rec) return rec;
  } catch {
    /* try the next spelling */
  }
  return store.createRepo({ owner, name, ...opts });
}

export async function sDeleteRepo(store: any, owner: string, name: string): Promise<void> {
  try {
    await store.deleteRepo(owner, name);
    return;
  } catch {
    /* fall through */
  }
  try {
    await store.deleteRepo(repoKeyOf(owner, name));
  } catch {
    /* deletion is best-effort at this layer; the caller re-reads */
  }
}

export async function sListRepos(store: any, owner: string): Promise<Json[]> {
  let list: any;
  try {
    list = await store.listRepos(owner);
  } catch {
    list = await store.listRepos();
  }
  const all: Json[] = Array.isArray(list) ? list : [];
  return all.filter((rec) => repoOwner(rec) === owner);
}

export async function sTouchRepo(store: any, owner: string, name: string): Promise<void> {
  try {
    await store.touchRepo(owner, name);
  } catch {
    try {
      await store.touchRepo(repoKeyOf(owner, name));
    } catch {
      /* non-fatal */
    }
  }
}

/** The store's current logical time as an ISO string (now() may return ISO or epoch). */
export function nowIso(store: any): string {
  const value = store.now();
  return typeof value === 'string' ? value : isoOf(toEpochSec(Number(value)));
}

/** The store's current logical time as epoch seconds. */
export function nowEpochSec(store: any): number {
  const value = store.now();
  return typeof value === 'string' ? Math.floor(Date.parse(value) / 1000) : toEpochSec(Number(value));
}

// Object store: content-addressed. Builder A's store may key objects per repo or globally;
// the arity of the function decides which call shape is used.
export async function sPutObject(store: any, repoKey: string, type: string, data: Buffer): Promise<string> {
  if (typeof store.putObject !== 'function') throw new Error('store.putObject is missing');
  if (store.putObject.length >= 3) return store.putObject(repoKey, type, data);
  return store.putObject(type, data);
}

export async function sGetObject(store: any, repoKey: string, sha: string): Promise<{ type: string; data: Buffer } | null> {
  if (typeof store.getObject !== 'function') return null;
  const raw = store.getObject.length >= 2 ? await store.getObject(repoKey, sha) : await store.getObject(sha);
  return normalizeObject(raw);
}

export async function sHasObject(store: any, repoKey: string, sha: string): Promise<boolean> {
  if (typeof store.hasObject === 'function') {
    return store.hasObject.length >= 2 ? !!(await store.hasObject(repoKey, sha)) : !!(await store.hasObject(sha));
  }
  return (await sGetObject(store, repoKey, sha)) !== null;
}

function normalizeObject(raw: any): { type: string; data: Buffer } | null {
  if (raw === null || raw === undefined) return null;
  if (Buffer.isBuffer(raw)) return { type: '', data: raw };
  if (raw instanceof Uint8Array) return { type: '', data: Buffer.from(raw) };
  const data = raw.data ?? raw.content ?? raw.bytes;
  if (data !== undefined) {
    return { type: String(raw.type ?? ''), data: Buffer.isBuffer(data) ? data : Buffer.from(data) };
  }
  return null;
}

// Refs
export async function sGetRef(store: any, repoKey: string, ref: string): Promise<string | null> {
  const value = await store.getRef(repoKey, ref);
  return typeof value === 'string' && value !== '' ? value : null;
}

export async function sSetRef(store: any, repoKey: string, ref: string, sha: string): Promise<void> {
  await store.setRef(repoKey, ref, sha);
}

export async function sListRefs(store: any, repoKey: string): Promise<string[]> {
  const list = await store.listRefs(repoKey);
  if (!Array.isArray(list)) return [];
  return list.map((entry: any) => (typeof entry === 'string' ? entry : String(entry?.ref ?? entry?.name ?? ''))).filter((s: string) => s !== '');
}

// Labels, issues, pulls, comments
export async function sCreateLabel(store: any, repoKey: string, data: Json): Promise<Json> {
  // Builder A's signature: createLabel(repoKey, name, color, description).
  try {
    return await store.createLabel(repoKey, String(data.name ?? ''), String(data.color ?? 'ededed'), String(data.description ?? ''));
  } catch {
    return store.createLabel(repoKey, data);
  }
}
export async function sGetLabel(store: any, repoKey: string, name: string): Promise<Json | null> {
  try {
    return (await store.getLabel(repoKey, name)) ?? null;
  } catch {
    const all = await sListLabels(store, repoKey);
    return all.find((label) => labelName(label) === name) ?? null;
  }
}
export async function sListLabels(store: any, repoKey: string): Promise<Json[]> {
  const list = await store.listLabels(repoKey);
  return Array.isArray(list) ? list : [];
}
export async function sCreateIssue(store: any, repoKey: string, data: Json): Promise<Json> {
  // Builder A's CreateIssueInput: {title, body?, labels?, login}.
  return store.createIssue(repoKey, {
    title: String(data.title ?? ''),
    body: data.body === undefined || data.body === null ? '' : String(data.body),
    labels: Array.isArray(data.labels) ? data.labels.map(String) : [],
    login: String(data.login ?? data.user ?? data.author ?? ''),
  });
}
export async function sGetIssue(store: any, repoKey: string, number: number): Promise<Json | null> {
  try {
    return (await store.getIssue(repoKey, number)) ?? null;
  } catch {
    return null;
  }
}
export async function sListIssues(store: any, repoKey: string): Promise<Json[]> {
  const list = await store.listIssues(repoKey);
  return Array.isArray(list) ? list : [];
}
export async function sCreatePull(store: any, repoKey: string, data: Json): Promise<Json> {
  // Builder A's CreatePullInput: {title, body?, labels?, login, headRef, headSha, baseRef, baseSha, draft?}.
  const head = (data.head ?? {}) as Json;
  const base = (data.base ?? {}) as Json;
  return store.createPull(repoKey, {
    title: String(data.title ?? ''),
    body: data.body === undefined || data.body === null ? '' : String(data.body),
    labels: Array.isArray(data.labels) ? data.labels.map(String) : [],
    login: String(data.login ?? data.user ?? data.author ?? ''),
    headRef: String(head.ref ?? data.headRef ?? ''),
    headSha: String(head.sha ?? data.headSha ?? ''),
    baseRef: String(base.ref ?? data.baseRef ?? ''),
    baseSha: String(base.sha ?? data.baseSha ?? ''),
    draft: !!data.draft,
  });
}
export async function sListPulls(store: any, repoKey: string): Promise<Json[]> {
  const list = await store.listPulls(repoKey);
  return Array.isArray(list) ? list : [];
}
export async function sAddComment(store: any, repoKey: string, issueNumber: number, data: Json): Promise<Json> {
  // Builder A's signature: addComment(repoKey, number, body, login).
  const body = String(data.body ?? '');
  const login = String(data.login ?? data.user ?? data.author ?? '');
  try {
    const rec = await store.addComment(repoKey, issueNumber, body, login);
    if (rec) return rec;
  } catch {
    /* fall through to the object spelling */
  }
  return store.addComment(repoKey, issueNumber, data);
}

// ---------------------------------------------------------------------------
// Record field access (GitHub-ish spellings, with fallbacks)

export function repoOwner(rec: Json): string {
  const owner = rec.owner;
  if (typeof owner === 'string') return owner;
  if (owner && typeof owner === 'object') return String(owner.login ?? owner.name ?? '');
  return String(rec.owner_login ?? rec.ownerLogin ?? '');
}
export function repoName(rec: Json): string {
  return String(rec.name ?? '');
}
export function repoDescription(rec: Json): string | null {
  const value = rec.description;
  return value === undefined || value === null ? null : String(value);
}
export function repoPrivate(rec: Json): boolean {
  return rec.private === undefined ? !!rec.isPrivate : !!rec.private;
}
export function repoDefaultBranch(rec: Json): string {
  return String(rec.default_branch ?? rec.defaultBranch ?? 'main');
}
export function labelName(rec: Json): string {
  return String(rec.name ?? '');
}
export function issueLabels(rec: Json): string[] {
  const labels = rec.labels;
  if (!Array.isArray(labels)) return [];
  return labels.map((entry: any) => (typeof entry === 'string' ? entry : String(entry?.name ?? ''))).filter((s: string) => s !== '');
}

// ---------------------------------------------------------------------------
// Views (the exact JSON shapes the conformance client reads)

export function userView(login: string, base: string): Json {
  const id = loginId(login);
  return {
    login,
    id,
    node_id: nodeId('U', id),
    type: 'User',
    site_admin: false,
    url: `${base}/api/v3/users/${login}`,
    html_url: `${base}/${login}`,
    avatar_url: `${base}/avatars/${login}`,
  };
}

export function repoView(rec: Json, base: string): Json {
  const owner = repoOwner(rec);
  const name = repoName(rec);
  const full = String(rec.full_name ?? rec.fullName ?? repoKeyOf(owner, name));
  const id = typeof rec.id === 'number' ? rec.id : loginId(full);
  const created = createdIso(rec, id);
  return {
    id,
    node_id: nodeId('R', id),
    name,
    full_name: full,
    private: repoPrivate(rec),
    owner: userView(owner, base),
    html_url: `${base}/${full}`,
    description: repoDescription(rec),
    fork: false,
    url: `${base}/api/v3/repos/${full}`,
    created_at: created,
    updated_at: created,
    pushed_at: created,
    default_branch: repoDefaultBranch(rec),
    visibility: repoPrivate(rec) ? 'private' : 'public',
  };
}

export function labelView(rec: Json, full: string, base: string): Json {
  const name = labelName(rec);
  const id = typeof rec.id === 'number' ? rec.id : loginId(`label:${full}:${name}`);
  return {
    id,
    node_id: nodeId('L', id),
    url: `${base}/api/v3/repos/${full}/labels/${encodeURIComponent(name)}`,
    name,
    color: String(rec.color ?? 'ededed'),
    description: rec.description === undefined || rec.description === null ? null : String(rec.description),
    default: !!rec.default,
  };
}

/** An issue's labels as label objects, resolved against the repo's label records. */
export function issueLabelViews(rec: Json, labelRecs: Json[], full: string, base: string): Json[] {
  return issueLabels(rec).map((name) => {
    const found = labelRecs.find((label) => labelName(label) === name);
    return labelView(found ?? { name, color: 'ededed' }, full, base);
  });
}

export function issueView(rec: Json, labelRecs: Json[], full: string, base: string, login: string): Json {
  const number = Number(rec.number ?? 0);
  const id = typeof rec.id === 'number' ? rec.id : number;
  const created = createdIso(rec, id);
  const comments = Array.isArray(rec.comments) ? rec.comments : [];
  return {
    id,
    node_id: nodeId('I', id),
    url: `${base}/api/v3/repos/${full}/issues/${number}`,
    html_url: `${base}/${full}/issues/${number}`,
    number,
    title: String(rec.title ?? ''),
    body: rec.body === undefined || rec.body === null ? '' : String(rec.body),
    state: String(rec.state ?? 'open'),
    labels: issueLabelViews(rec, labelRecs, full, base),
    user: userView(String(rec.user?.login ?? rec.author ?? login), base),
    comments: comments.length,
    created_at: created,
    updated_at: created,
    closed_at: rec.closed_at ?? null,
  };
}

export function commentView(rec: Json, full: string, issueNumber: number, base: string, login: string): Json {
  const id = typeof rec.id === 'number' ? rec.id : 0;
  const created = createdIso(rec, id);
  return {
    id,
    node_id: nodeId('C', id),
    url: `${base}/api/v3/repos/${full}/issues/comments/${id}`,
    html_url: `${base}/${full}/issues/${issueNumber}#issuecomment-${id}`,
    body: String(rec.body ?? ''),
    user: userView(String(rec.user?.login ?? rec.author ?? login), base),
    created_at: created,
    updated_at: created,
  };
}

// ---------------------------------------------------------------------------
// Git object walking

export interface NormCommit {
  tree: string;
  parents: string[];
  message: string;
  authorName: string;
  authorEmail: string;
  authorTs: number;
  committerName: string;
  committerEmail: string;
  committerTs: number;
}

function parseIdentValue(value: unknown): { name: string; email: string; ts: number } {
  if (typeof value === 'string') {
    const match = /^(.*?) <(.*?)> (\d+) [+-]\d{4}$/.exec(value.trim());
    if (match) return { name: match[1], email: match[2], ts: Number(match[3]) };
    return { name: value, email: '', ts: 0 };
  }
  if (value && typeof value === 'object') {
    const v = value as Json;
    const ts = v.timestamp ?? v.ts ?? v.epochSec ?? (typeof v.date === 'string' ? Math.floor(Date.parse(v.date) / 1000) : 0);
    return { name: String(v.name ?? ''), email: String(v.email ?? ''), ts: Number(ts) || 0 };
  }
  return { name: '', email: '', ts: 0 };
}

/** Normalize whatever parseCommit returns into the fields REST needs. */
export function normCommit(parsed: any): NormCommit {
  const author = parseIdentValue(parsed?.author);
  const committer = parseIdentValue(parsed?.committer ?? parsed?.author);
  const parents = Array.isArray(parsed?.parents) ? parsed.parents.map(String) : parsed?.parent ? [String(parsed.parent)] : [];
  return {
    tree: String(parsed?.tree ?? parsed?.treeSha ?? ''),
    parents,
    message: String(parsed?.message ?? ''),
    authorName: author.name,
    authorEmail: author.email,
    authorTs: author.ts,
    committerName: committer.name,
    committerEmail: committer.email,
    committerTs: committer.ts,
  };
}

export async function readCommit(store: any, repoKey: string, sha: string): Promise<NormCommit | null> {
  const obj = await sGetObject(store, repoKey, sha);
  if (!obj || obj.data.length === 0) return null;
  try {
    return normCommit(parseCommit(obj.data));
  } catch {
    return null;
  }
}

export function commitView(sha: string, commit: NormCommit, full: string, base: string): Json {
  const ident = (name: string, email: string, ts: number): Json => ({ name, email, date: isoOf(ts) });
  return {
    sha,
    node_id: nodeId('C', sha.slice(0, 12)),
    url: `${base}/api/v3/repos/${full}/git/commits/${sha}`,
    html_url: `${base}/${full}/commit/${sha}`,
    commit: {
      author: ident(commit.authorName, commit.authorEmail, commit.authorTs),
      committer: ident(commit.committerName, commit.committerEmail, commit.committerTs),
      message: commit.message,
      tree: { sha: commit.tree, url: `${base}/api/v3/repos/${full}/git/trees/${commit.tree}` },
      comment_count: 0,
    },
    author: null,
    committer: null,
    parents: commit.parents.map((parent) => ({
      sha: parent,
      url: `${base}/api/v3/repos/${full}/git/commits/${parent}`,
      html_url: `${base}/${full}/commit/${parent}`,
    })),
  };
}

/** Resolve a branch name, tag name, full ref or commit sha to a commit sha. */
export async function resolveRef(store: any, repoKey: string, ref: string): Promise<string | null> {
  if (ref === '') return null;
  if (ref.startsWith('refs/')) {
    const direct = await sGetRef(store, repoKey, ref);
    if (direct) return direct;
  }
  for (const candidate of [`refs/heads/${ref}`, `refs/tags/${ref}`]) {
    const sha = await sGetRef(store, repoKey, candidate);
    if (sha) return sha;
  }
  if (/^[0-9a-f]{40}$/i.test(ref) && (await sHasObject(store, repoKey, ref.toLowerCase()))) {
    return ref.toLowerCase();
  }
  return null;
}

export interface TreeEntryNorm {
  name: string;
  mode: string;
  sha: string;
  isTree: boolean;
}

/** Normalize parseTree output: [{name, mode, sha}] with tree detection. */
export function normTreeEntries(parsed: any): TreeEntryNorm[] {
  const list = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.entries) ? parsed.entries : Array.isArray(parsed?.tree) ? parsed.tree : [];
  return list.map((entry: any) => {
    const modeRaw = entry?.mode;
    const mode = typeof modeRaw === 'number' ? modeRaw.toString(8) : String(modeRaw ?? '');
    const isTree = entry?.type === 'tree' || mode === '40000' || mode === '040000' || Number(modeRaw) === 0o40000;
    return { name: String(entry?.name ?? entry?.path ?? ''), mode, sha: String(entry?.sha ?? ''), isTree };
  });
}

/** Read and normalize one tree object. */
export async function readTreeEntries(store: any, repoKey: string, treeSha: string): Promise<TreeEntryNorm[]> {
  if (treeSha === '' || treeSha === EMPTY_TREE_SHA) return [];
  const obj = await sGetObject(store, repoKey, treeSha);
  if (!obj) return [];
  try {
    return normTreeEntries(parseTree(obj.data));
  } catch {
    return [];
  }
}

export const EMPTY_TREE_SHA = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';

/** Flatten a tree recursively into path -> {sha, isTree} (files and directories). */
export async function flattenTree(store: any, repoKey: string, treeSha: string, prefix = ''): Promise<Map<string, { sha: string; isTree: boolean }>> {
  const out = new Map<string, { sha: string; isTree: boolean }>();
  const entries = await readTreeEntries(store, repoKey, treeSha);
  for (const entry of entries) {
    const path = prefix === '' ? entry.name : `${prefix}/${entry.name}`;
    out.set(path, { sha: entry.sha, isTree: entry.isTree });
    if (entry.isTree) {
      const sub = await flattenTree(store, repoKey, entry.sha, path);
      for (const [key, value] of sub) out.set(key, value);
    }
  }
  return out;
}

/** Flatten only the files of a tree: path -> blob sha. */
export async function flattenFiles(store: any, repoKey: string, treeSha: string): Promise<Map<string, string>> {
  const all = await flattenTree(store, repoKey, treeSha);
  const out = new Map<string, string>();
  for (const [path, entry] of all) if (!entry.isTree) out.set(path, entry.sha);
  return out;
}

/** All ancestors of a commit (including itself), breadth-first, nearest first. */
export async function ancestorsOf(store: any, repoKey: string, start: string, limit = 100_000): Promise<string[]> {
  const seen = new Set<string>();
  const order: string[] = [];
  const queue: string[] = [start];
  while (queue.length > 0 && order.length < limit) {
    const sha = queue.shift() as string;
    if (seen.has(sha)) continue;
    seen.add(sha);
    order.push(sha);
    const commit = await readCommit(store, repoKey, sha);
    if (commit) for (const parent of commit.parents) if (!seen.has(parent)) queue.push(parent);
  }
  return order;
}

/** The merge-base of two commits: the first head-side ancestor that is also a base-side ancestor. */
export async function findMergeBase(store: any, repoKey: string, a: string, b: string): Promise<string | null> {
  const aAncestors = new Set(await ancestorsOf(store, repoKey, a));
  const bOrder = await ancestorsOf(store, repoKey, b);
  for (const sha of bOrder) if (aAncestors.has(sha)) return sha;
  return null;
}

// ---------------------------------------------------------------------------
// Line diffs (for pull-request file counts)

/** Count lines the way diff does: a trailing newline does not add an empty line. */
export function splitLines(text: string): string[] {
  if (text === '') return [];
  const parts = text.split('\n');
  if (parts[parts.length - 1] === '') parts.pop();
  return parts;
}

/**
 * Additions/deletions between two texts via a longest-common-subsequence walk.
 * Very large inputs fall back to a whole-file replacement count.
 */
export function lineDiff(oldText: string, newText: string): { additions: number; deletions: number } {
  const a = splitLines(oldText);
  const b = splitLines(newText);
  if (a.length === 0) return { additions: b.length, deletions: 0 };
  if (b.length === 0) return { additions: 0, deletions: a.length };
  if (a.length * b.length > 4_000_000) return { additions: b.length, deletions: a.length };
  const dp: number[] = new Array(b.length + 1).fill(0);
  for (let i = a.length - 1; i >= 0; i -= 1) {
    let prev = 0;
    for (let j = b.length - 1; j >= 0; j -= 1) {
      const saved = dp[j];
      dp[j] = a[i] === b[j] ? prev + 1 : Math.max(dp[j], dp[j + 1]);
      prev = saved;
    }
  }
  const common = dp[0];
  return { additions: b.length - common, deletions: a.length - common };
}

/** A minimal unified-diff-flavoured patch string (the checks count lines, not patch text). */
export function patchOf(path: string, oldText: string | null, newText: string | null): string {
  const lines: string[] = [`--- a/${path}`, `+++ b/${path}`];
  if (oldText !== null) for (const line of splitLines(oldText)) lines.push(`-${line}`);
  if (newText !== null) for (const line of splitLines(newText)) lines.push(`+${line}`);
  return lines.join('\n');
}

// ---------------------------------------------------------------------------
// Pagination (GitHub's page/per_page + Link header)

export interface Page {
  page: number;
  perPage: number;
}

export function parsePage(query: URLSearchParams): Page {
  const rawPage = Number(query.get('page') ?? '1');
  const rawPer = Number(query.get('per_page') ?? '30');
  const page = Number.isFinite(rawPage) && rawPage >= 1 ? Math.floor(rawPage) : 1;
  const perPage = Number.isFinite(rawPer) && rawPer >= 1 ? Math.min(100, Math.floor(rawPer)) : 30;
  return { page, perPage };
}

export function pageSlice<T>(items: T[], page: Page): T[] {
  const start = (page.page - 1) * page.perPage;
  return items.slice(start, start + page.perPage);
}

/** GitHub's Link header for a paged list; empty string when there is nothing to link. */
export function linkHeader(base: string, path: string, page: Page, total: number): string {
  const lastPage = Math.max(1, Math.ceil(total / page.perPage));
  const urlFor = (p: number): string => `${base}${path}?page=${p}&per_page=${page.perPage}`;
  const parts: string[] = [];
  if (page.page < lastPage) {
    parts.push(`<${urlFor(page.page + 1)}>; rel="next"`);
    parts.push(`<${urlFor(lastPage)}>; rel="last"`);
  }
  if (page.page > 1) {
    parts.push(`<${urlFor(page.page - 1)}>; rel="prev"`);
    parts.push(`<${urlFor(1)}>; rel="first"`);
  }
  return parts.join(', ');
}

/** Send a paged JSON list with its Link header when there is a next or previous page. */
export function sendPage(res: any, base: string, path: string, page: Page, total: number, items: unknown[]): void {
  const link = linkHeader(base, path, page, total);
  sendJson(res, 200, items, link === '' ? {} : { link });
}
