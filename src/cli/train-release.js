#!/usr/bin/env node
// src/cli/train-release.js — the release train: one command that brings a commit live, for any number of agents.
//
//   release-train <target> [<branch>] [--push] [--sha=<commit>] [--latest] [--rollback[=<version>]]
//
// What it does (current behaviour; the history of every rule is in CHANGELOG.md):
//   - The caller's commit goes to origin/<branch> (with <branch>/--push: rebased in its own worktree and pushed,
//     without the pre-push hook — the train is the gate itself). Then the caller waits until that commit is live.
//   - Exactly one process drives: whoever holds the lock on the deploy server (core/release-lock.js — owner token,
//     heartbeat, broken atomically when dead). The driver builds the CURRENT tip of the branch in the release clone
//     (projects/_release/<repo>, or the main checkout with releaseTrain.clone "main-checkout"), deploys it and records
//     it on the server (<base>/.release-state-<target>.json). Everybody else rides along. When the train is free, the
//     caller takes the lock first and builds its own commit while its push is still on the way (fast path).
//   - Version: CalVer YYYY.M.PATCH, from the highest tag and the live version; carried only by a release commit on
//     top of the tip that the tag points to — never by a commit on the branch.
//   - Deploy (cli/deploy.js): only changed files are uploaded, the server assembles and checks the new directory,
//     runtime data (preserveSubdirs) is moved with a way back, the swap happens only while the lock is ours.
//   - Validation (validateCmd): in parallel with the build, or with validateMode "after" after going live in its own
//     worktree (train/validator.js) — red twice means an automatic rollback, and until a release passes again the
//     validation runs in front of the deploy (the gate).
//   - A failed build of a tip is remembered; riders stop instead of rebuilding it. --rollback puts an earlier release
//     back live under a new number and blocks the bad tip until the next push.
//   - releaseTrain in package.json: clone, env, blackout (Europe/Berlin windows), busyCheck/maxBusyMin, build "server"
//     (the deploy server builds itself: cli/server-trigger.js + cli/server-train.js).
//   - SSH credentials: the project's env file, completed by this machine's helper ~/.release-tools/ssh-creds.cjs
//     (core/machine-creds.js), so that every project can be released from every machine.
//
// Modules: train/util.js (process helpers), clone.js (release clone), state.js (server state), version.js (numbers,
// tags, build.info), gates.js (blackout, busy), drive.js (the driver), rollback.js, validator.js.
// Environment switches are named RELEASE_* and documented where they are read.
//
// File name ends with "release.js" on purpose: project bootstraps load their SSH secrets only for that script name.
import { spawn } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import { notify } from '../core/notify.js';
import { compareVersions, tryAcquireReleaseLock } from '../core/release-lock.js';
import { connectFromEnv } from '../core/ssh.js';
import { cloneDirFor, ensureClone, loadBootstrap, serverMode, trainConfig, worktreeOf } from '../train/clone.js';
import { drive } from '../train/drive.js';
import { activeBlackout, fmt, gates, MAX_BUSY, parseBlackout, serverBusy } from '../train/gates.js';
import { rollback } from '../train/rollback.js';
import { readState } from '../train/state.js';
import { commonDirOf, GIT_TIMEOUT_MS, isAncestor, killTree, label, limitTimer, LOCAL, log, POLL_MS, retry, run, runNet, sh, shTry, sleep, t, TREE } from '../train/util.js';
import { validateAfter } from '../train/validator.js';
import { runServerTrain } from './server-trigger.js';


const HERE = path.dirname(fileURLToPath(import.meta.url));
const SELF_VERSION = (() => { try { return JSON.parse(fs.readFileSync(path.join(HERE, '..', '..', 'package.json'), 'utf8')).version; } catch { return null; } })();

/** v0.9.1: the caller's package.json pins a newer release-tools than the code that is running — its node_modules is
 *  stale. Running on would mean an old train (other rules, maybe a local build next to the server train). */
function assertNotStale(dir) {
  if (process.env.RELEASE_TOOLS_STALE_OK === '1' || !SELF_VERSION) return;
  let pkg; try { pkg = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')); } catch { return; }
  const spec = String({ ...pkg.dependencies, ...pkg.devDependencies }['@linkventures/release-tools'] || '');
  const pin = (spec.match(/#v(\d+\.\d+\.\d+)$/) || [])[1];
  if (!pin || compareVersions(pin, SELF_VERSION) <= 0) return;
  let where = HERE; try { where = fs.realpathSync(HERE); } catch { /* keep */ }
  const nm = where.split(/[\\/]node_modules[\\/]/)[0];
  throw new Error(`release-tools ${SELF_VERSION} is running, but package.json pins v${pin} — node_modules is stale. Run "npm install" in ${nm} (a worktree linked to the main checkout's node_modules: pull and install there), then release again.`);
}

const args = process.argv.slice(2);
const flag = (name) => args.includes(`--${name}`);
const opt = (name) => (args.find((a) => a.startsWith(`--${name}=`)) || '').split('=').slice(1).join('=') || null;

async function runTrain(agentDir, target, forcePush) {
  if (serverMode(agentDir)) return runServerTrain({ agentDir, target, forcePush, push: flag('push'), sha: opt('sha'), latest: flag('latest'), log });
  const cloneDir = cloneDirFor(agentDir);
  const inClone = path.resolve(agentDir) === path.resolve(cloneDir);
  await ensureClone(cloneDir, agentDir);
  const b = await loadBootstrap(cloneDir);
  if (!b.target) b.target = target;
  if (b.target !== target) throw new Error(`Target mismatch: ${b.target} vs ${target}`);
  if (!fs.existsSync(b.ENV_FILE)) throw new Error(`Missing ${b.ENV_FILE} in the release clone — copy it there once.`);
  const branch = b.REPO_BRANCH;

  // which commit do we wait for?
  const gitDir = inClone ? cloneDir : agentDir;   // the clone belongs to the driver; read-only use here
  // worktrees share one repository with the release clone's driver: a concurrent fetch can hit a ref lock — retry
  // v0.9.3: the first SSH connection opens while git fetches, rebases and pushes
  let early = connectFromEnv(b.ENV_FILE).catch(() => null);
  // v0.9.5: the fast path does without this fetch (about 2 s) — see below; everything else fetches first
  const pushing = !inClone && !opt('sha') && !flag('latest') && (forcePush || flag('push'));
  // HEAD and the origin ref in one call; null when the ref is not there yet
  const refs = pushing ? shTry(`git rev-parse HEAD refs/remotes/origin/${branch}`, agentDir) : null;
  const head0 = refs ? refs.split(/\s+/)[0] : null;
  const pushed0 = head0 ? isAncestor(head0, `origin/${branch}`, agentDir) : null;   // already on origin (as far as this repo knows)
  // the clone sees the agent's commits without a fetch: it is the main checkout of the same repository …
  const shared = !inClone && path.resolve(cloneDir, '.git') === commonDirOf(agentDir);
  const sees = (sha) => shared || shTry(`git cat-file -e ${sha}`, cloneDir) !== null;   // … or has the object anyway
  const fastOk = pushing && process.env.RELEASE_TRAIN_FAST !== '0' && !LOCAL && !gates.blackout.length && !gates.busyCheck
    && head0 !== null && pushed0 === false && sees(head0);
  let fetched = false;
  const fetchOnce = async () => { if (!fetched && !inClone) { await retry(() => runNet(`git fetch -q origin ${branch}`, agentDir), 'fetch'); fetched = true; } };
  if (!fastOk) await fetchOnce();
  let want = opt('sha') ? sh(`git rev-parse ${opt('sha')}`, gitDir) : null;
  if (!want && (flag('latest') || inClone)) want = sh(`git ls-remote origin refs/heads/${branch}`, gitDir).split(/\s/)[0];
  if (!want) {
    want = head0 && !fetched ? head0 : sh('git rev-parse HEAD', agentDir);
    if (!(head0 && !fetched ? pushed0 : isAncestor(want, `origin/${branch}`, agentDir))) {
      if (!forcePush && !flag('push')) throw new Error(`HEAD ${want.slice(0, 7)} is not on origin/${branch} — push it first (or call with --push).`);
      if (sh('git status --porcelain --untracked-files=no', agentDir)) throw new Error('Uncommitted changes — commit first.');
      const rebaseConflict = (e) => {
        const midRebase = ['rebase-merge', 'rebase-apply'].some((d) => fs.existsSync(path.resolve(agentDir, sh(`git rev-parse --git-path ${d}`, agentDir))));
        if (!midRebase) return e;   // fetch/ref-lock trouble, not a conflict
        shTry('git rebase --abort', agentDir);
        return Object.assign(new Error(`Rebase onto origin/${branch} has conflicts — resolve them in ${agentDir}, commit, then run again.`), { fatal: true });
      };
      // v0.9.3 fast path: lock first, then push and build at the same time
      let fresh = fetched;   // origin/<branch> was fetched a moment ago
      if (fastOk) {
        try { run(`git rebase -q origin/${branch}`, agentDir); } catch (e) { throw rebaseConflict(e); }
        const mine = sh('git rev-parse HEAD', agentDir);
        const ssh = sees(mine) ? await early : null;   // the clone must see the commit
        if (ssh) {
          early = null;
          const r = await tryAcquireReleaseLock(ssh, { REMOTE_BASE_PATH: b.REMOTE_BASE_PATH, target, log }).catch(() => ({}));
          if (r.lock) {
            log(`⚡ Train is free — pushing ${mine.slice(0, 7)} and building it at the same time`);
            const pushed = new Promise((res) => {
              const p = spawn(`git push -q --no-verify origin HEAD:${branch}`, { cwd: agentDir, shell: true, ...TREE, stdio: 'ignore' });
              const limit = limitTimer(GIT_TIMEOUT_MS, () => killTree(p.pid));   // a hanging push must not hold the lock for ever
              p.on('error', () => { clearTimeout(limit); res(false); }).on('close', (c) => { clearTimeout(limit); res(c === 0); });
            });
            let liveTip = null;
            try { liveTip = await drive(ssh, b, cloneDir, target, { tip: mine, pushed, lock: r.lock }); }
            catch (e) {
              if (!e.pushLost && !e.versionTaken && !e.lockLost) throw e;
              log(`↻ ${e.message} — taking the normal road.`);
            }
            finally { await pushed; await r.lock.release(); }
            if (liveTip && (liveTip === mine || isAncestor(mine, liveTip, agentDir))) { log(`✅ ${mine.slice(0, 7)} is live on ${target}.`); return; }
          } else if (r.held) { ssh.dispose(); }
          else { try { ssh.dispose(); } catch { /* broken connection */ } }
        }
      }
      for (let i = 1; ; i++) {
        try {
          // just fetched above: rebase without a second fetch (v0.9.3); a retry after a lost push race fetches again
          try { if (i === 1 && fresh) run(`git rebase -q origin/${branch}`, agentDir); else runNet(`git pull -q --rebase origin ${branch}`, agentDir); }
          catch (e) { throw rebaseConflict(e); }   // not a conflict → retried below
          runNet(`git push -q --no-verify origin HEAD:${branch}`, agentDir);
          break;
        }
        catch (e) {
          // v0.8.1: with many agents a push can lose several races in a row — 8 tries, random backoff
          if (e.fatal || i >= 8) throw e;
          log(`↻ Push rejected (attempt ${i}) — retrying`);
          await sleep(500 + Math.random() * 1500 * i);
        }
      }
      want = sh('git rev-parse HEAD', agentDir);
      log(`⬆️  Pushed ${want.slice(0, 7)} to origin/${branch}`);
    }
  }
  if (!inClone && !isAncestor(want, `origin/${branch}`, agentDir)) throw new Error(`${want.slice(0, 7)} is not on origin/${branch}.`);
  log(`🎫 Waiting for ${want.slice(0, 7)} to be live on ${target} (train ${cloneDir})`);

  const maxWait = Number(process.env.RELEASE_TRAIN_MAX_WAIT_MIN || 90) * 60_000;
  let start = Date.now();
  let lastHeld = '';
  let busySince = null;   // busy waits have their own limit (MAX_BUSY), the train limit counts only the rest
  let taken = 0;          // v0.9.1: how often our version number was taken by another train while we built
  // the live commit may be newer than our last fetch (another machine drove): fetch once if it is unknown here
  const contained = (sha) => {
    if (!inClone && shTry(`git cat-file -e ${sha}`, gitDir) === null) shTry(`git fetch -q origin ${branch}`, agentDir);
    return isAncestor(want, sha, gitDir);
  };
  for (;;) {
    // v0.8.5: a FRESH connection per poll — a connection held idle across waits/blackout died with ECONNRESET
    // and crashed the run. Each iteration opens, uses and disposes its own; the lock owns its connection while held.
    const ssh = (early && await early) || await connectFromEnv(b.ENV_FILE);
    early = null;
    let r = null;
    try {
      const state = await readState(ssh, b, target);
      if (state.commit && contained(state.commit)) {
        ssh.dispose();
        log(`✅ ${want.slice(0, 7)} is live on ${target} in ${state.version} (${String(state.commit).slice(0, 7)}).`);
        return;
      }
      // a recorded failure only stops us while it is still the tip — a newer push gets a fresh build
      const tipNow = state.failed?.commit && shTry(`git ls-remote origin refs/heads/${branch}`, gitDir)?.split(/\s/)[0];
      if (state.failed?.commit && state.failed.commit === tipNow && contained(state.failed.commit)) {
        throw Object.assign(new Error(`Build of ${state.failed.commit.slice(0, 7)} (contains your commit) failed on ${state.failed.host}: ${state.failed.error}`), { fatal: true });
      }
      // blackout: nobody starts a build now — keep waiting (an already-live commit was reported above)
      const bo = activeBlackout();
      if (bo) {
        if (lastHeld !== 'blackout') { log(`⏸ Blackout ${fmt(bo[0])}–${fmt(bo[1])} (Europe/Berlin) — the train starts again at ${fmt(bo[1])}.`); lastHeld = 'blackout'; }
        if (Date.now() - start > maxWait) throw Object.assign(new Error('Timed out waiting for the blackout to end.'), { fatal: true });
        ssh.dispose();
        await sleep(POLL_MS);
        continue;
      }
      // v0.8.6: a long job on the server (daily run, model release) — do not start a build that would restart under it
      const busy = await serverBusy(ssh);
      if (busy) {
        busySince ??= Date.now();
        // v0.8.7: report once per kind of job, not on every progress count ("… 2304 von 2579" changed each poll)
        const kind = 'busy:' + busy.replace(/\d+/g, '#');
        if (lastHeld !== kind) { log(`⏸ Server busy (${busy}) — the train waits until it is done.`); lastHeld = kind; }
        if (Date.now() - busySince > MAX_BUSY()) throw Object.assign(new Error(`Server still busy after ${Math.round(MAX_BUSY() / 60_000)} min (${busy}). RELEASE_IGNORE_BUSY=1 releases anyway.`), { fatal: true });
        ssh.dispose();
        await sleep(POLL_MS);
        continue;
      }
      if (busySince !== null) start += Date.now() - busySince;   // v0.8.9: waiting for a busy server does not count
      busySince = null;
      r = await tryAcquireReleaseLock(ssh, { REMOTE_BASE_PATH: b.REMOTE_BASE_PATH, target, log });
    } catch (e) {
      ssh.dispose();
      if (e.fatal) throw e;
      if (Date.now() - start > maxWait) throw e;
      log(`↻ Poll hiccup (${String(e.message).split('\n')[0]}) — retrying`);
      await sleep(POLL_MS);
      continue;
    }
    if (r.lock) {
      let liveTip = null;
      try { liveTip = await drive(ssh, b, cloneDir, target, { lock: r.lock }); }   // ssh is owned (and disposed) by the lock now
      catch (e) {
        if (e.lockLost) log(`↻ ${e.message} — riding along with the new driver.`);
        else if (!e.versionTaken || ++taken > 2) throw e;
        else log(`↻ ${e.message} — building again under the next number.`);
      }
      finally { await r.lock.release(); }
      // v0.9.3: what the driver has just made live needs no further poll
      if (liveTip && contained(liveTip)) { log(`✅ ${want.slice(0, 7)} is live on ${target} (${liveTip.slice(0, 7)}).`); return; }
      continue;   // re-check: our commit is normally part of what we just built
    }
    ssh.dispose();
    if (Date.now() - start > maxWait) throw new Error(`Timed out waiting for the release train (held by ${r.held}).`);
    if (r.held !== lastHeld) { log(`⏳ Train is running (${r.held}, ${r.age}s) — your commit rides along or goes with the next one.`); lastHeld = r.held; }
    await sleep(POLL_MS);
  }
}

async function main() {
  const positionals = args.filter((a) => !a.startsWith('--'));
  const target = positionals[0];
  const branchArg = opt('branch') || positionals[1] || null;
  if (!target) throw new Error('Usage: release-train <target> [<branch>] [--push] [--sha=<commit>] [--latest]');
  const callerDir = process.cwd();
  // v0.9.8: on Windows the detached validator process (no console) hands over to a worker that owns a hidden console —
  // before anything here runs a command (even one git call would open a window)
  if (flag('validate-after') && process.platform === 'win32' && !flag('validate-worker')) {
    const code = await new Promise((resolve) => spawn(process.execPath, [fileURLToPath(import.meta.url), ...args, '--validate-worker'],
      { cwd: callerDir, windowsHide: true, stdio: ['ignore', 'inherit', 'inherit'], env: process.env })
      .on('error', () => resolve(1)).on('close', (c) => resolve(c ?? 1)));
    process.exit(code);
  }
  // not on the deploy server and not inside the release clone: both update their node_modules themselves while driving
  if (!LOCAL && !(() => { try { return path.resolve(cloneDirFor(callerDir)) === path.resolve(callerDir); } catch { return false; } })()) assertNotStale(callerDir);
  gates.blackout = parseBlackout(process.env.RELEASE_TRAIN_BLACKOUT ?? trainConfig(callerDir).blackout);
  gates.busyCheck = process.env.RELEASE_TRAIN_BUSY_CHECK ?? (trainConfig(callerDir).busyCheck || null);
  gates.maxBusyMin = trainConfig(callerDir).maxBusyMin ?? null;
  // v0.8.8: and from the release clone (main) when the caller's checkout is older and has none
  if (process.env.RELEASE_TRAIN_BUSY_CHECK === undefined && !gates.busyCheck) {
    try { gates.busyCheck = trainConfig(cloneDirFor(callerDir)).busyCheck || null; } catch { /* no clone yet */ }
  }
  for (const [k, v] of Object.entries(trainConfig(callerDir).env || {})) {
    if (k === 'NODE_OPTIONS') process.env[k] = [process.env[k], v].filter(Boolean).join(' ');
    else if (process.env[k] === undefined) process.env[k] = String(v);
  }
  if (flag('validate-after')) {
    const cloneDir = cloneDirFor(callerDir);
    try { return await validateAfter(cloneDir, target); }
    catch (e) {
      // v0.10.0: never silently — a dead validator means releases go live unchecked
      const w = validateAfter.current || {};
      if (!e.notified) await notify(`🟠 ${label(cloneDir, target)}: Hintergrundprüfung abgebrochen (${os.hostname()})${w.version ? ` bei ${w.version} (\`${String(w.commit).slice(0, 7)}\`)` : ''} — ${w.red ? 'der Live-Stand war in zwei Läufen ROT und wurde NICHT zurückgerollt' : 'der Live-Stand ist NICHT geprüft'}.\n> ${String(e?.message ?? e).split('\n')[0].slice(0, 300)}`);
      throw e;
    }
  }
  const rb = args.find((a) => a === '--rollback' || a.startsWith('--rollback='));
  if (rb && serverMode(callerDir)) return runServerTrain({ agentDir: callerDir, target, rollback: rb, log });
  if (rb) return rollback(callerDir, target, rb.includes('=') ? rb.split('=')[1].replace(/^v/, '') : null);
  if (!branchArg) return runTrain(callerDir, target, false);

  // the branch's own worktree, or a temporary detached one of the local branch / origin branch
  let agentDir = worktreeOf(callerDir, branchArg);
  let tmp = null;
  if (!agentDir) {
    await retry(() => runNet('git fetch -q origin', callerDir), 'fetch');
    const ref = shTry(`git rev-parse --verify -q refs/heads/${branchArg}`, callerDir) ? branchArg : `origin/${branchArg}`;
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'release-train-'));
    run(`git worktree add -q --detach "${tmp}" ${ref}`, callerDir);
    agentDir = tmp;
    log(`🌿 ${branchArg} has no local worktree — using a temporary one (${ref})`);
  } else {
    log(`🌿 Releasing ${branchArg} from its worktree ${agentDir}`);
  }
  try { return await runTrain(agentDir, target, true); }
  finally { if (tmp) { shTry(`git worktree remove --force "${tmp}"`, callerDir); fs.rmSync(tmp, { recursive: true, force: true }); } }
}

main().then(() => process.exit(0)).catch((err) => {
  console.error(`[${t()}] ❌ Release train failed:`, err?.message ?? err);
  process.exit(1);
});
