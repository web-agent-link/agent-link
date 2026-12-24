import { spawn, type ChildProcess } from 'node:child_process';

export const MAX_STDIO_LINE_BYTES = 16 * 1024 * 1024; // 16 MiB
export const PERSISTENT_TEARDOWN_GRACE_MS = 1_500;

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
    child.stdin.on('error', () => {
      // Child may exit before consuming large stdin payloads (EPIPE).
    });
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

export interface PersistentSpawnSpec {
  executable: string;
  args: string[];
  cwd: string;
  env?: Record<string, string>;
  maxLineBytes?: number;
  gracefulShutdownMs?: number;
  onStdoutLine?: (line: string) => void;
  onStderrLine?: (line: string) => void;
  onOverflow?: (stream: 'stdout' | 'stderr', maxBytes: number) => void;
}

export interface PersistentProcess {
  readonly pid: number | undefined;
  readonly isExited: boolean;
  writeLine(line: string): Promise<void>;
  closeStdin(): void;
  kill(): void;
  shutdown(graceMs?: number): Promise<{ exitCode: number; signal: NodeJS.Signals | null }>;
  onStdoutLine(listener: (line: string) => void): () => void;
  onStderrLine(listener: (line: string) => void): () => void;
  readonly exited: Promise<{ exitCode: number; signal: NodeJS.Signals | null }>;
}

/**
 * Spawns a long-lived duplex stdio child process (shell: false, windowsHide: true, POSIX process group)
 * with LF-only byte-buffered line scanning, stdin backpressure handling, and graceful teardown
 * (`closeStdin()` -> grace period -> `killProcessTree()`).
 */
export function spawnPersistentProcess(spec: PersistentSpawnSpec): PersistentProcess {
  const child = spawn(spec.executable, spec.args, {
    shell: false,
    cwd: spec.cwd,
    env: { ...process.env, ...(spec.env ?? {}) },
    stdio: ['pipe', 'pipe', 'pipe'],
    detached: process.platform !== 'win32',
    windowsHide: true,
  });

  const stdoutListeners = new Set<(line: string) => void>();
  const stderrListeners = new Set<(line: string) => void>();
  if (spec.onStdoutLine) stdoutListeners.add(spec.onStdoutLine);
  if (spec.onStderrLine) stderrListeners.add(spec.onStderrLine);

  const emitStdout = (line: string) => {
    for (const fn of stdoutListeners) fn(line);
  };
  const emitStderr = (line: string) => {
    for (const fn of stderrListeners) fn(line);
  };

  let exitedFlag = false;
  let stdinClosed = false;
  let killIssued = false;
  let graceTimer: ReturnType<typeof setTimeout> | null = null;
  let shutdownPromise: Promise<{ exitCode: number; signal: NodeJS.Signals | null }> | null = null;
  let writeChain: Promise<void> = Promise.resolve();

  const maxLineBytes = spec.maxLineBytes ?? MAX_STDIO_LINE_BYTES;
  const defaultGraceMs = Math.max(0, spec.gracefulShutdownMs ?? PERSISTENT_TEARDOWN_GRACE_MS);

  const outScanner = attachLineScanner(child.stdout, emitStdout, {
    maxLineBytes,
    onOverflow: (max) => {
      if (spec.onOverflow) {
        spec.onOverflow('stdout', max);
      } else {
        emitStderr(`Dropped stdout line exceeding ${max} bytes`);
      }
    },
  });
  const errScanner = attachLineScanner(child.stderr, emitStderr, {
    maxLineBytes,
    onOverflow: (max) => {
      if (spec.onOverflow) {
        spec.onOverflow('stderr', max);
      } else {
        emitStderr(`Dropped stderr line exceeding ${max} bytes`);
      }
    },
  });

  const stdinErrorWaiters = new Set<(err: Error) => void>();
  child.stdin?.on('error', (err) => {
    for (const notify of stdinErrorWaiters) notify(err);
    stdinErrorWaiters.clear();
  });

  const exited = new Promise<{ exitCode: number; signal: NodeJS.Signals | null }>((resolve) => {
    let settled = false;
    const finish = (code: number, signal: NodeJS.Signals | null) => {
      if (settled) return;
      settled = true;
      exitedFlag = true;
      if (graceTimer) {
        clearTimeout(graceTimer);
        graceTimer = null;
      }
      outScanner.close();
      errScanner.close();
      const err = new Error(`Persistent process exited (code=${code})`);
      for (const notify of stdinErrorWaiters) notify(err);
      stdinErrorWaiters.clear();
      resolve({ exitCode: code, signal });
    };

    child.on('error', (err) => {
      emitStderr(err.message);
      finish(1, null);
    });
    child.on('close', (code, signal) => {
      finish(code ?? 1, signal ?? null);
    });
  });

  const closeStdin = () => {
    if (stdinClosed || exitedFlag) return;
    stdinClosed = true;
    try {
      child.stdin?.end();
    } catch {
      // Already closed/destroyed.
    }
  };

  const kill = () => {
    if (killIssued || exitedFlag) return;
    killIssued = true;
    if (graceTimer) {
      clearTimeout(graceTimer);
      graceTimer = null;
    }
    killProcessTree(child);
  };

  const writeOneLine = (line: string): Promise<void> => {
    if (exitedFlag) {
      return Promise.reject(new Error('Cannot write to exited persistent process'));
    }
    const stdin = child.stdin;
    if (!stdin || stdinClosed || stdin.destroyed || stdin.writableEnded) {
      return Promise.reject(new Error('Cannot write to closed persistent process stdin'));
    }
    const payload = line.endsWith('\n') ? line : `${line}\n`;

    return new Promise<void>((resolve, reject) => {
      let done = false;
      const cleanup = () => {
        stdin.off('drain', onDrain);
        stdinErrorWaiters.delete(onFail);
      };
      const onDrain = () => {
        if (done) return;
        done = true;
        cleanup();
        resolve();
      };
      const onFail = (err: Error) => {
        if (done) return;
        done = true;
        cleanup();
        reject(err);
      };

      stdinErrorWaiters.add(onFail);
      let ok = false;
      try {
        ok = stdin.write(payload, 'utf8', (err) => {
          if (err) {
            onFail(err);
          } else if (ok) {
            onDrain();
          }
        });
      } catch (err) {
        onFail(err instanceof Error ? err : new Error(String(err)));
        return;
      }

      if (!ok && !done) {
        stdin.once('drain', onDrain);
      }
    });
  };

  return {
    get pid() {
      return child.pid;
    },
    get isExited() {
      return exitedFlag;
    },
    writeLine(line: string): Promise<void> {
      const next = writeChain.then(
        () => writeOneLine(line),
        () => writeOneLine(line),
      );
      writeChain = next.then(
        () => undefined,
        () => undefined,
      );
      return next;
    },
    closeStdin,
    kill,
    shutdown(graceMs = defaultGraceMs) {
      if (exitedFlag) return exited;
      if (shutdownPromise) return shutdownPromise;

      shutdownPromise = (async () => {
        closeStdin();
        if (!exitedFlag && !killIssued) {
          graceTimer = setTimeout(() => {
            graceTimer = null;
            if (!exitedFlag) {
              kill();
            }
          }, Math.max(0, graceMs));
          graceTimer.unref?.();
        }
        return exited;
      })();

      return shutdownPromise;
    },
    onStdoutLine(listener: (line: string) => void): () => void {
      stdoutListeners.add(listener);
      return () => {
        stdoutListeners.delete(listener);
      };
    },
    onStderrLine(listener: (line: string) => void): () => void {
      stderrListeners.add(listener);
      return () => {
        stderrListeners.delete(listener);
      };
    },
    exited,
  };
}
