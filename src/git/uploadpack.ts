// git-upload-pack: ref advertisement (v0 and v2), the v2 ls-refs command, and fetch
// negotiation for both protocol versions — mirroring, line for line, what the suite's
// client (git-client.ts) sends and parses:
//
//   - info/refs answers v2 when the request carries `Git-Protocol: version=2` (upload-pack
//     only); the v2 advertisement opens with `version 2` (the rules' words), the v0 one with
//     the `# service=...` preamble and a flush.
//   - v2 fetch answers in sections (acknowledgments, shallow-info, packfile), each closed by
//     a delim, the whole response by a flush; the packfile section is side-band-64k band 1.
//   - shallow fetches cut history at the requested depth and report the new boundary in
//     shallow-info (`shallow` / `unshallow` lines), so a depth-1 clone of a long history and
//     a later deepen both land exactly the right commits.
//   - packs are complete (never thin) and carry no deltas: the client asked for ofs-delta
//     and thin-pack as offers, and plain objects satisfy both.

import { RepoBackend, SHA_RE, ZERO_SHA } from './backend.ts';
import { parseCommit, parseTag } from './objects.ts';
import { buildPack, type GitObject } from './pack.ts';
import { consumePackets, encodePktLine, pktDelim, pktFlush, sidebandData, type Pkt } from './pktline.ts';

/** The agent string this forge advertises where a protocol names one. */
export const FORGE_AGENT = 'gitforge/1.0';

export type GitService = 'git-upload-pack' | 'git-receive-pack';

function linesToPackets(lines: readonly string[]): Buffer {
  return Buffer.concat(lines.map((line) => encodePktLine(line)));
}

function packetLines(packets: readonly Pkt[]): string[] {
  const lines: string[] = [];
  for (const packet of packets) {
    if (packet.kind === 'data') lines.push(packet.payload.toString('utf8').replace(/\n$/, ''));
  }
  return lines;
}

interface RefListing {
  readonly name: string;
  readonly sha: string;
  /** The commit a tag object ultimately points at, when the ref names a tag object. */
  readonly peeled: string | null;
}

/** All refs in advertisement order (name-sorted), with tag peeling resolved. */
async function listRefEntries(be: RepoBackend): Promise<RefListing[]> {
  const refs = await be.listRefs();
  const entries: RefListing[] = [];
  for (const name of [...refs.keys()].sort()) {
    const sha = refs.get(name)!;
    const object = await be.getObject(sha);
    let peeled: string | null = null;
    if (object && object.type === 'tag') {
      const target = await be.peel(sha);
      if (target !== sha) peeled = target;
    }
    entries.push({ name, sha, peeled });
  }
  return entries;
}

// ---------------------------------------------------------------------------------------------
// advertisement
// ---------------------------------------------------------------------------------------------

function uploadPackCaps(be: RepoBackend): string {
  return [
    'multi_ack_detailed',
    'side-band-64k',
    'thin-pack',
    'ofs-delta',
    'shallow',
    'deepen-since',
    'deepen-not',
    `agent=${FORGE_AGENT}`,
    'object-format=sha1',
    `symref=HEAD:${be.headTarget}`,
  ].join(' ');
}

function receivePackCaps(be: RepoBackend): string {
  return [
    'report-status',
    'side-band-64k',
    'ofs-delta',
    'delete-refs',
    `agent=${FORGE_AGENT}`,
    'object-format=sha1',
    `symref=HEAD:${be.headTarget}`,
  ].join(' ');
}

/**
 * The v0 advertisement: `# service=<service>` preamble, flush, then one line per ref —
 * HEAD first (with the capability list after a NUL), tag refs followed by their peeled
 * `^{}` line. An empty repository advertises the single `capabilities^{}` pseudo-ref.
 */
export async function advertiseV0(be: RepoBackend, service: GitService): Promise<Buffer> {
  const caps = service === 'git-upload-pack' ? uploadPackCaps(be) : receivePackCaps(be);
  const entries = await listRefEntries(be);
  const lines: string[] = [];
  if (entries.length === 0) {
    lines.push(`${ZERO_SHA} capabilities^{}\u0000${caps}`);
  } else {
    const headSha = entries.find((entry) => entry.name === be.headTarget)?.sha;
    let first = true;
    const pushLine = (line: string): void => {
      lines.push(first ? `${line}\u0000${caps}` : line);
      first = false;
    };
    if (headSha) pushLine(`${headSha} HEAD`);
    for (const entry of entries) {
      pushLine(`${entry.sha} ${entry.name}`);
      if (entry.peeled) lines.push(`${entry.peeled} ${entry.name}^{}`);
    }
  }
  return Buffer.concat([
    encodePktLine(`# service=${service}\n`),
    pktFlush(),
    linesToPackets(lines.map((line) => `${line}\n`)),
    pktFlush(),
  ]);
}

/**
 * The v2 capability advertisement: `version 2` first (no service preamble — the rules open
 * the v2 advertisement with it), then the capability lines ls-refs and fetch negotiate
 * against, then a flush.
 */
export function advertiseV2(): Buffer {
  const lines = [
    'version 2\n',
    `agent=${FORGE_AGENT}\n`,
    'ls-refs=unborn\n',
    'fetch=wait-for-done shallow\n',
    'object-format=sha1\n',
  ];
  return Buffer.concat([linesToPackets(lines), pktFlush()]);
}

// ---------------------------------------------------------------------------------------------
// ls-refs (protocol v2)
// ---------------------------------------------------------------------------------------------

/**
 * Serve one v2 ls-refs command. Request shape (from the client): `command=ls-refs`, the
 * capability lines, a delim, then argument lines — `peel`, `symrefs`, `unborn`,
 * `ref-prefix <prefix>` — and a flush. The answer is one pkt-line per matching ref
 * (`<oid> <name> [symref-target:<ref>] [peeled:<oid>]`, or `unborn <name> ...` for an
 * unborn HEAD when asked), then a flush. Ref-prefix filtering happens here, server-side:
 * the client's raw result is the proof.
 */
export async function serveLsRefs(be: RepoBackend, body: Buffer): Promise<Buffer> {
  const { packets } = consumePackets(body);
  let sawDelim = false;
  let peel = false;
  let symrefs = false;
  let unborn = false;
  const prefixes: string[] = [];
  for (const packet of packets) {
    if (packet.kind === 'delim') {
      sawDelim = true;
      continue;
    }
    if (packet.kind === 'flush') break;
    if (packet.kind !== 'data') continue;
    const line = packet.payload.toString('utf8').replace(/\n$/, '');
    if (!sawDelim) continue; // the command line and the client's capabilities: nothing to honour
    if (line === 'peel') peel = true;
    else if (line === 'symrefs') symrefs = true;
    else if (line === 'unborn') unborn = true;
    else if (line.startsWith('ref-prefix ')) prefixes.push(line.slice('ref-prefix '.length));
  }
  const matches = (name: string): boolean =>
    prefixes.length === 0 || prefixes.some((prefix) => name.startsWith(prefix));

  const entries = await listRefEntries(be);
  const headSha = entries.find((entry) => entry.name === be.headTarget)?.sha ?? null;
  const lines: string[] = [];
  if (matches('HEAD')) {
    if (headSha) {
      lines.push(`${headSha} HEAD${symrefs ? ` symref-target:${be.headTarget}` : ''}\n`);
    } else if (unborn) {
      lines.push(`unborn HEAD${symrefs ? ` symref-target:${be.headTarget}` : ''}\n`);
    }
  }
  for (const entry of entries) {
    if (!matches(entry.name)) continue;
    let line = `${entry.sha} ${entry.name}`;
    if (peel && entry.peeled) line += ` peeled:${entry.peeled}`;
    lines.push(`${line}\n`);
  }
  return Buffer.concat([linesToPackets(lines), pktFlush()]);
}

// ---------------------------------------------------------------------------------------------
// fetch planning (shared by v0 and v2)
// ---------------------------------------------------------------------------------------------

export interface FetchArgs {
  readonly wants: string[];
  readonly haves: string[];
  /** The client's current shallow boundary commits. */
  readonly clientShallow: string[];
  readonly deepen?: number;
  readonly deepenSince?: number;
  readonly deepenNot: string[];
  readonly done: boolean;
  /** The client asked to hold the pack until a follow-up request says `done`. */
  readonly waitForDone: boolean;
}

export interface FetchPlan {
  /** The objects to pack, in a deterministic (sha-sorted) order. */
  readonly send: GitObject[];
  /** Commits that become shallow boundary for the client with this fetch. */
  readonly shallow: string[];
  /** Client shallow commits this fetch makes whole again. */
  readonly unshallow: string[];
  /** The client's haves the server actually holds, in request order. */
  readonly commonHaves: string[];
}

/**
 * Work out one fetch: the closure of the wants (cut at the deepen depth / deepen-since /
 * deepen-not boundaries) minus everything the haves already reach, plus the shallow
 * bookkeeping the client needs to keep its boundary correct.
 */
export async function planFetch(be: RepoBackend, args: FetchArgs): Promise<FetchPlan> {
  for (const want of args.wants) {
    if (!SHA_RE.test(want) || !(await be.getObject(want))) {
      throw new Error(`fetch want ${want} is not an object in this repository`);
    }
  }
  const heldHaves: string[] = [];
  const heldHaveSet = new Set<string>();
  for (const have of args.haves) {
    if (!SHA_RE.test(have) || heldHaveSet.has(have)) continue;
    if (await be.getObject(have)) {
      heldHaves.push(have);
      heldHaveSet.add(have);
    }
  }
  const clientShallowSet = new Set(args.clientShallow.filter((sha) => SHA_RE.test(sha)));
  // What the client already holds: everything reachable from its haves, except that a
  // shallow boundary commit's parents are NOT held (that is what shallow means).
  const hasClosure = await be.reachable(heldHaves, clientShallowSet);

  // deepen-not: history reachable from those tips is excluded as if already held.
  const notTips: string[] = [];
  for (const entry of args.deepenNot) {
    if (SHA_RE.test(entry) && (await be.getObject(entry))) notTips.push(entry);
    else {
      const sha = await be.getRef(entry);
      if (sha) notTips.push(sha);
    }
  }
  const notClosure = await be.reachable(notTips);

  // The wants' closure, with commit generations counted from the wants (a want commit is
  // generation 1) so `deepen N` cuts exactly N generations deep.
  const included = new Set<string>();
  const commitGen = new Map<string, number>();
  const commitQueue: Array<{ sha: string; gen: number }> = [];
  const includeClosure = async (root: string): Promise<void> => {
    for (const sha of await be.reachable([root])) included.add(sha);
  };
  for (const want of args.wants) {
    const object = await be.getObject(want);
    if (!object) continue;
    if (object.type === 'commit') {
      commitQueue.push({ sha: want, gen: 1 });
    } else if (object.type === 'tag') {
      // Include the tag chain itself; its target joins at generation 1.
      let current = want;
      for (let depth = 0; depth < 32; depth += 1) {
        const tagObject = await be.getObject(current);
        if (!tagObject || tagObject.type !== 'tag') break;
        included.add(current);
        const target = parseTag(tagObject.data).object;
        const targetObject = await be.getObject(target);
        if (!targetObject) break;
        if (targetObject.type === 'commit') commitQueue.push({ sha: target, gen: 1 });
        else if (targetObject.type !== 'tag') await includeClosure(target);
        current = target;
      }
    } else {
      await includeClosure(want);
    }
  }
  while (commitQueue.length) {
    let best = 0;
    for (let index = 1; index < commitQueue.length; index += 1) {
      if (commitQueue[index].gen < commitQueue[best].gen) best = index;
    }
    const { sha, gen } = commitQueue.splice(best, 1)[0];
    const known = commitGen.get(sha);
    if (known !== undefined && known <= gen) continue;
    const object = await be.getObject(sha);
    if (!object || object.type !== 'commit') continue;
    commitGen.set(sha, gen);
    included.add(sha);
    const commit = parseCommit(object.data);
    await includeClosure(commit.tree);
    for (const parent of commit.parents) {
      const parentGen = gen + 1;
      if (args.deepen !== undefined && parentGen > args.deepen) continue;
      const parentObject = await be.getObject(parent);
      if (!parentObject || parentObject.type !== 'commit') continue;
      if (args.deepenSince !== undefined && parseCommit(parentObject.data).committerTime < args.deepenSince) continue;
      const parentKnown = commitGen.get(parent);
      if (parentKnown === undefined || parentKnown > parentGen) {
        commitQueue.push({ sha: parent, gen: parentGen });
      }
    }
  }

  const sendSet = new Set<string>();
  for (const sha of included) {
    if (hasClosure.has(sha) || notClosure.has(sha)) continue;
    sendSet.add(sha);
  }

  // Shallow bookkeeping against the client's post-fetch repository (its haves' closure
  // plus what this fetch sends): an included commit is boundary when one of its parents
  // exists here but will not be there.
  const clientAfter = new Set<string>([...hasClosure, ...sendSet]);
  const boundary = new Set<string>();
  for (const sha of commitGen.keys()) {
    const object = await be.getObject(sha);
    if (!object || object.type !== 'commit') continue;
    for (const parent of parseCommit(object.data).parents) {
      if ((await be.getObject(parent)) && !clientAfter.has(parent)) {
        boundary.add(sha);
        break;
      }
    }
  }
  const shallow = [...boundary].filter((sha) => !clientShallowSet.has(sha)).sort();
  const unshallow: string[] = [];
  for (const sha of clientShallowSet) {
    if (boundary.has(sha) || !clientAfter.has(sha)) continue;
    const object = await be.getObject(sha);
    if (object && object.type === 'commit') unshallow.push(sha);
  }
  unshallow.sort();

  const send: GitObject[] = [];
  for (const sha of [...sendSet].sort()) {
    const object = await be.getObject(sha);
    if (object) send.push(object);
  }
  return { send, shallow, unshallow, commonHaves: heldHaves };
}

function parseFetchArgs(lines: readonly string[], firstLineCaps: boolean): FetchArgs {
  const wants: string[] = [];
  const haves: string[] = [];
  const clientShallow: string[] = [];
  const deepenNot: string[] = [];
  let deepen: number | undefined;
  let deepenSince: number | undefined;
  let done = false;
  let waitForDone = false;
  for (const line of lines) {
    if (line.startsWith('want ')) wants.push(line.slice(5).split(' ')[0]);
    else if (line.startsWith('have ')) haves.push(line.slice(5).trim());
    else if (line.startsWith('shallow ')) clientShallow.push(line.slice(8).trim());
    else if (line.startsWith('deepen ')) deepen = Number.parseInt(line.slice(7), 10);
    else if (line.startsWith('deepen-since ')) deepenSince = Number.parseInt(line.slice(13), 10);
    else if (line.startsWith('deepen-not ')) deepenNot.push(line.slice(11).trim());
    else if (line === 'done') done = true;
    else if (line === 'wait-for-done') waitForDone = true;
    // thin-pack, no-progress, ofs-delta, keep-alive, filter, server-option: offers and
    // hints this forge either always satisfies (complete packs) or safely ignores.
    void firstLineCaps;
  }
  return { wants, haves, clientShallow, deepen, deepenSince, deepenNot, done, waitForDone };
}

// ---------------------------------------------------------------------------------------------
// fetch (protocol v2)
// ---------------------------------------------------------------------------------------------

/**
 * Serve one v2 fetch command. The answer is the acknowledgments section (when the client
 * sent haves, or whenever negotiation runs), the shallow-info section (when the boundary
 * moves) and the packfile section, delim-separated, flush-terminated.
 *
 * Negotiation rounds: a client that asked `wait-for-done` without `done` gets the
 * acknowledgments ending in `ready` and nothing else — its follow-up request says `done`.
 * A client that sent neither (real git's deepen fetch is one) has accepted the pack
 * implicitly: `ready` ends the acknowledgments and the packfile follows in the SAME
 * response — git dies with "expected packfile to be sent after 'ready'" otherwise.
 */
export async function serveFetchV2(be: RepoBackend, body: Buffer): Promise<Buffer> {
  const { packets } = consumePackets(body);
  const lines = packetLines(packets);
  const args = parseFetchArgs(lines, false);
  const plan = await planFetch(be, args);
  const holdPack = !args.done && args.waitForDone;

  const sections: Buffer[] = [];
  if (args.haves.length > 0 || !args.done) {
    const ackLines: string[] = ['acknowledgments\n'];
    if (plan.commonHaves.length) {
      for (const sha of plan.commonHaves) ackLines.push(`ACK ${sha}\n`);
    } else {
      ackLines.push('NAK\n');
    }
    if (!args.done) ackLines.push('ready\n');
    sections.push(linesToPackets(ackLines));
  }
  if (holdPack) {
    return Buffer.concat([...sections, pktFlush()]);
  }
  if (plan.shallow.length || plan.unshallow.length) {
    const shallowLines: string[] = ['shallow-info\n'];
    for (const sha of plan.shallow) shallowLines.push(`shallow ${sha}\n`);
    for (const sha of plan.unshallow) shallowLines.push(`unshallow ${sha}\n`);
    sections.push(linesToPackets(shallowLines));
  }
  const pack = buildPack(plan.send);
  sections.push(Buffer.concat([encodePktLine('packfile\n'), sidebandData(pack)]));

  const parts: Buffer[] = [];
  sections.forEach((section, index) => {
    if (index > 0) parts.push(pktDelim());
    parts.push(section);
  });
  parts.push(pktFlush());
  return Buffer.concat(parts);
}

// ---------------------------------------------------------------------------------------------
// fetch (protocol v0)
// ---------------------------------------------------------------------------------------------

/**
 * Serve one v0 upload-pack request: want/shallow/deepen lines, a flush, have lines and
 * `done`, a flush. The answer is the negotiation line (ACK of a common have, else NAK),
 * the shallow lines, then the pack in side-band-64k band 1, and a flush — the framing the
 * client's v0 parser demultiplexes.
 */
export async function serveFetchV0(be: RepoBackend, body: Buffer): Promise<Buffer> {
  const { packets } = consumePackets(body);
  const lines = packetLines(packets);
  const args = parseFetchArgs(lines, true);
  const plan = await planFetch(be, args);

  const ack =
    plan.commonHaves.length > 0
      ? encodePktLine(`ACK ${plan.commonHaves[plan.commonHaves.length - 1]}\n`)
      : encodePktLine('NAK\n');
  if (!args.done) {
    return Buffer.concat([ack, pktFlush()]);
  }
  const parts: Buffer[] = [ack];
  for (const sha of plan.shallow) parts.push(encodePktLine(`shallow ${sha}\n`));
  for (const sha of plan.unshallow) parts.push(encodePktLine(`unshallow ${sha}\n`));
  parts.push(sidebandData(buildPack(plan.send)));
  parts.push(pktFlush());
  return Buffer.concat(parts);
}
