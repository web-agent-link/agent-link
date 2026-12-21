import { spawn, type ChildProcess } from 'node:child_process';
import readline from 'node:readline';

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

  const outRl = readline.createInterface({ input: child.stdout });
  const errRl = readline.createInterface({ input: child.stderr });

  outRl.on('line', (line) => spec.onStdoutLine(line));
  errRl.on('line', (line) => spec.onStderrLine(line));

  const done = new Promise<{ exitCode: number; timedOut: boolean; cancelled: boolean }>((resolve) => {
    let settled = false;
    const finish = (code: number) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      outRl.close();
      errRl.close();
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
