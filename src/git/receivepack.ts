// git-receive-pack (protocol v0): read a ref-update command list and its pack, store the
// objects, apply the updates that fast-forward, and answer report-status — mirroring what
// the suite's client (git-client.ts) sends and parses:
//
//   - the request is pkt-line commands (the first carries the client's capabilities after
//     a NUL), a flush, then the raw pack bytes (a delete-only push carries no pack);
//   - a push cannot create a repository — the route answers 404 before this runs;
//   - every branch update must fast-forward: a non-fast-forward is refused per ref with
//     exactly `ng <ref> non-fast-forward` and the ref does not move, while the other refs
//     in the same push still apply (the mixed-report check);
//   - the report is `unpack ok` (or the unpack error), one `ok`/`ng` line per command in
//     command order, and a flush; when the client negotiated side-band-64k the report
//     stream travels in band 1, as the client demultiplexes it.

import { RepoBackend, SHA_RE, ZERO_SHA } from './backend.ts';
import { packRefDeltaBases, parsePack, type GitObject } from './pack.ts';
import { consumePackets, encodePktLine, pktFlush, sidebandData } from './pktline.ts';

interface PushCommand {
  readonly oldSha: string;
  readonly newSha: string;
  readonly ref: string;
}

function sanitize(text: string): string {
  return text.replace(/[^\x20-\x7e]/g, ' ').trim().slice(0, 160) || 'error';
}

/**
 * Serve one receive-pack request body and return the response body (report-status framed
 * as negotiated, possibly empty when the client asked for no report).
 */
export async function serveReceivePack(be: RepoBackend, body: Buffer): Promise<Buffer> {
  const { packets, end } = consumePackets(body);
  const commands: PushCommand[] = [];
  const clientCaps = new Set<string>();
  let sawFlush = false;
  let firstLine = true;
  for (const packet of packets) {
    if (packet.kind === 'flush') {
      sawFlush = true;
      break;
    }
    if (packet.kind !== 'data') continue;
    let line = packet.payload.toString('utf8');
    if (firstLine) {
      firstLine = false;
      const nul = line.indexOf('\u0000');
      if (nul >= 0) {
        for (const token of line.slice(nul + 1).trim().split(' ')) {
          if (!token) continue;
          const equals = token.indexOf('=');
          clientCaps.add(equals < 0 ? token : token.slice(0, equals));
        }
        line = line.slice(0, nul);
      }
    }
    line = line.replace(/\n$/, '');
    const firstSpace = line.indexOf(' ');
    const secondSpace = firstSpace < 0 ? -1 : line.indexOf(' ', firstSpace + 1);
    if (firstSpace < 0 || secondSpace < 0) continue;
    const oldSha = line.slice(0, firstSpace);
    const newSha = line.slice(firstSpace + 1, secondSpace);
    const ref = line.slice(secondSpace + 1).trim();
    if (!SHA_RE.test(oldSha) || !SHA_RE.test(newSha) || !ref) continue;
    commands.push({ oldSha, newSha, ref });
  }
  const packBytes = sawFlush ? body.subarray(end) : Buffer.alloc(0);

  // Unpack: store every object the pack carries (a thin pack's REF_DELTA bases are
  // prefetched from the store so parsePack can resolve them synchronously).
  let unpackOk = true;
  let unpackDetail = 'ok';
  const updatesRef = commands.some((command) => command.newSha !== ZERO_SHA);
  if (updatesRef && packBytes.length > 0) {
    try {
      const external = new Map<string, GitObject>();
      for (const base of packRefDeltaBases(packBytes)) {
        const object = await be.getObject(base);
        if (object) external.set(base, object);
      }
      const parsed = parsePack(packBytes, { resolveBase: (oid) => external.get(oid) ?? null });
      for (const object of parsed.objects.values()) {
        await be.putObject(object.type, object.data);
      }
    } catch (err) {
      unpackOk = false;
      unpackDetail = sanitize(err instanceof Error ? err.message : String(err));
    }
  }

  // Apply the command list, one verdict per command.
  const results: Array<{ ref: string; ok: boolean; reason: string }> = [];
  for (const command of commands) {
    const verdict = async (): Promise<{ ok: boolean; reason: string }> => {
      if (!unpackOk) return { ok: false, reason: 'unpacker error' };
      if (!command.ref.startsWith('refs/') || /[\s\u0000-\u001f]/.test(command.ref)) {
        return { ok: false, reason: 'invalid refname' };
      }
      const current = (await be.getRef(command.ref)) ?? ZERO_SHA;
      if (command.oldSha !== current) return { ok: false, reason: 'stale info' };
      if (command.newSha === ZERO_SHA) {
        if (command.ref === be.headTarget) {
          return { ok: false, reason: 'deletion of the current branch prohibited' };
        }
        await be.deleteRef(command.ref);
        return { ok: true, reason: '' };
      }
      const target = await be.getObject(command.newSha);
      if (!target) return { ok: false, reason: 'missing object' };
      if (command.ref.startsWith('refs/heads/')) {
        if (target.type !== 'commit') return { ok: false, reason: 'not a commit' };
        if (current !== ZERO_SHA && command.newSha !== current && !(await be.isAncestor(current, command.newSha))) {
          return { ok: false, reason: 'non-fast-forward' };
        }
      }
      await be.setRef(command.ref, command.newSha);
      return { ok: true, reason: '' };
    };
    const { ok, reason } = await verdict();
    results.push({ ref: command.ref, ok, reason });
  }

  const wantReport = clientCaps.has('report-status') || clientCaps.has('report-status-v2');
  if (!wantReport) return Buffer.alloc(0);
  const lines: string[] = [`unpack ${unpackOk ? 'ok' : unpackDetail}\n`];
  for (const result of results) {
    lines.push(result.ok ? `ok ${result.ref}\n` : `ng ${result.ref} ${result.reason}\n`);
  }
  const report = Buffer.concat([...lines.map((line) => encodePktLine(line)), pktFlush()]);
  if (clientCaps.has('side-band-64k')) {
    return Buffer.concat([sidebandData(report), pktFlush()]);
  }
  return report;
}
