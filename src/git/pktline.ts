// pkt-line framing for the git smart-HTTP protocol (protocol v0 and v2), plus the
// side-band-64k multiplexing helpers used inside fetch and push responses.
//
// Framing, exactly as the suite's client (git-client.ts) speaks it:
//   - a data packet is 4 lowercase hex digits (total length, header included) + payload;
//     the largest packet is 65520 bytes, so the largest payload is 65516 bytes;
//   - 0000 = flush, 0001 = delim, 0002 = response-end;
//   - inside a side-band stream each data packet's payload starts with one band byte:
//     1 = data, 2 = progress, 3 = error. A band packet therefore carries at most
//     65515 bytes of channel data.

/** git's LARGE_PACKET_MAX: the largest pkt-line including its 4-byte length header. */
export const PKT_LINE_MAX = 65520;
/** The largest payload one pkt-line can carry. */
export const PKT_LINE_MAX_PAYLOAD = PKT_LINE_MAX - 4;
/** The largest channel payload one side-band packet can carry (payload minus the band byte). */
export const SIDEBAND_MAX_PAYLOAD = PKT_LINE_MAX_PAYLOAD - 1;

export type Pkt =
  | { readonly kind: 'data'; readonly payload: Buffer }
  | { readonly kind: 'flush' }
  | { readonly kind: 'delim' }
  | { readonly kind: 'response-end' };

function asBuffer(value: string | Uint8Array): Buffer {
  if (typeof value === 'string') return Buffer.from(value, 'utf8');
  if (Buffer.isBuffer(value)) return value;
  return Buffer.from(value.buffer, value.byteOffset, value.byteLength);
}

/** Encode one data packet: 4 hex length bytes (payload + 4) followed by the payload. */
export function encodePktLine(payload: string | Uint8Array): Buffer {
  const data = asBuffer(payload);
  if (data.length > PKT_LINE_MAX_PAYLOAD) {
    throw new Error(`pkt-line payload is ${data.length} bytes, over the ${PKT_LINE_MAX_PAYLOAD}-byte maximum`);
  }
  const header = Buffer.allocUnsafe(4);
  header.write((data.length + 4).toString(16).padStart(4, '0'), 0, 4, 'ascii');
  return Buffer.concat([header, data]);
}

export function pktFlush(): Buffer {
  return Buffer.from('0000', 'ascii');
}

export function pktDelim(): Buffer {
  return Buffer.from('0001', 'ascii');
}

export function pktResponseEnd(): Buffer {
  return Buffer.from('0002', 'ascii');
}

/** Encode a mixed sequence; the strings 'flush'/'delim'/'response-end' are the control packets. */
export function encodePktLines(items: ReadonlyArray<string | Uint8Array | 'flush' | 'delim' | 'response-end'>): Buffer {
  const parts: Buffer[] = [];
  for (const item of items) {
    if (item === 'flush') parts.push(pktFlush());
    else if (item === 'delim') parts.push(pktDelim());
    else if (item === 'response-end') parts.push(pktResponseEnd());
    else parts.push(encodePktLine(item));
  }
  return Buffer.concat(parts);
}

const HEX4 = /^[0-9a-fA-F]{4}$/;

/**
 * An incremental pkt-line decoder. Push bytes as they arrive; `next()` returns a packet when one
 * is complete and `null` when more bytes are needed. Throws on a malformed header, so a garbage
 * request body is an error the caller turns into an HTTP error, never a hang or a bogus packet.
 */
export class PktLineDecoder {
  private chunks: Buffer[] = [];
  private buffered = 0;
  private ended = false;

  push(chunk: Uint8Array): void {
    if (this.ended) throw new Error('pkt-line decoder received bytes after finish()');
    if (!chunk.length) return;
    this.chunks.push(asBuffer(chunk));
    this.buffered += chunk.length;
  }

  finish(): void {
    this.ended = true;
  }

  get bufferedBytes(): number {
    return this.buffered;
  }

  /** True once the stream is ended and every byte was consumed. */
  get complete(): boolean {
    return this.ended && this.buffered === 0;
  }

  private peek(n: number): Buffer | null {
    if (this.buffered < n) return null;
    const first = this.chunks[0];
    if (first.length >= n) return first.subarray(0, n);
    const out = Buffer.allocUnsafe(n);
    let filled = 0;
    for (const chunk of this.chunks) {
      const need = n - filled;
      if (need <= 0) break;
      const take = Math.min(need, chunk.length);
      chunk.copy(out, filled, 0, take);
      filled += take;
    }
    return out;
  }

  private take(n: number): Buffer {
    if (this.buffered < n) throw new Error('pkt-line decoder underrun');
    const first = this.chunks[0];
    if (first.length >= n) {
      if (first.length === n) this.chunks.shift();
      else this.chunks[0] = first.subarray(n);
      this.buffered -= n;
      return first.subarray(0, n);
    }
    const out = Buffer.allocUnsafe(n);
    let filled = 0;
    while (filled < n) {
      const chunk = this.chunks[0];
      const need = n - filled;
      if (chunk.length <= need) {
        chunk.copy(out, filled);
        filled += chunk.length;
        this.chunks.shift();
      } else {
        chunk.copy(out, filled, 0, need);
        this.chunks[0] = chunk.subarray(need);
        filled = n;
      }
    }
    this.buffered -= n;
    return out;
  }

  /** The next packet, or null when more bytes are needed. Throws on malformed framing. */
  next(): Pkt | null {
    if (this.buffered < 4) {
      if (this.ended && this.buffered > 0) throw new Error(`truncated pkt-line: ${this.buffered} trailing byte(s)`);
      return null;
    }
    const header = this.peek(4)!;
    const headerText = header.toString('ascii');
    if (!HEX4.test(headerText)) throw new Error(`invalid pkt-line length ${JSON.stringify(headerText)}`);
    const length = Number.parseInt(headerText, 16);
    if (length === 0) {
      this.take(4);
      return { kind: 'flush' };
    }
    if (length === 1) {
      this.take(4);
      return { kind: 'delim' };
    }
    if (length === 2) {
      this.take(4);
      return { kind: 'response-end' };
    }
    if (length === 3) throw new Error('invalid pkt-line length 0003');
    if (length > PKT_LINE_MAX) throw new Error(`pkt-line length ${length} exceeds ${PKT_LINE_MAX}`);
    if (this.buffered < length) {
      if (this.ended) throw new Error(`truncated pkt-line: ${length} announced, ${this.buffered} available`);
      return null;
    }
    const raw = this.take(length);
    return { kind: 'data', payload: raw.subarray(4) };
  }
}

/**
 * Consume as many complete packets as possible from `bytes` starting at `start`. Returns the
 * packets and the offset just past the last complete one; bytes from `end` on are either an
 * incomplete packet or unframed data (a receive-pack body keeps its raw pack there).
 */
export function consumePackets(bytes: Uint8Array, start = 0): { packets: Pkt[]; end: number } {
  const buffer = asBuffer(bytes);
  const packets: Pkt[] = [];
  let offset = start;
  while (offset + 4 <= buffer.length) {
    const headerText = buffer.subarray(offset, offset + 4).toString('ascii');
    if (!HEX4.test(headerText)) break;
    const length = Number.parseInt(headerText, 16);
    if (length === 0) {
      packets.push({ kind: 'flush' });
      offset += 4;
      continue;
    }
    if (length === 1) {
      packets.push({ kind: 'delim' });
      offset += 4;
      continue;
    }
    if (length === 2) {
      packets.push({ kind: 'response-end' });
      offset += 4;
      continue;
    }
    if (length === 3 || length > PKT_LINE_MAX) break;
    if (offset + length > buffer.length) break;
    packets.push({ kind: 'data', payload: buffer.subarray(offset + 4, offset + length) });
    offset += length;
  }
  return { packets, end: offset };
}

/** Decode a complete buffer into packets; throws on malformed or trailing bytes. */
export function decodePktLines(bytes: Uint8Array): Pkt[] {
  const { packets, end } = consumePackets(bytes);
  if (end !== asBuffer(bytes).length) throw new Error(`pkt-line stream has ${asBuffer(bytes).length - end} trailing byte(s)`);
  return packets;
}

// ---------------------------------------------------------------------------------------------
// side-band-64k
// ---------------------------------------------------------------------------------------------

/** Frame `data` as side-band packets on `band` (1 = data, 2 = progress, 3 = error), chunked to fit. */
export function sidebandPackets(band: 1 | 2 | 3, data: string | Uint8Array): Buffer {
  const body = asBuffer(data);
  if (body.length === 0) return Buffer.alloc(0);
  const parts: Buffer[] = [];
  for (let offset = 0; offset < body.length; offset += SIDEBAND_MAX_PAYLOAD) {
    const chunk = body.subarray(offset, Math.min(body.length, offset + SIDEBAND_MAX_PAYLOAD));
    const payload = Buffer.allocUnsafe(chunk.length + 1);
    payload[0] = band;
    chunk.copy(payload, 1);
    parts.push(encodePktLine(payload));
  }
  return Buffer.concat(parts);
}

/** Frame pack bytes (or a report stream) as band-1 side-band packets. */
export function sidebandData(data: Uint8Array): Buffer {
  return sidebandPackets(1, data);
}

/** Frame a progress message as band-2 side-band packets. */
export function sidebandProgress(text: string): Buffer {
  return sidebandPackets(2, text);
}

/** Frame a fatal protocol error as one band-3 side-band packet. */
export function sidebandError(text: string): Buffer {
  return sidebandPackets(3, text);
}
