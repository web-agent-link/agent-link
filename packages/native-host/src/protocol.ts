import {
  CHUNK_THRESHOLD_BYTES,
  MAX_INBOUND_FRAME_BYTES,
  type ChunkEnvelope,
  type HostOutboundMessage,
} from '@web-agent-link/protocol';

export function encodeFrame(payload: unknown): Buffer {
  const json = Buffer.from(JSON.stringify(payload), 'utf8');
  const header = Buffer.allocUnsafe(4);
  header.writeUInt32LE(json.length, 0);
  return Buffer.concat([header, json]);
}

export function splitOutboundMessage(id: string, message: HostOutboundMessage): HostOutboundMessage[] {
  const serialized = JSON.stringify(message);
  const byteLen = Buffer.byteLength(serialized, 'utf8');
  if (byteLen <= CHUNK_THRESHOLD_BYTES) {
    return [message];
  }

  // Split on UTF-8-safe JS string slices keeping each encoded envelope well under 1 MB.
  const maxChunkChars = Math.floor(CHUNK_THRESHOLD_BYTES * 0.75);
  const parts: string[] = [];
  for (let i = 0; i < serialized.length; i += maxChunkChars) {
    parts.push(serialized.slice(i, i + maxChunkChars));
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
  private buffer: Buffer = Buffer.alloc(0);

  constructor(private readonly maxFrameBytes = MAX_INBOUND_FRAME_BYTES) {}

  push(chunk: Buffer): unknown[] {
    this.buffer = Buffer.concat([this.buffer, chunk]);
    const messages: unknown[] = [];

    while (this.buffer.length >= 4) {
      const length = this.buffer.readUInt32LE(0);
      if (length > this.maxFrameBytes) {
        this.buffer = Buffer.alloc(0);
        throw new Error(`Inbound frame length ${length} exceeds max ${this.maxFrameBytes}`);
      }
      if (this.buffer.length < 4 + length) {
        break;
      }
      const body = this.buffer.subarray(4, 4 + length).toString('utf8');
      this.buffer = this.buffer.subarray(4 + length);
      messages.push(JSON.parse(body));
    }

    return messages;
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
