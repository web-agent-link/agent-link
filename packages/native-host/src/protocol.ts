import {
  CHUNK_THRESHOLD_BYTES,
  MAX_INBOUND_FRAME_BYTES,
  type ChunkEnvelope,
  type HostOutboundMessage,
} from '@web-agent-link/protocol';

export const MAX_OUTBOUND_FRAME_BYTES = 960_000; // Safe margin below Chromium's 1 MiB limit
export const DRR_QUANTUM_BYTES = 32 * 1024; // 32 KiB Deficit Round-Robin quantum
export const LANE0_MAX_RESPONSE_BYTES = 4 * 1024; // Short RPC responses qualify for Lane 0 priority
const TAIL_DETACH_PARENT_MIN_BYTES = 64 * 1024;
const TAIL_DETACH_MAX_BYTES = 4 * 1024;

export function encodeFrame(payload: unknown): Buffer {
  const json = Buffer.from(JSON.stringify(payload), 'utf8');
  const header = Buffer.allocUnsafe(4);
  header.writeUInt32LE(json.length, 0);
  return Buffer.concat([header, json]);
}

function jsonEscapedUtf8ByteLength(str: string, index: number): { bytes: number; step: number } {
  const code = str.charCodeAt(index);
  if (
    code === 0x22 || // "
    code === 0x5c || // \
    code === 0x08 ||
    code === 0x0c ||
    code === 0x0a ||
    code === 0x0d ||
    code === 0x09
  ) {
    return { bytes: 2, step: 1 };
  }
  if (code < 0x20) {
    return { bytes: 6, step: 1 }; // \u00XX
  }
  if (code < 0x80) {
    return { bytes: 1, step: 1 };
  }
  if (code < 0x800) {
    return { bytes: 2, step: 1 };
  }
  if (code >= 0xd800 && code <= 0xdbff && index + 1 < str.length) {
    const next = str.charCodeAt(index + 1);
    if (next >= 0xdc00 && next <= 0xdfff) {
      return { bytes: 4, step: 2 };
    }
    return { bytes: 6, step: 1 }; // lone high surrogate -> \uXXXX
  }
  if (code >= 0xdc00 && code <= 0xdfff) {
    return { bytes: 6, step: 1 }; // lone low surrogate -> \uXXXX
  }
  return { bytes: 3, step: 1 };
}

export function splitOutboundMessage(id: string, message: HostOutboundMessage): HostOutboundMessage[] {
  const serialized = JSON.stringify(message);
  const byteLen = Buffer.byteLength(serialized, 'utf8');
  const singleLimit = Math.min(CHUNK_THRESHOLD_BYTES, MAX_OUTBOUND_FRAME_BYTES - 4);
  if (byteLen <= singleLimit) {
    return [message];
  }

  // Reserve exact JSON overhead for the outer ChunkEnvelope (including id and 6-digit seq/total).
  const template: ChunkEnvelope = {
    id,
    kind: 'chunk',
    seq: 999999,
    total: 999999,
    chunk: '',
    isFinal: false,
  };
  const envelopeOverhead = Buffer.byteLength(JSON.stringify(template), 'utf8');
  const maxChunkBytes = Math.max(1024, singleLimit - envelopeOverhead);

  // Slice strictly on Unicode code-point boundaries accounting for outer JSON re-escaping.
  const parts: string[] = [];
  let start = 0;
  let i = 0;
  let accBytes = 0;

  while (i < serialized.length) {
    const { bytes, step } = jsonEscapedUtf8ByteLength(serialized, i);
    if (accBytes + bytes > maxChunkBytes && i > start) {
      parts.push(serialized.slice(start, i));
      start = i;
      accBytes = 0;
    }
    accBytes += bytes;
    i += step;
  }
  if (start < serialized.length) {
    parts.push(serialized.slice(start));
  }

  return parts.map((chunk, seq): ChunkEnvelope => ({
    id,
    kind: 'chunk',
    seq,
    total: parts.length,
    chunk,
    isFinal: seq === parts.length - 1,
  }));
}

export class NativeFrameDecoder {
  private chunks: Buffer[] = [];
  private totalBytes = 0;
  private headOffset = 0;
  private readonly headerScratch = Buffer.allocUnsafe(4);

  constructor(private readonly maxFrameBytes = MAX_INBOUND_FRAME_BYTES) {}

  private reset(): void {
    this.chunks = [];
    this.totalBytes = 0;
    this.headOffset = 0;
  }

  private peekUInt32LE(): number {
    const first = this.chunks[0]!;
    if (first.length - this.headOffset >= 4) {
      return first.readUInt32LE(this.headOffset);
    }
    let copied = 0;
    let chunkIdx = 0;
    let off = this.headOffset;
    while (copied < 4) {
      const c = this.chunks[chunkIdx]!;
      const avail = c.length - off;
      const take = Math.min(avail, 4 - copied);
      c.copy(this.headerScratch, copied, off, off + take);
      copied += take;
      chunkIdx += 1;
      off = 0;
    }
    return this.headerScratch.readUInt32LE(0);
  }

  private consume(n: number): Buffer {
    const first = this.chunks[0]!;
    const firstAvail = first.length - this.headOffset;
    if (firstAvail >= n) {
      const out = first.subarray(this.headOffset, this.headOffset + n);
      this.headOffset += n;
      this.totalBytes -= n;
      if (this.headOffset === first.length) {
        this.chunks.shift();
        this.headOffset = 0;
      }
      return out;
    }

    const out = Buffer.allocUnsafe(n);
    let copied = 0;
    while (copied < n) {
      const head = this.chunks[0]!;
      const avail = head.length - this.headOffset;
      const take = Math.min(avail, n - copied);
      head.copy(out, copied, this.headOffset, this.headOffset + take);
      copied += take;
      this.totalBytes -= take;
      this.headOffset += take;
      if (this.headOffset === head.length) {
        this.chunks.shift();
        this.headOffset = 0;
      }
    }
    return out;
  }

  private detachSmallTail(): void {
    if (this.chunks.length !== 1 || this.totalBytes === 0 || this.totalBytes > TAIL_DETACH_MAX_BYTES) {
      return;
    }
    const only = this.chunks[0]!;
    if (only.buffer.byteLength >= TAIL_DETACH_PARENT_MIN_BYTES) {
      this.chunks[0] = Buffer.from(only.subarray(this.headOffset));
      this.headOffset = 0;
    }
  }

  push(chunk: Buffer): unknown[] {
    if (chunk.length > 0) {
      this.chunks.push(chunk);
      this.totalBytes += chunk.length;
    }
    const messages: unknown[] = [];

    while (this.totalBytes >= 4) {
      const length = this.peekUInt32LE();
      if (length > this.maxFrameBytes) {
        this.reset();
        throw new Error(`Inbound frame length ${length} exceeds max ${this.maxFrameBytes}`);
      }
      if (this.totalBytes < 4 + length) {
        break;
      }
      this.consume(4);
      const bodyBuf = this.consume(length);
      messages.push(JSON.parse(bodyBuf.toString('utf8')));
    }

    this.detachSmallTail();
    return messages;
  }
}

function isLane0ControlFrame(frame: HostOutboundMessage, encodedBytes: number): boolean {
  if ('kind' in frame) {
    if (frame.kind === 'chunk') return false;
    const t = frame.event.type;
    return t === 'run_queued' || t === 'run_started' || t === 'permission_request' || t === 'done' || t === 'error';
  }
  return encodedBytes <= LANE0_MAX_RESPONSE_BYTES;
}

interface Lane1StreamQueue {
  frames: Buffer[];
  deficit: number;
}

/**
 * Backpressure-aware Two-Lane Priority + Deficit Round-Robin (DRR) outbound frame writer.
 * - Lane 0 (Control Priority): `ping`, `health`, `run.cancel`, `origin.revoke`, `run_queued`,
 *   `run_started`, `permission_request`, `done`, `error`, and short RPC responses bypass other
 *   streams' bulk queues while preserving FIFO ordering behind any queued Lane 1 frames for the same `id`.
 * - Lane 1 (Stream DRR): drains active `id` queues in 32 KiB round-robin quanta so large
 *   multi-chunk outputs never starve sibling token streams.
 */
export class NativeOutboundWriter {
  private readonly controlQueue: Buffer[] = [];
  private readonly streamQueues = new Map<string, Lane1StreamQueue>();
  private readonly roundRobinIds: string[] = [];
  private rrIndex = 0;
  private flushing = false;
  private closed = false;
  private drainWaiters: Array<() => void> = [];
  private readonly quantumBytes: number;
  private _drainCount = 0;

  constructor(
    private readonly stream: NodeJS.WritableStream,
    options?: { quantumBytes?: number },
  ) {
    this.quantumBytes = Math.max(256, options?.quantumBytes ?? DRR_QUANTUM_BYTES);
  }

  get drainCount(): number {
    return this._drainCount;
  }

  private enqueueLane1(id: string, buf: Buffer): void {
    let q = this.streamQueues.get(id);
    if (!q) {
      q = { frames: [], deficit: 0 };
      this.streamQueues.set(id, q);
      this.roundRobinIds.push(id);
    }
    q.frames.push(buf);
  }

  write(id: string, message: HostOutboundMessage): void {
    if (this.closed) return;
    const frames = splitOutboundMessage(id, message);
    for (const frame of frames) {
      const encoded = encodeFrame(frame);
      // Preserve strict per-stream ordering if this id already has pending Lane 1 frames.
      if (isLane0ControlFrame(frame, encoded.byteLength) && !this.streamQueues.has(id)) {
        this.controlQueue.push(encoded);
      } else {
        this.enqueueLane1(id, encoded);
      }
    }
    this.pump();
  }

  private dequeueNextFrame(): Buffer | null {
    if (this.controlQueue.length > 0) {
      return this.controlQueue.shift()!;
    }

    while (this.roundRobinIds.length > 0) {
      if (this.rrIndex >= this.roundRobinIds.length) {
        this.rrIndex = 0;
      }
      const id = this.roundRobinIds[this.rrIndex]!;
      const q = this.streamQueues.get(id);
      if (!q || q.frames.length === 0) {
        this.streamQueues.delete(id);
        this.roundRobinIds.splice(this.rrIndex, 1);
        continue;
      }

      if (q.deficit <= 0) {
        // When only one stream remains, grant positive credit immediately to avoid empty spins.
        q.deficit = this.roundRobinIds.length === 1 ? this.quantumBytes : q.deficit + this.quantumBytes;
        if (q.deficit <= 0) {
          this.rrIndex = (this.rrIndex + 1) % this.roundRobinIds.length;
          continue;
        }
      }

      const buf = q.frames.shift()!;
      q.deficit -= buf.byteLength;

      if (q.frames.length === 0) {
        this.streamQueues.delete(id);
        this.roundRobinIds.splice(this.rrIndex, 1);
      } else if (q.deficit <= 0 || q.deficit < q.frames[0]!.byteLength) {
        this.rrIndex = (this.rrIndex + 1) % this.roundRobinIds.length;
      }
      return buf;
    }

    return null;
  }

  private hasPending(): boolean {
    return this.controlQueue.length > 0 || this.roundRobinIds.length > 0;
  }

  private pump(): void {
    if (this.flushing || this.closed) return;
    this.flushing = true;

    while (!this.closed) {
      const buf = this.dequeueNextFrame();
      if (!buf) break;
      const ok = this.stream.write(buf);
      if (!ok) {
        this._drainCount += 1;
        this.stream.once('drain', () => {
          this.flushing = false;
          this.pump();
        });
        return;
      }
    }

    this.flushing = false;
    if (!this.hasPending() && this.drainWaiters.length > 0) {
      const waiters = this.drainWaiters;
      this.drainWaiters = [];
      for (const resolve of waiters) resolve();
    }
  }

  flush(): Promise<void> {
    if (this.closed || (!this.hasPending() && !this.flushing)) {
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      this.drainWaiters.push(resolve);
    });
  }

  close(): void {
    this.closed = true;
    this.controlQueue.length = 0;
    this.streamQueues.clear();
    this.roundRobinIds.length = 0;
    this.rrIndex = 0;
    const waiters = this.drainWaiters;
    this.drainWaiters = [];
    for (const resolve of waiters) resolve();
  }
}

export function writeNativeMessage(
  stream: NodeJS.WritableStream,
  id: string,
  message: HostOutboundMessage,
): void {
  const frames = splitOutboundMessage(id, message);
  for (const frame of frames) {
    stream.write(encodeFrame(frame));
  }
}
