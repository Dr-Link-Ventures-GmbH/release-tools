// src/train/clone.js — The release clone: where it is, how it is created, its configuration and its project bootstrap.
// Part of the release train (src/cli/train-release.js); history in CHANGELOG.md.
import fs from 'fs';
import path from 'path';
import { pathToFileURL } from 'url';
import { BUILD_TIMEOUT_MS, commonDirOf, dropLocalLock, INSTALL_TIMEOUT_MS, LOCAL, log, run, runAsync, sh, shTry, sleep, takeLocalLock, touchLocalLock } from './util.js';

/** package.json "releaseTrain" of a checkout ({} when there is none) */
export function trainConfig(dir) {
  try { return JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')).releaseTrain || {}; } catch { return {}; }
}

export function cloneDirFor(agentDir) {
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
export function copyLocalConfig(cloneDir, agentDir) {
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

export async function ensureClone(cloneDir, agentDir) {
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
    await ensureDeps(cloneDir, { message: '📦 Installing dependencies in the release clone' });
  } finally { fs.rmSync(busy, { recursive: true, force: true }); }
}

export async function loadBootstrap(cloneDir) {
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

/** v0.9.0: build on the deploy server instead of here (package.json releaseTrain.build === "server"). */
export function serverMode(dir) {
  if (LOCAL || process.env.RELEASE_TRAIN_BUILD === 'local') return false;
  return trainConfig(dir).build === 'server';
}

export function worktreeOf(repoDir, name) {
  for (const block of sh('git worktree list --porcelain', repoDir).split(/\n\s*\n/)) {
    const wt = (block.match(/^worktree (.+)$/m) || [])[1];
    const br = (block.match(/^branch refs\/heads\/(.+)$/m) || [])[1];
    if (wt && br === name) return path.resolve(wt);
  }
  return null;
}

/** Hash of the checkout's lockfile (package-lock.json or npm-shrinkwrap.json), 'none' without one. */
export function lockHash(dir) {
  const lockFile = ['package-lock.json', 'npm-shrinkwrap.json'].map((f) => path.join(dir, f)).find(fs.existsSync);
  return lockFile ? sh(`git hash-object "${lockFile}"`, dir) : 'none';
}

/**
 * node_modules of `dir` matches its lockfile — otherwise npm install, with a time limit, without blocking the event
 * loop (a held release lock keeps beating). npm install, not npm ci: ci wipes node_modules first, and riders load the
 * project bootstrap from there. The stamp node_modules/.release-train-lock records what was installed last.
 * Used by the driver, the rollback, the first set-up of a clone and the validator — until v0.10.3 each had its own copy.
 */
export async function ensureDeps(dir, { message = '📦 Lockfile changed — npm install' } = {}) {
  const want = lockHash(dir);
  const stamp = path.join(dir, 'node_modules', '.release-train-lock');
  const have = fs.existsSync(stamp) ? fs.readFileSync(stamp, 'utf8').trim() : '';
  if (want === have) return false;
  log(message);
  await runAsync('npm install --no-audit --no-fund', dir, null, { timeoutMs: INSTALL_TIMEOUT_MS });
  fs.writeFileSync(stamp, want);
  return true;
}

/**
 * v0.11.0: one driver per release clone on this machine. The server lock is per TARGET, but staging and production of
 * a project share one release clone here: two drivers for different targets would check out, build and deploy in the
 * same directory at once. Taken after the server lock (drive, rollback) — always in that order, so two of them can
 * never wait for each other. A lock whose owner is gone or silent for RELEASE_VALIDATE_LOCK_STALE_SEC is taken over.
 */
export async function withCloneLock(cloneDir, fn) {
  const dir = path.join(commonDirOf(cloneDir), 'release-train.clone-lock');
  // as long as the other driver may legitimately work (install + build + deploy); a dead or silent one is taken over
  const maxWait = Number(process.env.RELEASE_CLONE_LOCK_MAX_WAIT_MIN || 0) * 60_000 || INSTALL_TIMEOUT_MS + BUILD_TIMEOUT_MS + 30 * 60_000;
  for (let t0 = Date.now(), said = false; !takeLocalLock(dir);) {
    if (!said) { log(`⏳ Another driver works in ${cloneDir} (other target) — waiting for it.`); said = true; }
    if (Date.now() - t0 > maxWait) throw new Error(`Waited ${Math.round(maxWait / 60_000)} min for the release clone ${cloneDir}.`);
    await sleep(3000);
  }
  const beat = setInterval(() => touchLocalLock(dir), 15_000);
  beat.unref?.();
  try { return await fn(); } finally { clearInterval(beat); dropLocalLock(dir); }
}
