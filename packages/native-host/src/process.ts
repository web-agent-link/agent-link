import { spawn, type ChildProcess } from 'node:child_process';

export const MAX_STDIO_LINE_BYTES = 16 * 1024 * 1024; // 16 MiB

export interface SpawnSpec {
  executable: string;
  args: string[];
  cwd: string;
  stdinText?: string;
  env?: Record<string, string>;
  timeoutMs: number;
  onStdoutLine: (line: string) => void;
  onStderrLine: (line: string) => void;
}

export interface RunningProcess {
  pid: number | undefined;
  cancel: () => void;
  done: Promise<{ exitCode: number; timedOut: boolean; cancelled: boolean }>;
}

function decodeLineBuffer(buf: Buffer): string {
  const end = buf.length > 0 && buf[buf.length - 1] === 0x0d ? buf.length - 1 : buf.length;
  return end === 0 ? '' : buf.toString('utf8', 0, end);
}

/**
 * Splits a readable byte stream strictly on LF (0x0A), trimming an optional trailing CR (0x0D).
 * Unlike Node's `readline`, Unicode U+2028/U+2029 inside valid NDJSON strings are never split.
 */
export function attachLineScanner(
  stream: NodeJS.ReadableStream,
  onLine: (line: string) => void,
  options?: { maxLineBytes?: number; onOverflow?: (maxBytes: number) => void },
): { close: () => void } {
  const maxLineBytes = options?.maxLineBytes ?? MAX_STDIO_LINE_BYTES;
  let pending: Buffer[] = [];
  let pendingBytes = 0;
  let droppingOversized = false;
  let closed = false;

  const flushPendingAsLine = () => {
    if (pendingBytes === 0 && pending.length === 0) {
      onLine('');
      return;
    }
    const combined = pending.length === 1 ? pending[0]! : Buffer.concat(pending, pendingBytes);
    pending = [];
    pendingBytes = 0;
    onLine(decodeLineBuffer(combined));
  };

  const onData = (raw: Buffer | string) => {
    if (closed) return;
    const chunk = typeof raw === 'string' ? Buffer.from(raw, 'utf8') : raw;
    let offset = 0;

    while (offset < chunk.length) {
      const nlIdx = chunk.indexOf(0x0a, offset);
      if (nlIdx === -1) {
        if (!droppingOversized) {
          const tail = chunk.subarray(offset);
          if (pendingBytes + tail.length > maxLineBytes) {
            pending = [];
            pendingBytes = 0;
            droppingOversized = true;
            options?.onOverflow?.(maxLineBytes);
          } else {
            pending.push(Buffer.from(tail));
            pendingBytes += tail.length;
          }
        }
        return;
      }

      if (droppingOversized) {
        droppingOversized = false;
        offset = nlIdx + 1;
        continue;
      }

      const slice = chunk.subarray(offset, nlIdx);
      if (pendingBytes === 0) {
        if (slice.length > maxLineBytes) {
          options?.onOverflow?.(maxLineBytes);
        } else {
          onLine(decodeLineBuffer(slice));
        }
      } else if (pendingBytes + slice.length > maxLineBytes) {
        pending = [];
        pendingBytes = 0;
        options?.onOverflow?.(maxLineBytes);
      } else {
        if (slice.length > 0) {
          pending.push(Buffer.from(slice));
          pendingBytes += slice.length;
        }
        flushPendingAsLine();
      }
      offset = nlIdx + 1;
    }
  };

  const onEnd = () => {
    if (closed) return;
    if (!droppingOversized && pendingBytes > 0) {
      flushPendingAsLine();
    }
    close();
  };

  const close = () => {
    if (closed) return;
    closed = true;
    pending = [];
    pendingBytes = 0;
    stream.off('data', onData);
    stream.off('end', onEnd);
  };

  stream.on('data', onData);
  stream.on('end', onEnd);
  return { close };
}

export function killProcessTree(child: ChildProcess): void {
  const pid = child.pid;
  if (!pid || child.killed) return;
  try {
    if (process.platform === 'win32') {
      spawn('taskkill', ['/T', '/F', '/PID', String(pid)], {
        shell: false,
        stdio: 'ignore',
        windowsHide: true,
      });
    } else {
      try {
        process.kill(-pid, 'SIGTERM');
      } catch {
        child.kill('SIGTERM');
      }
      setTimeout(() => {
        try {
          process.kill(-pid, 'SIGKILL');
        } catch {
          // Already exited.
        }
      }, 2000).unref();
    }
  } catch {
    // Ignore errors when process already exited.
  }
}

export function spawnSafeProcess(spec: SpawnSpec): RunningProcess {
  const child = spawn(spec.executable, spec.args, {
    shell: false,
    cwd: spec.cwd,
    env: { ...process.env, ...(spec.env ?? {}) },
    stdio: ['pipe', 'pipe', 'pipe'],
    detached: process.platform !== 'win32',
    windowsHide: true,
  });

  let cancelled = false;
  let timedOut = false;

  const timer = setTimeout(() => {
    timedOut = true;
    killProcessTree(child);
  }, spec.timeoutMs);
  timer.unref();

  if (spec.stdinText !== undefined && child.stdin) {
    child.stdin.write(spec.stdinText, 'utf8');
    child.stdin.end();
  } else if (child.stdin) {
    child.stdin.end();
  }

  const outScanner = attachLineScanner(child.stdout, (line) => spec.onStdoutLine(line), {
    onOverflow: (maxBytes) => spec.onStderrLine(`Dropped stdout line exceeding ${maxBytes} bytes`),
  });
  const errScanner = attachLineScanner(child.stderr, (line) => spec.onStderrLine(line), {
    onOverflow: (maxBytes) => spec.onStderrLine(`Dropped stderr line exceeding ${maxBytes} bytes`),
  });

  const done = new Promise<{ exitCode: number; timedOut: boolean; cancelled: boolean }>((resolve) => {
    let settled = false;
    const finish = (code: number) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      outScanner.close();
      errScanner.close();
      resolve({ exitCode: code, timedOut, cancelled });
    };

    child.on('error', (err) => {
      spec.onStderrLine(err.message);
      finish(1);
    });
    child.on('close', (code) => {
      finish(code ?? 1);
    });
  });

  return {
    pid: child.pid,
    cancel: () => {
      if (cancelled) return;
      cancelled = true;
      killProcessTree(child);
    },
    done,
  };
}
