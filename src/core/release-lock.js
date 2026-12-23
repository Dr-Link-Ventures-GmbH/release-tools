// src/core/release-lock.js — one release per project and target at a time, across machines (v0.6.0, heartbeat v0.7.0).
//
// Several agents release the same project from different machines (notebook, NUC). A local lock file cannot see
// the others, the server can: the lock is a directory next to the deploy target, created with an atomic `mkdir`
// (`<remoteBasePath>/.release-lock-<target>`), holding owner.json (host, user, pid, time). Whoever finds it waits
// and retries.
//
// Staleness: since v0.7.0 the holder touches the lock dir every 20 s (heartbeat, marked in owner.json). Such a lock
// is dead once it has not been touched for RELEASE_LOCK_HEARTBEAT_STALE_MIN (default 3) — a killed agent (tool
// timeout, Ctrl+C) no longer blocks the project for half an hour, and a long build is never mistaken for a dead one.
// Locks of older tool versions (no heartbeat) keep the old rule: dead after RELEASE_LOCK_STALE_MIN (default 30).
import os from 'os';
import crypto from 'crypto';
import { connectFromEnv } from './ssh.js';

const POLL_MS = 10_000;
// RELEASE_LOCK_HEARTBEAT_SEC: for tests only (a short heartbeat with a short stale limit)
const HEARTBEAT_MS = Number(process.env.RELEASE_LOCK_HEARTBEAT_SEC || 20) * 1000;

export const q = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;

export function lockDir(REMOTE_BASE_PATH, target) {
  return `${REMOTE_BASE_PATH.replace(/\/+$/, '')}/.release-lock-${target}`;
}

/**
 * One attempt. Resolves to { lock } when acquired, or { held, age } when someone else holds it.
 * A dead lock is broken and retried within the same call. `ssh` stays owned by the caller until a lock is
 * returned; the lock then owns it (lock.release() disposes it).
 *
 * v0.10.0 — the lock is OWNED, not just held:
 *   - owner.json carries a random token; heartbeat, release and the ownership test all ask for that token, so a
 *     driver whose lock was taken over can neither keep the new owner's lock alive nor remove it;
 *   - lock.stillMine() and lock.guard (a shell test for the deploy's swap command) let the driver make sure, right
 *     before anything goes live, that it still owns the lock (notebook lid closed mid-build, a build that blocked
 *     the heartbeat, …);
 *   - a dead lock is judged and broken in ONE remote command (age and limit computed on the server, the directory
 *     moved away atomically): two waiters can no longer both "break" it, the second taking the first one's fresh
 *     lock with it.
 * The heartbeat needs a running event loop: the train runs its long commands (fetch, npm install, build) with
 * spawn, not execSync, since the same version.
 */
export async function tryAcquireReleaseLock(ssh, { REMOTE_BASE_PATH, target, log = console.log }) {
  const staleMin = Number(process.env.RELEASE_LOCK_STALE_MIN || 30);
  const hbStaleMin = Number(process.env.RELEASE_LOCK_HEARTBEAT_STALE_MIN || 3);
  const dir = lockDir(REMOTE_BASE_PATH, target);
  const token = crypto.randomBytes(12).toString('hex');
  const owner = { host: os.hostname(), user: os.userInfo().username, pid: process.pid, cwd: process.cwd(),
                  startedAt: new Date().toISOString(), heartbeat: true, token };
  const ownerFile = `${dir}/owner.json`;
  const mine = `grep -qF ${q(token)} ${q(ownerFile)} 2>/dev/null`;
  for (let i = 0; i < 3; i++) {
    const r = await ssh.execCommand(
      `d=${q(dir)}; if mkdir "$d" 2>/dev/null; then printf %s ${q(JSON.stringify(owner))} > "$d/owner.json" && echo LOCKED; else ` +
      `age=$(( $(date +%s) - $(stat -c %Y "$d" 2>/dev/null || date +%s) )); ` +
      `if grep -q '"heartbeat":true' "$d/owner.json" 2>/dev/null; then lim=${Math.round(hbStaleMin * 60)}; else lim=${Math.round(staleMin * 60)}; fi; ` +
      `if [ "$age" -gt "$lim" ]; then echo BROKEN; else echo HELD; fi; cat "$d/owner.json" 2>/dev/null; echo; echo AGE $age; ` +
      `if [ "$age" -gt "$lim" ]; then t="$d.dead-$$"; mv "$d" "$t" 2>/dev/null && rm -rf "$t"; fi; fi`);
    if (r.stdout.startsWith('LOCKED')) {
      // v0.11.1: one heartbeat at a time — on a stalled connection they used to pile up every 20 s (each waiting
      // for a channel, Node warned about 11 error listeners on the connection, 23.12.2026)
      let beating = false;
      const timer = setInterval(() => {
        if (beating) return;
        beating = true;
        ssh.execCommand(`${mine} && touch ${q(dir)}`).catch(() => {}).finally(() => { beating = false; });
      }, HEARTBEAT_MS);
      timer.unref?.();
      log(`🔒 Release lock ${dir} acquired.`);
      return {
        lock: {
          dir,
          token,
          /** shell test, exit 0 while this process owns the lock — for the command that makes a release live */
          guard: `grep -qF ${q(token)} ${q(ownerFile)}`,
          async stillMine() {
            try { return (await ssh.execCommand(`${mine} && echo MINE`)).stdout.includes('MINE'); } catch { return false; }
          },
          async release() {
            clearInterval(timer);
            try {
              await ssh.execCommand(`${mine} && rm -rf ${q(dir)}`);
              log('🔓 Release lock released.');
            } finally { ssh.dispose(); }
          },
        },
      };
    }
    const age = Number((r.stdout.match(/AGE (\d+)/) || [])[1] || 0);
    const held = (r.stdout.split('\n')[1] || '').trim().replace(/"token":"[0-9a-f]+",?/, '') || 'unknown owner';
    if (r.stdout.startsWith('BROKEN')) {
      log(`🧹 Broke a dead release lock (${age}s without a sign of life): ${held}`);
      continue;
    }
    return { held, age };
  }
  return { held: 'lock flapping', age: 0 };
}

/** Blocking acquire (used by release.js): waits up to RELEASE_LOCK_MAX_WAIT_MIN (default 60). */
export async function acquireReleaseLock({ ENV_FILE, REMOTE_BASE_PATH, target, log = console.log }) {
  const maxWaitMin = Number(process.env.RELEASE_LOCK_MAX_WAIT_MIN || 60);
  const ssh = await connectFromEnv(ENV_FILE);
  const start = Date.now();
  try {
    for (;;) {
      const r = await tryAcquireReleaseLock(ssh, { REMOTE_BASE_PATH, target, log });
      if (r.lock) return r.lock;
      if (Date.now() - start > maxWaitMin * 60_000) {
        throw new Error(`Timed out after ${maxWaitMin} min waiting for the release lock, held by ${r.held}`);
      }
      log(`⏳ Another release is running (${r.held}, ${r.age}s) — waiting…`);
      await new Promise((res) => setTimeout(res, POLL_MS));
    }
  } catch (e) {
    ssh.dispose();
    throw e;
  }
}

/** CalVer/semver compare: 1 if a > b, -1 if a < b, 0 if equal or not comparable. */
export function compareVersions(a, b) {
  const pa = String(a || '').split('.').map((n) => parseInt(n, 10));
  const pb = String(b || '').split('.').map((n) => parseInt(n, 10));
  if (pa.some(Number.isNaN) || pb.some(Number.isNaN)) return 0;
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] || 0) - (pb[i] || 0);
    if (d) return d > 0 ? 1 : -1;
  }
  return 0;
}

/**
 * v0.8.0: a project that releases with the train (its server carries <base>/.release-state-<target>.json) must not
 * be released or deployed the old way any more — that path writes version commits onto main and deploys whatever
 * the local checkout holds, past the train. RELEASE_LEGACY=1 overrides (emergencies only).
 */
export async function assertNotTrainProject(ssh, REMOTE_BASE_PATH, target) {
  if (process.env.RELEASE_LEGACY === '1') return;
  const state = `${REMOTE_BASE_PATH.replace(/\/+$/, '')}/.release-state-${target}.json`;
  const r = await ssh.execCommand(`test -f ${q(state)} && echo TRAIN`);
  if (r.stdout.trim() === 'TRAIN') {
    throw new Error(`This project releases with the release train (${state} exists). ` +
      `Use: npm run release:train -- ${target} --push   (NAKPortal/NAKBase: npm run release:prod -- <branch>). ` +
      'RELEASE_LEGACY=1 overrides — emergencies only.');
  }
}
