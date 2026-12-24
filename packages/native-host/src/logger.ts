import fs from 'node:fs';
import path from 'node:path';
import { resolveAgentlinkHome } from './security.js';

const REDACT_PATTERNS: Array<{ re: RegExp; replace: string }> = [
  { re: /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----[\s\S]*?-----END (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/g, replace: '[REDACTED_PRIVATE_KEY]' },
  { re: /\bBearer\s+(?!\$\{env:[A-Za-z_][A-Za-z0-9_]*\})[A-Za-z0-9._~+/=-]{12,}/gi, replace: 'Bearer [REDACTED]' },
  { re: /\bsk-[A-Za-z0-9_-]{16,}/g, replace: '[REDACTED_SK_KEY]' },
  { re: /\bgh[pousr]_[A-Za-z0-9_]{20,}/g, replace: '[REDACTED_GH_TOKEN]' },
  { re: /\bAKIA[0-9A-Z]{16}\b/g, replace: '[REDACTED_AWS_KEY]' },
];

export function redactLogText(input: string): string {
  let out = input;
  for (const pat of REDACT_PATTERNS) {
    out = out.replace(pat.re, pat.replace);
  }
  return out;
}

export interface RotatingLoggerOptions {
  logFile?: string;
  maxBytes?: number;
  maxFiles?: number;
  mirrorToStderr?: boolean;
}

export class RotatingLogger {
  readonly logFile: string;
  private readonly maxBytes: number;
  private readonly maxFiles: number;
  private readonly mirrorToStderr: boolean;
  private writeChain: Promise<void> = Promise.resolve();
  private currentSize: number | null = null;
  private dirEnsured = false;

  constructor(options: RotatingLoggerOptions = {}) {
    const home = resolveAgentlinkHome();
    this.logFile = options.logFile ?? path.join(home, 'logs', 'host.log');
    this.maxBytes = options.maxBytes ?? 1024 * 1024; // 1 MiB
    this.maxFiles = Math.max(2, options.maxFiles ?? 3);
    this.mirrorToStderr = options.mirrorToStderr ?? true;
  }

  private async ensureLogDir(): Promise<void> {
    if (this.dirEnsured) return;
    await fs.promises.mkdir(path.dirname(this.logFile), { recursive: true });
    this.dirEnsured = true;
  }

  private async rotateIfNeeded(incomingBytes: number): Promise<void> {
    if (this.currentSize === null) {
      try {
        const stat = await fs.promises.stat(this.logFile);
        this.currentSize = stat.size;
      } catch {
        this.currentSize = 0;
        return;
      }
    }
    if (this.currentSize + incomingBytes <= this.maxBytes) return;

    for (let i = this.maxFiles - 1; i >= 1; i--) {
      const src = i === 1 ? this.logFile : `${this.logFile}.${i - 1}`;
      const dst = `${this.logFile}.${i}`;
      try {
        await fs.promises.access(src, fs.constants.F_OK);
      } catch {
        continue;
      }
      if (i === this.maxFiles - 1) {
        await fs.promises.rm(dst, { force: true });
      }
      await fs.promises.rename(src, dst);
    }
    this.currentSize = 0;
  }

  private async appendLine(line: string): Promise<void> {
    await this.ensureLogDir();
    const bytes = Buffer.byteLength(line, 'utf8');
    await this.rotateIfNeeded(bytes);
    await fs.promises.appendFile(this.logFile, line, 'utf8');
    this.currentSize = (this.currentSize ?? 0) + bytes;
  }

  write(level: 'INFO' | 'WARN' | 'ERROR', message: string, options?: { mirrorToStderr?: boolean }): void {
    const safe = redactLogText(message);
    const line = `${new Date().toISOString()} [${level}] ${safe}\n`;

    if (options?.mirrorToStderr ?? this.mirrorToStderr) {
      process.stderr.write(`[agentlink-host] ${safe}\n`);
    }

    this.writeChain = this.writeChain
      .then(() => this.appendLine(line))
      .catch(() => {
        // Logging must never crash the host pipe.
      });
  }

  flush(): Promise<void> {
    return this.writeChain;
  }

  info(message: string): void {
    this.write('INFO', message);
  }

  warn(message: string): void {
    this.write('WARN', message);
  }

  error(message: string): void {
    this.write('ERROR', message);
  }

  metric(name: string, fields: Record<string, string | number | boolean | undefined>): void {
    const clean: Record<string, string | number | boolean> = {};
    for (const [k, v] of Object.entries(fields)) {
      if (v !== undefined) clean[k] = v;
    }
    this.write('INFO', `[METRIC] ${JSON.stringify({ metric: name, ...clean })}`, { mirrorToStderr: false });
  }
}
