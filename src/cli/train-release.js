// src/cli/train-release.js — the release train (v0.7.0).
//
// Problem it solves: 5–10 agents work on the same product and each released its own commit. Releases queued behind
// one lock, the version commit on main collided with the other agents' pushes, killed agents left locks behind.
//
// Model ("ride along instead of queueing up"):
//   - An agent only pushes its commit to origin/<branch> and calls `release-train <target>`.
//   - Exactly one process at a time drives the train: whoever gets the server lock. The driver builds the CURRENT
//     tip of origin/<branch> — all commits pushed so far, from every agent — in a dedicated release clone where
//     nobody edits (projects/_release/<repo>), deploys it, tags it and writes the release state to the server.
//   - Everybody else waits and checks whether their commit is already contained in what is live. Then they are done
//     without building anything. Ten agents → one or two builds instead of ten.
//   - No version commit on the branch any more: the version (CalVer YYYY.M.PATCH) is computed from the highest tag,
//     written into package.json only inside the release clone (so vite/webpack see it) and pushed as a tag. Pushing a
//     tag never collides with somebody's push to main.
//   - A failed build of tip X is recorded; the other waiters stop instead of rebuilding the same broken X. The next
//     push (new tip) gets a fresh try.
//
// CLI: release-train <target> [<branch>] [--branch=<name>] [--push] [--sha=<commit>] [--latest]
//   <branch> / --branch  release that branch: it is rebased onto origin/<main> IN ITS OWN WORKTREE (a temporary
//             detached one if it has none locally, e.g. pushed from the NUC) and pushed as main (implies --push).
//             Replaces the per-project release-locked.mjs wrappers (NAKPortal, NAKBase) since v0.8.1.
//   --rollback[=<version>]  put the previous release (or <version>) back live — as a NEW version number, since the
//             server never goes backwards. The tip of main at that moment is marked failed, so riders stop and
//             nobody re-ships it by accident; the next push (the fix) releases normally again. v0.8.2.
// package.json "releaseTrain" (optional, read from the caller's checkout before anything else):
//   { "clone": "main-checkout" | "<path>",   release clone = the repo's main checkout (NAKPortal, NAKBase)
//     "env": { "NODE_OPTIONS": "…" },        env defaults for build/validation
//     "blackout": ["06:25-07:00"] }          Europe/Berlin times in which nobody starts a build (TomicFunds daily
//                                            run); riders wait until the window ends. RELEASE_TRAIN_BLACKOUT
//                                            overrides the list, RELEASE_IGNORE_BLACKOUT=1 ignores it; --rollback
//                                            always ignores it (emergency).
//     "busyCheck": "<shell command>" }       v0.8.6: run on the deploy server before a build starts and again right
//                                            before the deploy. Non-empty output (exit 0) = a long job is running
//                                            there (TomicFunds: daily run, model release) that a service restart
//                                            would break off; the train waits until it is empty. Errors count as
//                                            free. RELEASE_TRAIN_BUSY_CHECK overrides it, RELEASE_IGNORE_BUSY=1
//                                            skips it, RELEASE_TRAIN_MAX_BUSY_MIN or "maxBusyMin" (default
//                                            240, 0 = no limit, v0.8.9) ends the wait with an error; --rollback
//                                            ignores it.
//   --push    HEAD not on origin yet: rebase onto origin/<branch> and push HEAD:<branch> (3 attempts)
//   --sha     wait for this commit instead of HEAD
//   --latest  release whatever origin/<branch> is now (default when run inside the release clone)
// Env: RELEASE_CLONE_DIR (override clone path), RELEASE_TRAIN_MAX_WAIT_MIN (default 90), RELEASE_FORCE=1 (as deploy).
//
// v0.9.0 — build on the server (package.json "releaseTrain": { "build": "server", "server": { … } }):
//   The caller only pushes its commit and starts the train ON the deploy server with one short SSH call
//   (`systemd-run --user`, unit release-train-<repo>-<target>, so a dropped connection never kills the build).
//   There server-train.js runs this very script with RELEASE_LOCAL=1 in a server-side release clone: lock, riders,
//   blackout, CalVer, build.info/version.json, post-deploy steps, Slack and rollback work as before, only that
//   "SSH" is local and nothing is uploaded. The caller waits with short, independently retried HTTPS requests on the
//   public status file (server.statusUrl) and finally checks the product itself (server.liveUrl, field version).
//   server: { clone: "/home/u/release-train/<Repo>", statusDir: "/var/www/release-status",
//             statusUrl: "https://…/release-status/<Repo>-<target>.json", liveUrl: "https://…/version.json" }
//   RELEASE_TRAIN_BUILD=local builds on this machine as before (fallback).
//
// v0.9.2 — releaseTrain.server.targets.<target> overrides clone/statusUrl/liveUrl per target ("{repo}"/"{target}" work
//   too), so one repo can have staging and production on the same server, each with its own server clone and live check.
// v0.9.1 — a version number is never used twice, and a tag that is already on origin no longer stops a release
// (06.12.2026, TomicFundsApp: a worktree whose node_modules still carried 0.8.2 drove locally right after the server
// train; the server's tag v2026.12.264 was not on GitHub yet, so the local driver built ANOTHER commit as 264 and
// then died at "git push … refs/tags/v2026.12.264 — already exists"):
//   - the next version counts from the release state on the server as well (state.version), not only from the tags
//     this clone can see — a server train's tag reaches GitHub late (its caller pushes it) or never (caller gone);
//   - pushTag: tag already on origin with the same commit = done; with another commit = the number was taken in the
//     meantime → the driver builds again under the next number (twice at most) instead of failing;
//   - the release state keeps the last ten releases ("recent": [{ version, commit }]); a server-mode caller pushes
//     every one of them that is missing on origin, not only its own;
//   - the caller's package.json pins a newer release-tools than the one running (stale node_modules, e.g. a
//     worktree linked to a main checkout nobody ran npm install in) → stop with that message instead of running
//     an old train. RELEASE_TOOLS_STALE_OK=1 overrides.
//
// v0.9.3 — fast releases: validation AFTER going live (bootstrap config validateMode: 'after'), and less idle time.
//   - The driver builds, deploys and returns; it no longer waits for validateCmd. A detached validator
//     (this script with --validate-after) checks what is live in its own worktree (<…>/_release/<clone>-validate,
//     own node_modules, never the release clone — the next driver may reset that one mid-test), with
//     RELEASE_PREV_COMMIT = the last commit that passed. One validator per machine and clone; a second one waits
//     and then checks whatever is live by then, so a burst of releases costs one or two test runs.
//   - Green: <base>/.release-validated-<target>.json on the server = { commit, version, at }.
//     Red: Slack message with the end of the log, then an automatic rollback to the last version that passed
//     (only if the red commit is still the live one — a newer release, maybe the fix, is checked instead). The red
//     tip is blocked as after every rollback until the next push.
//   - Not on the deploy server itself (releaseTrain.build "server"): there validation stays in front of the deploy.
//   - Less idle time for every project: no second fetch before the rebase, the SSH connection opens while git
//     works, the tag is pushed while the build runs (taken back if the build fails), the deploy reuses the lock's
//     connection, and the driver does not poll once more for what it has just made live.
//   - Push and build at the same time: when the caller's commit still has to be pushed, the release clone can see
//     it without a fetch (clone = main checkout, the worktrees share its repository) and the train is free, the
//     caller takes the lock first, pushes in the background and builds its own rebased commit meanwhile. Nothing
//     is deployed before the push has succeeded; a push that loses the race to another agent throws the build
//     away and takes the normal road (rebase again, push, ride or drive). Not with blackout or busyCheck.
//     RELEASE_TRAIN_FAST=0 switches it off.
// v0.10.3 — SSH credentials from the machine (core/machine-creds.js): one helper per machine instead of a secret or a
//   machine-specific snippet in every project, so that every project can be released from every machine.
// v0.10.2 — build "server": the server side makes sure it runs in the clone that belongs to the target (server-train.js).
// v0.10.1 — preserveSubdirs keeps a symlink whose target is missing at that moment (deploy.js).
// v0.10.0 — hardening after a code review (20.12.2026). Nothing new for the good case, three holes closed:
//   LOCK (core/release-lock.js): the lock has an owner token. Long commands under the lock (fetch, npm install, build)
//     run with spawn instead of execSync, so the heartbeat keeps beating — before, a build blocked the event loop and
//     after 3 minutes a waiter could break the lock of a living driver. The driver asks "still mine?" before it
//     deploys, and the deploy's swap command carries the same test, so a driver that lost its lock (lid closed, lock
//     broken) puts nothing live; it lets the new driver go and rides along. Network git calls have a time limit
//     (RELEASE_GIT_TIMEOUT_SEC, default 180), install and build too (RELEASE_INSTALL_TIMEOUT_MIN 30,
//     RELEASE_BUILD_TIMEOUT_MIN 120).
//   VALIDATOR: it can no longer fail silently — its local lock needs a sign of life (not just a pid), the validation
//     has a time limit (RELEASE_VALIDATE_TIMEOUT_MIN, default 30: no verdict, no rollback, Slack 🟠), and whatever
//     makes it stop is reported to Slack. A red run is repeated once before production is taken back (red/green =
//     Slack 🟡, no rollback). The validated mark never goes back to an older commit.
//   AFTER A ROLLBACK the release state carries a gate: until a release has passed, validation runs BEFORE the deploy
//     again (as with validateMode 'before'). Otherwise the next push of another agent — which still contains the red
//     commit — went live and was rolled back again, on and on. A rollback (automatic or by hand) also resets the
//     validated mark to what it put live, so the automat never returns to a state a human has discarded, and
//     --rollback without a version takes the release that was live before (state.recent), not just the highest tag.
// v0.9.9 — fewer process starts. On Windows every git call costs 80–100 ms, and a release made about thirty of them
//   before the build began, many twice (the same HEAD, the same common dir, the same ancestor test): results are
//   kept, checkout + reset is one command, the release commit needs no status and no rev-parse, build.info is
//   written in-process instead of by a separate node. RELEASE_TRACE=1 prints every command with its duration.
// v0.9.8 — no more console windows from the validator (Windows). It is started detached so that it survives the
//   release command — and a detached process has NO console, so every command it ran (git, npm install, the
//   validation itself) got a new one, which Windows 11 shows as a Windows Terminal window: with several agents
//   releasing, windows titled "Terminal" / "npm" popped up on the desktop every minute (20.12.2026). Now the
//   detached process only starts one worker with a hidden console (windowsHide) and waits for it; everything the
//   worker runs inherits that console. (A worker alone, not detached, does not survive the release command.)
// v0.9.7 — the validator after a release runs at the lowest process priority.
// v0.9.6 — delta deploy (cli/deploy.js, core/delta.js): only new or changed files are uploaded, the server builds the
//   new directory from hard links to the live one and the result is verified there by checksum; any doubt means a
//   full upload as before. RELEASE_DELTA=0 switches it off.
// v0.9.5 — the deploy archive is packed in Node (core/pack.js; Windows' tar.exe needed 9–10 s for a fresh bundle),
//   and the fast path starts without a fetch: the caller rebases onto the origin/<branch> this repository already
//   knows and lets the push decide — a branch that moved in the meantime refuses the push, the build is thrown
//   away and the normal road (fetch, rebase, push, ride or drive) takes over.
// v0.9.4 — the train pushes the branch with --no-verify: it is the gate itself (validateCmd, before or after the
//   deploy), and a pre-push hook that runs the whole test suite (NAKPortal: 3 min) made every release wait twice.
//   RELEASE_VALIDATE_MODE=before|after overrides, RELEASE_VALIDATE_DIR moves the validation worktree.
//
// File name ends with "release.js" on purpose: project bootstraps load their SSH secrets only for that script name.

import { execSync, spawn } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { pathToFileURL, fileURLToPath } from 'url';
import { connectFromEnv } from '../core/ssh.js';
import { runServerTrain } from './server-trigger.js';
import { tryAcquireReleaseLock, compareVersions, q } from '../core/release-lock.js';
import { runDeploy } from './deploy.js';
import { notify } from '../core/notify.js';

/** "TomicFundsApp production" — the repo name from origin, for messages */
function label(cloneDir, target) {
  const url = shTry('git config --get remote.origin.url', cloneDir) || cloneDir;
  return `*${path.basename(url).replace(/\.git$/, '')}* ${target}`;
}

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

const POLL_MS = Number(process.env.RELEASE_TRAIN_POLL_MS || 10_000);
const args = process.argv.slice(2);
const flag = (name) => args.includes(`--${name}`);
const opt = (name) => (args.find((a) => a.startsWith(`--${name}=`)) || '').split('=').slice(1).join('=') || null;

// RELEASE_TRACE=1 prints every command the train runs with its duration (where does a release spend its time?)
const TRACE = process.env.RELEASE_TRACE === '1';
const T0 = Date.now();
const traced = (cmd, fn) => { if (!TRACE) return fn(); const t = Date.now(); try { return fn(); } finally { console.log(`   ⏱ +${String(t - T0).padStart(5)} ${String(Date.now() - t).padStart(5)} ms  ${cmd.slice(0, 110)}`); } };
const sh = (cmd, cwd, env) => traced(cmd, () => execSync(cmd, { cwd, stdio: ['ignore', 'pipe', 'pipe'], env: env ? { ...process.env, ...env } : process.env })
  .toString().trim());
const shTry = (cmd, cwd) => { try { return sh(cmd, cwd); } catch { return null; } };
const run = (cmd, cwd, env) => traced(cmd, () => execSync(cmd, { cwd, stdio: ['ignore', 'inherit', 'inherit'], env: env ? { ...process.env, ...env } : process.env }));
const t = () => new Date().toLocaleTimeString('de-DE');
const log = (...a) => console.log(`[${t()}]`, ...a);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const GIT_TIMEOUT_MS = Number(process.env.RELEASE_GIT_TIMEOUT_SEC || 180) * 1000;
const INSTALL_TIMEOUT_MS = Number(process.env.RELEASE_INSTALL_TIMEOUT_MIN || 30) * 60_000;
const BUILD_TIMEOUT_MS = Number(process.env.RELEASE_BUILD_TIMEOUT_MIN || 120) * 60_000;
/** A git call that talks to the network, with a time limit (a credential prompt nobody sees must not hang a release). */
const runNet = (cmd, cwd) => traced(cmd, () => execSync(cmd, { cwd, stdio: ['ignore', 'inherit', 'inherit'], ...(GIT_TIMEOUT_MS > 0 ? { timeout: GIT_TIMEOUT_MS } : {}) }));
/** Stops a child started with TREE (below) and everything it started. */
function killTree(pid) {
  try {
    if (process.platform === 'win32') execSync(`taskkill /pid ${pid} /T /F`, { stdio: 'ignore', windowsHide: true });
    else process.kill(-pid, 'SIGKILL');   // the whole process group: with shell: true the work is done by grandchildren
  } catch { try { process.kill(pid, 'SIGKILL'); } catch { /* gone already */ } }
}
/** spawn options for a child that killTree can stop completely (POSIX: its own process group) */
const TREE = process.platform === 'win32' ? { windowsHide: true } : { detached: true };
const limitTimer = (ms, fn) => (ms > 0 ? setTimeout(fn, ms) : null);   // 0 = no limit
/** A long command WITHOUT blocking the event loop — the release lock's heartbeat has to keep running — and with a
 *  time limit (0 = none). Output goes where ours goes. */
function runAsync(cmd, cwd, env, { timeoutMs = 0 } = {}) {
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
async function retry(fn, what, n = 4) {
  for (let i = 1; ; i++) {
    try { return fn(); } catch (e) { if (i >= n) throw e; log(`↻ ${what} failed (attempt ${i}) — retrying`); await sleep(3000 * i); }
  }
}

function calverNext(max) {
  const now = new Date();
  const [y, m, p] = String(max || '').split('.').map((n) => parseInt(n, 10));
  if (y === now.getFullYear() && m === now.getMonth() + 1) return `${y}.${m}.${(p || 0) + 1}`;
  return `${now.getFullYear()}.${now.getMonth() + 1}.0`;
}

function isAncestor(sha, of, cwd) {
  if (!sha || !of) return false;
  return traced(`git merge-base --is-ancestor ${String(sha).slice(0, 7)} ${String(of).slice(0, 20)}`, () => {
    try { execSync(`git merge-base --is-ancestor ${sha} ${of}`, { cwd, stdio: 'ignore' }); return true; } catch { return false; }
  });
}

/** Resolve the release clone: projects/_release/<repo>, next to the main checkout's parent. */
function trainConfig(dir) {
  try { return JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')).releaseTrain || {}; } catch { return {}; }
}

const memo = (fn) => { const m = new Map(); return (k) => { if (!m.has(k)) m.set(k, fn(k)); return m.get(k); }; };
/** <repo>/.git of the repository a checkout or worktree belongs to */
const commonDirOf = memo((dir) => path.resolve(dir, sh('git rev-parse --git-common-dir', dir)));
const originUrlOf = memo((dir) => shTry('git config --get remote.origin.url', dir) || 'unknown');

function cloneDirFor(agentDir) {
  if (process.env.RELEASE_CLONE_DIR) return path.resolve(process.env.RELEASE_CLONE_DIR);
  const common = commonDirOf(agentDir);
  const mainCheckout = path.dirname(common);
  const cfg = trainConfig(agentDir).clone;
  if (cfg === 'main-checkout') return mainCheckout;
  if (cfg) return path.resolve(mainCheckout, cfg);
  const url = sh('git config --get remote.origin.url', agentDir);
  const repo = path.basename(url).replace(/\.git$/, '');
  // agent already sits inside a release clone (…/_release/<repo>)
  if (path.basename(path.dirname(mainCheckout)) === '_release') return mainCheckout;
  return path.join(path.dirname(mainCheckout), '_release', repo);
}

/** Local config the repo does not carry: .env* and every other git-ignored FILE in the project root
 *  (e.g. .google-service-account.json, which BetaOSBase's preinstall check requires) — never directories.
 *  Runs on every call and only fills in what is missing, so an interrupted first setup heals itself. */
function copyLocalConfig(cloneDir, agentDir) {
  const mainCheckout = path.dirname(commonDirOf(agentDir));
  for (const src of [...new Set([agentDir, mainCheckout])]) {
    if (path.resolve(src) === path.resolve(cloneDir)) continue;
    const ignored = (shTry('git ls-files --others --ignored --exclude-standard --directory', src) || '').split(/\r?\n/)
      .map((n) => n.trim()).filter((n) => n && !n.includes('/'));
    const names = new Set([...fs.readdirSync(src).filter((n) => n.startsWith('.env')), ...ignored]);
    for (const n of names) {
      if (n === '.env.example') continue;
      const from = path.join(src, n);
      let st; try { st = fs.statSync(from); } catch { continue; }
      if (!st.isFile() || st.size > 1_000_000) continue;
      if (!fs.existsSync(path.join(cloneDir, n))) { fs.copyFileSync(from, path.join(cloneDir, n)); log(`📄 copied ${n} into the release clone`); }
    }
  }
}

async function ensureClone(cloneDir, agentDir) {
  // ready = cloned AND one successful dependency install (stamp written afterwards) — a half-finished
  // node_modules from an interrupted first install does not count
  const stamp = path.join(cloneDir, 'node_modules', '.release-train-lock');
  const ready = () => fs.existsSync(path.join(cloneDir, '.git')) && fs.existsSync(stamp);
  if (fs.existsSync(path.join(cloneDir, '.git'))) copyLocalConfig(cloneDir, agentDir);
  if (ready()) return;
  const busy = `${cloneDir}.creating`;
  fs.mkdirSync(path.dirname(cloneDir), { recursive: true });
  try { fs.mkdirSync(busy); } catch {
    log(`⏳ Release clone ${cloneDir} is being set up by another agent — waiting…`);
    while (!ready() && fs.existsSync(busy)) await sleep(5000);
    return;
  }
  try {
    if (!fs.existsSync(path.join(cloneDir, '.git'))) {
      const url = sh('git config --get remote.origin.url', agentDir);
      log(`📥 Creating release clone ${cloneDir}`);
      run(`git clone "${url}" "${cloneDir}"`, path.dirname(cloneDir));
    }
    copyLocalConfig(cloneDir, agentDir);
    log('📦 Installing dependencies in the release clone');
    run('npm install --no-audit --no-fund', cloneDir);
    const lockFile = path.join(cloneDir, 'package-lock.json');
    fs.writeFileSync(stamp, fs.existsSync(lockFile) ? sh(`git hash-object "${lockFile}"`, cloneDir) : 'none');
  } finally { fs.rmSync(busy, { recursive: true, force: true }); }
}

async function loadBootstrap(cloneDir) {
  process.chdir(cloneDir);
  const p = path.join(cloneDir, 'scripts', 'bootstrap.js');
  if (!fs.existsSync(p)) throw new Error(`Project bootstrap not found: ${p}`);
  // a driver may be reinstalling node_modules in the clone right now (lockfile changed): wait and retry
  for (let i = 1; ; i++) {
    try { return await (await import(`${pathToFileURL(p).href}?t=${Date.now()}`)).default; }
    catch (e) {
      if (i >= 20 || !/Cannot find (module|package)/.test(String(e?.message))) throw e;
      if (i === 1) log('⏳ Release clone is reinstalling its dependencies — waiting…');
      await sleep(15_000);
    }
  }
}

const statePath = (b, target) => `${b.REMOTE_BASE_PATH.replace(/\/+$/, '')}/.release-state-${target}.json`;

async function readState(ssh, b, target) {
  const r = await ssh.execCommand(`cat ${q(statePath(b, target))} 2>/dev/null`);
  let state = {};
  try { state = JSON.parse(r.stdout); } catch { /* none yet */ }
  if (!state.commit) {
    // fallback for the first train run: what an earlier release deployed (build.info of the first dir item)
    const item = b.DEPLOY_ITEMS.find((i) => i.isDir);
    if (item) {
      const dir = `${b.REMOTE_BASE_PATH}${target}${item.remoteSubdir ? `/${item.remoteSubdir}` : ''}`;
      const bi = await ssh.execCommand(`cat ${q(dir + '/build.info')} 2>/dev/null`);
      try { const j = JSON.parse(bi.stdout); state.commit = j.commit; state.version = j.version; } catch { /* nothing */ }
    }
  }
  return state;
}

async function writeState(ssh, b, target, patch) {
  const cur = await readState(ssh, b, target);
  const next = { ...cur, ...patch };
  await ssh.execCommand(`printf %s ${q(JSON.stringify(next))} > ${q(statePath(b, target) + '.tmp')} && mv ${q(statePath(b, target) + '.tmp')} ${q(statePath(b, target))}`);
  return next;
}

/** Driver: build the current tip in the release clone and deploy it. Runs only while holding the lock. */
async function drive(ssh, b0, cloneDir, target, { tip: ownTip = null, pushed = null, lock = null } = {}) {
  let b = b0;
  const branch = b.REPO_BRANCH;
  // v0.9.3 fast path: build the caller's own rebased commit while its push to the branch is still on its way
  // (no fetch — the version also counts from the release state, and a taken tag makes the driver build again)
  if (!ownTip) await runAsync(LOCAL ? 'git fetch origin --tags --force --quiet' : 'git fetch origin --tags --force --prune --quiet', cloneDir, null, { timeoutMs: GIT_TIMEOUT_MS });
  // one command for "check the branch out and put it exactly there" (was checkout -f + reset --hard)
  run(`git checkout -q -f -B ${branch} ${ownTip || `origin/${branch}`}`, cloneDir);
  const pushLost = async () => {
    if (!pushed || await pushed) return;
    throw Object.assign(new Error(`Push of ${ownTip.slice(0, 7)} lost the race to another agent — nothing was deployed`), { pushLost: true });
  };
  // v0.10.0: still the owner of the release lock? (taken over while this machine slept or was stuck)
  const lockLost = async () => {
    if (!lock || await lock.stillMine()) return;
    throw Object.assign(new Error('The release lock was taken over by another driver while this one built — nothing was deployed'), { lockLost: true });
  };
  const tip = ownTip || sh('git rev-parse HEAD', cloneDir);
  // the project bootstrap may have changed with the commits just pulled (deploy items, secrets): load it fresh
  b = { ...(await loadBootstrap(cloneDir)), target };
  // v0.8.8: the busy check of what is being built (main in the release clone), not only the caller's own checkout:
  // a session with an older checkout knew no busy check and deployed into a running model release (26.11.2026)
  if (process.env.RELEASE_TRAIN_BUSY_CHECK === undefined) BUSY_CHECK = trainConfig(cloneDir).busyCheck || BUSY_CHECK;
  if (trainConfig(cloneDir).maxBusyMin !== undefined) MAX_BUSY_MIN = trainConfig(cloneDir).maxBusyMin;   // v0.8.9: main decides

  const state = await readState(ssh, b, target);
  if (state.commit && (state.commit === tip || isAncestor(tip, state.commit, cloneDir))) { log(`✅ ${tip.slice(0, 7)} is already live (${state.version}).`); return state.commit; }
  if (state.failed?.commit === tip) {
    throw new Error(`Tip ${tip.slice(0, 7)} already failed (${state.failed.host}, ${state.failed.at}): ${state.failed.error} — push a fix, then release again.`);
  }

  // dependencies: npm ci only when the lockfile changed since the last install in this clone
  const lockFile = ['package-lock.json', 'npm-shrinkwrap.json'].map((f) => path.join(cloneDir, f)).find(fs.existsSync);
  const want = lockFile ? sh(`git hash-object "${lockFile}"`, cloneDir) : 'none';
  const stamp = path.join(cloneDir, 'node_modules', '.release-train-lock');
  const have = fs.existsSync(stamp) ? fs.readFileSync(stamp, 'utf8').trim() : '';
  if (want !== have) {
    log('📦 Lockfile changed — npm install');
    // npm install, not npm ci: ci wipes node_modules first, and riders load the project bootstrap from there
    await runAsync('npm install --no-audit --no-fund', cloneDir, null, { timeoutMs: INSTALL_TIMEOUT_MS });
    fs.writeFileSync(stamp, want);
  }

  // version: highest tag (or package.json on the branch, whichever is higher) + 1, CalVer
  const pkg = JSON.parse(fs.readFileSync(b.PACKAGE_JSON_FILE, 'utf8'));
  const tags = sh('git tag -l "v*"', cloneDir).split('\n').map((s) => s.replace(/^v/, '')).filter((v) => /^\d+\.\d+\.\d+$/.test(v));
  // v0.9.1: … or the version that is live — a server train's tag may not be on origin yet (its caller pushes it)
  const max = [pkg.version, state.version, ...tags].filter(Boolean).reduce((a, v) => (compareVersions(v, a) > 0 ? v : a), '0.0.0');
  let version = calverNext(max);
  while (tags.includes(version)) version = calverNext(version);
  log(`🚂 Driving ${version} = ${tip.slice(0, 7)}${state.version ? ` (live: ${state.version})` : ''}`);
  const validateCmd = process.env.RELEASE_VALIDATE_CMD || b.VALIDATE_CMD;
  // v0.10.0: after a rollback the gate is closed — validation in front of the deploy until a release has passed
  const gated = !!state.gate && !!validateCmd && validateMode(b) === 'after';
  const after = !!validateCmd && validateMode(b) === 'after' && !gated;
  if (gated) log(`🚧 Gate closed since the rollback of ${state.gate.from || 'the last release'}: this release is validated BEFORE it goes live.`);
  let tagPush = null;
  // last live commit for diff-scoped validation (release tags sit on side commits, `git describe` can't see them)
  const prevEnv = state.commit ? { RELEASE_PREV_COMMIT: String(state.commit) } : {};
  try {
    // bundlers read the version from package.json; the project's "version" script runs too (e.g. pyproject.toml).
    // The change becomes a release commit on top of the tip that only the TAG carries — never pushed to the branch,
    // so it cannot collide with other agents. Builds from the committed tree (git archive HEAD) see it as well.
    setVersion(version, cloneDir);
    // commit without asking first; it only fails when the version did not change anything (then the tip is tagged)
    try { sh(`git commit -q -a --no-verify -m "release v${version}"`, cloneDir); }
    catch (e) { if (sh('git status --porcelain --untracked-files=no', cloneDir)) throw e; }
    let validation = null;
    if (validateCmd && !after) {
      log(`🧪 Validation in parallel${gated ? ' (gate)' : ''}: ${validateCmd}`);
      validation = runAsync(validateCmd, cloneDir, prevEnv, { timeoutMs: Number(process.env.RELEASE_VALIDATE_TIMEOUT_MIN || 30) * 60_000 })
        .catch((e) => { throw new Error(`Validation failed (${validateCmd}): ${e.message}`); });
      validation.catch(() => {});
    }
    // v0.9.3: reserve the version while the build runs — a tag push never collides with pushes to the branch
    run(`git tag v${version}`, cloneDir);   // HEAD: the release commit, or the tip when there was nothing to commit
    tagPush = pushTagAsync(version, cloneDir);
    await runAsync('npm run build', cloneDir, { BUILD_TARGET: target, ...prevEnv }, { timeoutMs: BUILD_TIMEOUT_MS });
    if (validation) await validation;
    writeBuildInfo(cloneDir, b.DIST_DIR, { version, branch, tip });
  } catch (e) {
    // the number belongs to a build that never went live: take the tag back (best effort), nobody rolls back to it
    if (tagPush) await dropTag(version, cloneDir, await tagPush.then(() => true, () => false));
    await pushLost();   // the commit never reached the branch: not a broken main, no failure record
    await writeState(ssh, b, target, { failed: { commit: tip, version, host: os.hostname(), at: new Date().toISOString(), error: String(e.message).slice(0, 300) } });
    await notify(`🔴 ${label(cloneDir, target)}: Build von main \`${tip.slice(0, 7)}\` fehlgeschlagen (${os.hostname()}).\n> ${String(e.message).slice(0, 300)}\nMitfahrer stoppen, bis ein Fix gepusht ist; live bleibt ${state.version || 'der bisherige Stand'}.`);
    throw e;
  }

  try { await pushLost(); await lockLost(); }
  catch (e) { await dropTag(version, cloneDir, await tagPush.then(() => true, () => false)); throw e; }
  await tagPush;   // throws versionTaken when another train took the number meanwhile — nothing is deployed then

  // v0.8.6: a job may have started on the server while we built (model release) — the deploy restarts the service
  for (let t0 = Date.now(), said = ''; ;) {
    const busy = await serverBusy(ssh);
    if (!busy) break;
    if (said !== busy.replace(/\d+/g, '#')) { log(`⏸ Built ${version}, but the server is busy (${busy}) — deploying when it is done.`); said = busy.replace(/\d+/g, '#'); }
    if (Date.now() - t0 > MAX_BUSY()) throw new Error(`Server still busy after ${Math.round(MAX_BUSY() / 60_000)} min (${busy}); ${version} is built and tagged but not deployed. RELEASE_IGNORE_BUSY=1 deploys anyway.`);
    await sleep(POLL_MS);
  }
  try { await runDeploy({ ...b, viaTrain: true, ssh, swapGuard: lock?.guard, packageJson: { ...pkg, version } }); }
  catch (e) {
    if (e.lockLost) { await dropTag(version, cloneDir, true); throw e; }   // nothing went live and another driver is at work: not a failed deploy
    await notify(`🔴 ${label(cloneDir, target)}: Deploy von ${version} (\`${tip.slice(0, 7)}\`) fehlgeschlagen (${os.hostname()}).\n> ${String(e.message).slice(0, 300)}\nDer nächste Release-Aufruf versucht es erneut.`);
    throw e;
  }
  await writeState(ssh, b, target, { commit: tip, version, deployedAt: new Date().toISOString(), host: os.hostname(), failed: null, recent: recentOf(state, version, tip), ...(gated ? { gate: null } : {}) });
  if (gated) {
    // it passed in front of the deploy: the gate opens again, and this is the validated state now
    await ssh.execCommand(`printf %s ${q(JSON.stringify({ commit: tip, version, at: new Date().toISOString(), host: os.hostname(), gate: 'passed before the deploy' }))} > ${q(validatedPath(b, target))}`);
    log(`🚧 Gate open again — ${version} passed; the next releases are validated after going live.`);
  }
  if (state.failed) await notify(`🟢 ${label(cloneDir, target)}: wieder grün — ${version} (\`${tip.slice(0, 7)}\`) ist live.`);
  log(`🚀 ${version} (${tip.slice(0, 7)}) is live on ${target}.`);
  if (after) {
    // the first release in this mode: what was live before counts as checked (it went through the gate in front)
    if (state.commit && state.version) await ssh.execCommand(`[ -e ${q(validatedPath(b, target))} ] || printf %s ${q(JSON.stringify({ commit: state.commit, version: state.version, at: new Date().toISOString(), assumed: true }))} > ${q(validatedPath(b, target))}`);
    try { startValidator(cloneDir, target); }
    catch (e) {
      log(`⚠️  Validator could not be started: ${e.message}`);
      await notify(`🟠 ${label(cloneDir, target)}: Hintergrundprüfung konnte nicht gestartet werden (${os.hostname()}) — ${version} ist live und NICHT geprüft.\n> ${String(e.message).slice(0, 300)}`);
    }
  }
  return tip;
}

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
  const fastOk = pushing && process.env.RELEASE_TRAIN_FAST !== '0' && !LOCAL && !BLACKOUT.length && !BUSY_CHECK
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

/** Rollback: rebuild an earlier release tag, deploy it as a new version, block the current tip until a new push. */
async function rollback(callerDir, target, toVersion, { onlyIfCommit = null, reason = null } = {}) {
  const cloneDir = cloneDirFor(callerDir);
  await ensureClone(cloneDir, callerDir);
  let b = await loadBootstrap(cloneDir);
  b = { ...b, target };
  const maxWait = Number(process.env.RELEASE_TRAIN_MAX_WAIT_MIN || 90) * 60_000;
  const start = Date.now();
  const ssh = await connectFromEnv(b.ENV_FILE);
  let lock;
  for (;;) {
    const r = await tryAcquireReleaseLock(ssh, { REMOTE_BASE_PATH: b.REMOTE_BASE_PATH, target, log });
    if (r.lock) { lock = r.lock; break; }
    if (Date.now() - start > maxWait) { ssh.dispose(); throw new Error(`Timed out waiting for the release lock (held by ${r.held}).`); }
    log(`⏳ A release is running (${r.held}) — rollback waits for it…`);
    await sleep(POLL_MS);
  }
  try {
    const branch = b.REPO_BRANCH;
    // by the bootstrap of main as it is now — the old release's bootstrap (loaded below) may not know the mode yet
    const marksValidated = validateMode(b) === 'after' && !!(process.env.RELEASE_VALIDATE_CMD || b.VALIDATE_CMD);
    await runAsync(LOCAL ? 'git fetch origin --tags --force --quiet' : 'git fetch origin --tags --force --prune --quiet', cloneDir, null, { timeoutMs: GIT_TIMEOUT_MS });
    const state = await readState(ssh, b, target);
    if (!state.version) throw new Error('Nothing known to be live — no rollback target.');
    // v0.9.3 (validator): a newer release went live while we waited for the lock — it is checked on its own
    if (onlyIfCommit && state.commit !== onlyIfCommit) { log(`ℹ️  ${String(state.commit).slice(0, 7)} is live by now, not ${onlyIfCommit.slice(0, 7)} — no rollback.`); return false; }
    const tags = sh('git tag -l "v*"', cloneDir).split('\n').map((t) => t.replace(/^v/, '')).filter((v) => /^\d+\.\d+\.\d+$/.test(v));
    const older = tags.filter((v) => compareVersions(v, state.version) < 0).sort((x, y) => compareVersions(y, x));
    // v0.10.0: what was really live before — the highest tag below may belong to a build that never went live, or to
    // the very release a rollback has just left
    // (entries a rollback has left are marked, and whatever has the content that is live now is no step back)
    const before = (Array.isArray(state.recent) ? state.recent : [])
      .filter((r) => r?.version && r.version !== state.version && r.commit !== state.commit && !r.rolledBack && tags.includes(r.version))
      .map((r) => r.version);
    const backTo = toVersion || before[0] || older[0];
    if (!backTo || !tags.includes(backTo)) throw new Error(`No release tag ${toVersion ? `v${toVersion}` : 'before ' + state.version} found.`);
    // a train tag sits on a "release v…" commit on top of the main commit; legacy tags sit on main itself
    // no "^" in these git expressions: cmd.exe (Windows execSync) eats it
    const tagCommit = sh(`git rev-list -n 1 v${backTo}`, cloneDir);
    const base = /^release v/.test(sh(`git log -1 --format=%s ${tagCommit}`, cloneDir)) ? sh(`git rev-parse ${tagCommit}~1`, cloneDir) : tagCommit;
    const badTip = sh(`git rev-parse origin/${branch}`, cloneDir);
    log(`⏪ Rolling back ${target}: ${state.version} (${String(state.commit).slice(0, 7)}) → content of v${backTo} (${base.slice(0, 7)})`);

    run(`git checkout -q -f --detach ${tagCommit}`, cloneDir);
    b = { ...(await loadBootstrap(cloneDir)), target };   // the bootstrap of that release
    const lockFile = path.join(cloneDir, 'package-lock.json');
    const stamp = path.join(cloneDir, 'node_modules', '.release-train-lock');
    const want = fs.existsSync(lockFile) ? sh(`git hash-object "${lockFile}"`, cloneDir) : 'none';
    if (!fs.existsSync(stamp) || fs.readFileSync(stamp, 'utf8').trim() !== want) {
      await runAsync('npm install --no-audit --no-fund', cloneDir, null, { timeoutMs: INSTALL_TIMEOUT_MS }); fs.writeFileSync(stamp, want);
    }
    const max = [state.version, ...tags].filter(Boolean).reduce((a, v) => (compareVersions(v, a) > 0 ? v : a), '0.0.0');
    let version = calverNext(max);
    while (tags.includes(version)) version = calverNext(version);
    run(`npm version ${version} --no-git-tag-version --allow-same-version`, cloneDir);
    if (sh('git status --porcelain --untracked-files=no', cloneDir)) run(`git commit -q -a --no-verify -m "release v${version} (rollback to v${backTo})"`, cloneDir);
    const releaseCommit = sh('git rev-parse HEAD', cloneDir);
    await runAsync('npm run build', cloneDir, { BUILD_TARGET: target }, { timeoutMs: BUILD_TIMEOUT_MS });   // no validation: this code was validated when it first went live
    const here = path.dirname(fileURLToPath(import.meta.url));
    run(`node "${path.join(here, 'write-version-info.js')}"`, cloneDir, { VERSION: version, DIST_DIR: b.DIST_DIR });
    run(`git tag v${version} ${releaseCommit}`, cloneDir);
    await pushTagAsync(version, cloneDir);
    const pkg = JSON.parse(fs.readFileSync(b.PACKAGE_JSON_FILE, 'utf8'));
    if (!(await lock.stillMine())) throw new Error('The release lock was taken over while the rollback built — nothing was deployed.');
    await runDeploy({ ...b, viaTrain: true, ssh, swapGuard: lock.guard, packageJson: { ...pkg, version } });
    const by = reason || `${os.userInfo().username}@${os.hostname()}`;
    await writeState(ssh, b, target, {
      commit: base, version, deployedAt: new Date().toISOString(), host: os.hostname(),
      rolledBack: { from: state.version, fromCommit: state.commit, to: backTo, by, at: new Date().toISOString() },
      // everything with the content we are leaving is marked: a later --rollback must not step back onto it
      recent: recentOf(state, version, base).map((r) => (r.commit === state.commit || r.version === state.version ? { ...r, rolledBack: true } : r)),
      // v0.10.0: the gate — validation in front of the deploy until a release has passed (see drive()). Only where
      // validation runs after the deploy; everywhere else it is in front anyway.
      ...(marksValidated ? { gate: { from: state.version, fromCommit: state.commit, at: new Date().toISOString(), by } } : {}),
      // block the current tip: riders stop, nobody ships it again by accident; a new push gets a fresh build
      failed: { commit: badTip, version: state.version, host: os.hostname(), at: new Date().toISOString(),
                error: `rolled back to v${backTo} by ${by} — push a fix, then release again` },
    });
    // what is live now is the reference for the validator: it must never roll "back" to something a rollback left
    if (marksValidated) {
      await ssh.execCommand(`printf %s ${q(JSON.stringify({ commit: base, version, at: new Date().toISOString(), host: os.hostname(), rollback: true }))} > ${q(validatedPath(b, target))}`);
    }
    log(`⏪ ${version} (= content of v${backTo}) is live on ${target}. main stays blocked at ${badTip.slice(0, 7)} until the next push.`);
    await notify(`⏪ ${label(cloneDir, target)}: Rollback von ${state.version} auf den Stand von v${backTo} (live als ${version}) durch ${by}.\nmain bleibt bei \`${badTip.slice(0, 7)}\` gesperrt, bis ein Fix gepusht ist.`);
    return true;
  } finally { await lock.release(); }
}

// ───────────────────────────── v0.9.3: validation after going live ─────────────────────────────
const validatedPath = (b, target) => `${b.REMOTE_BASE_PATH.replace(/\/+$/, '')}/.release-validated-${target}.json`;
function validateMode(b) {
  if (LOCAL) return 'before';   // the server train's unit ends with the release; nothing may outlive it
  return (process.env.RELEASE_VALIDATE_MODE || b.VALIDATE_MODE) === 'after' ? 'after' : 'before';
}
function validateDirFor(cloneDir) {
  if (process.env.RELEASE_VALIDATE_DIR) return path.resolve(process.env.RELEASE_VALIDATE_DIR);
  return path.basename(path.dirname(cloneDir)) === '_release' ? `${cloneDir}-validate`
    : path.join(path.dirname(cloneDir), '_release', `${path.basename(cloneDir)}-validate`);
}

/** Detached validator: survives the release command (and the agent's shell) that started it. */
function startValidator(cloneDir, target) {
  if (process.env.RELEASE_VALIDATE_INLINE === '1') return;   // tests start it themselves
  const dir = validateDirFor(cloneDir);
  fs.mkdirSync(path.dirname(dir), { recursive: true });
  const out = fs.openSync(`${dir}.log`, 'a');
  const child = spawn(process.execPath, [fileURLToPath(import.meta.url), target, '--validate-after'],
    { cwd: cloneDir, detached: true, windowsHide: true, stdio: ['ignore', out, out], env: process.env });
  child.unref();
  fs.closeSync(out);
  log(`🧪 Validation runs after the release (log: ${dir}.log) — red means automatic rollback.`);
}

const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };
// v0.10.0: a local lock is alive only while its owner keeps touching it — a pid alone proves nothing (after a crash
// or a reboot Windows hands the number to another process, and the lock would be held for ever)
const LOCAL_LOCK_STALE_MS = Number(process.env.RELEASE_VALIDATE_LOCK_STALE_SEC || 300) * 1000;
/** mkdir lock with the owner's pid; a lock whose owner is gone or silent is taken over (moved away atomically). */
function takeLocalLock(dir) {
  for (let i = 0; i < 3; i++) {
    try { fs.mkdirSync(dir); fs.writeFileSync(path.join(dir, 'pid'), String(process.pid)); return true; }
    catch {
      let pid = 0; try { pid = Number(fs.readFileSync(path.join(dir, 'pid'), 'utf8')); } catch { /* being written */ }
      let age = 0; try { age = Date.now() - fs.statSync(dir).mtimeMs; } catch { continue; }
      if (pid ? (alive(pid) && age < LOCAL_LOCK_STALE_MS) : age < 10_000) return false;
      // only one of several takers wins the rename; the others see the fresh lock on their next round
      const dead = `${dir}.dead-${process.pid}-${Date.now()}`;
      try { fs.renameSync(dir, dead); fs.rmSync(dead, { recursive: true, force: true }); } catch { /* somebody else took it over */ }
    }
  }
  return false;
}
const touchLocalLock = (dir) => { try { const now = new Date(); fs.utimesSync(dir, now, now); } catch { /* gone */ } };
const dropLocalLock = (dir) => { try { if (Number(fs.readFileSync(path.join(dir, 'pid'), 'utf8')) === process.pid) fs.rmSync(dir, { recursive: true, force: true }); } catch { /* gone */ } };

/** Runs cmd with its output in logFile. Resolves { code, timedOut }; after timeoutMs the whole process tree is stopped. */
function runLogged(cmd, cwd, env, logFile, timeoutMs = 0) {
  return new Promise((resolve) => {
    const out = fs.openSync(logFile, 'w');
    let timedOut = false;
    const child = spawn(cmd, { cwd, shell: true, ...TREE, stdio: ['ignore', out, out], env: { ...process.env, ...env } });
    const timer = limitTimer(timeoutMs, () => { timedOut = true; killTree(child.pid); });
    const done = (code) => { clearTimeout(timer); try { fs.closeSync(out); } catch { /* closed */ } resolve({ code: code ?? 1, timedOut }); };
    child.on('error', () => done(1)).on('close', done);
  });
}
const logTail = (file) => {
  try { return fs.readFileSync(file, 'utf8').replace(/\x1b\[[0-9;]*[A-Za-z]/g, '').trim().split(/\r?\n/).filter((l) => l.trim()).slice(-12).join('\n').slice(-900); }
  catch { return ''; }
};

async function validateAfter(cloneDir, target) {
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
      const lockFile = ['package-lock.json', 'npm-shrinkwrap.json'].map((f) => path.join(dir, f)).find(fs.existsSync);
      const want = lockFile ? sh(`git hash-object "${lockFile}"`, dir) : 'none';
      const stamp = path.join(dir, 'node_modules', '.release-train-lock');
      if (!fs.existsSync(stamp) || fs.readFileSync(stamp, 'utf8').trim() !== want) {
        log('📦 Validation worktree: npm install');
        await runAsync('npm install --no-audit --no-fund', dir, null, { timeoutMs: INSTALL_TIMEOUT_MS });
        fs.writeFileSync(stamp, want);
      }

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

// v0.9.0: running ON the deploy server (releaseTrain.build "server"): its read-only deploy key cannot push tags. The
// tag stays in the server clone (authoritative for the next version number); the caller pushes it to GitHub
// afterwards (best effort). Everywhere else a failed tag push still stops the release, as before.
// v0.9.1: a rejected push is looked at before it stops anything — the tag may simply be there already (same commit),
// or another train took the number while we built (other commit): then the caller of drive() builds again.
const LOCAL = process.env.RELEASE_LOCAL === '1';
/** Why was the tag push refused? Returns when the tag is fine after all, throws versionTaken or the reason. */
function tagVerdict(version, cloneDir) {
  if (LOCAL) { log(`ℹ️  Tag v${version} stays in the server clone (no push rights here) — the caller pushes it.`); return; }
  let remote = '';
  try { remote = execSync(`git ls-remote --tags origin refs/tags/v${version}`, { cwd: cloneDir, stdio: ['ignore', 'pipe', 'pipe'], timeout: 30_000 }).toString().split(/\s/)[0]; } catch { /* unreachable */ }
  const mine = shTry(`git rev-parse refs/tags/v${version}`, cloneDir);
  if (remote && remote === mine) { log(`ℹ️  Tag v${version} is already on origin (same commit).`); return; }
  if (remote) {
    shTry(`git tag -d v${version}`, cloneDir);   // ours never left this clone; the next fetch brings the real one
    throw Object.assign(new Error(`Version ${version} was taken by another train while this one built (tag on origin = ${remote.slice(0, 7)}, built here = ${String(mine).slice(0, 7)}); nothing was deployed`), { versionTaken: true });
  }
  throw new Error(`Could not push tag v${version} to origin.`);
}

/** Pushes the tag without blocking the event loop (the build runs meanwhile, the lock's heartbeat must keep going).
 *  Rejects with versionTaken when another train took the number. v0.10.0: the only way tags are pushed. */
function pushTagAsync(version, cloneDir) {
  const p = new Promise((resolve) => {
    const c = spawn(`git push -q --no-verify origin refs/tags/v${version}`, { cwd: cloneDir, shell: true, ...TREE, stdio: 'ignore' });
    const limit = limitTimer(GIT_TIMEOUT_MS, () => killTree(c.pid));
    c.on('error', () => { clearTimeout(limit); resolve(false); });
    c.on('close', (code) => { clearTimeout(limit); resolve(code === 0); });
  }).then((ok) => { if (!ok) tagVerdict(version, cloneDir); });
  p.catch(() => {});
  return p;
}

/** Takes back the tag of a build that never went live — on origin only when OUR push put it there. */
async function dropTag(version, cloneDir, pushedByUs) {
  shTry(`git tag -d v${version}`, cloneDir);
  if (pushedByUs && !LOCAL) await runAsync(`git push -q --no-verify origin :refs/tags/v${version}`, cloneDir, null, { timeoutMs: GIT_TIMEOUT_MS }).catch(() => {});
}

/** v0.9.9: <dist>/build.info, the same content cli/write-version-info.js writes — without a node start of its own */
function writeBuildInfo(cloneDir, distDir, { version, branch, tip }) {
  const info = {
    version,
    commit: shTry('git rev-parse --short HEAD', cloneDir) || 'unknown',
    branch,
    builtAt: new Date().toISOString(),
    nodeVersion: process.version,
    user: process.env.USER || process.env.USERNAME || 'unknown',
    dirty: !!shTry('git status --porcelain', cloneDir),
    upstream: originUrlOf(cloneDir),
    tip,   // the tip of main this release was built from (the release commit sits on top of it)
  };
  const dir = path.resolve(cloneDir, distDir);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'build.info'), JSON.stringify(info, null, 2) + '\n', 'utf8');
  log(`📦 build.info written → ${path.relative(cloneDir, path.join(dir, 'build.info'))}`);
}

/** v0.9.3: what `npm version <v> --no-git-tag-version` does, without starting npm (about a second on Windows) —
 *  only when the project has no version lifecycle script; then npm does it as before (e.g. pyproject.toml sync). */
function setVersion(version, cloneDir) {
  const pkgFile = path.join(cloneDir, 'package.json');
  const raw = fs.readFileSync(pkgFile, 'utf8');
  const scripts = JSON.parse(raw).scripts || {};
  const re = /("version"\s*:\s*")[^"]*(")/;
  if (scripts.preversion || scripts.version || scripts.postversion || !re.test(raw)) {
    run(`npm version ${version} --no-git-tag-version --allow-same-version`, cloneDir);
    return;
  }
  fs.writeFileSync(pkgFile, raw.replace(re, `$1${version}$2`));
  for (const name of ['package-lock.json', 'npm-shrinkwrap.json']) {
    const lf = path.join(cloneDir, name);
    if (!fs.existsSync(lf)) continue;
    // the root version and packages[""].version — the first two "version" fields of a lockfile (v2/v3)
    let n = 0;
    const lock = fs.readFileSync(lf, 'utf8');
    const head = lock.slice(0, 2000).replace(/("version"\s*:\s*")[^"]*(")/g, (m, p1, p2) => (++n <= 2 ? `${p1}${version}${p2}` : m));
    fs.writeFileSync(lf, head + lock.slice(2000));
  }
  log(`v${version}`);
}

/** v0.9.1: the last ten releases, newest first — a server-mode caller pushes their tags if they are missing on origin */
const recentOf = (state, version, commit) =>
  [{ version, commit }, ...(Array.isArray(state.recent) ? state.recent : []).filter((r) => r?.version && r.version !== version)].slice(0, 10);

let BLACKOUT = [];   // [[startMin, endMin], …] — filled in main()
let BUSY_CHECK = null;   // shell command from package.json releaseTrain.busyCheck — filled in main()

/** v0.8.6: what the deploy server reports as running (one line per job), or null when free / no check / check error. */
async function serverBusy(ssh) {
  if (!BUSY_CHECK || process.env.RELEASE_IGNORE_BUSY === '1') return null;
  try {
    const r = await ssh.execCommand(BUSY_CHECK);
    const out = String(r.stdout || '').trim();
    return r.code === 0 && out ? out.split(/\r?\n/).map((l) => l.trim()).filter(Boolean).join('; ') : null;
  } catch { return null; }   // a broken check must never block every release
}
let MAX_BUSY_MIN = null;   // package.json releaseTrain.maxBusyMin — filled in main(); 0 = no limit (v0.8.9)
const MAX_BUSY = () => {
  const min = Number(process.env.RELEASE_TRAIN_MAX_BUSY_MIN ?? MAX_BUSY_MIN ?? 240);
  return min > 0 ? min * 60_000 : Infinity;
};
function parseBlackout(list) {
  return (Array.isArray(list) ? list : String(list || '').split(','))
    .map((w) => String(w).trim().match(/^(\d{1,2}):(\d{2})-(\d{1,2}):(\d{2})$/))
    .filter(Boolean).map((m) => [Number(m[1]) * 60 + Number(m[2]), Number(m[3]) * 60 + Number(m[4])]);
}
const fmt = (min) => `${String(Math.floor(min / 60)).padStart(2, '0')}:${String(min % 60).padStart(2, '0')}`;
/** The blackout window we are in right now (Europe/Berlin), or null. Windows may wrap midnight (23:50-00:10). */
function activeBlackout(now = new Date()) {
  if (process.env.RELEASE_IGNORE_BLACKOUT === '1') return null;
  const [h, m] = new Intl.DateTimeFormat('de-DE', { timeZone: 'Europe/Berlin', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
    .format(now).split(':').map(Number);
  const cur = h * 60 + m;
  return BLACKOUT.find(([a, b]) => (a <= b ? cur >= a && cur < b : cur >= a || cur < b)) || null;
}

/** v0.9.0: build on the deploy server instead of here (package.json releaseTrain.build === "server"). */
function serverMode(dir) {
  if (LOCAL || process.env.RELEASE_TRAIN_BUILD === 'local') return false;
  return trainConfig(dir).build === 'server';
}

function worktreeOf(repoDir, name) {
  for (const block of sh('git worktree list --porcelain', repoDir).split(/\n\s*\n/)) {
    const wt = (block.match(/^worktree (.+)$/m) || [])[1];
    const br = (block.match(/^branch refs\/heads\/(.+)$/m) || [])[1];
    if (wt && br === name) return path.resolve(wt);
  }
  return null;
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
  BLACKOUT = parseBlackout(process.env.RELEASE_TRAIN_BLACKOUT ?? trainConfig(callerDir).blackout);
  BUSY_CHECK = process.env.RELEASE_TRAIN_BUSY_CHECK ?? (trainConfig(callerDir).busyCheck || null);
  MAX_BUSY_MIN = trainConfig(callerDir).maxBusyMin ?? null;
  // v0.8.8: and from the release clone (main) when the caller's checkout is older and has none
  if (process.env.RELEASE_TRAIN_BUSY_CHECK === undefined && !BUSY_CHECK) {
    try { BUSY_CHECK = trainConfig(cloneDirFor(callerDir)).busyCheck || null; } catch { /* no clone yet */ }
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
