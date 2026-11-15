// The git layer's view of Builder A's store (src/store.ts). The store's contract:
//   putObject(repoKey, type, data): sha        getObject(repoKey, sha): {type, data} | null
//   hasObject(repoKey, sha)                    allObjects(repoKey): Map
//   getRef / setRef / deleteRef / listRefs(repoKey)
//   getRepo(owner, name)                       now(): string, nextId()
// with repoKey = `${owner}/${name}`. Methods may be sync or async and listRefs/getRef may
// return any of the usual shapes (Map, entry array, record, bare sha, {oid}); this adapter
// normalizes all of it into one async, Buffer-typed surface the protocol code builds on.

import { parseCommit, parseTag, parseTree } from './objects.ts';
import { hashObject, type GitObject, type GitObjectType } from './pack.ts';

export const ZERO_SHA = '0'.repeat(40);
export const SHA_RE = /^[0-9a-f]{40}$/;

type MaybePromise<T> = T | Promise<T>;

export interface StoreLike {
  putObject(repoKey: string, type: string, data: Buffer): MaybePromise<string>;
  getObject(repoKey: string, sha: string): MaybePromise<{ type: string; data: Uint8Array } | null | undefined>;
  hasObject?: (repoKey: string, sha: string) => MaybePromise<boolean>;
  allObjects?: (repoKey: string) => MaybePromise<unknown>;
  getRef?: (repoKey: string, ref: string) => MaybePromise<unknown>;
  setRef(repoKey: string, ref: string, sha: string): MaybePromise<unknown>;
  deleteRef(repoKey: string, ref: string): MaybePromise<unknown>;
  listRefs(repoKey: string): MaybePromise<unknown>;
  getRepo(owner: string, name: string): MaybePromise<unknown>;
  now?: () => string;
  nextId?: () => unknown;
}

/** A repository record as the git layer reads it (only existence and the default branch matter). */
export interface RepoInfo {
  readonly owner: string;
  readonly name: string;
  readonly defaultBranch: string;
}

function toBuffer(data: Uint8Array): Buffer {
  return Buffer.isBuffer(data) ? data : Buffer.from(data.buffer, data.byteOffset, data.byteLength);
}

/** Normalize a ref value in any shape the store might return into a sha or null. */
function refValue(value: unknown): string | null {
  if (typeof value === 'string') return SHA_RE.test(value) ? value : null;
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    for (const key of ['oid', 'sha', 'id', 'target', 'value']) {
      const candidate = record[key];
      if (typeof candidate === 'string' && SHA_RE.test(candidate)) return candidate;
    }
  }
  return null;
}

/** Normalize a listRefs result (Map, entry list, object list, or record) into a name→sha Map. */
function refMap(value: unknown): Map<string, string> {
  const out = new Map<string, string>();
  const add = (name: unknown, raw: unknown): void => {
    if (typeof name !== 'string' || !name) return;
    const sha = refValue(raw);
    if (sha) out.set(name, sha);
  };
  if (!value) return out;
  if (value instanceof Map) {
    for (const [name, raw] of value) add(name, raw);
    return out;
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      if (Array.isArray(item)) add(item[0], item[1]);
      else if (item && typeof item === 'object') {
        const record = item as Record<string, unknown>;
        add(record.name ?? record.ref, record);
      }
    }
    return out;
  }
  if (typeof value === 'object') {
    for (const [name, raw] of Object.entries(value as Record<string, unknown>)) add(name, raw);
  }
  return out;
}

/** Read a repo record (any shape) into the bits the git layer needs, or null when absent. */
export function repoInfo(value: unknown, owner: string, name: string): RepoInfo | null {
  if (!value || typeof value !== 'object') return null;
  const record = value as Record<string, unknown>;
  const ownerField = record.owner;
  const ownerLogin =
    typeof ownerField === 'string'
      ? ownerField
      : ownerField && typeof ownerField === 'object'
        ? (ownerField as Record<string, unknown>).login
        : undefined;
  if (typeof ownerLogin === 'string' && ownerLogin !== owner) return null;
  const branch =
    (typeof record.default_branch === 'string' && record.default_branch) ||
    (typeof record.defaultBranch === 'string' && record.defaultBranch) ||
    (typeof record.default_branch_name === 'string' && record.default_branch_name) ||
    'main';
  return { owner, name, defaultBranch: branch };
}

/** One repository's git data: objects, refs, peeling and reachability walks over the store. */
export class RepoBackend {
  readonly store: StoreLike;
  readonly repoKey: string;
  readonly repo: RepoInfo;
  private readonly objectCache = new Map<string, GitObject | null>();

  constructor(store: StoreLike, repo: RepoInfo) {
    this.store = store;
    this.repo = repo;
    this.repoKey = `${repo.owner}/${repo.name}`;
  }

  /** The ref HEAD points at, e.g. `refs/heads/main`. */
  get headTarget(): string {
    return `refs/heads/${this.repo.defaultBranch}`;
  }

  async getObject(sha: string): Promise<GitObject | null> {
    const cached = this.objectCache.get(sha);
    if (cached !== undefined) return cached;
    let found: GitObject | null = null;
    const raw = await this.store.getObject(this.repoKey, sha);
    if (raw && typeof raw.type === 'string' && raw.data) {
      found = { type: raw.type as GitObjectType, data: toBuffer(raw.data) };
    }
    this.objectCache.set(sha, found);
    return found;
  }

  async hasObject(sha: string): Promise<boolean> {
    if (this.objectCache.has(sha)) return this.objectCache.get(sha) !== null;
    if (this.store.hasObject) {
      const has = await this.store.hasObject(this.repoKey, sha);
      if (has) return true;
    }
    return (await this.getObject(sha)) !== null;
  }

  async putObject(type: GitObjectType, data: Buffer): Promise<string> {
    const sha = hashObject(type, data);
    const stored = await this.store.putObject(this.repoKey, type, data);
    this.objectCache.set(sha, { type, data });
    return typeof stored === 'string' && SHA_RE.test(stored) ? stored : sha;
  }

  /** Every ref, name → sha. */
  async listRefs(): Promise<Map<string, string>> {
    return refMap(await this.store.listRefs(this.repoKey));
  }

  /** One ref's sha, or null when the ref does not exist. */
  async getRef(ref: string): Promise<string | null> {
    if (this.store.getRef) {
      const value = refValue(await this.store.getRef(this.repoKey, ref));
      if (value) return value;
      // A store whose getRef answers null for a missing ref is authoritative; but when it
      // answers null we cannot distinguish "missing" from "unsupported shape", so fall back
      // to the ref list before concluding the ref is absent.
      const listed = await this.listRefs();
      return listed.get(ref) ?? null;
    }
    const listed = await this.listRefs();
    return listed.get(ref) ?? null;
  }

  async setRef(ref: string, sha: string): Promise<void> {
    await this.store.setRef(this.repoKey, ref, sha);
  }

  async deleteRef(ref: string): Promise<void> {
    await this.store.deleteRef(this.repoKey, ref);
  }

  /** Follow tag objects from `sha` to the first non-tag object; returns that object's sha. */
  async peel(sha: string): Promise<string> {
    let current = sha;
    for (let depth = 0; depth < 32; depth += 1) {
      const object = await this.getObject(current);
      if (!object || object.type !== 'tag') return current;
      const next = parseTag(object.data).object;
      if (!SHA_RE.test(next)) return current;
      current = next;
    }
    return current;
  }

  /**
   * Every object reachable from `roots`: commit → tree + parents, tree → entries (gitlinks
   * skipped), tag → its target, blob → nothing. A commit named in `cutAt` is included with
   * its tree but its parents are not followed (a shallow client's boundary). Objects the
   * store does not hold are skipped, never an error.
   */
  async reachable(roots: Iterable<string>, cutAt?: ReadonlySet<string>): Promise<Set<string>> {
    const seen = new Set<string>();
    const queue: string[] = [];
    for (const root of roots) if (SHA_RE.test(root)) queue.push(root);
    while (queue.length) {
      const sha = queue.pop()!;
      if (seen.has(sha)) continue;
      const object = await this.getObject(sha);
      if (!object) continue;
      seen.add(sha);
      if (object.type === 'commit') {
        const commit = parseCommit(object.data);
        queue.push(commit.tree);
        if (!cutAt || !cutAt.has(sha)) for (const parent of commit.parents) queue.push(parent);
      } else if (object.type === 'tag') {
        const target = parseTag(object.data).object;
        if (SHA_RE.test(target)) queue.push(target);
      } else if (object.type === 'tree') {
        for (const entry of parseTree(object.data)) {
          if (entry.mode === '160000') continue;
          queue.push(entry.sha);
        }
      }
    }
    return seen;
  }

  /** True when `ancestor` is `descendant` itself or reachable from it through commit parents. */
  async isAncestor(ancestor: string, descendant: string): Promise<boolean> {
    if (ancestor === descendant) return true;
    const seen = new Set<string>();
    const queue = [descendant];
    while (queue.length) {
      const sha = queue.pop()!;
      if (seen.has(sha)) continue;
      seen.add(sha);
      const object = await this.getObject(sha);
      if (!object || object.type !== 'commit') continue;
      for (const parent of parseCommit(object.data).parents) {
        if (parent === ancestor) return true;
        queue.push(parent);
      }
    }
    return false;
  }
}
