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

  constructor(options: RotatingLoggerOptions = {}) {
    const home = resolveAgentlinkHome();
    this.logFile = options.logFile ?? path.join(home, 'logs', 'host.log');
    this.maxBytes = options.maxBytes ?? 1024 * 1024; // 1 MiB
    this.maxFiles = Math.max(2, options.maxFiles ?? 3);
    this.mirrorToStderr = options.mirrorToStderr ?? true;
  }

  private rotateIfNeeded(incomingBytes: number): void {
    if (!fs.existsSync(this.logFile)) return;
    const size = fs.statSync(this.logFile).size;
    if (size + incomingBytes <= this.maxBytes) return;

    for (let i = this.maxFiles - 1; i >= 1; i--) {
      const src = i === 1 ? this.logFile : `${this.logFile}.${i - 1}`;
      const dst = `${this.logFile}.${i}`;
      if (fs.existsSync(src)) {
        if (i === this.maxFiles - 1 && fs.existsSync(dst)) {
          fs.rmSync(dst, { force: true });
        }
        fs.renameSync(src, dst);
      }
    }
  }

  write(level: 'INFO' | 'WARN' | 'ERROR', message: string): void {
    const safe = redactLogText(message);
    const line = `${new Date().toISOString()} [${level}] ${safe}\n`;

    if (this.mirrorToStderr) {
      process.stderr.write(`[agentlink-host] ${safe}\n`);
    }

    try {
      fs.mkdirSync(path.dirname(this.logFile), { recursive: true });
      this.rotateIfNeeded(Buffer.byteLength(line, 'utf8'));
      fs.appendFileSync(this.logFile, line, 'utf8');
    } catch {
      // Logging must never crash the host pipe.
    }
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
}
