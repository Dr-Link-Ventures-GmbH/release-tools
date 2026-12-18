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

const sh = (cmd, cwd, env) => execSync(cmd, { cwd, stdio: ['ignore', 'pipe', 'pipe'], env: env ? { ...process.env, ...env } : process.env })
  .toString().trim();
const shTry = (cmd, cwd) => { try { return sh(cmd, cwd); } catch { return null; } };
const run = (cmd, cwd, env) => execSync(cmd, { cwd, stdio: ['ignore', 'inherit', 'inherit'], env: env ? { ...process.env, ...env } : process.env });
const t = () => new Date().toLocaleTimeString('de-DE');
const log = (...a) => console.log(`[${t()}]`, ...a);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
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
  try { execSync(`git merge-base --is-ancestor ${sha} ${of}`, { cwd, stdio: 'ignore' }); return true; } catch { return false; }
}

/** Resolve the release clone: projects/_release/<repo>, next to the main checkout's parent. */
function trainConfig(dir) {
  try { return JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')).releaseTrain || {}; } catch { return {}; }
}

function cloneDirFor(agentDir) {
  if (process.env.RELEASE_CLONE_DIR) return path.resolve(process.env.RELEASE_CLONE_DIR);
  const common = path.resolve(agentDir, sh('git rev-parse --git-common-dir', agentDir));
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
  const mainCheckout = path.dirname(path.resolve(agentDir, sh('git rev-parse --git-common-dir', agentDir)));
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
async function drive(ssh, b0, cloneDir, target) {
  let b = b0;
  const branch = b.REPO_BRANCH;
  run(LOCAL ? 'git fetch origin --tags --force --quiet' : 'git fetch origin --tags --force --prune --quiet', cloneDir);
  run(`git checkout -q -f ${branch}`, cloneDir);
  run(`git reset -q --hard origin/${branch}`, cloneDir);
  const tip = sh('git rev-parse HEAD', cloneDir);
  // the project bootstrap may have changed with the commits just pulled (deploy items, secrets): load it fresh
  b = { ...(await loadBootstrap(cloneDir)), target };
  // v0.8.8: the busy check of what is being built (main in the release clone), not only the caller's own checkout:
  // a session with an older checkout knew no busy check and deployed into a running model release (26.11.2026)
  if (process.env.RELEASE_TRAIN_BUSY_CHECK === undefined) BUSY_CHECK = trainConfig(cloneDir).busyCheck || BUSY_CHECK;
  if (trainConfig(cloneDir).maxBusyMin !== undefined) MAX_BUSY_MIN = trainConfig(cloneDir).maxBusyMin;   // v0.8.9: main decides

  const state = await readState(ssh, b, target);
  if (state.commit && isAncestor(tip, state.commit, cloneDir)) { log(`✅ ${tip.slice(0, 7)} is already live (${state.version}).`); return; }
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
    run('npm install --no-audit --no-fund', cloneDir);
    fs.writeFileSync(stamp, want);
  }

  // version: highest tag (or package.json on the branch, whichever is higher) + 1, CalVer
  const pkg = JSON.parse(fs.readFileSync(b.PACKAGE_JSON_FILE, 'utf8'));
  const tags = sh('git tag -l "v*"', cloneDir).split('\n').map((s) => s.replace(/^v/, '')).filter((v) => /^\d+\.\d+\.\d+$/.test(v));
  // v0.9.1: … or the version that is live — a server train's tag may not be on origin yet (its caller pushes it)
  const max = [pkg.version, state.version, ...tags].filter(Boolean).reduce((a, v) => (compareVersions(v, a) > 0 ? v : a), '0.0.0');
  let version = calverNext(max);
  while (tags.includes(version)) version = calverNext(version);
  const commits = state.commit && shTry(`git rev-list --count ${state.commit}..HEAD`, cloneDir);
  log(`🚂 Driving ${version} = ${tip.slice(0, 7)}${commits ? ` (${commits} commits since ${state.version})` : ''}`);
  let releaseCommit = tip;
  // last live commit for diff-scoped validation (release tags sit on side commits, `git describe` can't see them)
  const prevEnv = state.commit ? { RELEASE_PREV_COMMIT: String(state.commit) } : {};
  try {
    // bundlers read the version from package.json; the project's "version" script runs too (e.g. pyproject.toml).
    // The change becomes a release commit on top of the tip that only the TAG carries — never pushed to the branch,
    // so it cannot collide with other agents. Builds from the committed tree (git archive HEAD) see it as well.
    run(`npm version ${version} --no-git-tag-version --allow-same-version`, cloneDir);
    if (sh('git status --porcelain --untracked-files=no', cloneDir)) {
      run(`git commit -q -a --no-verify -m "release v${version}"`, cloneDir);
      releaseCommit = sh('git rev-parse HEAD', cloneDir);
    }
    let validation = null;
    const validateCmd = process.env.RELEASE_VALIDATE_CMD || b.VALIDATE_CMD;
    if (validateCmd) {
      log(`🧪 Validation in parallel: ${validateCmd}`);
      validation = new Promise((res, rej) => spawn(validateCmd, { cwd: cloneDir, shell: true, stdio: ['ignore', 'inherit', 'inherit'], env: { ...process.env, ...prevEnv } })
        .on('close', (c) => (c === 0 ? res() : rej(new Error(`Validation failed (${validateCmd}, exit ${c})`)))));
      validation.catch(() => {});
    }
    run('npm run build', cloneDir, { BUILD_TARGET: target, ...prevEnv });
    if (validation) await validation;
    run(`node "${path.join(HERE, 'write-version-info.js')}"`, cloneDir, { VERSION: version, DIST_DIR: b.DIST_DIR, RELEASE_TIP: tip });
  } catch (e) {
    await writeState(ssh, b, target, { failed: { commit: tip, version, host: os.hostname(), at: new Date().toISOString(), error: String(e.message).slice(0, 300) } });
    await notify(`🔴 ${label(cloneDir, target)}: Build von main \`${tip.slice(0, 7)}\` fehlgeschlagen (${os.hostname()}).\n> ${String(e.message).slice(0, 300)}\nMitfahrer stoppen, bis ein Fix gepusht ist; live bleibt ${state.version || 'der bisherige Stand'}.`);
    throw e;
  }

  // reserve the version before the deploy: a tag push never collides with other agents' pushes to the branch
  run(`git tag v${version} ${releaseCommit}`, cloneDir);
  pushTag(version, cloneDir);   // validated above, skip pre-push hooks

  // v0.8.6: a job may have started on the server while we built (model release) — the deploy restarts the service
  for (let t0 = Date.now(), said = ''; ;) {
    const busy = await serverBusy(ssh);
    if (!busy) break;
    if (said !== busy.replace(/\d+/g, '#')) { log(`⏸ Built ${version}, but the server is busy (${busy}) — deploying when it is done.`); said = busy.replace(/\d+/g, '#'); }
    if (Date.now() - t0 > MAX_BUSY()) throw new Error(`Server still busy after ${Math.round(MAX_BUSY() / 60_000)} min (${busy}); ${version} is built and tagged but not deployed. RELEASE_IGNORE_BUSY=1 deploys anyway.`);
    await sleep(POLL_MS);
  }
  try { await runDeploy({ ...b, viaTrain: true, packageJson: { ...pkg, version } }); }
  catch (e) {
    await notify(`🔴 ${label(cloneDir, target)}: Deploy von ${version} (\`${tip.slice(0, 7)}\`) fehlgeschlagen (${os.hostname()}).\n> ${String(e.message).slice(0, 300)}\nDer nächste Release-Aufruf versucht es erneut.`);
    throw e;
  }
  await writeState(ssh, b, target, { commit: tip, version, deployedAt: new Date().toISOString(), host: os.hostname(), failed: null, recent: recentOf(state, version, tip) });
  if (state.failed) await notify(`🟢 ${label(cloneDir, target)}: wieder grün — ${version} (\`${tip.slice(0, 7)}\`) ist live.`);
  log(`🚀 ${version} (${tip.slice(0, 7)}) is live on ${target}.`);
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
  if (!inClone) await retry(() => run(`git fetch -q origin ${branch}`, agentDir), 'fetch');
  let want = opt('sha') ? sh(`git rev-parse ${opt('sha')}`, gitDir) : null;
  if (!want && (flag('latest') || inClone)) want = sh(`git ls-remote origin refs/heads/${branch}`, gitDir).split(/\s/)[0];
  if (!want) {
    want = sh('git rev-parse HEAD', agentDir);
    if (!isAncestor(want, `origin/${branch}`, agentDir)) {
      if (!forcePush && !flag('push')) throw new Error(`HEAD ${want.slice(0, 7)} is not on origin/${branch} — push it first (or call with --push).`);
      if (sh('git status --porcelain --untracked-files=no', agentDir)) throw new Error('Uncommitted changes — commit first.');
      for (let i = 1; ; i++) {
        try {
          try { run(`git pull -q --rebase origin ${branch}`, agentDir); }
          catch (e) {
            const midRebase = ['rebase-merge', 'rebase-apply'].some((d) => fs.existsSync(path.resolve(agentDir, sh(`git rev-parse --git-path ${d}`, agentDir))));
            if (!midRebase) throw e;   // fetch/ref-lock trouble, not a conflict → retried below
            shTry('git rebase --abort', agentDir);
            throw Object.assign(new Error(`Rebase onto origin/${branch} has conflicts — resolve them in ${agentDir}, commit, then run again.`), { fatal: true });
          }
          run(`git push -q origin HEAD:${branch}`, agentDir);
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
    const ssh = await connectFromEnv(b.ENV_FILE);
    let r = null;
    try {
      const state = await readState(ssh, b, target);
      if (state.commit && contained(state.commit)) {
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
      try { await drive(ssh, b, cloneDir, target); }   // ssh is owned (and disposed) by the lock now
      catch (e) {
        if (!e.versionTaken || ++taken > 2) throw e;
        log(`↻ ${e.message} — building again under the next number.`);
      }
      finally { await r.lock.release(); }
      continue;   // re-check: our commit is normally part of what we just built
    }
    ssh.dispose();
    if (Date.now() - start > maxWait) throw new Error(`Timed out waiting for the release train (held by ${r.held}).`);
    if (r.held !== lastHeld) { log(`⏳ Train is running (${r.held}, ${r.age}s) — your commit rides along or goes with the next one.`); lastHeld = r.held; }
    await sleep(POLL_MS);
  }
}

/** Rollback: rebuild an earlier release tag, deploy it as a new version, block the current tip until a new push. */
async function rollback(callerDir, target, toVersion) {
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
    run(LOCAL ? 'git fetch origin --tags --force --quiet' : 'git fetch origin --tags --force --prune --quiet', cloneDir);
    const state = await readState(ssh, b, target);
    if (!state.version) throw new Error('Nothing known to be live — no rollback target.');
    const tags = sh('git tag -l "v*"', cloneDir).split('\n').map((t) => t.replace(/^v/, '')).filter((v) => /^\d+\.\d+\.\d+$/.test(v));
    const older = tags.filter((v) => compareVersions(v, state.version) < 0).sort((x, y) => compareVersions(y, x));
    const backTo = toVersion || older[0];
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
      run('npm install --no-audit --no-fund', cloneDir); fs.writeFileSync(stamp, want);
    }
    const max = [state.version, ...tags].filter(Boolean).reduce((a, v) => (compareVersions(v, a) > 0 ? v : a), '0.0.0');
    let version = calverNext(max);
    while (tags.includes(version)) version = calverNext(version);
    run(`npm version ${version} --no-git-tag-version --allow-same-version`, cloneDir);
    if (sh('git status --porcelain --untracked-files=no', cloneDir)) run(`git commit -q -a --no-verify -m "release v${version} (rollback to v${backTo})"`, cloneDir);
    const releaseCommit = sh('git rev-parse HEAD', cloneDir);
    run('npm run build', cloneDir, { BUILD_TARGET: target });   // no validation: this code was validated when it first went live
    const here = path.dirname(fileURLToPath(import.meta.url));
    run(`node "${path.join(here, 'write-version-info.js')}"`, cloneDir, { VERSION: version, DIST_DIR: b.DIST_DIR });
    run(`git tag v${version} ${releaseCommit}`, cloneDir);
    pushTag(version, cloneDir);
    const pkg = JSON.parse(fs.readFileSync(b.PACKAGE_JSON_FILE, 'utf8'));
    await runDeploy({ ...b, viaTrain: true, packageJson: { ...pkg, version } });
    const by = `${os.userInfo().username}@${os.hostname()}`;
    await writeState(ssh, b, target, {
      commit: base, version, deployedAt: new Date().toISOString(), host: os.hostname(),
      rolledBack: { from: state.version, fromCommit: state.commit, to: backTo, by, at: new Date().toISOString() },
      recent: recentOf(state, version, base),
      // block the current tip: riders stop, nobody ships it again by accident; a new push gets a fresh build
      failed: { commit: badTip, version: state.version, host: os.hostname(), at: new Date().toISOString(),
                error: `rolled back to v${backTo} by ${by} — push a fix, then release again` },
    });
    log(`⏪ ${version} (= content of v${backTo}) is live on ${target}. main stays blocked at ${badTip.slice(0, 7)} until the next push.`);
    await notify(`⏪ ${label(cloneDir, target)}: Rollback von ${state.version} auf den Stand von v${backTo} (live als ${version}) durch ${by}.\nmain bleibt bei \`${badTip.slice(0, 7)}\` gesperrt, bis ein Fix gepusht ist.`);
  } finally { await lock.release(); }
}

// v0.9.0: running ON the deploy server (releaseTrain.build "server"): its read-only deploy key cannot push tags. The
// tag stays in the server clone (authoritative for the next version number); the caller pushes it to GitHub
// afterwards (best effort). Everywhere else a failed tag push still stops the release, as before.
// v0.9.1: a rejected push is looked at before it stops anything — the tag may simply be there already (same commit),
// or another train took the number while we built (other commit): then the caller of drive() builds again.
const LOCAL = process.env.RELEASE_LOCAL === '1';
function pushTag(version, cloneDir) {
  try { run(`git push -q --no-verify origin refs/tags/v${version}`, cloneDir); }
  catch (e) {
    if (LOCAL) { log(`ℹ️  Tag v${version} stays in the server clone (no push rights here) — the caller pushes it.`); return; }
    const remote = (shTry(`git ls-remote --tags origin refs/tags/v${version}`, cloneDir) || '').split(/\s/)[0];
    const mine = shTry(`git rev-parse refs/tags/v${version}`, cloneDir);
    if (remote && remote === mine) { log(`ℹ️  Tag v${version} is already on origin (same commit).`); return; }
    if (remote) {
      shTry(`git tag -d v${version}`, cloneDir);   // ours never left this clone; the next fetch brings the real one
      throw Object.assign(new Error(`Version ${version} was taken by another train while this one built (tag on origin = ${remote.slice(0, 7)}, built here = ${String(mine).slice(0, 7)}); nothing was deployed`), { versionTaken: true });
    }
    throw e;
  }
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
  const rb = args.find((a) => a === '--rollback' || a.startsWith('--rollback='));
  if (rb && serverMode(callerDir)) return runServerTrain({ agentDir: callerDir, target, rollback: rb, log });
  if (rb) return rollback(callerDir, target, rb.includes('=') ? rb.split('=')[1].replace(/^v/, '') : null);
  if (!branchArg) return runTrain(callerDir, target, false);

  // the branch's own worktree, or a temporary detached one of the local branch / origin branch
  let agentDir = worktreeOf(callerDir, branchArg);
  let tmp = null;
  if (!agentDir) {
    await retry(() => run('git fetch -q origin', callerDir), 'fetch');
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
