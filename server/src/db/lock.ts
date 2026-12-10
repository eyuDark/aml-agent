// PGlite is single-process: this lock file (containing the owning pid) stops a second process
// from opening the same data dir. A lock naming a dead pid is stale and safe to take over.
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';

export const LOCK_PATH = path.join('.data', 'server.lock');

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** True if the lock file exists and names a still-running process. */
export function hasLiveLock(lockPath: string = LOCK_PATH): boolean {
  if (!existsSync(lockPath)) return false;
  const pid = Number(readFileSync(lockPath, 'utf8').trim());
  return Number.isInteger(pid) && isAlive(pid);
}

/** Takes the lock for this process, overwriting a stale one. Throws if another process holds it. */
export function acquireLock(lockPath: string = LOCK_PATH): void {
  if (hasLiveLock(lockPath)) {
    throw new Error(`another process already holds ${lockPath} (PGlite is single-process)`);
  }
  mkdirSync(path.dirname(lockPath), { recursive: true });
  writeFileSync(lockPath, String(process.pid));
}

export function releaseLock(lockPath: string = LOCK_PATH): void {
  try {
    rmSync(lockPath);
  } catch {
    // already gone
  }
}
