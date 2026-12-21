import { isChunkEnvelope, type HostOutboundMessage } from '@web-agent-link/protocol';

interface PendingChunkBuffer {
  total: number;
  parts: Map<number, string>;
  bytes: number;
  updatedAt: number;
}

export class ChunkReassembler {
  private readonly buffers = new Map<string, PendingChunkBuffer>();

  constructor(
    private readonly maxBytesPerMessage = 16 * 1024 * 1024,
    private readonly ttlMs = 30_000,
  ) {}

  push(message: unknown, now = Date.now()): HostOutboundMessage | null {
    this.sweep(now);
    if (!isChunkEnvelope(message)) {
      return message as HostOutboundMessage;
    }

    let entry = this.buffers.get(message.id);
    if (!entry) {
      entry = { total: message.total, parts: new Map(), bytes: 0, updatedAt: now };
      this.buffers.set(message.id, entry);
    }

    if (entry.total !== message.total) {
      this.buffers.delete(message.id);
      throw new Error(`Chunk total mismatch for id '${message.id}'`);
    }

    if (!entry.parts.has(message.seq)) {
      entry.bytes += message.chunk.length;
      if (entry.bytes > this.maxBytesPerMessage) {
        this.buffers.delete(message.id);
        throw new Error(`Reassembled message '${message.id}' exceeds max size ${this.maxBytesPerMessage}`);
      }
      entry.parts.set(message.seq, message.chunk);
    }
    entry.updatedAt = now;

    if (entry.parts.size < entry.total) {
      return null;
    }

    let full = '';
    for (let i = 0; i < entry.total; i++) {
      const part = entry.parts.get(i);
      if (part === undefined) {
        this.buffers.delete(message.id);
        throw new Error(`Missing chunk ${i} for id '${message.id}'`);
      }
      full += part;
    }
    this.buffers.delete(message.id);
    return JSON.parse(full) as HostOutboundMessage;
  }

  sweep(now = Date.now()): void {
    for (const [id, entry] of this.buffers.entries()) {
      if (now - entry.updatedAt > this.ttlMs) {
        this.buffers.delete(id);
      }
    }
  }

  clear(): void {
    this.buffers.clear();
  }

  get pendingCount(): number {
    return this.buffers.size;
  }
}
