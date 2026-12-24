#!/usr/bin/env node
import { NativeFrameDecoder, NativeOutboundWriter } from './protocol.js';
import { HOST_VERSION, NativeHostRouter } from './router.js';
import { RotatingLogger } from './logger.js';
import { sweepStaleSessionDirs } from './sessions.js';
import { formatDoctorReport, runDoctorReport } from './doctor.js';

async function main(): Promise<void> {
  const args = process.argv.slice(2);

  if (args.includes('--doctor')) {
    const report = await runDoctorReport(HOST_VERSION);
    if (args.includes('--json')) {
      process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    } else {
      process.stdout.write(`${formatDoctorReport(report)}\n`);
    }
    process.exit(0);
  }

  // All diagnostics go strictly to stderr / rotating log — stdout carries binary length-prefixed JSON only.
  const logger = new RotatingLogger();

  try {
    const sweep = sweepStaleSessionDirs();
    if (sweep.removedDirs.length > 0) {
      logger.info(`swept ${sweep.removedDirs.length} stale session dir(s), pruned ${sweep.prunedLockEntries} lock entry(s)`);
    }
  } catch (err) {
    logger.warn(`stale session sweep failed: ${err instanceof Error ? err.message : String(err)}`);
  }

  const outboundWriter = new NativeOutboundWriter(process.stdout);
  const router = new NativeHostRouter({
    logger,
    send(id, message) {
      outboundWriter.write(id, message);
    },
  });

  const decoder = new NativeFrameDecoder();
  const idleExitMs = Number(process.env.AGENTLINK_IDLE_EXIT_MS ?? '0');
  let idleTimer: ReturnType<typeof setTimeout> | null = null;

  function resetIdleTimer(): void {
    if (idleTimer) clearTimeout(idleTimer);
    if (idleExitMs <= 0) return;
    idleTimer = setTimeout(() => {
      if (router.activeRunCount === 0 && router.queuedRunCount === 0) {
        logger.info(`idle exit after ${idleExitMs}ms`);
        process.exit(0);
      }
      resetIdleTimer();
    }, idleExitMs);
    idleTimer.unref();
  }

  resetIdleTimer();

  let shuttingDown = false;
  const shutdown = (exitCode = 0) => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.metric('host_shutdown', { exitCode, drainCount: outboundWriter.drainCount });
    void Promise.allSettled([router.shutdown(), logger.flush(), outboundWriter.flush()]).finally(() => {
      outboundWriter.close();
      process.exit(exitCode);
    });
  };

  process.stdin.on('data', (chunk: Buffer) => {
    resetIdleTimer();
    try {
      const messages = decoder.push(chunk);
      for (const msg of messages) {
        void router.handleMessage(msg).catch((err) => {
          logger.error(`handler error: ${err instanceof Error ? err.message : String(err)}`);
        });
      }
    } catch (err) {
      logger.error(`frame decode error: ${err instanceof Error ? err.message : String(err)}`);
      shutdown(1);
    }
  });

  process.stdin.on('end', () => {
    shutdown(0);
  });

  process.on('SIGTERM', () => {
    shutdown(0);
  });

  process.on('SIGINT', () => {
    shutdown(0);
  });
}

void main();
