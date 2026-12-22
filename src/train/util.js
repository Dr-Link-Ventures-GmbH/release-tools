// src/train/util.js — Process helpers of the release train: git/npm calls with tracing and time limits, logging, small pure helpers.
// Part of the release train (src/cli/train-release.js); history in CHANGELOG.md.
import { execSync, spawn } from 'child_process';
import fs from 'fs';
import path from 'path';

/** "TomicFundsApp production" — the repo name from origin, for messages */
export function label(cloneDir, target) {
  const url = shTry('git config --get remote.origin.url', cloneDir) || cloneDir;
  return `*${path.basename(url).replace(/\.git$/, '')}* ${target}`;
}

export const POLL_MS = Number(process.env.RELEASE_TRAIN_POLL_MS || 10_000);

// RELEASE_TRACE=1 prints every command the train runs with its duration (where does a release spend its time?)
export const TRACE = process.env.RELEASE_TRACE === '1';
export const T0 = Date.now();
export const traced = (cmd, fn) => { if (!TRACE) return fn(); const t = Date.now(); try { return fn(); } finally { console.log(`   ⏱ +${String(t - T0).padStart(5)} ${String(Date.now() - t).padStart(5)} ms  ${cmd.slice(0, 110)}`); } };
export const sh = (cmd, cwd, env) => traced(cmd, () => execSync(cmd, { cwd, stdio: ['ignore', 'pipe', 'pipe'], env: env ? { ...process.env, ...env } : process.env })
  .toString().trim());
export const shTry = (cmd, cwd) => { try { return sh(cmd, cwd); } catch { return null; } };
export const run = (cmd, cwd, env) => traced(cmd, () => execSync(cmd, { cwd, stdio: ['ignore', 'inherit', 'inherit'], env: env ? { ...process.env, ...env } : process.env }));
export const t = () => new Date().toLocaleTimeString('de-DE');
export const log = (...a) => console.log(`[${t()}]`, ...a);
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export const GIT_TIMEOUT_MS = Number(process.env.RELEASE_GIT_TIMEOUT_SEC || 180) * 1000;
export const INSTALL_TIMEOUT_MS = Number(process.env.RELEASE_INSTALL_TIMEOUT_MIN || 30) * 60_000;
export const BUILD_TIMEOUT_MS = Number(process.env.RELEASE_BUILD_TIMEOUT_MIN || 120) * 60_000;
/** A git call that talks to the network, with a time limit (a credential prompt nobody sees must not hang a release). */
export const runNet = (cmd, cwd) => traced(cmd, () => execSync(cmd, { cwd, stdio: ['ignore', 'inherit', 'inherit'], ...(GIT_TIMEOUT_MS > 0 ? { timeout: GIT_TIMEOUT_MS } : {}) }));
/** Stops a child started with TREE (below) and everything it started. */
export function killTree(pid) {
  try {
    if (process.platform === 'win32') execSync(`taskkill /pid ${pid} /T /F`, { stdio: 'ignore', windowsHide: true });
    else process.kill(-pid, 'SIGKILL');   // the whole process group: with shell: true the work is done by grandchildren
  } catch { try { process.kill(pid, 'SIGKILL'); } catch { /* gone already */ } }
}
/** spawn options for a child that killTree can stop completely (POSIX: its own process group) */
export const TREE = process.platform === 'win32' ? { windowsHide: true } : { detached: true };
export const limitTimer = (ms, fn) => (ms > 0 ? setTimeout(fn, ms) : null);   // 0 = no limit
/** A long command WITHOUT blocking the event loop — the release lock's heartbeat has to keep running — and with a
 *  time limit (0 = none). Output goes where ours goes. */
export function runAsync(cmd, cwd, env, { timeoutMs = 0 } = {}) {
  return new Promise((resolve, reject) => {
    const t = Date.now();
    let timedOut = false;
    const child = spawn(cmd, { cwd, shell: true, ...TREE, stdio: ['ignore', 'inherit', 'inherit'], env: env ? { ...process.env, ...env } : process.env });
    const timer = limitTimer(timeoutMs, () => { timedOut = true; killTree(child.pid); });
    child.on('error', (e) => { clearTimeout(timer); reject(e); });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (TRACE) console.log(`   ⏱ +${String(t - T0).padStart(5)} ${String(Date.now() - t).padStart(5)} ms  ${cmd.slice(0, 110)}`);
      if (timedOut) reject(new Error(`Stopped after ${Math.round(timeoutMs / 1000)} s (time limit): ${cmd.slice(0, 100)}`));
      else if (code === 0) resolve();
      else reject(new Error(`Command failed (exit ${code}): ${cmd.slice(0, 160)}`));
    });
  });
}
export async function retry(fn, what, n = 4) {
  for (let i = 1; ; i++) {
    try { return fn(); } catch (e) { if (i >= n) throw e; log(`↻ ${what} failed (attempt ${i}) — retrying`); await sleep(3000 * i); }
  }
}

export function calverNext(max) {
  const now = new Date();
  const [y, m, p] = String(max || '').split('.').map((n) => parseInt(n, 10));
  if (y === now.getFullYear() && m === now.getMonth() + 1) return `${y}.${m}.${(p || 0) + 1}`;
  return `${now.getFullYear()}.${now.getMonth() + 1}.0`;
}

export function isAncestor(sha, of, cwd) {
  if (!sha || !of) return false;
  return traced(`git merge-base --is-ancestor ${String(sha).slice(0, 7)} ${String(of).slice(0, 20)}`, () => {
    try { execSync(`git merge-base --is-ancestor ${sha} ${of}`, { cwd, stdio: 'ignore' }); return true; } catch { return false; }
  });
}


export const memo = (fn) => { const m = new Map(); return (k) => { if (!m.has(k)) m.set(k, fn(k)); return m.get(k); }; };
/** <repo>/.git of the repository a checkout or worktree belongs to */
export const commonDirOf = memo((dir) => path.resolve(dir, sh('git rev-parse --git-common-dir', dir)));
export const originUrlOf = memo((dir) => shTry('git config --get remote.origin.url', dir) || 'unknown');

// RELEASE_LOCAL=1: this train runs ON the deploy server (releaseTrain.build "server", see server-train.js)
export const LOCAL = process.env.RELEASE_LOCAL === '1';

export const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };
// v0.10.0: a local lock is alive only while its owner keeps touching it — a pid alone proves nothing (after a crash
// or a reboot Windows hands the number to another process, and the lock would be held for ever)
export const LOCAL_LOCK_STALE_MS = Number(process.env.RELEASE_VALIDATE_LOCK_STALE_SEC || 300) * 1000;
/** mkdir lock with the owner's pid; a lock whose owner is gone or silent is taken over (moved away atomically). */
export function takeLocalLock(dir) {
  for (let i = 0; i < 3; i++) {
    try { fs.mkdirSync(dir); fs.writeFileSync(path.join(dir, 'pid'), String(process.pid)); return true; }
    catch {
      let pid = 0; try { pid = Number(fs.readFileSync(path.join(dir, 'pid'), 'utf8')); } catch { /* being written */ }
      let age = 0; try { age = Date.now() - fs.statSync(dir).mtimeMs; } catch { continue; }
      if (pid ? (alive(pid) && age < LOCAL_LOCK_STALE_MS) : age < 10_000) return false;
      // only one of several takers wins the rename; the others see the fresh lock on their next round. v0.11.0: what
      // was renamed is checked — if it is not the lock judged dead (another taker had replaced it a moment ago), it
      // goes back instead of being deleted, so two takers can never both hold the lock
      const dead = `${dir}.dead-${process.pid}-${Date.now()}`;
      try { fs.renameSync(dir, dead); } catch { continue; }   // somebody else took it over
      let gotPid = 0; try { gotPid = Number(fs.readFileSync(path.join(dead, 'pid'), 'utf8')); } catch { /* none */ }
      let gotAge = 0; try { gotAge = Date.now() - fs.statSync(dead).mtimeMs; } catch { /* gone */ }
      if (gotPid !== pid || (gotPid && alive(gotPid) && gotAge < LOCAL_LOCK_STALE_MS)) {
        try { fs.renameSync(dead, dir); } catch { fs.rmSync(dead, { recursive: true, force: true }); }
        return false;
      }
      fs.rmSync(dead, { recursive: true, force: true });
    }
  }
  return false;
}
export const touchLocalLock = (dir) => { try { const now = new Date(); fs.utimesSync(dir, now, now); } catch { /* gone */ } };
export const dropLocalLock = (dir) => { try { if (Number(fs.readFileSync(path.join(dir, 'pid'), 'utf8')) === process.pid) fs.rmSync(dir, { recursive: true, force: true }); } catch { /* gone */ } };
