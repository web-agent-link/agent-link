import { isResponseEnvelope, isStreamEventEnvelope } from '@web-agent-link/protocol';

/**
 * Estimates serialized JSON UTF-8 byte length without allocating a full JSON string copy.
 * Stops walking as soon as the running total exceeds `limitBytes`.
 */
export function estimateJsonByteLength(value: unknown, limitBytes: number): number {
  let bytes = 0;
  const seen = new WeakSet<object>();

  const add = (n: number): boolean => {
    bytes += n;
    return bytes > limitBytes;
  };

  const visitString = (str: string): boolean => {
    if (add(2)) return true; // quotes
    for (let i = 0; i < str.length; i++) {
      const code = str.charCodeAt(i);
      if (code === 0x22 || code === 0x5c || code === 0x08 || code === 0x0c || code === 0x0a || code === 0x0d || code === 0x09) {
        if (add(2)) return true;
      } else if (code < 0x20) {
        if (add(6)) return true; // \u00XX
      } else if (code < 0x80) {
        if (add(1)) return true;
      } else if (code < 0x800) {
        if (add(2)) return true;
      } else if (code >= 0xd800 && code <= 0xdbff && i + 1 < str.length) {
        const next = str.charCodeAt(i + 1);
        if (next >= 0xdc00 && next <= 0xdfff) {
          i += 1;
          if (add(4)) return true;
        } else {
          if (add(6)) return true;
        }
      } else if (code >= 0xdc00 && code <= 0xdfff) {
        if (add(6)) return true;
      } else {
        if (add(3)) return true;
      }
    }
    return false;
  };

  const visit = (val: unknown): boolean => {
    if (val === null || val === undefined) return add(4);
    const t = typeof val;
    if (t === 'string') return visitString(val as string);
    if (t === 'boolean') return add(val ? 4 : 5);
    if (t === 'number') return add(Number.isFinite(val) ? String(val).length : 4);
    if (t !== 'object') return false;

    const obj = val as object;
    if (seen.has(obj)) return add(4);
    seen.add(obj);

    if (Array.isArray(obj)) {
      if (add(2)) return true; // []
      for (let i = 0; i < obj.length; i++) {
        if (i > 0 && add(1)) return true; // ,
        if (visit(obj[i])) return true;
      }
      return false;
    }

    if (add(2)) return true; // {}
    let first = true;
    for (const [k, v] of Object.entries(obj)) {
      if (v === undefined || typeof v === 'function' || typeof v === 'symbol') continue;
      if (!first && add(1)) return true; // ,
      first = false;
      if (visitString(k)) return true;
      if (add(1)) return true; // :
      if (visit(v)) return true;
    }
    return false;
  };

  visit(value);
  return bytes;
}

/**
 * Tracks per-request in-flight state and active runIds inside the content script so
 * parallel runs in one tab never wipe each other's cancellation state and SW disconnects
 * reject every pending promise cleanly instead of hanging forever.
 */
export class ContentRunTracker {
  private readonly activeRunsByReqId = new Map<string, string>();
  private readonly inFlightReqIds = new Set<string>();

  trackRequest(reqId: string): void {
    this.inFlightReqIds.add(reqId);
  }

  untrackRequest(reqId: string): void {
    this.inFlightReqIds.delete(reqId);
    this.activeRunsByReqId.delete(reqId);
  }

  observeInbound(msg: unknown): void {
    if (isStreamEventEnvelope(msg)) {
      if (msg.event.type === 'run_queued' || msg.event.type === 'run_started') {
        this.activeRunsByReqId.set(msg.id, msg.event.runId);
      } else if (msg.event.type === 'done') {
        this.activeRunsByReqId.delete(msg.id);
      }
      return;
    }
    if (isResponseEnvelope(msg)) {
      this.activeRunsByReqId.delete(msg.id);
      this.inFlightReqIds.delete(msg.id);
    }
  }

  activeRunIds(): string[] {
    return Array.from(this.activeRunsByReqId.values());
  }

  drainOnDisconnect(): string[] {
    const pending = Array.from(this.inFlightReqIds);
    this.inFlightReqIds.clear();
    this.activeRunsByReqId.clear();
    return pending;
  }

  clear(): void {
    this.inFlightReqIds.clear();
    this.activeRunsByReqId.clear();
  }
}
