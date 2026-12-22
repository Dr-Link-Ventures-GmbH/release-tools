// src/train/validator.js — Validation after going live (validateMode "after"): the detached validator, its local locks and the automatic rollback.
// Part of the release train (src/cli/train-release.js); history in CHANGELOG.md.
import { spawn } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import { notify } from '../core/notify.js';
import { q } from '../core/release-lock.js';
import { connectFromEnv } from '../core/ssh.js';
import { copyLocalConfig, ensureDeps, loadBootstrap } from './clone.js';
import { rollback } from './rollback.js';
import { readState, validatedPath } from './state.js';
import { dropLocalLock, GIT_TIMEOUT_MS, killTree, label, limitTimer, LOCAL, log, retry, run, runAsync, shTry, sleep, takeLocalLock, touchLocalLock, TREE } from './util.js';

// the validator runs as its own process: the CLI, started with --validate-after
const TRAIN_CLI = fileURLToPath(new URL('../cli/train-release.js', import.meta.url));

export function validateMode(b) {
  if (LOCAL) return 'before';   // the server train's unit ends with the release; nothing may outlive it
  return (process.env.RELEASE_VALIDATE_MODE || b.VALIDATE_MODE) === 'after' ? 'after' : 'before';
}
export function validateDirFor(cloneDir) {
  if (process.env.RELEASE_VALIDATE_DIR) return path.resolve(process.env.RELEASE_VALIDATE_DIR);
  return path.basename(path.dirname(cloneDir)) === '_release' ? `${cloneDir}-validate`
    : path.join(path.dirname(cloneDir), '_release', `${path.basename(cloneDir)}-validate`);
}

/** Detached validator: survives the release command (and the agent's shell) that started it. */
export function startValidator(cloneDir, target) {
  if (process.env.RELEASE_VALIDATE_INLINE === '1') return;   // tests start it themselves
  const dir = validateDirFor(cloneDir);
  fs.mkdirSync(path.dirname(dir), { recursive: true });
  const out = fs.openSync(`${dir}.log`, 'a');
  const child = spawn(process.execPath, [TRAIN_CLI, target, '--validate-after'],
    { cwd: cloneDir, detached: true, windowsHide: true, stdio: ['ignore', out, out], env: process.env });
  child.unref();
  fs.closeSync(out);
  log(`🧪 Validation runs after the release (log: ${dir}.log) — red means automatic rollback.`);
}

/** Runs cmd with its output in logFile. Resolves { code, timedOut }; after timeoutMs the whole process tree is stopped. */
export function runLogged(cmd, cwd, env, logFile, timeoutMs = 0) {
  return new Promise((resolve) => {
    const out = fs.openSync(logFile, 'w');
    let timedOut = false;
    const child = spawn(cmd, { cwd, shell: true, ...TREE, stdio: ['ignore', out, out], env: { ...process.env, ...env } });
    const timer = limitTimer(timeoutMs, () => { timedOut = true; killTree(child.pid); });
    const done = (code) => { clearTimeout(timer); try { fs.closeSync(out); } catch { /* closed */ } resolve({ code: code ?? 1, timedOut }); };
    child.on('error', () => done(1)).on('close', done);
  });
}
export const logTail = (file) => {
  try { return fs.readFileSync(file, 'utf8').replace(/\x1b\[[0-9;]*[A-Za-z]/g, '').trim().split(/\r?\n/).filter((l) => l.trim()).slice(-12).join('\n').slice(-900); }
  catch { return ''; }
};

export async function validateAfter(cloneDir, target) {
  // v0.9.7: lowest priority for the validator and everything it starts (npm install, typecheck, test suite) — a
  // release that follows right behind, and whoever works on this machine, come first (NAKPortal 20.12.2026: a build
  // next to a running validation took 13.8 s instead of 7, the whole release 42 s instead of 18)
  try { os.setPriority(process.pid, os.constants.priority.PRIORITY_LOW); } catch { /* not allowed here */ }
  const dir = validateDirFor(cloneDir);
  fs.mkdirSync(path.dirname(dir), { recursive: true });
  // one runs, at most one waits: the waiter checks whatever is live when its turn comes
  const runLock = `${dir}.running`;
  const waitLock = `${dir}.waiting`;
  if (!takeLocalLock(runLock)) {
    if (!takeLocalLock(waitLock)) { log('ℹ️  A validator is running and one is waiting — they cover this release.'); return; }
    try {
      for (const t0 = Date.now(); !takeLocalLock(runLock);) {
        if (Date.now() - t0 > 3 * 3600_000) throw new Error('Waited 3 h for the running validator.');
        touchLocalLock(waitLock);
        await sleep(3000);
      }
    } finally { dropLocalLock(waitLock); }
  }
  const beat = setInterval(() => touchLocalLock(runLock), 15_000);
  beat.unref?.();
  // what is being checked right now — for the message when this validator dies (see main())
  const what = { version: null, commit: null };
  validateAfter.current = what;
  const timeoutMs = Number(process.env.RELEASE_VALIDATE_TIMEOUT_MIN || 30) * 60_000;
  try {
    for (;;) {
      const b = { ...(await loadBootstrap(cloneDir)), target };
      const cmd = process.env.RELEASE_VALIDATE_CMD || b.VALIDATE_CMD;
      if (!cmd) return;
      let ssh = await connectFromEnv(b.ENV_FILE);
      let state, good = null;
      try {
        state = await readState(ssh, b, target);
        try { good = JSON.parse((await ssh.execCommand(`cat ${q(validatedPath(b, target))} 2>/dev/null`)).stdout); } catch { /* none yet */ }
      } finally { ssh.dispose(); }
      const live = state.commit;
      if (!live || good?.commit === live) { log(`✅ Nothing left to validate (${state.version || 'nothing'} is live).`); return; }
      what.version = state.version; what.commit = live; what.red = false;

      // the validation worktree at exactly what is live, without leftovers of the run before
      // (it shares the repository with the release clone, where a driver may run git right now → retry)
      const usable = fs.existsSync(path.join(dir, '.git')) && shTry('git rev-parse HEAD', dir) !== null;
      if (shTry(`git cat-file -e ${live}`, cloneDir) === null) await runAsync('git fetch -q origin', cloneDir, null, { timeoutMs: GIT_TIMEOUT_MS }).catch(() => {});
      if (!usable) {
        shTry('git worktree prune', cloneDir);
        fs.rmSync(dir, { recursive: true, force: true });
        await retry(() => run(`git worktree add -q -f --detach "${dir}" ${live}`, cloneDir), 'worktree add');
      } else {
        await retry(() => run(`git checkout -q -f --detach ${live}`, dir), 'checkout');
        shTry('git clean -fdq', dir);   // untracked, not ignored: node_modules and the copied config stay
      }
      copyLocalConfig(dir, cloneDir);
      await ensureDeps(dir, { message: '📦 Validation worktree: npm install' });

      const env = good?.commit ? { RELEASE_PREV_COMMIT: String(good.commit) } : {};
      const runLog = `${dir}.last.log`;
      let t0 = Date.now();
      log(`🧪 Validating ${state.version} (${live.slice(0, 7)})${good?.commit ? ` against ${good.version} (${String(good.commit).slice(0, 7)})` : ''}: ${cmd}`);
      let res = await runLogged(cmd, dir, env, runLog, timeoutMs);
      let flaky = null;
      if (res.code !== 0 && !res.timedOut) {
        // v0.10.0: one red run does not take production back — a test that wobbles under load is not a broken release
        flaky = logTail(runLog);
        try { fs.copyFileSync(runLog, `${dir}.first-red.log`); } catch { /* no log */ }
        log(`↻ ${state.version} failed (exit ${res.code}) after ${Math.round((Date.now() - t0) / 1000)}s — running the validation once more before anything is rolled back.`);
        t0 = Date.now();
        res = await runLogged(cmd, dir, env, runLog, timeoutMs);
      }
      const secs = Math.round((Date.now() - t0) / 1000);

      if (res.timedOut) {
        // no verdict: neither validated nor rolled back — a human has to look (and the next release is checked again)
        log(`⏱ ${state.version} (${live.slice(0, 7)}): validation stopped after ${Math.round(timeoutMs / 60_000)} min without a result.`);
        await notify(`🟠 ${label(cloneDir, target)}: Prüfung nach dem Livegang von ${state.version} (\`${live.slice(0, 7)}\`) lief ins Zeitlimit (${Math.round(timeoutMs / 60_000)} min, ${os.hostname()}) und wurde abgebrochen${flaky !== null ? ' — der erste Lauf war ROT' : ''}.\nDer Stand ist NICHT geprüft und bleibt live — bitte nachsehen (${runLog}).${flaky !== null ? `\n\`\`\`${flaky}\`\`\`` : ''}`);
        return;
      }

      if (res.code === 0) {
        log(`✅ ${state.version} (${live.slice(0, 7)}) passed in ${secs}s${flaky !== null ? ' (second run; the first one was red)' : ''}.`);
        if (flaky !== null) await notify(`🟡 ${label(cloneDir, target)}: Prüfung von ${state.version} (\`${live.slice(0, 7)}\`) war im ersten Lauf rot, im zweiten grün (${os.hostname()}) — kein Rollback, aber ein wackeliger Test:\n\`\`\`${flaky}\`\`\``);
        // The mark is written only while this commit is STILL live. If something else is live by now — a newer
        // release, or a rollback that has set the mark itself — this result is history: the mark must neither go
        // back to an older commit nor forward onto a state a rollback has just left. The loop looks again.
        ssh = await connectFromEnv(b.ENV_FILE);
        try {
          const p = validatedPath(b, target);
          const nowLive = (await readState(ssh, b, target)).commit;
          if (nowLive !== live) { log(`ℹ️  ${String(nowLive).slice(0, 7)} is live by now — ${state.version} is not recorded as validated.`); continue; }
          const w = await ssh.execCommand(`printf %s ${q(JSON.stringify({ commit: live, version: state.version, at: new Date().toISOString(), host: os.hostname() }))} > ${q(p + '.tmp')} && mv ${q(p + '.tmp')} ${q(p)} && echo written`);
          if (!String(w.stdout).includes('written')) throw new Error(`Could not record ${state.version} as validated on the server: ${String(w.stderr).split('\n')[0]}`);
        } finally { ssh.dispose(); }
        continue;   // something newer may be live by now
      }

      // red twice — unless something newer is live already (maybe the fix): that one is checked next
      what.red = true;   // if anything below fails, the message says that this release WAS red
      ssh = await connectFromEnv(b.ENV_FILE);
      let now; try { now = await readState(ssh, b, target); } finally { ssh.dispose(); }
      if (now.commit !== live) { log(`❌ ${state.version} failed, but ${now.version} is live by now — checking that one.`); continue; }
      const tail = logTail(runLog);
      log(`❌ ${state.version} (${live.slice(0, 7)}) failed validation twice (exit ${res.code}, second run ${secs}s).`);
      const canRoll = good?.version && good.commit !== live;
      await notify(`🔴 ${label(cloneDir, target)}: Prüfung NACH dem Livegang von ${state.version} (\`${live.slice(0, 7)}\`) ist rot, in zwei Läufen (${os.hostname()}).\n\`\`\`${tail}\`\`\`\n${canRoll ? `Rolle automatisch auf den Stand von v${good.version} zurück. Bis ein Release wieder grün ist, wird VOR dem Livegang geprüft.` : 'Kein geprüfter Stand zum Zurückrollen bekannt — bitte sofort einen Fix pushen.'}`);
      if (!canRoll) return;
      try { await rollback(cloneDir, target, good.version, { onlyIfCommit: live, reason: `validation after release (${os.hostname()})` }); }
      catch (e) {
        await notify(`🔴 ${label(cloneDir, target)}: automatisches Zurückrollen auf v${good.version} ist FEHLGESCHLAGEN — ${state.version} bleibt live.\n> ${String(e.message).slice(0, 300)}`);
        throw Object.assign(e, { notified: true });
      }
      // loop: after the rollback the live commit is the checked one again; a newer release gets its own run
    }
  } finally { clearInterval(beat); dropLocalLock(runLock); }
}
