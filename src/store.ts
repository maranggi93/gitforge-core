// The forge's in-memory store: repositories, git objects, refs, labels,
// issues and pull requests. One Store instance is the whole world of one
// forge process; REST, git smart HTTP, GraphQL and MCP all share it, so an
// object created on one surface reads back identically on the others.
//
// Determinism: the store never reads the wall clock and never uses a random
// source. Its logical clock starts at MAKEFUN_TRIAL_NOW when the environment
// sets it, else at a fixed epoch, and each now() returns a timestamp one
// second after the previous call — strictly increasing, and identical across
// a trial's live run and its replay.
//
// Records are live references: a surface layer may mutate a record it fetched
// (close an issue, mark a pull merged) and the change is the store's state.

import { sha1Object } from './gitobj.ts';

/** A user as records name one: just the login. */
export interface UserRef {
  login: string;
}

export interface RepoRec {
  id: number;
  owner: string;
  name: string;
  full_name: string;
  description: string;
  isPrivate: boolean;
  default_branch: string;
  created_at: string;
  updated_at: string;
}

/** One stored git object: its type ('commit' | 'tree' | 'blob' | 'tag') and raw content bytes. */
export interface StoredObject {
  type: string;
  data: Buffer;
}

/** One stored git object together with its id, as allObjects returns it. */
export interface StoredObjectWithSha extends StoredObject {
  sha: string;
}

export interface RefRec {
  ref: string;
  sha: string;
}

export interface LabelRec {
  name: string;
  color: string;
  description: string;
}

export interface CommentRec {
  id: number;
  body: string;
  user: UserRef;
  created_at: string;
  updated_at: string;
}

export interface IssueRec {
  id: number;
  number: number;
  title: string;
  body: string;
  state: 'open' | 'closed';
  labels: string[];
  user: UserRef;
  created_at: string;
  updated_at: string;
  comments: CommentRec[];
  isPR: false;
}

/** A head or base of a pull request, as GitHub's REST shape names them. */
export interface PullRefRec {
  ref: string;
  sha: string;
  /** "<owner>:<ref>", GitHub's label for a pull's head or base. */
  label: string;
}

export type PullRec = Omit<IssueRec, 'isPR'> & {
  isPR: true;
  head: PullRefRec;
  base: PullRefRec;
  merged: boolean;
  merged_at: string | null;
  merge_commit_sha: string | null;
  draft: boolean;
};

/** Issues and pulls share one number sequence per repository; either may sit behind a number. */
export type AnyIssueRec = IssueRec | PullRec;

export interface CreateIssueInput {
  title: string;
  body?: string;
  labels?: readonly string[];
  login: string;
}

export interface CreatePullInput {
  title: string;
  body?: string;
  labels?: readonly string[];
  login: string;
  headRef: string;
  headSha: string;
  baseRef: string;
  baseSha: string;
  draft?: boolean;
}

/** The map key every per-repository table uses: "<owner>/<name>". */
export function repoKeyOf(owner: string, name: string): string {
  return `${owner}/${name}`;
}

const DEFAULT_CLOCK_BASE = '2026-01-01T00:00:00.000Z';

export class Store {
  private readonly baseMs: number;
  private clockSeconds = 0;
  private idCounter = 0;
  private readonly repos = new Map<string, RepoRec>();
  private readonly objects = new Map<string, Map<string, StoredObject>>();
  private readonly refs = new Map<string, Map<string, string>>();
  private readonly labels = new Map<string, Map<string, LabelRec>>();
  private readonly issues = new Map<string, Map<number, AnyIssueRec>>();
  private readonly issueCounters = new Map<string, number>();

  constructor() {
    const fromEnv = process.env.MAKEFUN_TRIAL_NOW;
    const parsed = fromEnv === undefined ? Number.NaN : Date.parse(fromEnv);
    this.baseMs = Number.isNaN(parsed) ? Date.parse(DEFAULT_CLOCK_BASE) : parsed;
  }

  /** The next logical timestamp: the base time plus one second per call so far. Strictly increasing. */
  now(): string {
    const iso = new Date(this.baseMs + this.clockSeconds * 1000).toISOString();
    this.clockSeconds += 1;
    return iso;
  }

  /** The next global id: 1, 2, 3, ... across every record kind. */
  nextId(): number {
    this.idCounter += 1;
    return this.idCounter;
  }

  // -------------------------------------------------------------------------------------------
  // repositories
  // -------------------------------------------------------------------------------------------

  /** Create a repository record. Throws when (owner, name) already exists. */
  createRepo(owner: string, name: string, description = '', isPrivate = false): RepoRec {
    const key = repoKeyOf(owner, name);
    if (this.repos.has(key)) throw new Error(`repository already exists: ${key}`);
    const timestamp = this.now();
    const rec: RepoRec = {
      id: this.nextId(),
      owner,
      name,
      full_name: key,
      description,
      isPrivate,
      default_branch: 'main',
      created_at: timestamp,
      updated_at: timestamp,
    };
    this.repos.set(key, rec);
    return rec;
  }

  getRepo(owner: string, name: string): RepoRec | undefined {
    return this.repos.get(repoKeyOf(owner, name));
  }

  /** Every repository of one owner, in creation order. */
  listRepos(owner: string): RepoRec[] {
    const out: RepoRec[] = [];
    for (const rec of this.repos.values()) {
      if (rec.owner === owner) out.push(rec);
    }
    return out;
  }

  /** Delete a repository and everything under it (objects, refs, labels, issues). True when it existed. */
  deleteRepo(owner: string, name: string): boolean {
    const key = repoKeyOf(owner, name);
    if (!this.repos.delete(key)) return false;
    this.objects.delete(key);
    this.refs.delete(key);
    this.labels.delete(key);
    this.issues.delete(key);
    this.issueCounters.delete(key);
    return true;
  }

  /** Stamp a repository's updated_at with the next logical timestamp. No-op when it does not exist. */
  touchRepo(owner: string, name: string): void {
    const rec = this.repos.get(repoKeyOf(owner, name));
    if (rec !== undefined) rec.updated_at = this.now();
  }

  // -------------------------------------------------------------------------------------------
  // git objects
  // -------------------------------------------------------------------------------------------

  /** Store an object's content and return its git id. Storing the same content twice is a no-op. */
  putObject(repoKey: string, type: string, data: Buffer): string {
    const sha = sha1Object(type, data);
    let table = this.objects.get(repoKey);
    if (table === undefined) {
      table = new Map();
      this.objects.set(repoKey, table);
    }
    if (!table.has(sha)) table.set(sha, { type, data });
    return sha;
  }

  getObject(repoKey: string, sha: string): StoredObject | undefined {
    return this.objects.get(repoKey)?.get(sha);
  }

  hasObject(repoKey: string, sha: string): boolean {
    return this.objects.get(repoKey)?.has(sha) ?? false;
  }

  /** Every object of a repository, in first-stored order. */
  allObjects(repoKey: string): StoredObjectWithSha[] {
    const table = this.objects.get(repoKey);
    if (table === undefined) return [];
    const out: StoredObjectWithSha[] = [];
    for (const [sha, object] of table) out.push({ sha, type: object.type, data: object.data });
    return out;
  }

  // -------------------------------------------------------------------------------------------
  // refs
  // -------------------------------------------------------------------------------------------

  getRef(repoKey: string, ref: string): string | undefined {
    return this.refs.get(repoKey)?.get(ref);
  }

  setRef(repoKey: string, ref: string, sha: string): void {
    let table = this.refs.get(repoKey);
    if (table === undefined) {
      table = new Map();
      this.refs.set(repoKey, table);
    }
    table.set(ref, sha);
  }

  /** True when the ref existed. */
  deleteRef(repoKey: string, ref: string): boolean {
    return this.refs.get(repoKey)?.delete(ref) ?? false;
  }

  /** Every ref of a repository, in first-set order. */
  listRefs(repoKey: string): RefRec[] {
    const table = this.refs.get(repoKey);
    if (table === undefined) return [];
    const out: RefRec[] = [];
    for (const [ref, sha] of table) out.push({ ref, sha });
    return out;
  }

  // -------------------------------------------------------------------------------------------
  // labels
  // -------------------------------------------------------------------------------------------

  /** Create a label (default color 'ededed'). Throws when the name already exists in the repository. */
  createLabel(repoKey: string, name: string, color = 'ededed', description = ''): LabelRec {
    let table = this.labels.get(repoKey);
    if (table === undefined) {
      table = new Map();
      this.labels.set(repoKey, table);
    }
    if (table.has(name)) throw new Error(`label already exists: ${repoKey} ${name}`);
    const rec: LabelRec = { name, color, description };
    table.set(name, rec);
    return rec;
  }

  getLabel(repoKey: string, name: string): LabelRec | undefined {
    return this.labels.get(repoKey)?.get(name);
  }

  /** Every label of a repository, in creation order. */
  listLabels(repoKey: string): LabelRec[] {
    const table = this.labels.get(repoKey);
    return table === undefined ? [] : [...table.values()];
  }

  // -------------------------------------------------------------------------------------------
  // issues and pull requests (one number sequence per repository)
  // -------------------------------------------------------------------------------------------

  private nextNumber(repoKey: string): number {
    const next = (this.issueCounters.get(repoKey) ?? 0) + 1;
    this.issueCounters.set(repoKey, next);
    return next;
  }

  private issueTable(repoKey: string): Map<number, AnyIssueRec> {
    let table = this.issues.get(repoKey);
    if (table === undefined) {
      table = new Map();
      this.issues.set(repoKey, table);
    }
    return table;
  }

  createIssue(repoKey: string, input: CreateIssueInput): IssueRec {
    const timestamp = this.now();
    const rec: IssueRec = {
      id: this.nextId(),
      number: this.nextNumber(repoKey),
      title: input.title,
      body: input.body ?? '',
      state: 'open',
      labels: [...(input.labels ?? [])],
      user: { login: input.login },
      created_at: timestamp,
      updated_at: timestamp,
      comments: [],
      isPR: false,
    };
    this.issueTable(repoKey).set(rec.number, rec);
    return rec;
  }

  createPull(repoKey: string, input: CreatePullInput): PullRec {
    const timestamp = this.now();
    const owner = repoKey.slice(0, repoKey.indexOf('/'));
    const rec: PullRec = {
      id: this.nextId(),
      number: this.nextNumber(repoKey),
      title: input.title,
      body: input.body ?? '',
      state: 'open',
      labels: [...(input.labels ?? [])],
      user: { login: input.login },
      created_at: timestamp,
      updated_at: timestamp,
      comments: [],
      isPR: true,
      head: { ref: input.headRef, sha: input.headSha, label: `${owner}:${input.headRef}` },
      base: { ref: input.baseRef, sha: input.baseSha, label: `${owner}:${input.baseRef}` },
      merged: false,
      merged_at: null,
      merge_commit_sha: null,
      draft: input.draft ?? false,
    };
    this.issueTable(repoKey).set(rec.number, rec);
    return rec;
  }

  /** The issue or pull request behind a number, or undefined. */
  getIssue(repoKey: string, number: number): AnyIssueRec | undefined {
    return this.issues.get(repoKey)?.get(number);
  }

  /** Plain issues only (no pulls), by number ascending. */
  listIssues(repoKey: string): IssueRec[] {
    const table = this.issues.get(repoKey);
    if (table === undefined) return [];
    return [...table.values()].filter((rec): rec is IssueRec => !rec.isPR);
  }

  /** Pull requests only, by number ascending. */
  listPulls(repoKey: string): PullRec[] {
    const table = this.issues.get(repoKey);
    if (table === undefined) return [];
    return [...table.values()].filter((rec): rec is PullRec => rec.isPR);
  }

  /** Append a comment to an issue or pull; also stamps its updated_at. Undefined when the number is unknown. */
  addComment(repoKey: string, number: number, body: string, login: string): CommentRec | undefined {
    const issue = this.issues.get(repoKey)?.get(number);
    if (issue === undefined) return undefined;
    const timestamp = this.now();
    const comment: CommentRec = {
      id: this.nextId(),
      body,
      user: { login },
      created_at: timestamp,
      updated_at: timestamp,
    };
    issue.comments.push(comment);
    issue.updated_at = timestamp;
    return comment;
  }
}
