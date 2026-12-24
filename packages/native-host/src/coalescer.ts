import type { HostOutboundMessage } from '@web-agent-link/protocol';

export const DEFAULT_DELTA_COALESCE_MS = 16;
export const DEFAULT_DELTA_EARLY_FLUSH_BYTES = 16 * 1024; // 16 KiB

export interface DeltaCoalescerOptions {
  coalesceMs?: number;
  earlyFlushBytes?: number;
  now?: () => number;
  send: (id: string, message: HostOutboundMessage) => void;
}

interface StreamBuffer {
  kind: 'delta' | 'thinking' | null;
  text: string;
  bytes: number;
  lastFlushAt: number;
  timer: ReturnType<typeof setTimeout> | null;
}

/**
 * Leading-edge immediate (0ms TTFT) + frame-aligned trailing delta/thinking coalescer.
 * - First token on an idle stream flushes synchronously in 0ms.
 * - Subsequent burst tokens within `coalesceMs` coalesce into a single event, flushing
 *   early at `earlyFlushBytes` (16 KiB) or synchronously before any structural event
 *   or final ResponseEnvelope.
 */
export class DeltaCoalescer {
  readonly coalesceMs: number;
  readonly earlyFlushBytes: number;
  private readonly now: () => number;
  private readonly send: (id: string, message: HostOutboundMessage) => void;
  private readonly streams = new Map<string, StreamBuffer>();

  constructor(options: DeltaCoalescerOptions) {
    const rawMs = options.coalesceMs ?? DEFAULT_DELTA_COALESCE_MS;
    this.coalesceMs = Number.isFinite(rawMs) ? Math.max(0, Math.min(100, Math.floor(rawMs))) : DEFAULT_DELTA_COALESCE_MS;
    this.earlyFlushBytes = Math.max(1024, options.earlyFlushBytes ?? DEFAULT_DELTA_EARLY_FLUSH_BYTES);
    this.now = options.now ?? Date.now;
    this.send = options.send;
  }

  get pendingStreamCount(): number {
    let count = 0;
    for (const s of this.streams.values()) {
      if (s.bytes > 0) count += 1;
    }
    return count;
  }

  private getOrCreate(id: string): StreamBuffer {
    let buf = this.streams.get(id);
    if (!buf) {
      buf = { kind: null, text: '', bytes: 0, lastFlushAt: -Infinity, timer: null };
      this.streams.set(id, buf);
    }
    return buf;
  }

  private flushBuffer(id: string, buf: StreamBuffer): void {
    if (buf.timer) {
      clearTimeout(buf.timer);
      buf.timer = null;
    }
    if (buf.kind === null || buf.bytes === 0) return;

    const kind = buf.kind;
    const text = buf.text;
    buf.kind = null;
    buf.text = '';
    buf.bytes = 0;
    buf.lastFlushAt = this.now();

    this.send(id, { id, kind: 'event', event: { type: kind, text } });
  }

  emit(id: string, message: HostOutboundMessage): void {
    if (this.coalesceMs <= 0) {
      this.send(id, message);
      return;
    }

    if ('kind' in message && message.kind === 'event') {
      const ev = message.event;
      if (ev.type === 'delta' || ev.type === 'thinking') {
        const buf = this.getOrCreate(id);
        const now = this.now();
        const textBytes = Buffer.byteLength(ev.text, 'utf8');

        // Switching between delta and thinking must preserve exact ordering.
        if (buf.kind !== null && buf.kind !== ev.type) {
          this.flushBuffer(id, buf);
        }

        // Leading-edge immediate flush (0ms TTFT) when stream has been idle >= coalesceMs.
        if (buf.bytes === 0 && !buf.timer && now - buf.lastFlushAt >= this.coalesceMs) {
          buf.lastFlushAt = now;
          this.send(id, message);
          return;
        }

        buf.kind = ev.type;
        buf.text += ev.text;
        buf.bytes += textBytes;

        if (buf.bytes >= this.earlyFlushBytes) {
          this.flushBuffer(id, buf);
          return;
        }

        if (!buf.timer) {
          const remaining = Math.max(1, this.coalesceMs - (now - buf.lastFlushAt));
          buf.timer = setTimeout(() => {
            buf.timer = null;
            this.flushBuffer(id, buf);
          }, remaining);
          buf.timer.unref?.();
        }
        return;
      }

      // Structural event: flush any buffered text synchronously first.
      const buf = this.streams.get(id);
      if (buf) this.flushBuffer(id, buf);
      this.send(id, message);
      return;
    }

    // Final ResponseEnvelope (or non-event frame): flush synchronously and release stream state.
    const buf = this.streams.get(id);
    if (buf) {
      this.flushBuffer(id, buf);
      if (!('kind' in message)) {
        this.streams.delete(id);
      }
    }
    this.send(id, message);
  }

  flush(id?: string): void {
    if (id !== undefined) {
      const buf = this.streams.get(id);
      if (buf) this.flushBuffer(id, buf);
      return;
    }
    for (const [streamId, buf] of this.streams.entries()) {
      this.flushBuffer(streamId, buf);
    }
  }

  clear(): void {
    for (const buf of this.streams.values()) {
      if (buf.timer) clearTimeout(buf.timer);
    }
    this.streams.clear();
  }
}
