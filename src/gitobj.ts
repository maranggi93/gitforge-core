// Pure git object helpers: SHA-1 object ids, tree/commit encoding and parsing,
// and tree path walking/updating on top of a store's object table.
//
// Everything here is a pure function of its inputs (the store functions take
// the store as a parameter), so the same bytes always produce the same ids —
// git's own rule, and the trial's determinism rule. No clock, no randomness.

import { createHash } from 'node:crypto';

/** The slice of the store these helpers need (src/store.ts's Store satisfies it). */
export interface ObjectStoreLike {
  getObject(repoKey: string, sha: string): { type: string; data: Buffer } | undefined;
  putObject(repoKey: string, type: string, data: Buffer): string;
  hasObject(repoKey: string, sha: string): boolean;
}

/** Git's object id: sha1 of the ASCII header "<type> <byte length>\0" followed by the raw content. */
export function sha1Object(type: string, data: Buffer): string {
  const header = Buffer.from(`${type} ${data.length}\0`, 'utf8');
  return createHash('sha1').update(header).update(data).digest('hex');
}

// ---------------------------------------------------------------------------------------------
// trees
// ---------------------------------------------------------------------------------------------

/** One tree entry. `mode` is git's stored form: '40000' tree, '100644'/'100755' blob, '120000' link. */
export interface TreeEntry {
  mode: string;
  name: string;
  sha: string;
}

/** Accept the zero-padded directory mode some writers emit; git stores '40000'. */
export function normalizeTreeMode(mode: string): string {
  return mode === '040000' ? '40000' : mode;
}

export function isTreeMode(mode: string): boolean {
  return normalizeTreeMode(mode) === '40000';
}

/** Git's tree sort key: entries compare by name, directories as if the name ended in '/'. */
function treeSortKey(entry: TreeEntry): string {
  return entry.name + (isTreeMode(entry.mode) ? '/' : '');
}

/**
 * Encode entries as a git tree object: sorted git-style, each entry
 * "<mode> <name>\0" followed by the 20 raw bytes of its sha.
 */
export function encodeTree(entries: readonly TreeEntry[]): Buffer {
  const sorted = [...entries].sort((a, b) =>
    Buffer.compare(Buffer.from(treeSortKey(a), 'utf8'), Buffer.from(treeSortKey(b), 'utf8')),
  );
  const parts: Buffer[] = [];
  for (const entry of sorted) {
    parts.push(Buffer.from(`${normalizeTreeMode(entry.mode)} ${entry.name}\0`, 'utf8'));
    parts.push(Buffer.from(entry.sha, 'hex'));
  }
  return Buffer.concat(parts);
}

/** Parse a git tree object back into entries, in stored order. */
export function parseTree(buf: Buffer): TreeEntry[] {
  const entries: TreeEntry[] = [];
  let offset = 0;
  while (offset < buf.length) {
    const space = buf.indexOf(0x20, offset);
    const nul = buf.indexOf(0x00, space + 1);
    if (space === -1 || nul === -1 || nul + 21 > buf.length) {
      throw new Error(`malformed tree object at byte ${offset}`);
    }
    entries.push({
      mode: buf.toString('utf8', offset, space),
      name: buf.toString('utf8', space + 1, nul),
      sha: buf.toString('hex', nul + 1, nul + 21),
    });
    offset = nul + 21;
  }
  return entries;
}

// ---------------------------------------------------------------------------------------------
// commits
// ---------------------------------------------------------------------------------------------

/** A parsed commit. `author`/`committer` are the raw ident lines, without the header names. */
export interface CommitRec {
  tree: string;
  parents: string[];
  author: string;
  committer: string;
  message: string;
}

/** Parse a commit object. Unknown headers (gpgsig and friends, continuations included) are skipped. */
export function parseCommit(buf: Buffer): CommitRec {
  const text = buf.toString('utf8');
  const split = text.indexOf('\n\n');
  const head = split === -1 ? text : text.slice(0, split);
  const message = split === -1 ? '' : text.slice(split + 2);
  let tree = '';
  let author = '';
  let committer = '';
  const parents: string[] = [];
  for (const line of head.split('\n')) {
    if (line.startsWith(' ')) continue; // continuation of the previous header (e.g. gpgsig)
    const space = line.indexOf(' ');
    const key = space === -1 ? line : line.slice(0, space);
    const value = space === -1 ? '' : line.slice(space + 1);
    if (key === 'tree') tree = value;
    else if (key === 'parent') parents.push(value);
    else if (key === 'author') author = value;
    else if (key === 'committer') committer = value;
  }
  return { tree, parents, author, committer, message };
}

export interface BuildCommitInput {
  tree: string;
  parents: readonly string[];
  authorLine: string;
  committerLine: string;
  message: string;
}

/** Build a commit object: tree, parents in order, author, committer, blank line, message. */
export function buildCommit(input: BuildCommitInput): Buffer {
  let head = `tree ${input.tree}\n`;
  for (const parent of input.parents) head += `parent ${parent}\n`;
  head += `author ${input.authorLine}\ncommitter ${input.committerLine}\n`;
  return Buffer.from(`${head}\n${input.message}`, 'utf8');
}

/** A git ident line from an ISO timestamp: "Name <email> <unix seconds> +0000". */
export function identLine(name: string, email: string, isoTime: string): string {
  const seconds = Math.floor(Date.parse(isoTime) / 1000);
  return `${name} <${email}> ${seconds} +0000`;
}

// ---------------------------------------------------------------------------------------------
// paths inside trees
// ---------------------------------------------------------------------------------------------

/** What a tree path resolves to. */
export interface PathHit {
  sha: string;
  mode: string;
  type: 'blob' | 'tree';
}

/**
 * Resolve `path` (e.g. "docs/guide/readme.md") inside the tree `treeSha`.
 * An empty path resolves to the tree itself. Undefined when any component is
 * missing or a non-final component is not a tree.
 */
export function getPathFromTree(
  store: ObjectStoreLike,
  repoKey: string,
  treeSha: string,
  path: string,
): PathHit | undefined {
  const parts = path.split('/').filter((part) => part !== '');
  if (parts.length === 0) return { sha: treeSha, mode: '40000', type: 'tree' };
  let current = treeSha;
  for (let depth = 0; depth < parts.length; depth += 1) {
    const object = store.getObject(repoKey, current);
    if (object === undefined || object.type !== 'tree') return undefined;
    const entry = parseTree(object.data).find((candidate) => candidate.name === parts[depth]);
    if (entry === undefined) return undefined;
    if (depth === parts.length - 1) {
      const tree = isTreeMode(entry.mode);
      return { sha: entry.sha, mode: normalizeTreeMode(entry.mode), type: tree ? 'tree' : 'blob' };
    }
    if (!isTreeMode(entry.mode)) return undefined;
    current = entry.sha;
  }
  return undefined;
}

/**
 * Return the sha of a new tree that is `baseTreeSha` (null = the empty tree)
 * with `path` set to blob `blobSha`, or with `path` removed when `blobSha` is
 * null. Intermediate trees are created as needed; a subtree emptied by a
 * removal is pruned from its parent (git tracks no empty directories), while
 * the root may legitimately become the empty tree. Every tree written goes
 * through the store, so unchanged subtrees keep their existing shas.
 */
export function buildUpdatedTree(
  store: ObjectStoreLike,
  repoKey: string,
  baseTreeSha: string | null,
  path: string,
  blobSha: string | null,
): string {
  const parts = path.split('/').filter((part) => part !== '');
  if (parts.length === 0) throw new Error('buildUpdatedTree: path names no entry');

  // Returns the new subtree sha, or null when the subtree became empty and
  // must be pruned by its parent (never for the root itself).
  const update = (treeSha: string | null, depth: number): string | null => {
    let entries: TreeEntry[] = [];
    if (treeSha !== null) {
      const object = store.getObject(repoKey, treeSha);
      if (object !== undefined && object.type === 'tree') entries = parseTree(object.data);
    }
    const name = parts[depth] as string;
    if (depth === parts.length - 1) {
      const index = entries.findIndex((entry) => entry.name === name);
      if (blobSha === null) {
        if (index !== -1) entries.splice(index, 1);
      } else if (index !== -1) {
        const existing = entries[index] as TreeEntry;
        entries[index] = { mode: isTreeMode(existing.mode) ? '100644' : existing.mode, name, sha: blobSha };
      } else {
        entries.push({ mode: '100644', name, sha: blobSha });
      }
    } else {
      const index = entries.findIndex((entry) => entry.name === name && isTreeMode(entry.mode));
      const childBase = index === -1 ? null : (entries[index] as TreeEntry).sha;
      const childNew = update(childBase, depth + 1);
      if (childNew === null) {
        if (index !== -1) entries.splice(index, 1);
      } else if (index !== -1) {
        entries[index] = { mode: '40000', name, sha: childNew };
      } else {
        entries.push({ mode: '40000', name, sha: childNew });
      }
    }
    if (entries.length === 0 && depth > 0) return null;
    return store.putObject(repoKey, 'tree', encodeTree(entries));
  };

  const result = update(baseTreeSha, 0);
  if (result === null) throw new Error('buildUpdatedTree: root tree vanished'); // unreachable: depth 0 never prunes
  return result;
}
