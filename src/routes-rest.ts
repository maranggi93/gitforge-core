// The GitHub REST v3 surface: repositories, branches, commits, contents, labels, issues,
// comments and pull requests, under /api/v3. Shapes, statuses and error bodies mirror
// sdk/conformance/checks-rest.ts exactly (it is the suite that grades this surface).
//
// Auth is the integrator's job: ctx.login is the token's login. Ownership is enforced here:
// a repository whose owner is not the login is a 404, never a 403. Every reply is JSON with
// a string `message` on errors; a malformed JSON body is a 400. All timestamps and ids come
// from the store or the git objects themselves — never the wall clock, never randomness.

import { buildCommit, buildUpdatedTree, getPathFromTree, identLine, parseCommit } from './gitobj.ts';
import {
  EMPTY_TREE_SHA,
  ancestorsOf,
  baseOf,
  commentView,
  commitView,
  createdIso,
  findMergeBase,
  flattenFiles,
  isoOf,
  issueView,
  labelView,
  lineDiff,
  nodeId,
  normCommit,
  nowIso,
  pageSlice,
  parsePage,
  patchOf,
  readCommit,
  readJsonBody,
  readTreeEntries,
  repoDefaultBranch,
  repoDescription,
  repoKeyOf,
  repoName,
  repoOwner,
  repoPrivate,
  repoView,
  requestUrl,
  resolveRef,
  sAddComment,
  sCreateIssue,
  sCreateLabel,
  sCreatePull,
  sCreateRepo,
  sDeleteRepo,
  sGetIssue,
  sGetLabel,
  sGetObject,
  sGetRef,
  sGetRepo,
  sListIssues,
  sListLabels,
  sListPulls,
  sListRefs,
  sListRepos,
  sPutObject,
  sSetRef,
  sTouchRepo,
  sendEmpty,
  sendError,
  sendJson,
  sendPage,
  toEpochSec,
  userView,
  type Json,
  type RestCtx,
} from './rest/util-rest.ts';

const API = '/api/v3';
const SCOPES = 'repo, read:org';

// ---------------------------------------------------------------------------
// Small local helpers

function decodeSeg(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

/**
 * The authenticated user's git identity line for contents/merge commits.
 * Builder A's identLine takes an ISO timestamp (the store's now() returns one);
 * older spellings take epoch seconds. The result is verified against the git
 * ident grammar either way, with a hand-built line as the fallback.
 */
function ident(store: any, login: string): string {
  const email = `${login}@users.noreply.github.com`;
  const nowValue: unknown = store.now();
  let line = '';
  try {
    line =
      typeof nowValue === 'string'
        ? (identLine as any)(login, email, nowValue)
        : (identLine as any)(login, email, toEpochSec(Number(nowValue)), '+0000');
  } catch {
    line = '';
  }
  if (!/^.* <.*> \d+ [+-]\d{4}$/.test(line)) {
    const sec = typeof nowValue === 'string' ? Math.floor(Date.parse(nowValue) / 1000) : toEpochSec(Number(nowValue));
    line = `${login} <${email}> ${sec} +0000`;
  }
  return line;
}

/** The epoch seconds inside a git ident line built by ident(). */
function identTs(line: string): number {
  const match = / (\d+) [+-]\d{4}$/.exec(line);
  return match ? Number(match[1]) : 0;
}

let buildCommitForm = 0;

/**
 * buildCommit's argument order is the gitobj builder's choice; try the object form, verify
 * the bytes parse back to the tree and message asked for, and fall back to positional forms.
 */
function buildCommitBytes(args: { tree: string; parents: string[]; message: string; ident: string }): Buffer {
  const forms: Array<() => unknown> = [
    () => (buildCommit as any)({ tree: args.tree, parents: args.parents, message: args.message, authorLine: args.ident, committerLine: args.ident }),
    () => (buildCommit as any)({ tree: args.tree, parents: args.parents, message: args.message, author: args.ident, committer: args.ident }),
    () => (buildCommit as any)(args.tree, args.parents, args.ident, args.ident, args.message),
  ];
  const order = [buildCommitForm, ...forms.map((_, i) => i).filter((i) => i !== buildCommitForm)];
  let lastError: unknown = null;
  for (const index of order) {
    try {
      const out = forms[index]();
      const bytes = Buffer.isBuffer(out) ? out : Buffer.from(out as any);
      const parsed = normCommit(parseCommit(bytes));
      if (parsed.tree === args.tree && parsed.message === args.message && parsed.authorName !== '') {
        buildCommitForm = index;
        return bytes;
      }
    } catch (err) {
      lastError = err;
    }
  }
  throw lastError instanceof Error ? lastError : new Error('buildCommit produced no bytes');
}

/** Create a commit object in the store and return its sha. */
async function makeCommit(
  store: any,
  repoKey: string,
  args: { tree: string; parents: string[]; message: string; ident: string },
): Promise<string> {
  const bytes = buildCommitBytes(args);
  return sPutObject(store, repoKey, 'commit', bytes);
}

/** Resolve a path inside a tree by walking it: {sha, isTree} or null. */
async function resolvePathInTree(
  store: any,
  repoKey: string,
  treeSha: string,
  path: string,
): Promise<{ sha: string; isTree: boolean } | null> {
  // Prefer the gitobj helper; fall back to a manual walk when it cannot answer.
  try {
    const found: any = await (getPathFromTree as any)(store, repoKey, treeSha, path);
    if (found) {
      const sha = String(found.sha ?? found.oid ?? '');
      if (sha !== '') {
        const type = String(found.type ?? '');
        const mode = String(found.mode ?? '');
        if (type === 'tree' || type === 'dir' || mode === '40000' || mode === '040000') return { sha, isTree: true };
        if (type === 'blob' || type === 'file' || mode !== '') return { sha, isTree: false };
        const entries = await readTreeEntries(store, repoKey, sha);
        return { sha, isTree: entries.length > 0 };
      }
    }
  } catch {
    /* manual walk below */
  }
  const parts = path.split('/').filter((part) => part !== '');
  let current = treeSha;
  for (let i = 0; i < parts.length; i += 1) {
    const entries = await readTreeEntries(store, repoKey, current);
    const entry = entries.find((candidate) => candidate.name === parts[i]);
    if (!entry) return null;
    if (i === parts.length - 1) return { sha: entry.sha, isTree: entry.isTree };
    if (!entry.isTree) return null;
    current = entry.sha;
  }
  return { sha: treeSha, isTree: true };
}

/** The file-object shape GET /contents and PUT /contents share. */
async function fileView(store: any, repoKey: string, full: string, base: string, path: string, sha: string): Promise<Json> {
  const obj = await sGetObject(store, repoKey, sha);
  const data = obj?.data ?? Buffer.alloc(0);
  const name = path.slice(path.lastIndexOf('/') + 1);
  return {
    name,
    path,
    sha,
    size: data.length,
    url: `${base}${API}/repos/${full}/contents/${path}`,
    html_url: `${base}/${full}/blob/main/${path}`,
    git_url: `${base}${API}/repos/${full}/git/blobs/${sha}`,
    download_url: `${base}/${full}/raw/main/${path}`,
    type: 'file',
    encoding: 'base64',
    content: data.toString('base64').replace(/(.{60})/g, '$1\n'),
    _links: { self: `${base}${API}/repos/${full}/contents/${path}`, git: `${base}${API}/repos/${full}/git/blobs/${sha}`, html: `${base}/${full}/blob/main/${path}` },
  };
}

/** One directory-listing entry. */
async function dirEntry(store: any, repoKey: string, full: string, base: string, dirPath: string, entry: { name: string; sha: string; isTree: boolean }): Promise<Json> {
  const path = dirPath === '' ? entry.name : `${dirPath}/${entry.name}`;
  let size = 0;
  if (!entry.isTree) {
    const obj = await sGetObject(store, repoKey, entry.sha);
    size = obj?.data.length ?? 0;
  }
  return {
    name: entry.name,
    path,
    sha: entry.sha,
    size,
    url: `${base}${API}/repos/${full}/contents/${path}`,
    html_url: `${base}/${full}/${entry.isTree ? 'tree' : 'blob'}/main/${path}`,
    git_url: `${base}${API}/repos/${full}/git/${entry.isTree ? 'trees' : 'blobs'}/${entry.sha}`,
    download_url: entry.isTree ? null : `${base}/${full}/raw/main/${path}`,
    type: entry.isTree ? 'dir' : 'file',
    _links: { self: `${base}${API}/repos/${full}/contents/${path}`, git: `${base}${API}/repos/${full}/git/${entry.isTree ? 'trees' : 'blobs'}/${entry.sha}`, html: `${base}/${full}/${entry.isTree ? 'tree' : 'blob'}/main/${path}` },
  };
}

/** The commit object embedded in contents PUT/DELETE replies. */
function contentsCommitView(sha: string, commit: { tree: string; parents: string[]; message: string; authorName: string; email: string; ts: number }, full: string, base: string): Json {
  const identView = { name: commit.authorName, email: commit.email, date: isoOf(commit.ts) };
  return {
    sha,
    node_id: nodeId('C', sha.slice(0, 12)),
    url: `${base}${API}/repos/${full}/git/commits/${sha}`,
    html_url: `${base}/${full}/commit/${sha}`,
    author: identView,
    committer: identView,
    message: commit.message,
    tree: { sha: commit.tree, url: `${base}${API}/repos/${full}/git/trees/${commit.tree}` },
    parents: commit.parents.map((parent) => ({ sha: parent, url: `${base}${API}/repos/${full}/git/commits/${parent}`, html_url: `${base}/${full}/commit/${parent}` })),
  };
}

// ---------------------------------------------------------------------------
// Entry point

/**
 * Handle one REST v3 request. Returns true when the request was answered (including
 * 404s for unknown /api/v3 routes), false when the path is not this surface's.
 */
export async function handleRest(req: any, res: any, ctx: RestCtx): Promise<boolean> {
  const url = requestUrl(ctx, req);
  const pathname = url.pathname;
  if (pathname !== API && !pathname.startsWith(`${API}/`)) return false;

  const store = ctx.store;
  const login = ctx.login;
  const base = baseOf(ctx, req);
  const method = String(req.method ?? 'GET').toUpperCase();
  const segs = pathname.split('/').filter((s) => s !== '').slice(2).map(decodeSeg);
  const query = url.searchParams;

  try {
    if (!login) {
      sendError(res, 401, 'Requires authentication');
      return true;
    }

    // Root and meta
    if (segs.length === 0) {
      if (method !== 'GET') return notFound(res);
      sendJson(res, 200, rootLinks(base), { 'x-oauth-scopes': SCOPES });
      return true;
    }
    if (segs[0] === 'meta' && segs.length === 1) {
      if (method !== 'GET') return notFound(res);
      sendJson(res, 200, { installed_version: '1.0.0', verifiable_password_authentication: false });
      return true;
    }

    // The viewer
    if (segs[0] === 'user' && segs.length === 1) {
      if (method !== 'GET') return notFound(res);
      sendJson(res, 200, userView(login, base));
      return true;
    }
    if (segs[0] === 'user' && segs[1] === 'repos' && segs.length === 2) {
      if (method === 'GET') return listUserRepos(res, store, login, base, query);
      if (method === 'POST') return createUserRepo(req, res, store, login, base);
      return notFound(res);
    }

    // Repositories and everything under them
    if (segs[0] === 'repos' && segs.length >= 3) {
      const owner = segs[1];
      const name = segs[2];
      const rest = segs.slice(3);
      return routeRepo(req, res, { store, login, base, method, query, owner, name, rest });
    }

    return notFound(res);
  } catch {
    if (!res.headersSent) sendError(res, 500, 'Internal Server Error');
    return true;
  }
}

function notFound(res: any): boolean {
  sendError(res, 404, 'Not Found');
  return true;
}

function rootLinks(base: string): Json {
  const api = `${base}${API}`;
  return {
    current_user_url: `${api}/user`,
    current_user_authorizations_html_url: `${base}/settings/connections/applications{/client_id}`,
    authorizations_url: `${api}/authorizations{/id}`,
    code_search_url: `${api}/search/code?q={query}{&page,per_page,sort,order}`,
    commit_search_url: `${api}/search/commits?q={query}{&page,per_page,sort,order}`,
    emails_url: `${api}/user/emails`,
    emojis_url: `${api}/emojis`,
    events_url: `${api}/events`,
    feeds_url: `${api}/feeds`,
    followers_url: `${api}/user/followers`,
    following_url: `${api}/user/following{/target}`,
    gists_url: `${api}/gists{/gist_id}`,
    hub_url: `${api}/hub`,
    issue_search_url: `${api}/search/issues?q={query}{&page,per_page,sort,order}`,
    issues_url: `${api}/issues`,
    keys_url: `${api}/user/keys`,
    label_search_url: `${api}/search/labels?q={query}{&repository_id,page,per_page}`,
    notifications_url: `${api}/notifications`,
    organization_url: `${api}/orgs{/org}`,
    organization_repositories_url: `${api}/orgs{/org}/repos{?type,page,per_page,sort}`,
    organization_teams_url: `${api}/orgs{/org}/teams`,
    public_gists_url: `${api}/gists/public`,
    rate_limit_url: `${api}/rate_limit`,
    repository_url: `${api}/repos{/owner}{/repo}`,
    repository_search_url: `${api}/search/repositories?q={query}{&page,per_page,sort,order}`,
    current_user_repositories_url: `${api}/user/repos{?type,page,per_page,sort}`,
    starred_url: `${api}/user/starred{/owner}{/repo}`,
    starred_gists_url: `${api}/gists/starred`,
    topic_search_url: `${api}/search/topics?q={query}{&page,per_page}`,
    user_url: `${api}/users{/user}`,
    user_organizations_url: `${api}/user/orgs`,
    user_repositories_url: `${api}/users{/user}/repos{?type,page,per_page,sort}`,
    user_search_url: `${api}/search/users?q={query}{&page,per_page,sort,order}`,
  };
}

// ---------------------------------------------------------------------------
// Repositories

interface RepoRoute {
  store: any;
  login: string;
  base: string;
  method: string;
  query: URLSearchParams;
  owner: string;
  name: string;
  rest: string[];
}

async function listUserRepos(res: any, store: any, login: string, base: string, query: URLSearchParams): Promise<boolean> {
  const repos = await sListRepos(store, login);
  repos.sort((a, b) => (typeof a.id === 'number' && typeof b.id === 'number' ? a.id - b.id : String(a.name).localeCompare(String(b.name))));
  const page = parsePage(query);
  const views = pageSlice(repos, page).map((rec) => repoView(rec, base));
  sendPage(res, base, `${API}/user/repos`, page, repos.length, views);
  return true;
}

async function createUserRepo(req: any, res: any, store: any, login: string, base: string): Promise<boolean> {
  const parsed = await readJsonBody(req);
  if (!parsed.ok) {
    sendError(res, 400, 'Malformed JSON body');
    return true;
  }
  const body = parsed.value;
  const name = typeof body.name === 'string' ? body.name : '';
  if (name === '' || name.length > 100 || !/^[A-Za-z0-9._-]+$/.test(name) || name === '.' || name === '..') {
    sendJson(res, 422, { message: 'Validation Failed', errors: [{ resource: 'Repository', field: 'name', code: 'invalid' }] });
    return true;
  }
  const existing = await sGetRepo(store, login, name);
  if (existing) {
    sendJson(res, 422, { message: 'Validation Failed', errors: [{ resource: 'Repository', field: 'name', code: 'already_exists', message: 'name already exists on this account' }] });
    return true;
  }
  const rec = await sCreateRepo(store, login, name, {
    name,
    owner: login,
    private: body.private === undefined ? false : !!body.private,
    description: body.description === undefined ? null : body.description,
    default_branch: 'main',
  });
  const view = repoView({ ...rec, name, owner: login, private: body.private === undefined ? rec?.private : !!body.private, description: body.description ?? rec?.description ?? null, default_branch: 'main' }, base);
  sendJson(res, 201, view);
  return true;
}

/** Load the repo for a /repos/{o}/{r} route, enforcing ownership (404, never 403). */
async function loadRepo(route: RepoRoute, res: any): Promise<{ rec: Json; key: string; full: string } | null> {
  if (route.owner !== route.login) {
    sendError(res, 404, 'Not Found');
    return null;
  }
  const rec = await sGetRepo(route.store, route.owner, route.name);
  if (!rec || repoOwner(rec) !== route.login) {
    sendError(res, 404, 'Not Found');
    return null;
  }
  const full = String(rec.full_name ?? rec.fullName ?? repoKeyOf(route.owner, route.name));
  return { rec, key: repoKeyOf(route.owner, route.name), full };
}

async function routeRepo(req: any, res: any, route: RepoRoute): Promise<boolean> {
  const { method, rest } = route;
  const loaded = await loadRepo(route, res);
  if (!loaded) return true;
  const { rec, key, full } = loaded;
  const { store, login, base, query } = route;

  // The repository itself
  if (rest.length === 0) {
    if (method === 'GET') {
      sendJson(res, 200, repoView(rec, base));
      return true;
    }
    if (method === 'PATCH') {
      const parsed = await readJsonBody(req);
      if (!parsed.ok) {
        sendError(res, 400, 'Malformed JSON body');
        return true;
      }
      const body = parsed.value;
      if ('description' in body) rec.description = body.description === null ? null : String(body.description);
      if (typeof body.private === 'boolean') rec.private = body.private;
      if (typeof body.default_branch === 'string' && body.default_branch !== '') rec.default_branch = body.default_branch;
      await sTouchRepo(store, route.owner, route.name);
      sendJson(res, 200, repoView(rec, base));
      return true;
    }
    if (method === 'DELETE') {
      await sDeleteRepo(store, route.owner, route.name);
      sendEmpty(res, 204);
      return true;
    }
    return notFound(res);
  }

  const head = rest[0];

  if (head === 'branches') return routeBranches(res, route, key, full, rest.slice(1));
  if (head === 'commits') return routeCommits(res, route, key, full, rec, rest.slice(1));
  if (head === 'contents') return routeContents(req, res, route, key, full, rec, rest.slice(1).join('/'));
  if (head === 'readme' && rest.length === 1) return routeReadme(res, route, key, full, rec);
  if (head === 'labels') return routeLabels(req, res, route, key, full, rest.slice(1));
  if (head === 'issues') return routeIssues(req, res, route, key, full, rest.slice(1));
  if (head === 'pulls') return routePulls(req, res, route, key, full, rec, rest.slice(1));
  if (head === 'git' && rest[1] === 'refs') return routeGitRefs(req, res, route, key, full, rest.slice(2).join('/'));

  return notFound(res);
}

// ---------------------------------------------------------------------------
// Branches and commits

async function routeBranches(res: any, route: RepoRoute, key: string, full: string, tail: string[]): Promise<boolean> {
  const { store, base, method, query } = route;
  if (tail.length === 0) {
    if (method !== 'GET') return notFound(res);
    const refs = (await sListRefs(store, key)).filter((ref) => ref.startsWith('refs/heads/'));
    const branches: Json[] = [];
    for (const ref of refs) {
      const sha = await sGetRef(store, key, ref);
      if (!sha) continue;
      branches.push({
        name: ref.slice('refs/heads/'.length),
        commit: { sha, url: `${base}${API}/repos/${full}/git/commits/${sha}` },
        protected: false,
      });
    }
    branches.sort((a, b) => String(a.name).localeCompare(String(b.name)));
    const page = parsePage(query);
    sendPage(res, base, `${API}/repos/${full}/branches`, page, branches.length, pageSlice(branches, page));
    return true;
  }
  if (method !== 'GET') return notFound(res);
  const branch = tail.join('/');
  const sha = await sGetRef(store, key, `refs/heads/${branch}`);
  if (!sha) {
    sendError(res, 404, 'Not Found');
    return true;
  }
  sendJson(res, 200, { name: branch, commit: { sha, url: `${base}${API}/repos/${full}/git/commits/${sha}` }, protected: false });
  return true;
}

async function routeCommits(res: any, route: RepoRoute, key: string, full: string, rec: Json, tail: string[]): Promise<boolean> {
  const { store, base, method, query } = route;
  if (tail.length === 1) {
    if (method !== 'GET') return notFound(res);
    const sha = tail[0].toLowerCase();
    const commit = await readCommit(store, key, sha);
    if (!commit) {
      sendError(res, 404, 'Not Found');
      return true;
    }
    sendJson(res, 200, commitView(sha, commit, full, base));
    return true;
  }
  if (tail.length !== 0 || method !== 'GET') return notFound(res);
  const refParam = query.get('sha') ?? repoDefaultBranch(rec);
  const tip = await resolveRef(store, key, refParam);
  if (!tip) {
    sendJson(res, 200, []);
    return true;
  }
  const order = await ancestorsOf(store, key, tip);
  const page = parsePage(query);
  const views: Json[] = [];
  for (const sha of pageSlice(order, page)) {
    const commit = await readCommit(store, key, sha);
    if (commit) views.push(commitView(sha, commit, full, base));
  }
  sendPage(res, base, `${API}/repos/${full}/commits`, page, order.length, views);
  return true;
}

async function routeGitRefs(req: any, res: any, route: RepoRoute, key: string, full: string, tailRef: string): Promise<boolean> {
  const { store, base, method } = route;
  if (method === 'POST' && tailRef === '') {
    const parsed = await readJsonBody(req);
    if (!parsed.ok) {
      sendError(res, 400, 'Malformed JSON body');
      return true;
    }
    const ref = String(parsed.value.ref ?? '');
    const sha = String(parsed.value.sha ?? '').toLowerCase();
    if (!ref.startsWith('refs/') || !/^[0-9a-f]{40}$/.test(sha)) {
      sendJson(res, 422, { message: 'Validation Failed', errors: [{ resource: 'GitRef', field: 'ref', code: 'invalid' }] });
      return true;
    }
    const commit = await readCommit(store, key, sha);
    if (!commit) {
      sendJson(res, 422, { message: 'Validation Failed', errors: [{ resource: 'GitRef', field: 'sha', code: 'invalid' }] });
      return true;
    }
    const existing = await sGetRef(store, key, ref);
    if (existing) {
      sendJson(res, 422, { message: 'Validation Failed', errors: [{ resource: 'GitRef', field: 'ref', code: 'already_exists' }] });
      return true;
    }
    await sSetRef(store, key, ref, sha);
    await sTouchRepo(store, route.owner, route.name);
    sendJson(res, 201, {
      ref,
      node_id: nodeId('R', ref),
      url: `${base}${API}/repos/${full}/git/${ref}`,
      object: { sha, type: 'commit', url: `${base}${API}/repos/${full}/git/commits/${sha}` },
    });
    return true;
  }
  if (method === 'GET' && tailRef !== '') {
    const ref = tailRef.startsWith('refs/') ? tailRef : `refs/${tailRef}`;
    const sha = await sGetRef(store, key, ref);
    if (!sha) {
      sendError(res, 404, 'Not Found');
      return true;
    }
    sendJson(res, 200, { ref, node_id: nodeId('R', ref), url: `${base}${API}/repos/${full}/git/${ref}`, object: { sha, type: 'commit', url: `${base}${API}/repos/${full}/git/commits/${sha}` } });
    return true;
  }
  if (method === 'DELETE' && tailRef !== '') {
    const ref = tailRef.startsWith('refs/') ? tailRef : `refs/${tailRef}`;
    if (typeof store.deleteRef === 'function') await store.deleteRef(key, ref);
    sendEmpty(res, 204);
    return true;
  }
  return notFound(res);
}

// ---------------------------------------------------------------------------
// Contents

async function routeContents(req: any, res: any, route: RepoRoute, key: string, full: string, rec: Json, path: string): Promise<boolean> {
  const { store, login, base, method, query } = route;
  const defaultBranch = repoDefaultBranch(rec);

  if (method === 'GET') {
    const refParam = query.get('ref') ?? defaultBranch;
    const tip = await resolveRef(store, key, refParam);
    if (!tip) {
      sendError(res, 404, 'Not Found');
      return true;
    }
    const commit = await readCommit(store, key, tip);
    if (!commit) {
      sendError(res, 404, 'Not Found');
      return true;
    }
    if (path === '') {
      const entries = await readTreeEntries(store, key, commit.tree);
      const views: Json[] = [];
      for (const entry of entries) views.push(await dirEntry(store, key, full, base, '', entry));
      views.sort((a, b) => String(a.name).localeCompare(String(b.name)));
      sendJson(res, 200, views);
      return true;
    }
    const found = await resolvePathInTree(store, key, commit.tree, path);
    if (!found) {
      sendError(res, 404, 'Not Found');
      return true;
    }
    if (found.isTree) {
      const entries = await readTreeEntries(store, key, found.sha);
      const views: Json[] = [];
      for (const entry of entries) views.push(await dirEntry(store, key, full, base, path, entry));
      views.sort((a, b) => String(a.name).localeCompare(String(b.name)));
      sendJson(res, 200, views);
      return true;
    }
    sendJson(res, 200, await fileView(store, key, full, base, path, found.sha));
    return true;
  }

  if (method === 'PUT' || method === 'DELETE') {
    if (path === '') return notFound(res);
    const parsed = await readJsonBody(req);
    if (!parsed.ok) {
      sendError(res, 400, 'Malformed JSON body');
      return true;
    }
    const body = parsed.value;
    const branch = typeof body.branch === 'string' && body.branch !== '' ? body.branch : defaultBranch;
    const refName = `refs/heads/${branch}`;
    const tip = await sGetRef(store, key, refName);
    let baseTree = EMPTY_TREE_SHA;
    let parents: string[] = [];
    if (tip) {
      const tipCommit = await readCommit(store, key, tip);
      if (tipCommit) {
        baseTree = tipCommit.tree;
        parents = [tip];
      }
    }
    const existing = baseTree === EMPTY_TREE_SHA && parents.length === 0 ? null : await resolvePathInTree(store, key, baseTree, path);
    const message = typeof body.message === 'string' ? body.message : '';
    const who = ident(store, login);
    const ts = identTs(who);

    if (method === 'DELETE') {
      if (!existing || existing.isTree) {
        sendError(res, 404, 'Not Found');
        return true;
      }
      if (typeof body.sha === 'string' && body.sha.toLowerCase() !== existing.sha.toLowerCase()) {
        sendJson(res, 422, { message: 'Validation Failed', errors: [{ resource: 'Content', field: 'sha', code: 'mismatch' }] });
        return true;
      }
      const newTree = await (buildUpdatedTree as any)(store, key, baseTree, path, null);
      const commitSha = await makeCommit(store, key, { tree: String(newTree), parents, message, ident: who });
      await sSetRef(store, key, refName, commitSha);
      await sTouchRepo(store, route.owner, route.name);
      sendJson(res, 200, { content: null, commit: contentsCommitView(commitSha, { tree: String(newTree), parents, message, authorName: login, email: `${login}@users.noreply.github.com`, ts }, full, base) });
      return true;
    }

    // PUT
    const bytes = Buffer.from(String(body.content ?? '').replace(/\s+/g, ''), 'base64');
    if (existing && !existing.isTree) {
      if (typeof body.sha !== 'string') {
        sendJson(res, 422, { message: 'Validation Failed', errors: [{ resource: 'Content', field: 'sha', code: 'missing' }] });
        return true;
      }
      if (body.sha.toLowerCase() !== existing.sha.toLowerCase()) {
        sendError(res, 409, `${path} does not match ${body.sha}`);
        return true;
      }
    }
    const blobSha = await sPutObject(store, key, 'blob', bytes);
    const newTree = await (buildUpdatedTree as any)(store, key, baseTree, path, blobSha);
    const commitSha = await makeCommit(store, key, { tree: String(newTree), parents, message, ident: who });
    await sSetRef(store, key, refName, commitSha);
    await sTouchRepo(store, route.owner, route.name);
    const view = await fileView(store, key, full, base, path, blobSha);
    sendJson(res, existing ? 200 : 201, {
      content: view,
      commit: contentsCommitView(commitSha, { tree: String(newTree), parents, message, authorName: login, email: `${login}@users.noreply.github.com`, ts }, full, base),
    });
    return true;
  }

  return notFound(res);
}

async function routeReadme(res: any, route: RepoRoute, key: string, full: string, rec: Json): Promise<boolean> {
  const { store, base, method } = route;
  if (method !== 'GET') return notFound(res);
  const tip = await resolveRef(store, key, repoDefaultBranch(rec));
  if (!tip) {
    sendError(res, 404, 'Not Found');
    return true;
  }
  const commit = await readCommit(store, key, tip);
  if (!commit) {
    sendError(res, 404, 'Not Found');
    return true;
  }
  const entries = await readTreeEntries(store, key, commit.tree);
  const readme = entries.find((entry) => !entry.isTree && entry.name.toLowerCase().startsWith('readme'));
  if (!readme) {
    sendError(res, 404, 'Not Found');
    return true;
  }
  sendJson(res, 200, await fileView(store, key, full, base, readme.name, readme.sha));
  return true;
}

// ---------------------------------------------------------------------------
// Labels

async function routeLabels(req: any, res: any, route: RepoRoute, key: string, full: string, tail: string[]): Promise<boolean> {
  const { store, base, method, query } = route;
  if (tail.length === 0) {
    if (method === 'GET') {
      const labels = await sListLabels(store, key);
      const page = parsePage(query);
      const views = pageSlice(labels, page).map((rec) => labelView(rec, full, base));
      sendPage(res, base, `${API}/repos/${full}/labels`, page, labels.length, views);
      return true;
    }
    if (method === 'POST') {
      const parsed = await readJsonBody(req);
      if (!parsed.ok) {
        sendError(res, 400, 'Malformed JSON body');
        return true;
      }
      const body = parsed.value;
      const name = typeof body.name === 'string' ? body.name : '';
      if (name === '') {
        sendJson(res, 422, { message: 'Validation Failed', errors: [{ resource: 'Label', field: 'name', code: 'missing_field' }] });
        return true;
      }
      const existing = await sGetLabel(store, key, name);
      if (existing) {
        sendJson(res, 422, { message: 'Validation Failed', errors: [{ resource: 'Label', field: 'name', code: 'already_exists' }] });
        return true;
      }
      const rec = await sCreateLabel(store, key, {
        name,
        color: typeof body.color === 'string' ? body.color.replace(/^#/, '') : 'ededed',
        description: body.description === undefined ? null : body.description,
      });
      sendJson(res, 201, labelView(rec ?? { name, color: body.color ?? 'ededed' }, full, base));
      return true;
    }
    return notFound(res);
  }
  if (tail.length === 1 && method === 'GET') {
    const rec = await sGetLabel(store, key, tail[0]);
    if (!rec) {
      sendError(res, 404, 'Not Found');
      return true;
    }
    sendJson(res, 200, labelView(rec, full, base));
    return true;
  }
  return notFound(res);
}

// ---------------------------------------------------------------------------
// Issues and comments

async function validateLabels(store: any, key: string, names: string[]): Promise<string | null> {
  for (const name of names) {
    const found = await sGetLabel(store, key, name);
    if (!found) return name;
  }
  return null;
}

async function routeIssues(req: any, res: any, route: RepoRoute, key: string, full: string, tail: string[]): Promise<boolean> {
  const { store, login, base, method, query } = route;

  if (tail.length === 0) {
    if (method === 'GET') {
      const labelRecs = await sListLabels(store, key);
      let issues = await sListIssues(store, key);
      const state = query.get('state') ?? 'open';
      if (state === 'open' || state === 'closed') issues = issues.filter((issue) => String(issue.state ?? 'open') === state);
      const direction = (query.get('direction') ?? 'desc').toLowerCase();
      issues = [...issues].sort((a, b) => Number(a.number ?? 0) - Number(b.number ?? 0));
      if (direction !== 'asc') issues.reverse();
      const page = parsePage(query);
      const views = pageSlice(issues, page).map((issue) => issueView(issue, labelRecs, full, base, login));
      sendPage(res, base, `${API}/repos/${full}/issues`, page, issues.length, views);
      return true;
    }
    if (method === 'POST') {
      const parsed = await readJsonBody(req);
      if (!parsed.ok) {
        sendError(res, 400, 'Malformed JSON body');
        return true;
      }
      const body = parsed.value;
      const labelNames = Array.isArray(body.labels) ? body.labels.map((entry: any) => String(typeof entry === 'string' ? entry : entry?.name ?? '')) : [];
      const unknown = await validateLabels(store, key, labelNames);
      if (unknown !== null) {
        sendJson(res, 422, { message: 'Validation Failed', errors: [{ resource: 'Issue', field: 'labels', code: 'invalid', name: unknown }] });
        return true;
      }
      const rec = await sCreateIssue(store, key, {
        title: typeof body.title === 'string' ? body.title : '',
        body: body.body === undefined || body.body === null ? '' : String(body.body),
        state: 'open',
        labels: labelNames,
        user: login,
      });
      const labelRecs = await sListLabels(store, key);
      sendJson(res, 201, issueView(rec, labelRecs, full, base, login));
      return true;
    }
    return notFound(res);
  }

  const number = Number(tail[0]);
  if (!Number.isInteger(number) || number < 1) return notFound(res);
  const issue = await sGetIssue(store, key, number);
  if (!issue) {
    // A pull request number is not an issue here; the store keeps them apart.
    sendError(res, 404, 'Not Found');
    return true;
  }

  if (tail.length === 1) {
    if (method === 'GET') {
      const labelRecs = await sListLabels(store, key);
      sendJson(res, 200, issueView(issue, labelRecs, full, base, login));
      return true;
    }
    if (method === 'PATCH') {
      const parsed = await readJsonBody(req);
      if (!parsed.ok) {
        sendError(res, 400, 'Malformed JSON body');
        return true;
      }
      const body = parsed.value;
      if (typeof body.title === 'string') issue.title = body.title;
      if (typeof body.body === 'string') issue.body = body.body;
      if (body.state === 'open' || body.state === 'closed') {
        issue.state = body.state;
        issue.closed_at = body.state === 'closed' ? nowIso(store) : null;
      }
      if (Array.isArray(body.labels)) {
        const names = body.labels.map((entry: any) => String(typeof entry === 'string' ? entry : entry?.name ?? ''));
        const unknown = await validateLabels(store, key, names);
        if (unknown !== null) {
          sendJson(res, 422, { message: 'Validation Failed', errors: [{ resource: 'Issue', field: 'labels', code: 'invalid', name: unknown }] });
          return true;
        }
        issue.labels = names;
      }
      const labelRecs = await sListLabels(store, key);
      sendJson(res, 200, issueView(issue, labelRecs, full, base, login));
      return true;
    }
    return notFound(res);
  }

  if (tail.length === 2 && tail[1] === 'comments') {
    if (method === 'GET') {
      const comments: Json[] = Array.isArray(issue.comments) ? issue.comments : [];
      const page = parsePage(query);
      const views = pageSlice(comments, page).map((comment) => commentView(comment, full, number, base, login));
      sendPage(res, base, `${API}/repos/${full}/issues/${number}/comments`, page, comments.length, views);
      return true;
    }
    if (method === 'POST') {
      const parsed = await readJsonBody(req);
      if (!parsed.ok) {
        sendError(res, 400, 'Malformed JSON body');
        return true;
      }
      const rec = await sAddComment(store, key, number, {
        body: typeof parsed.value.body === 'string' ? parsed.value.body : '',
        user: login,
      });
      const view = commentView(rec ?? { body: parsed.value.body, user: login }, full, number, base, login);
      sendJson(res, 201, view);
      return true;
    }
    return notFound(res);
  }

  return notFound(res);
}

// ---------------------------------------------------------------------------
// Pull requests

function pullRefs(rec: Json): { headRef: string; headSha: string; baseRef: string; baseSha: string } {
  const head = (rec.head ?? {}) as Json;
  const base = (rec.base ?? {}) as Json;
  return {
    headRef: String(head.ref ?? rec.head_ref ?? rec.headRef ?? rec.head_branch ?? ''),
    headSha: String(head.sha ?? rec.head_sha ?? rec.headSha ?? ''),
    baseRef: String(base.ref ?? rec.base_ref ?? rec.baseRef ?? rec.base_branch ?? ''),
    baseSha: String(base.sha ?? rec.base_sha ?? rec.baseSha ?? ''),
  };
}

async function pullViewOf(store: any, key: string, full: string, base: string, login: string, rec: Json): Promise<Json> {
  const refs = pullRefs(rec);
  let headSha = refs.headSha;
  const headTip = refs.headRef !== '' ? await sGetRef(store, key, `refs/heads/${refs.headRef}`) : null;
  if (headTip) headSha = headTip;
  let baseSha = refs.baseSha;
  const baseTip = refs.baseRef !== '' ? await sGetRef(store, key, `refs/heads/${refs.baseRef}`) : null;
  if (baseTip) baseSha = baseTip;
  const number = Number(rec.number ?? 0);
  const id = typeof rec.id === 'number' ? rec.id : number;
  const created = createdIso(rec, id);
  const owner = full.slice(0, full.indexOf('/'));
  const repoPart = { full_name: full, name: full.slice(full.indexOf('/') + 1), owner: userView(owner, base) };
  return {
    id,
    node_id: nodeId('P', id),
    url: `${base}${API}/repos/${full}/pulls/${number}`,
    html_url: `${base}/${full}/pull/${number}`,
    number,
    state: String(rec.state ?? 'open'),
    locked: false,
    title: String(rec.title ?? ''),
    body: rec.body === undefined || rec.body === null ? '' : String(rec.body),
    user: userView(String(rec.user?.login ?? rec.author ?? login), base),
    created_at: created,
    updated_at: created,
    closed_at: rec.closed_at ?? null,
    merged_at: rec.merged_at ?? null,
    merge_commit_sha: rec.merge_commit_sha ?? null,
    merged: !!rec.merged,
    draft: !!rec.draft,
    head: { label: `${owner}:${refs.headRef}`, ref: refs.headRef, sha: headSha, user: userView(owner, base), repo: repoPart },
    base: { label: `${owner}:${refs.baseRef}`, ref: refs.baseRef, sha: baseSha, user: userView(owner, base), repo: repoPart },
    _links: { self: { href: `${base}${API}/repos/${full}/pulls/${number}` }, html: { href: `${base}/${full}/pull/${number}` } },
  };
}

async function findPull(store: any, key: string, number: number): Promise<Json | null> {
  const pulls = await sListPulls(store, key);
  return pulls.find((pull) => Number(pull.number) === number) ?? null;
}

async function routePulls(req: any, res: any, route: RepoRoute, key: string, full: string, repoRec: Json, tail: string[]): Promise<boolean> {
  const { store, login, base, method, query } = route;

  if (tail.length === 0) {
    if (method === 'GET') {
      const state = query.get('state') ?? 'open';
      let pulls = await sListPulls(store, key);
      if (state === 'open' || state === 'closed') pulls = pulls.filter((pull) => String(pull.state ?? 'open') === state);
      pulls = [...pulls].sort((a, b) => Number(a.number ?? 0) - Number(b.number ?? 0));
      const page = parsePage(query);
      const views: Json[] = [];
      for (const pull of pageSlice(pulls, page)) views.push(await pullViewOf(store, key, full, base, login, pull));
      sendPage(res, base, `${API}/repos/${full}/pulls`, page, pulls.length, views);
      return true;
    }
    if (method === 'POST') {
      const parsed = await readJsonBody(req);
      if (!parsed.ok) {
        sendError(res, 400, 'Malformed JSON body');
        return true;
      }
      const body = parsed.value;
      const headInput = String(body.head ?? '');
      const baseInput = String(body.base ?? repoDefaultBranch(repoRec));
      const baseTip = await sGetRef(store, key, `refs/heads/${baseInput}`);
      if (!baseTip) {
        sendJson(res, 422, { message: 'Validation Failed', errors: [{ resource: 'PullRequest', field: 'base', code: 'invalid' }] });
        return true;
      }
      let headRef = headInput;
      let headSha = await sGetRef(store, key, `refs/heads/${headInput}`);
      if (!headSha && /^[0-9a-f]{40}$/i.test(headInput)) {
        const commit = await readCommit(store, key, headInput.toLowerCase());
        if (commit) headSha = headInput.toLowerCase();
      }
      if (!headSha) {
        sendJson(res, 422, { message: 'Validation Failed', errors: [{ resource: 'PullRequest', field: 'head', code: 'invalid' }] });
        return true;
      }
      if (headSha === baseTip) {
        sendJson(res, 422, { message: 'Validation Failed', errors: [{ resource: 'PullRequest', code: 'custom', message: 'No commits between branches' }] });
        return true;
      }
      const rec = await sCreatePull(store, key, {
        title: typeof body.title === 'string' ? body.title : '',
        body: body.body === undefined || body.body === null ? '' : String(body.body),
        state: 'open',
        merged: false,
        merged_at: null,
        merge_commit_sha: null,
        head: { ref: headRef, sha: headSha },
        base: { ref: baseInput, sha: baseTip },
        user: login,
      });
      sendJson(res, 201, await pullViewOf(store, key, full, base, login, rec));
      return true;
    }
    return notFound(res);
  }

  const number = Number(tail[0]);
  if (!Number.isInteger(number) || number < 1) return notFound(res);
  const pull = await findPull(store, key, number);

  if (tail.length === 1) {
    if (method !== 'GET') return notFound(res);
    if (!pull) {
      sendError(res, 404, 'Not Found');
      return true;
    }
    sendJson(res, 200, await pullViewOf(store, key, full, base, login, pull));
    return true;
  }

  if (tail.length === 2 && tail[1] === 'files') {
    if (method !== 'GET') return notFound(res);
    if (!pull) {
      sendError(res, 404, 'Not Found');
      return true;
    }
    const files = await pullFiles(store, key, pull);
    const page = parsePage(query);
    sendPage(res, base, `${API}/repos/${full}/pulls/${number}/files`, page, files.length, pageSlice(files, page));
    return true;
  }

  if (tail.length === 2 && tail[1] === 'merge') {
    if (method !== 'PUT') return notFound(res);
    if (!pull) {
      sendError(res, 404, 'Not Found');
      return true;
    }
    return mergePull(req, res, route, key, full, pull);
  }

  return notFound(res);
}

/** The changed-file list between the pull's merge-base tree and its head tree. */
async function pullFiles(store: any, key: string, pull: Json): Promise<Json[]> {
  const refs = pullRefs(pull);
  const headSha = (await sGetRef(store, key, `refs/heads/${refs.headRef}`)) ?? refs.headSha;
  const baseSha = (await sGetRef(store, key, `refs/heads/${refs.baseRef}`)) ?? refs.baseSha;
  if (!headSha || !baseSha) return [];
  const mergeBase = await findMergeBase(store, key, baseSha, headSha);
  const headCommit = await readCommit(store, key, headSha);
  if (!headCommit) return [];
  const baseCommit = mergeBase ? await readCommit(store, key, mergeBase) : null;
  const fromFiles = baseCommit ? await flattenFiles(store, key, baseCommit.tree) : new Map<string, string>();
  const toFiles = await flattenFiles(store, key, headCommit.tree);
  const paths = new Set<string>([...fromFiles.keys(), ...toFiles.keys()]);
  const out: Json[] = [];
  for (const path of [...paths].sort()) {
    const before = fromFiles.get(path);
    const after = toFiles.get(path);
    if (before === after) continue;
    const status = before === undefined ? 'added' : after === undefined ? 'removed' : 'modified';
    const oldText = before === undefined ? null : ((await sGetObject(store, key, before))?.data.toString('utf8') ?? '');
    const newText = after === undefined ? null : ((await sGetObject(store, key, after))?.data.toString('utf8') ?? '');
    const counts = lineDiff(oldText ?? '', newText ?? '');
    out.push({
      sha: after ?? before ?? '',
      filename: path,
      status,
      additions: counts.additions,
      deletions: counts.deletions,
      changes: counts.additions + counts.deletions,
      blob_url: `${API}/repos/${key}/git/blobs/${after ?? before ?? ''}`,
      raw_url: `${key}/${path}`,
      contents_url: `${API}/repos/${key}/contents/${path}`,
      patch: patchOf(path, oldText, newText),
    });
  }
  return out;
}

/**
 * Squash-merge a pull request. Conflict rule (per the brief): a path changed on BOTH the
 * base side and the head side since the merge-base, with different results, is a 405.
 * Otherwise the head-side changes are applied onto the current base tree, one squash
 * commit is created with the pull's title, the base ref moves, and the pull closes merged.
 */
async function mergePull(req: any, res: any, route: RepoRoute, key: string, full: string, pull: Json): Promise<boolean> {
  const { store, login, base } = route;
  const parsed = await readJsonBody(req);
  if (!parsed.ok) {
    sendError(res, 400, 'Malformed JSON body');
    return true;
  }
  if (pull.merged || String(pull.state ?? 'open') !== 'open') {
    sendError(res, 405, 'Pull Request is not mergeable');
    return true;
  }
  const refs = pullRefs(pull);
  const baseRefName = `refs/heads/${refs.baseRef}`;
  const baseTip = await sGetRef(store, key, baseRefName);
  const headSha = (await sGetRef(store, key, `refs/heads/${refs.headRef}`)) ?? refs.headSha;
  if (!baseTip || !headSha) {
    sendError(res, 405, 'Pull Request is not mergeable');
    return true;
  }
  const mergeBase = await findMergeBase(store, key, baseTip, headSha);
  if (!mergeBase) {
    sendError(res, 405, 'Pull Request is not mergeable');
    return true;
  }
  const mbCommit = await readCommit(store, key, mergeBase);
  const baseCommit = await readCommit(store, key, baseTip);
  const headCommit = await readCommit(store, key, headSha);
  if (!mbCommit || !baseCommit || !headCommit) {
    sendError(res, 405, 'Pull Request is not mergeable');
    return true;
  }
  const mbFiles = await flattenFiles(store, key, mbCommit.tree);
  const curBaseFiles = await flattenFiles(store, key, baseCommit.tree);
  const headFiles = await flattenFiles(store, key, headCommit.tree);

  const changedBetween = (from: Map<string, string>, to: Map<string, string>): Map<string, string | null> => {
    const out = new Map<string, string | null>();
    const paths = new Set<string>([...from.keys(), ...to.keys()]);
    for (const path of paths) {
      const before = from.get(path);
      const after = to.get(path);
      if (before !== after) out.set(path, after ?? null);
    }
    return out;
  };
  const baseChanges = changedBetween(mbFiles, curBaseFiles);
  const headChanges = changedBetween(mbFiles, headFiles);
  for (const [path, headResult] of headChanges) {
    if (baseChanges.has(path) && baseChanges.get(path) !== headResult) {
      sendError(res, 405, 'Pull Request is not mergeable');
      return true;
    }
  }

  let tree = baseCommit.tree;
  for (const path of [...headChanges.keys()].sort()) {
    tree = String(await (buildUpdatedTree as any)(store, key, tree, path, headChanges.get(path)));
  }
  const title = String(pull.title ?? '');
  const commitSha = await makeCommit(store, key, { tree, parents: [baseTip], message: title, ident: ident(store, login) });
  await sSetRef(store, key, baseRefName, commitSha);
  await sTouchRepo(store, route.owner, route.name);

  pull.state = 'closed';
  pull.merged = true;
  pull.merged_at = nowIso(store);
  pull.closed_at = pull.merged_at;
  pull.merge_commit_sha = commitSha;

  sendJson(res, 200, { sha: commitSha, merged: true, message: 'Pull Request successfully merged' });
  return true;
}
