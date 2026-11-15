// GraphQL v4 surface: POST /api/graphql.
//
// A small hand-rolled GraphQL engine (tokenizer, parser, executor) covering exactly the document
// shapes gh and github-mcp-server send, per sdk/conformance/checks-graphql.ts: viewer, repository
// reads, issue/pull-request connections with cursor pagination, the __type introspection probes,
// node(id:), and the createIssue / closeIssue / updateIssue / createPullRequest / mergePullRequest /
// addComment mutations. Operation batching (a JSON array of documents in one body) is supported.
//
// Everything reads and writes Builder A's store (src/store.ts) through the adapter below, so effects
// are visible on the REST and MCP surfaces. Node ids are deterministic: base64 of `Type:storeId`.
// No clocks or randomness of our own: timestamps come from store.now().
//
// This module also carries the shared forge helpers (store adapter, node ids, REST-shaped JSON,
// the pull-request merge) that src/routes-mcp.ts imports, so both surfaces agree byte for byte.

import type { IncomingMessage, ServerResponse } from 'node:http';

// ---------------------------------------------------------------------------------------------
// Small HTTP helpers (kept local so this file stands alone; shapes match src/util.ts).
// ---------------------------------------------------------------------------------------------

const JSON_TYPE = 'application/json; charset=utf-8';

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const text = `${JSON.stringify(body)}\n`;
  res.writeHead(status, { 'content-type': JSON_TYPE, 'content-length': Buffer.byteLength(text) });
  res.end(text);
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

/** Whether the request carries an Authorization header with a non-empty bearer token. */
function authorized(req: IncomingMessage): boolean {
  const header = req.headers.authorization;
  if (typeof header !== 'string') return false;
  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  return match !== null && match[1].trim() !== '';
}

// ---------------------------------------------------------------------------------------------
// Node ids: base64 of `Type:storeId`, deterministic and stable across reads.
// ---------------------------------------------------------------------------------------------

export function nodeId(type: string, id: unknown): string {
  return Buffer.from(`${type}:${String(id)}`, 'utf8').toString('base64');
}

/** Decode a node id back to {type, id}; null when it is not one of ours. */
export function decodeNodeId(id: unknown): { type: string; id: string } | null {
  if (typeof id !== 'string' || id === '') return null;
  try {
    const text = Buffer.from(id, 'base64').toString('utf8');
    const colon = text.indexOf(':');
    if (colon <= 0) return null;
    return { type: text.slice(0, colon), id: text.slice(colon + 1) };
  } catch {
    return null;
  }
}

function cursorOf(index: number): string {
  return Buffer.from(`cursor:${index}`, 'utf8').toString('base64');
}

function indexOfCursor(cursor: unknown): number {
  if (typeof cursor !== 'string') return -1;
  try {
    const text = Buffer.from(cursor, 'base64').toString('utf8');
    const match = /^cursor:(\d+)$/.exec(text);
    return match === null ? -1 : Number(match[1]);
  } catch {
    return -1;
  }
}

// ---------------------------------------------------------------------------------------------
// The store adapter. Builder A's contract (src/store.ts), awaited throughout so sync or async
// implementations both work. All store touches in this surface go through these functions.
// ---------------------------------------------------------------------------------------------

export type Store = any; // Builder A's Store; typed loosely until src/store.ts lands.
export type RepoRec = any;
export type IssueRec = any;

export interface ForgeCtx {
  store: Store;
  login: string;
  url: URL;
}

/** Builder A's store keys every per-repository table by the string "<owner>/<name>". */
export function fxRepoKey(repo: RepoRec): string {
  if (repo && typeof repo.full_name === 'string' && repo.full_name !== '') return repo.full_name;
  return `${repo.owner}/${repo.name}`;
}

export async function fxGetRepo(store: Store, owner: string, name: string): Promise<RepoRec | null> {
  const repo = await store.getRepo(owner, name);
  return repo ?? null;
}

export async function fxListRepos(store: Store, owner: string): Promise<RepoRec[]> {
  const repos = await store.listRepos(owner);
  return Array.isArray(repos) ? repos : [];
}

export async function fxCreateRepo(store: Store, owner: string, name: string, opts: { description?: string | null; private?: boolean } = {}): Promise<RepoRec> {
  // Builder A's signature: createRepo(owner, name, description, isPrivate).
  return store.createRepo(owner, name, opts.description ?? '', opts.private ?? false);
}

export async function fxGetIssue(store: Store, repo: RepoRec, number: number): Promise<IssueRec | null> {
  const rec = await store.getIssue(fxRepoKey(repo), number);
  return rec ?? null;
}

export async function fxListIssues(store: Store, repo: RepoRec): Promise<IssueRec[]> {
  const list = await store.listIssues(fxRepoKey(repo));
  return (Array.isArray(list) ? list : []).filter((rec) => rec && !rec.isPR);
}

export async function fxListPulls(store: Store, repo: RepoRec): Promise<IssueRec[]> {
  const list = await store.listPulls(fxRepoKey(repo));
  return Array.isArray(list) ? list.filter(Boolean) : [];
}

export async function fxCreateIssue(store: Store, repo: RepoRec, input: { title: string; body?: string; labels?: string[] }, login: string): Promise<IssueRec> {
  // Builder A's signature: createIssue(repoKey, { title, body?, labels?, login }).
  return store.createIssue(fxRepoKey(repo), { title: input.title, body: input.body ?? '', labels: input.labels ?? [], login });
}

export async function fxCreatePull(
  store: Store,
  repo: RepoRec,
  input: { title: string; body?: string; headRef: string; headSha: string; baseRef: string; baseSha: string },
  login: string,
): Promise<IssueRec> {
  // Builder A's signature: createPull(repoKey, { title, body?, labels?, login, headRef, headSha, baseRef, baseSha, draft? }).
  return store.createPull(fxRepoKey(repo), {
    title: input.title,
    body: input.body ?? '',
    labels: (input as { labels?: string[] }).labels ?? [],
    login,
    headRef: input.headRef,
    headSha: input.headSha,
    baseRef: input.baseRef,
    baseSha: input.baseSha,
    draft: (input as { draft?: boolean }).draft ?? false,
  });
}

export async function fxAddComment(store: Store, repo: RepoRec, number: number, body: string, login: string): Promise<any> {
  // Builder A's signature: addComment(repoKey, number, body, login) -> CommentRec | undefined.
  return store.addComment(fxRepoKey(repo), number, body, login);
}

/** Persist a mutated issue/pull record when the store offers an update hook; mutation alone is enough when records are live. */
async function fxPersistIssue(store: Store, repo: RepoRec, rec: IssueRec): Promise<void> {
  if (typeof store.updateIssue === 'function') await store.updateIssue(repo, rec);
  else if (typeof store.saveIssue === 'function') await store.saveIssue(repo, rec);
  if (rec.isPR && typeof store.updatePull === 'function') await store.updatePull(repo, rec);
}

/** The sha a branch ref points at, trying the ref spellings a store might keep. */
export async function fxRefSha(store: Store, repo: RepoRec, branch: string): Promise<string | null> {
  for (const ref of [`refs/heads/${branch}`, `heads/${branch}`, branch]) {
    try {
      const sha = await store.getRef(fxRepoKey(repo), ref);
      if (typeof sha === 'string' && sha !== '') return sha;
    } catch {
      // try the next spelling
    }
  }
  return null;
}

/** Find an issue or pull record by its store id across the login's repositories. */
export async function fxFindIssueByStoreId(store: Store, login: string, storeId: string): Promise<{ repo: RepoRec; rec: IssueRec } | null> {
  for (const repo of await fxListRepos(store, login)) {
    for (const rec of await fxListIssues(store, repo)) {
      if (String(rec.id) === storeId) return { repo, rec };
    }
    for (const rec of await fxListPulls(store, repo)) {
      if (String(rec.id) === storeId) return { repo, rec };
    }
  }
  return null;
}

/** Merge a pull request record (any method; the forge applies the same resulting state). */
export async function fxMergePull(store: Store, repo: RepoRec, rec: IssueRec): Promise<IssueRec> {
  const now = typeof store.now === 'function' ? store.now() : rec.updated_at;
  rec.merged = true;
  rec.state = 'closed';
  rec.merged_at = now;
  rec.updated_at = now;
  if (rec.merge_commit_sha === undefined || rec.merge_commit_sha === null) {
    rec.merge_commit_sha = rec.head?.sha ?? null;
  }
  await fxPersistIssue(store, repo, rec);
  return rec;
}

// ---------------------------------------------------------------------------------------------
// REST-shaped JSON for one record (the MCP tools return these; REST itself is Builder C's file).
// ---------------------------------------------------------------------------------------------

export function repoJson(rec: RepoRec): Record<string, unknown> {
  return {
    id: rec.id,
    node_id: nodeId('Repository', rec.id),
    name: rec.name,
    full_name: rec.full_name ?? `${rec.owner}/${rec.name}`,
    owner: { login: rec.owner },
    private: rec.isPrivate ?? rec.private ?? false,
    description: rec.description ?? null,
    default_branch: rec.default_branch,
    created_at: rec.created_at,
    updated_at: rec.updated_at,
  };
}

export function issueJson(rec: IssueRec): Record<string, unknown> {
  return {
    id: rec.id,
    node_id: nodeId('Issue', rec.id),
    number: rec.number,
    title: rec.title,
    body: rec.body ?? '',
    state: rec.state,
    labels: (rec.labels ?? []).map((name: string) => ({ name })),
    user: { login: rec.user?.login ?? '' },
    comments: Array.isArray(rec.comments) ? rec.comments.length : 0,
    created_at: rec.created_at,
    updated_at: rec.updated_at,
  };
}

export function pullJson(rec: IssueRec): Record<string, unknown> {
  return {
    id: rec.id,
    node_id: nodeId('PullRequest', rec.id),
    number: rec.number,
    title: rec.title,
    body: rec.body ?? '',
    state: rec.state,
    merged: !!rec.merged,
    merged_at: rec.merged_at ?? null,
    merge_commit_sha: rec.merge_commit_sha ?? null,
    head: { ref: rec.head?.ref, sha: rec.head?.sha, label: rec.head?.label },
    base: { ref: rec.base?.ref, sha: rec.base?.sha, label: rec.base?.label },
    user: { login: rec.user?.login ?? '' },
    created_at: rec.created_at,
    updated_at: rec.updated_at,
  };
}

// ---------------------------------------------------------------------------------------------
// Git object reads for pull-request file diffs. Prefer Builder B's src/gitobj.ts when it exists;
// fall back to the local parsers below (the git formats are fixed) so this surface stands alone.
// ---------------------------------------------------------------------------------------------

interface TreeEntry {
  mode: string;
  name: string;
  sha: string;
  type: string;
}

function localParseTree(data: Buffer): TreeEntry[] {
  const entries: TreeEntry[] = [];
  let offset = 0;
  while (offset < data.length) {
    const space = data.indexOf(0x20, offset);
    if (space < 0) break;
    const mode = data.toString('utf8', offset, space);
    const nul = data.indexOf(0x00, space + 1);
    if (nul < 0 || nul + 21 > data.length) break;
    const name = data.toString('utf8', space + 1, nul);
    const sha = data.toString('hex', nul + 1, nul + 21);
    entries.push({ mode, name, sha, type: mode === '40000' ? 'tree' : 'blob' });
    offset = nul + 21;
  }
  return entries;
}

function localParseCommit(data: Buffer): { tree: string; parents: string[]; message: string } {
  const text = data.toString('utf8');
  const split = text.indexOf('\n\n');
  const header = split < 0 ? text : text.slice(0, split);
  const message = split < 0 ? '' : text.slice(split + 2);
  let tree = '';
  const parents: string[] = [];
  for (const line of header.split('\n')) {
    if (line.startsWith('tree ')) tree = line.slice(5).trim();
    else if (line.startsWith('parent ')) parents.push(line.slice(7).trim());
  }
  return { tree, parents, message };
}

let gitobjModule: { parseTree?: unknown; parseCommit?: unknown } | null | undefined;

async function loadGitobj(): Promise<{ parseTree?: unknown; parseCommit?: unknown }> {
  if (gitobjModule === undefined) {
    try {
      gitobjModule = (await import('./gitobj.ts')) as { parseTree?: unknown; parseCommit?: unknown };
    } catch {
      gitobjModule = null;
    }
  }
  return gitobjModule ?? {};
}

async function parseTree(data: Buffer): Promise<TreeEntry[]> {
  const mod = await loadGitobj();
  if (typeof mod.parseTree === 'function') {
    try {
      const parsed = await (mod.parseTree as (d: Buffer) => unknown)(data);
      if (Array.isArray(parsed) && parsed.every((e) => e && typeof e.name === 'string' && typeof e.sha === 'string')) {
        return parsed.map((e) => ({ mode: String(e.mode ?? ''), name: e.name, sha: e.sha, type: e.type ?? (e.mode === '40000' || e.mode === 0o40000 ? 'tree' : 'blob') }));
      }
    } catch {
      // fall through to the local parser
    }
  }
  return localParseTree(data);
}

async function parseCommit(data: Buffer): Promise<{ tree: string; parents: string[]; message: string }> {
  const mod = await loadGitobj();
  if (typeof mod.parseCommit === 'function') {
    try {
      const parsed = (await (mod.parseCommit as (d: Buffer) => unknown)(data)) as { tree?: unknown; parents?: unknown; message?: unknown };
      if (parsed && typeof parsed.tree === 'string') {
        return {
          tree: parsed.tree,
          parents: Array.isArray(parsed.parents) ? parsed.parents.map(String) : [],
          message: typeof parsed.message === 'string' ? parsed.message : '',
        };
      }
    } catch {
      // fall through to the local parser
    }
  }
  return localParseCommit(data);
}

/** One stored object's payload bytes. Builder A: getObject(repoKey, sha) -> {type, data} | undefined. */
async function objectData(store: Store, repo: RepoRec, sha: string): Promise<Buffer | null> {
  try {
    const result = await store.getObject(fxRepoKey(repo), sha);
    if (result === null || result === undefined) return null;
    if (Buffer.isBuffer(result)) return result;
    const record = result as { data?: unknown; payload?: unknown; body?: unknown };
    const payload = record.data ?? record.payload ?? record.body;
    if (Buffer.isBuffer(payload)) return payload;
    if (payload instanceof Uint8Array) return Buffer.from(payload);
    if (typeof payload === 'string') return Buffer.from(payload, 'utf8');
  } catch {
    // fall through: a missing object reads as null
  }
  return null;
}

/** Flatten a tree (recursively) into a path -> blob sha map. */
async function flattenTree(store: Store, repo: RepoRec, treeSha: string, prefix: string, out: Map<string, string>): Promise<void> {
  const data = await objectData(store, repo, treeSha);
  if (data === null) return;
  for (const entry of await parseTree(data)) {
    const path = prefix === '' ? entry.name : `${prefix}/${entry.name}`;
    if (entry.type === 'tree' || entry.mode === '40000') await flattenTree(store, repo, entry.sha, path, out);
    else out.set(path, entry.sha);
  }
}

/** The paths whose blob differs between two commits (added, removed or modified), sorted. */
export async function fxChangedPaths(store: Store, repo: RepoRec, baseSha: string | null, headSha: string | null): Promise<string[]> {
  if (headSha === null) return [];
  const headData = await objectData(store, repo, headSha);
  if (headData === null) return [];
  const headCommit = await parseCommit(headData);
  const headFiles = new Map<string, string>();
  await flattenTree(store, repo, headCommit.tree, '', headFiles);
  const baseFiles = new Map<string, string>();
  if (baseSha !== null) {
    const baseData = await objectData(store, repo, baseSha);
    if (baseData !== null) {
      const baseCommit = await parseCommit(baseData);
      await flattenTree(store, repo, baseCommit.tree, '', baseFiles);
    }
  }
  const changed: string[] = [];
  for (const [path, sha] of headFiles) if (baseFiles.get(path) !== sha) changed.push(path);
  for (const path of baseFiles.keys()) if (!headFiles.has(path)) changed.push(path);
  return changed.sort();
}

// ---------------------------------------------------------------------------------------------
// GraphQL: tokenizer.
// ---------------------------------------------------------------------------------------------

type Token =
  | { kind: 'name'; value: string }
  | { kind: 'string'; value: string }
  | { kind: 'int'; value: number }
  | { kind: 'float'; value: number }
  | { kind: 'punct'; value: string }
  | { kind: 'eof'; value: '' };

class GqlError extends Error {}

function tokenize(source: string): Token[] {
  const tokens: Token[] = [];
  let i = 0;
  const isNameStart = (c: string): boolean => /[A-Za-z_]/.test(c);
  const isNameChar = (c: string): boolean => /[A-Za-z0-9_]/.test(c);
  while (i < source.length) {
    const c = source[i];
    if (c === ' ' || c === '\t' || c === '\n' || c === '\r' || c === ',' || c === '﻿') {
      i += 1;
      continue;
    }
    if (c === '#') {
      while (i < source.length && source[i] !== '\n') i += 1;
      continue;
    }
    if (source.startsWith('...', i)) {
      tokens.push({ kind: 'punct', value: '...' });
      i += 3;
      continue;
    }
    if ('!$():=@[]{}|&'.includes(c)) {
      tokens.push({ kind: 'punct', value: c });
      i += 1;
      continue;
    }
    if (c === '"') {
      if (source.startsWith('"""', i)) {
        const end = source.indexOf('"""', i + 3);
        if (end < 0) throw new GqlError('unterminated block string');
        tokens.push({ kind: 'string', value: source.slice(i + 3, end) });
        i = end + 3;
        continue;
      }
      let j = i + 1;
      let value = '';
      while (j < source.length && source[j] !== '"') {
        if (source[j] === '\\') {
          const esc = source[j + 1];
          if (esc === 'n') value += '\n';
          else if (esc === 't') value += '\t';
          else if (esc === 'r') value += '\r';
          else if (esc === 'b') value += '\b';
          else if (esc === 'f') value += '\f';
          else if (esc === '/') value += '/';
          else if (esc === '\\') value += '\\';
          else if (esc === '"') value += '"';
          else if (esc === 'u') {
            value += String.fromCharCode(parseInt(source.slice(j + 2, j + 6), 16));
            j += 4;
          } else throw new GqlError(`invalid escape \\${esc}`);
          j += 2;
        } else {
          value += source[j];
          j += 1;
        }
      }
      if (j >= source.length) throw new GqlError('unterminated string');
      tokens.push({ kind: 'string', value });
      i = j + 1;
      continue;
    }
    if (/[0-9-]/.test(c)) {
      let j = i;
      if (source[j] === '-') j += 1;
      while (j < source.length && /[0-9]/.test(source[j])) j += 1;
      let isFloat = false;
      if (source[j] === '.') {
        isFloat = true;
        j += 1;
        while (j < source.length && /[0-9]/.test(source[j])) j += 1;
      }
      if (source[j] === 'e' || source[j] === 'E') {
        isFloat = true;
        j += 1;
        if (source[j] === '+' || source[j] === '-') j += 1;
        while (j < source.length && /[0-9]/.test(source[j])) j += 1;
      }
      const text = source.slice(i, j);
      tokens.push(isFloat ? { kind: 'float', value: Number(text) } : { kind: 'int', value: parseInt(text, 10) });
      i = j;
      continue;
    }
    if (isNameStart(c)) {
      let j = i;
      while (j < source.length && isNameChar(source[j])) j += 1;
      tokens.push({ kind: 'name', value: source.slice(i, j) });
      i = j;
      continue;
    }
    throw new GqlError(`unexpected character ${JSON.stringify(c)}`);
  }
  tokens.push({ kind: 'eof', value: '' });
  return tokens;
}

// ---------------------------------------------------------------------------------------------
// GraphQL: parser. AST nodes are plain objects; values stay as nodes until execution binds
// variables.
// ---------------------------------------------------------------------------------------------

type ValueNode =
  | { kind: 'variable'; name: string }
  | { kind: 'string'; value: string }
  | { kind: 'int'; value: number }
  | { kind: 'float'; value: number }
  | { kind: 'boolean'; value: boolean }
  | { kind: 'null' }
  | { kind: 'enum'; value: string }
  | { kind: 'list'; values: ValueNode[] }
  | { kind: 'object'; fields: Array<{ name: string; value: ValueNode }> };

interface DirectiveNode {
  name: string;
  args: Array<{ name: string; value: ValueNode }>;
}

interface FieldNode {
  kind: 'field';
  alias: string | null;
  name: string;
  args: Array<{ name: string; value: ValueNode }>;
  directives: DirectiveNode[];
  selectionSet: SelectionNode[] | null;
}

type SelectionNode =
  | FieldNode
  | { kind: 'fragmentSpread'; name: string; directives: DirectiveNode[] }
  | { kind: 'inlineFragment'; typeCondition: string | null; directives: DirectiveNode[]; selectionSet: SelectionNode[] };

interface OperationNode {
  operation: 'query' | 'mutation';
  name: string | null;
  variableDefaults: Map<string, ValueNode>;
  selectionSet: SelectionNode[];
}

interface FragmentNode {
  typeCondition: string;
  selectionSet: SelectionNode[];
}

interface DocumentNode {
  operations: OperationNode[];
  fragments: Map<string, FragmentNode>;
}

class Parser {
  private tokens: Token[];
  private pos: number;

  constructor(source: string) {
    this.tokens = tokenize(source);
    this.pos = 0;
  }

  private peek(): Token {
    return this.tokens[this.pos];
  }

  private next(): Token {
    const token = this.tokens[this.pos];
    this.pos += 1;
    return token;
  }

  private expectPunct(value: string): void {
    const token = this.next();
    if (token.kind !== 'punct' || token.value !== value) throw new GqlError(`expected '${value}'`);
  }

  private skipPunct(value: string): boolean {
    const token = this.peek();
    if (token.kind === 'punct' && token.value === value) {
      this.pos += 1;
      return true;
    }
    return false;
  }

  private expectName(): string {
    const token = this.next();
    if (token.kind !== 'name') throw new GqlError('expected a name');
    return token.value;
  }

  parseDocument(): DocumentNode {
    const operations: OperationNode[] = [];
    const fragments = new Map<string, FragmentNode>();
    while (this.peek().kind !== 'eof') {
      const token = this.peek();
      if (token.kind === 'punct' && token.value === '{') {
        operations.push({ operation: 'query', name: null, variableDefaults: new Map(), selectionSet: this.parseSelectionSet() });
        continue;
      }
      if (token.kind !== 'name') throw new GqlError('expected a definition');
      if (token.value === 'query' || token.value === 'mutation') {
        this.next();
        let name: string | null = null;
        if (this.peek().kind === 'name') name = this.next().value as string;
        const variableDefaults = new Map<string, ValueNode>();
        if (this.skipPunct('(')) {
          while (!this.skipPunct(')')) {
            this.expectPunct('$');
            const varName = this.expectName();
            this.expectPunct(':');
            this.parseType();
            if (this.skipPunct('=')) variableDefaults.set(varName, this.parseValue());
            this.parseDirectives();
          }
        }
        this.parseDirectives();
        operations.push({ operation: token.value, name, variableDefaults, selectionSet: this.parseSelectionSet() });
        continue;
      }
      if (token.value === 'fragment') {
        this.next();
        const fragName = this.expectName();
        const on = this.expectName();
        if (on !== 'on') throw new GqlError('expected `on` in a fragment definition');
        const typeCondition = this.expectName();
        this.parseDirectives();
        fragments.set(fragName, { typeCondition, selectionSet: this.parseSelectionSet() });
        continue;
      }
      throw new GqlError(`unexpected definition ${token.value}`);
    }
    return { operations, fragments };
  }

  /** Skip a type reference: Name, [Type], Type! in any nesting. */
  private parseType(): void {
    if (this.skipPunct('[')) {
      this.parseType();
      this.expectPunct(']');
    } else {
      this.expectName();
    }
    this.skipPunct('!');
  }

  private parseDirectives(): DirectiveNode[] {
    const directives: DirectiveNode[] = [];
    while (this.skipPunct('@')) {
      const name = this.expectName();
      const args: DirectiveNode['args'] = [];
      if (this.skipPunct('(')) {
        while (!this.skipPunct(')')) {
          const argName = this.expectName();
          this.expectPunct(':');
          args.push({ name: argName, value: this.parseValue() });
        }
      }
      directives.push({ name, args });
    }
    return directives;
  }

  private parseSelectionSet(): SelectionNode[] {
    this.expectPunct('{');
    const selections: SelectionNode[] = [];
    while (!this.skipPunct('}')) {
      if (this.peek().kind === 'punct' && this.peek().value === '...') {
        this.next();
        if (this.peek().kind === 'name' && this.peek().value === 'on') {
          this.next();
          const typeCondition = this.expectName();
          const directives = this.parseDirectives();
          selections.push({ kind: 'inlineFragment', typeCondition, directives, selectionSet: this.parseSelectionSet() });
        } else if (this.peek().kind === 'name') {
          const name = this.expectName();
          const directives = this.parseDirectives();
          selections.push({ kind: 'fragmentSpread', name, directives });
        } else {
          const directives = this.parseDirectives();
          selections.push({ kind: 'inlineFragment', typeCondition: null, directives, selectionSet: this.parseSelectionSet() });
        }
        continue;
      }
      selections.push(this.parseField());
    }
    return selections;
  }

  private parseField(): FieldNode {
    let name = this.expectName();
    let alias: string | null = null;
    if (this.skipPunct(':')) {
      alias = name;
      name = this.expectName();
    }
    const args: FieldNode['args'] = [];
    if (this.skipPunct('(')) {
      while (!this.skipPunct(')')) {
        const argName = this.expectName();
        this.expectPunct(':');
        args.push({ name: argName, value: this.parseValue() });
      }
    }
    const directives = this.parseDirectives();
    let selectionSet: SelectionNode[] | null = null;
    if (this.peek().kind === 'punct' && this.peek().value === '{') selectionSet = this.parseSelectionSet();
    return { kind: 'field', alias, name, args, directives, selectionSet };
  }

  private parseValue(): ValueNode {
    const token = this.next();
    if (token.kind === 'string') return { kind: 'string', value: token.value };
    if (token.kind === 'int') return { kind: 'int', value: token.value };
    if (token.kind === 'float') return { kind: 'float', value: token.value };
    if (token.kind === 'name') {
      if (token.value === 'true') return { kind: 'boolean', value: true };
      if (token.value === 'false') return { kind: 'boolean', value: false };
      if (token.value === 'null') return { kind: 'null' };
      return { kind: 'enum', value: token.value };
    }
    if (token.kind === 'punct' && token.value === '$') return { kind: 'variable', name: this.expectName() };
    if (token.kind === 'punct' && token.value === '[') {
      const values: ValueNode[] = [];
      while (!this.skipPunct(']')) values.push(this.parseValue());
      return { kind: 'list', values };
    }
    if (token.kind === 'punct' && token.value === '{') {
      const fields: Array<{ name: string; value: ValueNode }> = [];
      while (!this.skipPunct('}')) {
        const fieldName = this.expectName();
        this.expectPunct(':');
        fields.push({ name: fieldName, value: this.parseValue() });
      }
      return { kind: 'object', fields };
    }
    throw new GqlError('unexpected value');
  }
}

/** Bind a value node to a plain JS value with the operation's variables. */
function resolveValue(node: ValueNode, variables: Record<string, unknown>, defaults: Map<string, ValueNode>): unknown {
  switch (node.kind) {
    case 'variable': {
      if (Object.prototype.hasOwnProperty.call(variables, node.name)) return variables[node.name];
      const fallback = defaults.get(node.name);
      return fallback === undefined ? null : resolveValue(fallback, variables, defaults);
    }
    case 'string':
    case 'int':
    case 'float':
    case 'boolean':
    case 'enum':
      return node.value;
    case 'null':
      return null;
    case 'list':
      return node.values.map((value) => resolveValue(value, variables, defaults));
    case 'object': {
      const out: Record<string, unknown> = {};
      for (const field of node.fields) out[field.name] = resolveValue(field.value, variables, defaults);
      return out;
    }
  }
}

// ---------------------------------------------------------------------------------------------
// GraphQL: the schema the introspection probes read. Field lists are the surface gh detects;
// they must at least cover everything checks-graphql.ts names.
// ---------------------------------------------------------------------------------------------

const TYPE_FIELDS: Record<string, string[]> = {
  Query: ['viewer', 'user', 'repository', 'node'],
  Mutation: ['createIssue', 'closeIssue', 'updateIssue', 'addComment', 'createPullRequest', 'mergePullRequest'],
  Repository: [
    'id', 'databaseId', 'name', 'nameWithOwner', 'description', 'isPrivate', 'isFork', 'owner',
    'defaultBranchRef', 'viewerPermission', 'hasIssuesEnabled', 'hasPullRequestsEnabled',
    'issue', 'issues', 'pullRequest', 'pullRequests', 'labels', 'refs', 'createdAt', 'updatedAt',
    'pushedAt', 'url', 'sshUrl', 'stargazerCount', 'forkCount', 'viewerCanAdminister', 'primaryLanguage',
  ],
  Issue: [
    'id', 'databaseId', 'number', 'title', 'titleHTML', 'body', 'bodyHTML', 'state', 'url', 'author',
    'editor', 'repository', 'labels', 'comments', 'assignees', 'participants', 'createdAt', 'updatedAt',
    'closedAt', 'closed', 'locked', 'milestone', 'reactions', 'viewerCanReact', 'viewerCanUpdate',
  ],
  PullRequest: [
    'id', 'databaseId', 'number', 'title', 'titleHTML', 'body', 'bodyHTML', 'state', 'url', 'author',
    'editor', 'repository', 'labels', 'comments', 'merged', 'mergedAt', 'mergedBy', 'mergeable',
    'headRefName', 'baseRefName', 'headRef', 'baseRef', 'headRepository', 'baseRepository', 'files',
    'commits', 'mergeCommit', 'potentialMergeCommit', 'additions', 'deletions', 'changedFiles',
    'createdAt', 'updatedAt', 'closedAt', 'closed', 'locked', 'isDraft', 'viewerCanUpdate',
  ],
  User: ['id', 'login', 'name', 'url', 'avatarUrl', 'isViewer', 'createdAt', 'updatedAt'],
  Label: ['id', 'name', 'color', 'description', 'url', 'createdAt', 'updatedAt'],
  Ref: ['id', 'name', 'prefix', 'target', 'repository'],
  Commit: ['id', 'oid', 'abbreviatedOid', 'message', 'messageHeadline', 'tree', 'parents', 'authoredDate', 'committedDate', 'url'],
  Tree: ['id', 'oid', 'entries', 'url'],
  TreeEntry: ['name', 'path', 'mode', 'type', 'oid'],
  PageInfo: ['hasNextPage', 'hasPreviousPage', 'startCursor', 'endCursor'],
  IssueConnection: ['nodes', 'edges', 'pageInfo', 'totalCount'],
  IssueEdge: ['node', 'cursor'],
  PullRequestConnection: ['nodes', 'edges', 'pageInfo', 'totalCount'],
  PullRequestEdge: ['node', 'cursor'],
  PullRequestChangedFile: ['path', 'additions', 'deletions', 'changeType'],
  PullRequestChangedFileConnection: ['nodes', 'edges', 'pageInfo', 'totalCount'],
  PullRequestChangedFileEdge: ['node', 'cursor'],
  LabelConnection: ['nodes', 'edges', 'pageInfo', 'totalCount'],
  LabelEdge: ['node', 'cursor'],
  IssueComment: ['id', 'body', 'bodyHTML', 'author', 'editor', 'createdAt', 'updatedAt', 'url', 'viewerCanUpdate'],
  IssueCommentConnection: ['nodes', 'edges', 'pageInfo', 'totalCount'],
  IssueCommentEdge: ['node', 'cursor'],
  CreateIssuePayload: ['issue', 'clientMutationId'],
  CloseIssuePayload: ['issue', 'clientMutationId'],
  UpdateIssuePayload: ['issue', 'clientMutationId'],
  AddCommentPayload: ['commentEdge', 'subject', 'clientMutationId'],
  CreatePullRequestPayload: ['pullRequest', 'clientMutationId'],
  MergePullRequestPayload: ['pullRequest', 'clientMutationId'],
  __Type: ['name', 'kind', 'description', 'fields', 'enumValues', 'inputFields', 'interfaces', 'possibleTypes', 'ofType', 'specifiedByURL'],
  __Field: ['name', 'description', 'args', 'type', 'isDeprecated', 'deprecationReason'],
  __EnumValue: ['name', 'description', 'isDeprecated', 'deprecationReason'],
  __InputValue: ['name', 'description', 'type', 'defaultValue'],
  __Schema: ['types', 'queryType', 'mutationType', 'subscriptionType', 'directives', 'description'],
  __Directive: ['name', 'description', 'locations', 'args', 'isRepeatable'],
};

const ENUM_VALUES: Record<string, string[]> = {
  IssueState: ['OPEN', 'CLOSED'],
  PullRequestState: ['OPEN', 'CLOSED', 'MERGED'],
  MergeableState: ['MERGEABLE', 'CONFLICTING', 'UNKNOWN'],
  PullRequestMergeMethod: ['MERGE', 'SQUASH', 'REBASE'],
  RepositoryPermission: ['ADMIN', 'MAINTAIN', 'WRITE', 'TRIAGE', 'READ'],
  SearchType: ['ISSUE', 'REPOSITORY', 'USER', 'DISCUSSION'],
  IssueOrderField: ['CREATED_AT', 'UPDATED_AT', 'COMMENTS'],
  PullRequestOrderField: ['CREATED_AT', 'UPDATED_AT'],
  OrderDirection: ['ASC', 'DESC'],
  IssueClosedStateReason: ['COMPLETED', 'NOT_PLANNED'],
  PullRequestChangedFileChangeType: ['ADDED', 'DELETED', 'MODIFIED', 'RENAMED', 'COPIED', 'CHANGED'],
};

const SCALAR_TYPES = new Set(['String', 'Int', 'Float', 'Boolean', 'ID', 'DateTime', 'URI', 'GitObjectID', 'HTML', 'Base64String']);

function typeKind(name: string): string {
  if (Object.prototype.hasOwnProperty.call(ENUM_VALUES, name)) return 'ENUM';
  if (SCALAR_TYPES.has(name)) return 'SCALAR';
  if (name === 'Node') return 'INTERFACE';
  return 'OBJECT';
}

// ---------------------------------------------------------------------------------------------
// GraphQL: domain objects. A GObj carries its GraphQL type in __type; internals are prefixed
// with _ so the executor's property fallback never leaks them.
// ---------------------------------------------------------------------------------------------

interface GObj {
  __type: string;
  [key: string]: unknown;
}

function userObj(login: string): GObj {
  return { __type: 'User', _login: login };
}

function repoObj(rec: RepoRec): GObj {
  return { __type: 'Repository', _rec: rec };
}

function issueObj(rec: IssueRec, repo: RepoRec): GObj {
  return { __type: 'Issue', _rec: rec, _repo: repo };
}

function pullObj(rec: IssueRec, repo: RepoRec): GObj {
  return { __type: 'PullRequest', _rec: rec, _repo: repo };
}

function labelObj(repo: RepoRec, name: string): GObj {
  return { __type: 'Label', _repo: repo, _name: name };
}

function commentObj(rec: IssueRec, repo: RepoRec, comment: any, index: number): GObj {
  return { __type: 'IssueComment', _rec: rec, _repo: repo, _comment: comment, _index: index };
}

function pageInfoObj(info: { hasNextPage: boolean; hasPreviousPage: boolean; startCursor: string | null; endCursor: string | null }): GObj {
  return { __type: 'PageInfo', hasNextPage: info.hasNextPage, hasPreviousPage: info.hasPreviousPage, startCursor: info.startCursor, endCursor: info.endCursor };
}

/** Slice a full, already-ordered list by first/after into a connection object of the given types. */
function connectionObj(type: string, edgeType: string, items: GObj[], args: Record<string, unknown>): GObj {
  let start = 0;
  if (typeof args.after === 'string') {
    const index = indexOfCursor(args.after);
    if (index >= 0) start = index + 1;
  }
  let end = items.length;
  if (typeof args.first === 'number' && Number.isFinite(args.first)) end = Math.min(end, start + Math.max(0, Math.trunc(args.first)));
  const slice = items.slice(start, end);
  const edges = slice.map((node, i) => ({ __type: edgeType, _node: node, _cursor: cursorOf(start + i) }) as GObj);
  return {
    __type: type,
    _items: slice,
    _edges: edges,
    _pageInfo: pageInfoObj({
      hasNextPage: end < items.length,
      hasPreviousPage: start > 0,
      startCursor: slice.length > 0 ? cursorOf(start) : null,
      endCursor: slice.length > 0 ? cursorOf(end - 1) : null,
    }),
    _total: items.length,
  };
}

function connectionResolvers(): Record<string, Resolver> {
  return {
    nodes: (obj) => obj._items,
    edges: (obj) => obj._edges,
    pageInfo: (obj) => obj._pageInfo,
    totalCount: (obj) => obj._total,
  };
}

// ---------------------------------------------------------------------------------------------
// GraphQL: resolvers.
// ---------------------------------------------------------------------------------------------

type Resolver = (obj: GObj, args: Record<string, unknown>, ctx: ForgeCtx) => unknown;

function gqlState(rec: IssueRec): string {
  if (rec.isPR && rec.merged) return 'MERGED';
  return rec.state === 'closed' ? 'CLOSED' : 'OPEN';
}

/** Sort issues the way the rules state: by the orderBy field, ties by number, direction on both. */
function sortIssues(list: IssueRec[], orderBy: unknown): IssueRec[] {
  const spec = (orderBy ?? {}) as { field?: string; direction?: string };
  const direction = spec.direction === 'DESC' ? -1 : 1;
  const keyOf = (rec: IssueRec): [string, number] => {
    if (spec.field === 'UPDATED_AT') return [String(rec.updated_at ?? ''), rec.number];
    if (spec.field === 'COMMENTS') return ['', Array.isArray(rec.comments) ? rec.comments.length : 0];
    return [String(rec.created_at ?? ''), rec.number];
  };
  return [...list].sort((a, b) => {
    const [aKey, aNum] = keyOf(a);
    const [bKey, bNum] = keyOf(b);
    if (aKey !== bKey) return (aKey < bKey ? -1 : 1) * direction;
    return (aNum - bNum) * direction;
  });
}

async function issuesConnection(ctx: ForgeCtx, repo: RepoRec, args: Record<string, unknown>): Promise<GObj> {
  let list = await fxListIssues(ctx.store, repo);
  if (Array.isArray(args.states)) {
    const wanted = new Set((args.states as unknown[]).map((s) => String(s).toLowerCase()));
    list = list.filter((rec) => wanted.has(String(rec.state).toLowerCase()));
  }
  const ordered = args.orderBy !== undefined && args.orderBy !== null
    ? sortIssues(list, args.orderBy)
    : [...list].sort((a, b) => a.number - b.number);
  return connectionObj('IssueConnection', 'IssueEdge', ordered.map((rec) => issueObj(rec, repo)), args);
}

async function pullsConnection(ctx: ForgeCtx, repo: RepoRec, args: Record<string, unknown>): Promise<GObj> {
  let list = await fxListPulls(ctx.store, repo);
  if (Array.isArray(args.states)) {
    const wanted = new Set((args.states as unknown[]).map((s) => String(s)));
    list = list.filter((rec) => wanted.has(gqlState(rec)));
  }
  const ordered = [...list].sort((a, b) => a.number - b.number);
  return connectionObj('PullRequestConnection', 'PullRequestEdge', ordered.map((rec) => pullObj(rec, repo)), args);
}

async function filesConnection(ctx: ForgeCtx, rec: IssueRec, repo: RepoRec, args: Record<string, unknown>): Promise<GObj> {
  const paths = await fxChangedPaths(ctx.store, repo, rec.base?.sha ?? null, rec.head?.sha ?? null);
  const items = paths.map((path) => ({ __type: 'PullRequestChangedFile', path, additions: 0, deletions: 0, changeType: 'MODIFIED' }) as GObj);
  return connectionObj('PullRequestChangedFileConnection', 'PullRequestChangedFileEdge', items, args);
}

async function repoByNodeId(ctx: ForgeCtx, id: unknown): Promise<RepoRec | null> {
  const decoded = decodeNodeId(id);
  if (decoded === null || decoded.type !== 'Repository') return null;
  for (const repo of await fxListRepos(ctx.store, ctx.login)) {
    if (String(repo.id) === decoded.id) return repo;
  }
  return null;
}

async function issueByNodeId(ctx: ForgeCtx, id: unknown): Promise<{ repo: RepoRec; rec: IssueRec } | null> {
  const decoded = decodeNodeId(id);
  if (decoded === null || (decoded.type !== 'Issue' && decoded.type !== 'PullRequest')) return null;
  return fxFindIssueByStoreId(ctx.store, ctx.login, decoded.id);
}

const RESOLVERS: Record<string, Record<string, Resolver>> = {
  Query: {
    viewer: (_obj, _args, ctx) => userObj(ctx.login),
    user: (_obj, args, ctx) => (args.login === ctx.login ? userObj(ctx.login) : null),
    repository: async (_obj, args, ctx) => {
      if (typeof args.owner !== 'string' || typeof args.name !== 'string') return null;
      const repo = await fxGetRepo(ctx.store, args.owner, args.name);
      return repo === null ? null : repoObj(repo);
    },
    node: async (_obj, args, ctx) => {
      const decoded = decodeNodeId(args.id);
      if (decoded === null) return null;
      if (decoded.type === 'Repository') {
        const repo = await repoByNodeId(ctx, args.id);
        return repo === null ? null : repoObj(repo);
      }
      if (decoded.type === 'Issue' || decoded.type === 'PullRequest') {
        const found = await fxFindIssueByStoreId(ctx.store, ctx.login, decoded.id);
        if (found === null) return null;
        return found.rec.isPR ? pullObj(found.rec, found.repo) : issueObj(found.rec, found.repo);
      }
      if (decoded.type === 'User') return decoded.id === ctx.login ? userObj(ctx.login) : null;
      return null;
    },
    __type: (_obj, args) => {
      const name = typeof args.name === 'string' ? args.name : '';
      if (!Object.prototype.hasOwnProperty.call(TYPE_FIELDS, name) && !Object.prototype.hasOwnProperty.call(ENUM_VALUES, name) && !SCALAR_TYPES.has(name) && name !== 'Node') return null;
      return {
        __type: '__Type',
        name,
        kind: typeKind(name),
        description: null,
        _fields: Object.prototype.hasOwnProperty.call(TYPE_FIELDS, name) ? TYPE_FIELDS[name] : null,
        _enumValues: Object.prototype.hasOwnProperty.call(ENUM_VALUES, name) ? ENUM_VALUES[name] : null,
      } as GObj;
    },
    __schema: () => ({ __type: '__Schema' }),
  },

  Mutation: {
    createIssue: async (_obj, args, ctx) => {
      const input = (args.input ?? {}) as Record<string, unknown>;
      const repo = await repoByNodeId(ctx, input.repositoryId);
      if (repo === null) throw new GqlError('repository not found for createIssue');
      if (typeof input.title !== 'string' || input.title === '') throw new GqlError('createIssue requires a title');
      const rec = await fxCreateIssue(ctx.store, repo, { title: input.title, body: typeof input.body === 'string' ? input.body : '', labels: [] }, ctx.login);
      return { __type: 'CreateIssuePayload', _issue: issueObj(rec, repo), _cmid: input.clientMutationId ?? null } as GObj;
    },
    closeIssue: async (_obj, args, ctx) => {
      const input = (args.input ?? {}) as Record<string, unknown>;
      const found = await issueByNodeId(ctx, input.issueId);
      if (found === null) throw new GqlError('issue not found for closeIssue');
      found.rec.state = 'closed';
      found.rec.updated_at = typeof ctx.store.now === 'function' ? ctx.store.now() : found.rec.updated_at;
      await fxPersistIssue(ctx.store, found.repo, found.rec);
      return { __type: 'CloseIssuePayload', _issue: issueObj(found.rec, found.repo), _cmid: input.clientMutationId ?? null } as GObj;
    },
    updateIssue: async (_obj, args, ctx) => {
      const input = (args.input ?? {}) as Record<string, unknown>;
      const found = await issueByNodeId(ctx, input.id);
      if (found === null) throw new GqlError('issue not found for updateIssue');
      if (typeof input.title === 'string') found.rec.title = input.title;
      if (typeof input.body === 'string') found.rec.body = input.body;
      if (input.state === 'OPEN') found.rec.state = 'open';
      if (input.state === 'CLOSED') found.rec.state = 'closed';
      if (Array.isArray(input.labelIds)) {
        // label ids are not resolved to names here; label names arrive via labelNames in other clients
      }
      found.rec.updated_at = typeof ctx.store.now === 'function' ? ctx.store.now() : found.rec.updated_at;
      await fxPersistIssue(ctx.store, found.repo, found.rec);
      return { __type: 'UpdateIssuePayload', _issue: issueObj(found.rec, found.repo), _cmid: input.clientMutationId ?? null } as GObj;
    },
    addComment: async (_obj, args, ctx) => {
      const input = (args.input ?? {}) as Record<string, unknown>;
      const found = await issueByNodeId(ctx, input.subjectId);
      if (found === null) throw new GqlError('subject not found for addComment');
      if (typeof input.body !== 'string') throw new GqlError('addComment requires a body');
      const comment = await fxAddComment(ctx.store, found.repo, found.rec.number, input.body, ctx.login);
      const comments = Array.isArray(found.rec.comments) ? found.rec.comments : [];
      const index = Math.max(0, comments.length - 1);
      const stored = comment ?? comments[index] ?? { body: input.body };
      return {
        __type: 'AddCommentPayload',
        _edge: { __type: 'IssueCommentEdge', _node: commentObj(found.rec, found.repo, stored, index), _cursor: cursorOf(index) } as GObj,
        _subject: found.rec.isPR ? pullObj(found.rec, found.repo) : issueObj(found.rec, found.repo),
        _cmid: input.clientMutationId ?? null,
      } as GObj;
    },
    createPullRequest: async (_obj, args, ctx) => {
      const input = (args.input ?? {}) as Record<string, unknown>;
      const repo = await repoByNodeId(ctx, input.repositoryId);
      if (repo === null) throw new GqlError('repository not found for createPullRequest');
      const headRef = typeof input.headRefName === 'string' ? input.headRefName : '';
      const baseRef = typeof input.baseRefName === 'string' ? input.baseRefName : '';
      const headSha = await fxRefSha(ctx.store, repo, headRef);
      if (headSha === null) throw new GqlError(`head ref ${headRef} does not exist`);
      const baseSha = (await fxRefSha(ctx.store, repo, baseRef)) ?? '';
      const rec = await fxCreatePull(ctx.store, repo, {
        title: typeof input.title === 'string' ? input.title : '',
        body: typeof input.body === 'string' ? input.body : '',
        headRef,
        headSha,
        baseRef,
        baseSha,
      }, ctx.login);
      return { __type: 'CreatePullRequestPayload', _pull: pullObj(rec, repo), _cmid: input.clientMutationId ?? null } as GObj;
    },
    mergePullRequest: async (_obj, args, ctx) => {
      const input = (args.input ?? {}) as Record<string, unknown>;
      const found = await issueByNodeId(ctx, input.pullRequestId);
      if (found === null || !found.rec.isPR) throw new GqlError('pull request not found for mergePullRequest');
      const method = typeof input.mergeMethod === 'string' ? input.mergeMethod : 'MERGE';
      if (!['MERGE', 'SQUASH', 'REBASE'].includes(method)) throw new GqlError(`unknown merge method ${method}`);
      await fxMergePull(ctx.store, found.repo, found.rec);
      return { __type: 'MergePullRequestPayload', _pull: pullObj(found.rec, found.repo), _cmid: input.clientMutationId ?? null } as GObj;
    },
  },

  User: {
    id: (obj) => nodeId('User', obj._login as string),
    login: (obj) => obj._login,
    name: (obj) => obj._login,
    url: (obj) => `/${obj._login as string}`,
    avatarUrl: () => '',
    isViewer: (obj, _args, ctx) => obj._login === ctx.login,
  },

  Repository: {
    id: (obj) => nodeId('Repository', (obj._rec as RepoRec).id),
    databaseId: (obj) => (obj._rec as RepoRec).id,
    name: (obj) => (obj._rec as RepoRec).name,
    nameWithOwner: (obj) => (obj._rec as RepoRec).full_name ?? `${(obj._rec as RepoRec).owner}/${(obj._rec as RepoRec).name}`,
    description: (obj) => (obj._rec as RepoRec).description ?? null,
    isPrivate: (obj) => (obj._rec as RepoRec).private ?? false,
    isFork: () => false,
    owner: (obj) => userObj((obj._rec as RepoRec).owner),
    defaultBranchRef: async (obj, _args, ctx) => {
      const rec = obj._rec as RepoRec;
      const sha = await fxRefSha(ctx.store, rec, rec.default_branch);
      if (sha === null) return null;
      return { __type: 'Ref', _repo: rec, _sha: sha, name: rec.default_branch } as GObj;
    },
    viewerPermission: () => 'ADMIN',
    hasIssuesEnabled: () => true,
    hasPullRequestsEnabled: () => true,
    issue: async (obj, args, ctx) => {
      const rec = await fxGetIssue(ctx.store, obj._rec as RepoRec, Number(args.number));
      return rec === null || rec.isPR ? null : issueObj(rec, obj._rec as RepoRec);
    },
    issues: (obj, args, ctx) => issuesConnection(ctx, obj._rec as RepoRec, args),
    pullRequest: async (obj, args, ctx) => {
      const rec = await fxGetIssue(ctx.store, obj._rec as RepoRec, Number(args.number));
      return rec === null || !rec.isPR ? null : pullObj(rec, obj._rec as RepoRec);
    },
    pullRequests: (obj, args, ctx) => pullsConnection(ctx, obj._rec as RepoRec, args),
    labels: async (obj, args, ctx) => {
      let names: string[] = [];
      if (typeof ctx.store.listLabels === 'function') {
        const labels = await (async () => ctx.store.listLabels(fxRepoKey(obj._rec as RepoRec)))().catch(() => []);
        names = (Array.isArray(labels) ? labels : [])
          .map((label: any) => (typeof label === 'string' ? label : (label as { name?: unknown })?.name))
          .filter((name: unknown): name is string => typeof name === 'string');
      }
      return connectionObj('LabelConnection', 'LabelEdge', names.map((name) => labelObj(obj._rec as RepoRec, name)), args);
    },
    createdAt: (obj) => (obj._rec as RepoRec).created_at,
    updatedAt: (obj) => (obj._rec as RepoRec).updated_at,
    pushedAt: (obj) => (obj._rec as RepoRec).updated_at,
    url: (obj) => `/${(obj._rec as RepoRec).full_name ?? `${(obj._rec as RepoRec).owner}/${(obj._rec as RepoRec).name}`}`,
    sshUrl: () => null,
    stargazerCount: () => 0,
    forkCount: () => 0,
    viewerCanAdminister: () => true,
    primaryLanguage: () => null,
  },

  Issue: {
    id: (obj) => nodeId('Issue', (obj._rec as IssueRec).id),
    databaseId: (obj) => (obj._rec as IssueRec).id,
    number: (obj) => (obj._rec as IssueRec).number,
    title: (obj) => (obj._rec as IssueRec).title,
    titleHTML: (obj) => (obj._rec as IssueRec).title,
    body: (obj) => (obj._rec as IssueRec).body ?? '',
    bodyHTML: (obj) => (obj._rec as IssueRec).body ?? '',
    state: (obj) => gqlState(obj._rec as IssueRec),
    url: (obj) => `/${(obj._repo as RepoRec).full_name ?? ''}/issues/${(obj._rec as IssueRec).number}`,
    author: (obj, _args, ctx) => userObj((obj._rec as IssueRec).user?.login ?? ctx.login),
    editor: () => null,
    repository: (obj) => repoObj(obj._repo as RepoRec),
    labels: (obj, args) => {
      const rec = obj._rec as IssueRec;
      const items = (rec.labels ?? []).map((name: string) => labelObj(obj._repo as RepoRec, name));
      return connectionObj('LabelConnection', 'LabelEdge', items, args);
    },
    comments: (obj, args) => {
      const rec = obj._rec as IssueRec;
      const items = (Array.isArray(rec.comments) ? rec.comments : []).map((comment: any, index: number) => commentObj(rec, obj._repo as RepoRec, comment, index));
      return connectionObj('IssueCommentConnection', 'IssueCommentEdge', items, args);
    },
    assignees: (obj, args) => connectionObj('UserConnection', 'UserEdge', [], args),
    createdAt: (obj) => (obj._rec as IssueRec).created_at,
    updatedAt: (obj) => (obj._rec as IssueRec).updated_at,
    closedAt: (obj) => ((obj._rec as IssueRec).state === 'closed' ? (obj._rec as IssueRec).updated_at : null),
    closed: (obj) => (obj._rec as IssueRec).state === 'closed',
    locked: () => false,
    milestone: () => null,
    viewerCanReact: () => false,
    viewerCanUpdate: () => true,
  },

  PullRequest: {
    id: (obj) => nodeId('PullRequest', (obj._rec as IssueRec).id),
    databaseId: (obj) => (obj._rec as IssueRec).id,
    number: (obj) => (obj._rec as IssueRec).number,
    title: (obj) => (obj._rec as IssueRec).title,
    titleHTML: (obj) => (obj._rec as IssueRec).title,
    body: (obj) => (obj._rec as IssueRec).body ?? '',
    bodyHTML: (obj) => (obj._rec as IssueRec).body ?? '',
    state: (obj) => gqlState(obj._rec as IssueRec),
    url: (obj) => `/${(obj._repo as RepoRec).full_name ?? ''}/pull/${(obj._rec as IssueRec).number}`,
    author: (obj, _args, ctx) => userObj((obj._rec as IssueRec).user?.login ?? ctx.login),
    editor: () => null,
    repository: (obj) => repoObj(obj._repo as RepoRec),
    labels: (obj, args) => {
      const rec = obj._rec as IssueRec;
      const items = (rec.labels ?? []).map((name: string) => labelObj(obj._repo as RepoRec, name));
      return connectionObj('LabelConnection', 'LabelEdge', items, args);
    },
    comments: (obj, args) => {
      const rec = obj._rec as IssueRec;
      const items = (Array.isArray(rec.comments) ? rec.comments : []).map((comment: any, index: number) => commentObj(rec, obj._repo as RepoRec, comment, index));
      return connectionObj('IssueCommentConnection', 'IssueCommentEdge', items, args);
    },
    merged: (obj) => !!(obj._rec as IssueRec).merged,
    mergedAt: (obj) => (obj._rec as IssueRec).merged_at ?? null,
    mergedBy: (obj, _args, ctx) => ((obj._rec as IssueRec).merged ? userObj(ctx.login) : null),
    mergeable: (obj) => ((obj._rec as IssueRec).merged ? 'UNKNOWN' : 'MERGEABLE'),
    headRefName: (obj) => (obj._rec as IssueRec).head?.ref ?? null,
    baseRefName: (obj) => (obj._rec as IssueRec).base?.ref ?? null,
    headRef: async (obj, _args, ctx) => {
      const rec = obj._rec as IssueRec;
      if (!rec.head?.ref) return null;
      const sha = rec.head.sha ?? (await fxRefSha(ctx.store, obj._repo as RepoRec, rec.head.ref));
      return sha === null ? null : ({ __type: 'Ref', _repo: obj._repo, _sha: sha, name: rec.head.ref } as GObj);
    },
    baseRef: async (obj, _args, ctx) => {
      const rec = obj._rec as IssueRec;
      if (!rec.base?.ref) return null;
      const sha = rec.base.sha ?? (await fxRefSha(ctx.store, obj._repo as RepoRec, rec.base.ref));
      return sha === null ? null : ({ __type: 'Ref', _repo: obj._repo, _sha: sha, name: rec.base.ref } as GObj);
    },
    headRepository: (obj) => repoObj(obj._repo as RepoRec),
    baseRepository: (obj) => repoObj(obj._repo as RepoRec),
    files: (obj, args, ctx) => filesConnection(ctx, obj._rec as IssueRec, obj._repo as RepoRec, args),
    commits: (obj, args) => connectionObj('PullRequestCommitConnection', 'PullRequestCommitEdge', [], args),
    mergeCommit: (obj) => {
      const rec = obj._rec as IssueRec;
      return rec.merge_commit_sha ? ({ __type: 'Commit', _repo: obj._repo, _oid: rec.merge_commit_sha, oid: rec.merge_commit_sha } as GObj) : null;
    },
    potentialMergeCommit: () => null,
    additions: () => 0,
    deletions: () => 0,
    changedFiles: async (obj, _args, ctx) => (await fxChangedPaths(ctx.store, obj._repo as RepoRec, (obj._rec as IssueRec).base?.sha ?? null, (obj._rec as IssueRec).head?.sha ?? null)).length,
    createdAt: (obj) => (obj._rec as IssueRec).created_at,
    updatedAt: (obj) => (obj._rec as IssueRec).updated_at,
    closedAt: (obj) => ((obj._rec as IssueRec).state === 'closed' ? (obj._rec as IssueRec).updated_at : null),
    closed: (obj) => (obj._rec as IssueRec).state === 'closed',
    locked: () => false,
    isDraft: () => false,
    viewerCanUpdate: () => true,
  },

  Label: {
    id: (obj) => nodeId('Label', `${(obj._repo as RepoRec).id}:${obj._name as string}`),
    name: (obj) => obj._name,
    color: () => 'ededed',
    description: () => null,
    url: () => null,
    createdAt: (obj) => (obj._repo as RepoRec).created_at,
    updatedAt: (obj) => (obj._repo as RepoRec).updated_at,
  },

  Ref: {
    id: (obj) => nodeId('Ref', `${(obj._repo as RepoRec).id}:refs/heads/${obj.name as string}`),
    name: (obj) => obj.name,
    prefix: () => 'refs/heads/',
    target: (obj) => ({ __type: 'Commit', _repo: obj._repo, _oid: obj._sha, oid: obj._sha }) as GObj,
    repository: (obj) => repoObj(obj._repo as RepoRec),
  },

  Commit: {
    id: (obj) => nodeId('Commit', obj._oid as string),
    oid: (obj) => obj._oid,
    abbreviatedOid: (obj) => String(obj._oid).slice(0, 7),
    message: async (obj, _args, ctx) => {
      const data = await objectData(ctx.store, obj._repo as RepoRec, obj._oid as string);
      if (data === null) return '';
      return (await parseCommit(data)).message.trimEnd();
    },
    messageHeadline: async (obj, _args, ctx) => {
      const data = await objectData(ctx.store, obj._repo as RepoRec, obj._oid as string);
      if (data === null) return '';
      return (await parseCommit(data)).message.split('\n')[0] ?? '';
    },
    tree: async (obj, _args, ctx) => {
      const data = await objectData(ctx.store, obj._repo as RepoRec, obj._oid as string);
      if (data === null) return null;
      const commit = await parseCommit(data);
      return { __type: 'Tree', _repo: obj._repo, _oid: commit.tree, oid: commit.tree } as GObj;
    },
    parents: (obj, args) => connectionObj('CommitConnection', 'CommitEdge', [], args),
    authoredDate: () => null,
    committedDate: () => null,
    url: () => null,
  },

  Tree: {
    id: (obj) => nodeId('Tree', obj._oid as string),
    oid: (obj) => obj._oid,
    entries: async (obj, _args, ctx) => {
      const data = await objectData(ctx.store, obj._repo as RepoRec, obj._oid as string);
      if (data === null) return [];
      const entries = await parseTree(data);
      return entries.map((entry) => ({ __type: 'TreeEntry', name: entry.name, path: entry.name, mode: Number(entry.mode), type: entry.type, oid: entry.sha }) as GObj);
    },
    url: () => null,
  },

  IssueComment: {
    id: (obj) => nodeId('IssueComment', (obj._comment as any)?.id ?? `${(obj._rec as IssueRec).id}:${obj._index as number}`),
    body: (obj) => (obj._comment as any)?.body ?? '',
    bodyHTML: (obj) => (obj._comment as any)?.body ?? '',
    author: (obj, _args, ctx) => userObj((obj._comment as any)?.user?.login ?? ctx.login),
    editor: () => null,
    createdAt: (obj) => (obj._comment as any)?.created_at ?? null,
    updatedAt: (obj) => (obj._comment as any)?.updated_at ?? null,
    url: () => null,
    viewerCanUpdate: () => true,
  },

  IssueConnection: connectionResolvers(),
  PullRequestConnection: connectionResolvers(),
  PullRequestChangedFileConnection: connectionResolvers(),
  LabelConnection: connectionResolvers(),
  IssueCommentConnection: connectionResolvers(),
  UserConnection: connectionResolvers(),
  PullRequestCommitConnection: connectionResolvers(),
  CommitConnection: connectionResolvers(),

  IssueEdge: { node: (obj) => obj._node, cursor: (obj) => obj._cursor },
  PullRequestEdge: { node: (obj) => obj._node, cursor: (obj) => obj._cursor },
  PullRequestChangedFileEdge: { node: (obj) => obj._node, cursor: (obj) => obj._cursor },
  LabelEdge: { node: (obj) => obj._node, cursor: (obj) => obj._cursor },
  IssueCommentEdge: { node: (obj) => obj._node, cursor: (obj) => obj._cursor },
  UserEdge: { node: (obj) => obj._node, cursor: (obj) => obj._cursor },
  PullRequestCommitEdge: { node: (obj) => obj._node, cursor: (obj) => obj._cursor },
  CommitEdge: { node: (obj) => obj._node, cursor: (obj) => obj._cursor },

  CreateIssuePayload: { issue: (obj) => obj._issue, clientMutationId: (obj) => obj._cmid ?? null },
  CloseIssuePayload: { issue: (obj) => obj._issue, clientMutationId: (obj) => obj._cmid ?? null },
  UpdateIssuePayload: { issue: (obj) => obj._issue, clientMutationId: (obj) => obj._cmid ?? null },
  AddCommentPayload: { commentEdge: (obj) => obj._edge, subject: (obj) => obj._subject, clientMutationId: (obj) => obj._cmid ?? null },
  CreatePullRequestPayload: { pullRequest: (obj) => obj._pull, clientMutationId: (obj) => obj._cmid ?? null },
  MergePullRequestPayload: { pullRequest: (obj) => obj._pull, clientMutationId: (obj) => obj._cmid ?? null },

  __Type: {
    name: (obj) => obj.name,
    kind: (obj) => obj.kind,
    description: () => null,
    fields: (obj) => {
      const fields = obj._fields as string[] | null;
      if (fields === null) return null;
      return fields.map((name) => ({ __type: '__Field', name, description: null }) as GObj);
    },
    enumValues: (obj) => {
      const values = obj._enumValues as string[] | null;
      if (values === null) return null;
      return values.map((name) => ({ __type: '__EnumValue', name, description: null }) as GObj);
    },
    inputFields: () => null,
    interfaces: () => [],
    possibleTypes: () => null,
    ofType: () => null,
    specifiedByURL: () => null,
  },
  __Field: {
    name: (obj) => obj.name,
    description: () => null,
    args: () => [],
    type: () => null,
    isDeprecated: () => false,
    deprecationReason: () => null,
  },
  __EnumValue: {
    name: (obj) => obj.name,
    description: () => null,
    isDeprecated: () => false,
    deprecationReason: () => null,
  },
  __InputValue: {
    name: (obj) => obj.name,
    description: () => null,
    type: () => null,
    defaultValue: () => null,
  },
  __Schema: {
    types: () => Object.keys(TYPE_FIELDS).map((name) => ({ __type: '__Type', name, kind: typeKind(name), description: null, _fields: TYPE_FIELDS[name] ?? null, _enumValues: ENUM_VALUES[name] ?? null }) as GObj),
    queryType: () => ({ __type: '__Type', name: 'Query', kind: 'OBJECT', description: null, _fields: TYPE_FIELDS.Query, _enumValues: null }) as GObj,
    mutationType: () => ({ __type: '__Type', name: 'Mutation', kind: 'OBJECT', description: null, _fields: TYPE_FIELDS.Mutation, _enumValues: null }) as GObj,
    subscriptionType: () => null,
    directives: () => [],
    description: () => null,
  },
};

// ---------------------------------------------------------------------------------------------
// GraphQL: the executor. Unknown fields are field errors (HTTP 200 with an errors array naming
// the field), resolvers that throw GqlError become field errors, and everything else completes
// recursively through selection sets, fragments and aliases.
// ---------------------------------------------------------------------------------------------

interface ExecState {
  ctx: ForgeCtx;
  doc: DocumentNode;
  variables: Record<string, unknown>;
  defaults: Map<string, ValueNode>;
  errors: Array<{ message: string }>;
}

function isGObj(value: unknown): value is GObj {
  return value !== null && typeof value === 'object' && !Array.isArray(value) && typeof (value as GObj).__type === 'string';
}

function directivesAllow(directives: DirectiveNode[], state: ExecState): boolean {
  for (const directive of directives) {
    if (directive.name !== 'skip' && directive.name !== 'include') continue;
    const ifArg = directive.args.find((arg) => arg.name === 'if');
    const flag = ifArg === undefined ? null : resolveValue(ifArg.value, state.variables, state.defaults);
    if (directive.name === 'skip' && flag === true) return false;
    if (directive.name === 'include' && flag === false) return false;
  }
  return true;
}

async function completeValue(value: unknown, selectionSet: SelectionNode[] | null, state: ExecState): Promise<unknown> {
  if (value === null || value === undefined) return null;
  if (Array.isArray(value)) {
    const out: unknown[] = [];
    for (const item of value) out.push(await completeValue(item, selectionSet, state));
    return out;
  }
  if (isGObj(value)) {
    if (selectionSet === null) return {};
    return execSelectionSet(selectionSet, value, state);
  }
  return value;
}

async function execSelectionSet(selections: SelectionNode[], obj: GObj, state: ExecState): Promise<Record<string, unknown>> {
  const out: Record<string, unknown> = {};
  for (const selection of selections) {
    if (!directivesAllow(selection.directives, state)) continue;
    if (selection.kind === 'fragmentSpread') {
      const fragment = state.doc.fragments.get(selection.name);
      if (fragment === undefined) {
        state.errors.push({ message: `Unknown fragment "${selection.name}".` });
        continue;
      }
      if (fragment.typeCondition !== obj.__type && fragment.typeCondition !== 'Node') continue;
      Object.assign(out, await execSelectionSet(fragment.selectionSet, obj, state));
      continue;
    }
    if (selection.kind === 'inlineFragment') {
      if (selection.typeCondition !== null && selection.typeCondition !== obj.__type && selection.typeCondition !== 'Node') continue;
      Object.assign(out, await execSelectionSet(selection.selectionSet, obj, state));
      continue;
    }
    const key = selection.alias ?? selection.name;
    if (selection.name === '__typename') {
      out[key] = obj.__type;
      continue;
    }
    const args: Record<string, unknown> = {};
    for (const arg of selection.args) args[arg.name] = resolveValue(arg.value, state.variables, state.defaults);
    const resolver = RESOLVERS[obj.__type]?.[selection.name];
    let raw: unknown;
    if (resolver !== undefined) {
      try {
        raw = await resolver(obj, args, state.ctx);
      } catch (err) {
        state.errors.push({ message: err instanceof Error ? err.message : String(err) });
        raw = null;
      }
    } else if (!selection.name.startsWith('_') && Object.prototype.hasOwnProperty.call(obj, selection.name)) {
      raw = obj[selection.name];
    } else {
      state.errors.push({ message: `Field '${selection.name}' doesn't exist on type '${obj.__type}'` });
      raw = null;
    }
    out[key] = await completeValue(raw, selection.selectionSet, state);
  }
  return out;
}

async function executeOperation(ctx: ForgeCtx, doc: DocumentNode, operationName: string | null, variables: Record<string, unknown>): Promise<{ data: unknown; errors?: Array<{ message: string }> }> {
  const operation = operationName === null
    ? doc.operations[0]
    : doc.operations.find((op) => op.name === operationName) ?? doc.operations[0];
  if (operation === undefined) return { data: null, errors: [{ message: 'no operation in the document' }] };
  const root: GObj = { __type: operation.operation === 'mutation' ? 'Mutation' : 'Query' };
  const state: ExecState = { ctx, doc, variables, defaults: operation.variableDefaults, errors: [] };
  const data = await execSelectionSet(operation.selectionSet, root, state);
  const envelope: { data: unknown; errors?: Array<{ message: string }> } = { data };
  if (state.errors.length > 0) envelope.errors = state.errors;
  return envelope;
}

async function executeRequest(ctx: ForgeCtx, body: unknown): Promise<{ data: unknown; errors?: Array<{ message: string }> }> {
  const record = (body ?? {}) as { query?: unknown; variables?: unknown; operationName?: unknown };
  if (typeof record.query !== 'string' || record.query.trim() === '') {
    return { data: null, errors: [{ message: 'a GraphQL request needs a query string' }] };
  }
  let variables: Record<string, unknown> = {};
  if (typeof record.variables === 'string') {
    try {
      variables = JSON.parse(record.variables) as Record<string, unknown>;
    } catch {
      return { data: null, errors: [{ message: 'variables is not valid JSON' }] };
    }
  } else if (record.variables !== null && typeof record.variables === 'object') {
    variables = record.variables as Record<string, unknown>;
  }
  let doc: DocumentNode;
  try {
    doc = new Parser(record.query).parseDocument();
  } catch (err) {
    return { data: null, errors: [{ message: err instanceof Error ? err.message : String(err) }] };
  }
  return executeOperation(ctx, doc, typeof record.operationName === 'string' ? record.operationName : null, variables);
}

// ---------------------------------------------------------------------------------------------
// The route: POST /api/graphql. Unauthenticated is exactly 401; a JSON array body is GitHub's
// operation batching and answers an array of per-operation envelopes in order.
// ---------------------------------------------------------------------------------------------

export async function handleGraphQL(req: IncomingMessage, res: ServerResponse, ctx: ForgeCtx): Promise<boolean> {
  if (req.method !== 'POST' || ctx.url.pathname !== '/api/graphql') return false;
  if (!authorized(req)) {
    sendJson(res, 401, { message: 'Unauthorized' });
    return true;
  }
  let body: unknown;
  try {
    body = JSON.parse(await readBody(req));
  } catch {
    sendJson(res, 400, { errors: [{ message: 'request body is not JSON' }] });
    return true;
  }
  if (Array.isArray(body)) {
    const envelopes: Array<{ data: unknown; errors?: Array<{ message: string }> }> = [];
    for (const entry of body) envelopes.push(await executeRequest(ctx, entry));
    sendJson(res, 200, envelopes);
    return true;
  }
  const envelope = await executeRequest(ctx, body);
  sendJson(res, 200, envelope);
  return true;
}
