import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import type {
  AgentId,
  CoreEngine,
  RiskFinding,
  Scope,
  SkillBundle,
} from '@web-agent-link/protocol';
import {
  decodeBase64Strict,
  getAgentSkillPaths,
  isExecutableScriptPath,
  normalizeSafeRelativePath,
} from '@web-agent-link/core-engine';
import {
  LockfileStore,
  ORIGIN_KEY_RE,
  SESSION_KEY_RE,
  assertNoSymlinkInSubpath,
  isPathInsideRoot,
  resolveAllowedWorkspace,
  type LockedSkillRecord,
} from './security.js';

export interface SkillSyncRequest {
  bundle: SkillBundle;
  agentId?: AgentId;
  cwd?: string;
  sessionId?: string;
  allowScripts?: boolean;
}

export interface SkillSyncResult {
  record: LockedSkillRecord;
  writtenFiles: string[];
  quarantinedFiles: string[];
  findings: RiskFinding[];
}

export interface SkillRemoveRequest {
  id: string;
  scope?: Scope;
  agentId?: AgentId;
  sessionKey?: string;
}

export interface SkillManagerOptions {
  engine: CoreEngine;
  lockfile: LockfileStore;
  agentlinkHome: string;
  allowedWorkspaces: string[];
  homeDir?: string;
}

export class SkillError extends Error {
  constructor(
    public readonly code: 'PATH_REJECTED' | 'DIGEST_MISMATCH' | 'INVALID_REQUEST' | 'NOT_INSTALLED',
    message: string,
  ) {
    super(message);
    this.name = 'SkillError';
  }
}

export class SkillManager {
  private readonly homeDir: string;

  constructor(private readonly opts: SkillManagerOptions) {
    this.homeDir = opts.homeDir ?? os.homedir();
  }

  list(): LockedSkillRecord[] {
    return this.opts.lockfile.read().skills;
  }

  private resolveTargetRootAndDir(
    req: SkillSyncRequest,
    agentId: AgentId,
  ): { root: string; targetDir: string; sessionId?: string } {
    const scope = req.bundle.scope;
    const paths = getAgentSkillPaths(agentId);
    if (!paths) {
      throw new SkillError('INVALID_REQUEST', `Agent '${agentId}' does not have a mapped skills directory`);
    }

    if (scope === 'session') {
      const sessionId = req.sessionId || `s_${crypto.randomBytes(6).toString('hex')}`;
      if (!SESSION_KEY_RE.test(sessionId)) {
        throw new SkillError('INVALID_REQUEST', `Invalid sessionId '${sessionId}'`);
      }
      const root = path.join(this.opts.agentlinkHome, 'sessions');
      const targetDir = path.join(root, sessionId, 'skills', req.bundle.id);
      return { root, targetDir, sessionId };
    }

    if (scope === 'project') {
      const workspace = resolveAllowedWorkspace(req.cwd, this.opts.allowedWorkspaces);
      const root = workspace;
      const targetDir = path.join(workspace, ...paths.projectDir.split('/'), req.bundle.id);
      return { root, targetDir };
    }

    // global scope
    const relGlobal = paths.globalDir.replace(/^~[\\/]/, '');
    const root = path.resolve(this.homeDir);
    const targetDir = path.join(root, ...relGlobal.split('/'), req.bundle.id);
    return { root, targetDir };
  }

  async sync(req: SkillSyncRequest): Promise<SkillSyncResult> {
    if (!req?.bundle) {
      throw new SkillError('INVALID_REQUEST', 'Missing skill bundle');
    }

    const agentId: AgentId = req.agentId ?? 'claude';
    const validation = await this.opts.engine.validateSkillBundle(req.bundle);
    if (!validation.valid) {
      const msg = validation.errors.join('; ');
      const isDigest = validation.errors.some((e) => e.toLowerCase().includes('digest mismatch'));
      const isPath = validation.errors.some((e) => e.toLowerCase().includes('unsafe path'));
      throw new SkillError(isDigest ? 'DIGEST_MISMATCH' : isPath ? 'PATH_REJECTED' : 'INVALID_REQUEST', msg);
    }

    const computedDigest = await this.opts.engine.computeBundleDigest(req.bundle.files);
    if (req.bundle.sha256 && req.bundle.sha256.toLowerCase() !== computedDigest) {
      throw new SkillError('DIGEST_MISMATCH', 'Skill bundle digest mismatch');
    }

    let root: string;
    let targetDir: string;
    let sessionId: string | undefined;
    try {
      const resolved = this.resolveTargetRootAndDir(req, agentId);
      root = resolved.root;
      targetDir = resolved.targetDir;
      sessionId = resolved.sessionId;
    } catch (err) {
      if (err instanceof SkillError) throw err;
      throw new SkillError('PATH_REJECTED', err instanceof Error ? err.message : 'Invalid target directory');
    }

    try {
      assertNoSymlinkInSubpath(targetDir, root);
    } catch (err) {
      throw new SkillError('PATH_REJECTED', err instanceof Error ? err.message : 'Symlink path rejected');
    }

    fs.mkdirSync(path.dirname(targetDir), { recursive: true });
    const realRoot = fs.realpathSync(root);
    const realParent = fs.realpathSync(path.dirname(targetDir));
    if (!isPathInsideRoot(realParent, realRoot)) {
      throw new SkillError('PATH_REJECTED', `Target directory escapes allowed root '${root}'`);
    }

    const stageDir = `${targetDir}.stage-${process.pid}-${Date.now()}`;
    const backupDir = `${targetDir}.bak-${process.pid}-${Date.now()}`;
    const writtenFiles: string[] = [];
    const quarantinedFiles: string[] = [];

    try {
      fs.mkdirSync(stageDir, { recursive: false });
      for (const file of req.bundle.files) {
        const safeRel = normalizeSafeRelativePath(file.path);
        if (!safeRel) {
          throw new SkillError('PATH_REJECTED', `Unsafe path '${file.path}'`);
        }

        if (isExecutableScriptPath(safeRel) && !req.allowScripts) {
          quarantinedFiles.push(safeRel);
          continue;
        }

        const dest = path.join(stageDir, ...safeRel.split('/'));
        assertNoSymlinkInSubpath(dest, stageDir);
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        const bytes = decodeBase64Strict(file.contentBase64);
        fs.writeFileSync(dest, bytes, { mode: isExecutableScriptPath(safeRel) ? 0o700 : 0o644 });
        writtenFiles.push(safeRel);
      }

      // Atomic swap with rollback
      const hadExisting = fs.existsSync(targetDir);
      if (hadExisting) {
        fs.renameSync(targetDir, backupDir);
      }
      try {
        fs.renameSync(stageDir, targetDir);
      } catch (swapErr) {
        if (hadExisting && fs.existsSync(backupDir)) {
          fs.renameSync(backupDir, targetDir);
        }
        throw swapErr;
      }
      if (fs.existsSync(backupDir)) {
        fs.rmSync(backupDir, { recursive: true, force: true });
      }
    } catch (err) {
      if (fs.existsSync(stageDir)) {
        fs.rmSync(stageDir, { recursive: true, force: true });
      }
      throw err;
    }

    const record: LockedSkillRecord = {
      id: req.bundle.id,
      version: req.bundle.version,
      scope: req.bundle.scope,
      agentId,
      targetPath: targetDir,
      sha256: computedDigest,
      ...(sessionId ? { sessionId } : {}),
      quarantinedFiles,
      installedAt: new Date().toISOString(),
    };

    const lock = this.opts.lockfile.read();
    lock.skills = lock.skills.filter(
      (s) =>
        !(
          s.id === record.id &&
          s.scope === record.scope &&
          s.agentId === record.agentId &&
          (record.scope !== 'session' || s.sessionId === record.sessionId)
        ),
    );
    lock.skills.push(record);
    this.opts.lockfile.write(lock);

    return { record, writtenFiles, quarantinedFiles, findings: validation.findings };
  }

  remove(req: SkillRemoveRequest): { removed: boolean; targetPath?: string } {
    const lock = this.opts.lockfile.read();
    const idx = lock.skills.findIndex(
      (s) =>
        s.id === req.id &&
        (req.scope ? s.scope === req.scope : true) &&
        (req.agentId ? s.agentId === req.agentId : true) &&
        (req.sessionKey && s.scope === 'session' ? s.sessionId === req.sessionKey : true),
    );
    if (idx === -1) {
      throw new SkillError('NOT_INSTALLED', `Skill '${req.id}' is not managed by AgentLink`);
    }

    const rec = lock.skills[idx]!;
    if (fs.existsSync(rec.targetPath)) {
      const stat = fs.lstatSync(rec.targetPath);
      if (stat.isSymbolicLink()) {
        throw new SkillError('PATH_REJECTED', `Refusing to delete symlink '${rec.targetPath}'`);
      }
      fs.rmSync(rec.targetPath, { recursive: true, force: true });
    }

    lock.skills.splice(idx, 1);
    this.opts.lockfile.write(lock);
    return { removed: true, targetPath: rec.targetPath };
  }

  getSessionSkillsDir(sessionKey: string): string | null {
    if (!SESSION_KEY_RE.test(sessionKey)) return null;
    const dir = path.join(this.opts.agentlinkHome, 'sessions', sessionKey, 'skills');
    return fs.existsSync(dir) ? dir : null;
  }

  cleanupSessionSkills(sessionKey: string): number {
    if (!SESSION_KEY_RE.test(sessionKey)) return 0;
    const sessionDir = path.join(this.opts.agentlinkHome, 'sessions', sessionKey);
    if (fs.existsSync(sessionDir)) {
      fs.rmSync(sessionDir, { recursive: true, force: true });
    }
    const lock = this.opts.lockfile.read();
    const before = lock.skills.length;
    lock.skills = lock.skills.filter((s) => s.sessionId !== sessionKey);
    if (lock.skills.length !== before) {
      this.opts.lockfile.write(lock);
    }
    return before - lock.skills.length;
  }

  cleanupOriginSkills(originKey: string): number {
    if (!ORIGIN_KEY_RE.test(originKey)) return 0;
    const prefix = `${originKey}__`;
    const sessionsRoot = path.join(this.opts.agentlinkHome, 'sessions');
    if (fs.existsSync(sessionsRoot)) {
      for (const entry of fs.readdirSync(sessionsRoot, { withFileTypes: true })) {
        if (!entry.isDirectory() || !entry.name.startsWith(prefix)) continue;
        try {
          fs.rmSync(path.join(sessionsRoot, entry.name), { recursive: true, force: true });
        } catch {
          // Ignore transient cleanup failures.
        }
      }
    }
    const lock = this.opts.lockfile.read();
    const before = lock.skills.length;
    lock.skills = lock.skills.filter((s) => !(s.sessionId && s.sessionId.startsWith(prefix)));
    if (lock.skills.length !== before) {
      this.opts.lockfile.write(lock);
    }
    return before - lock.skills.length;
  }
}
