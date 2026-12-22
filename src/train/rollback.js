// src/train/rollback.js — Rollback: puts an earlier release back live under a new version and blocks the bad tip.
// Part of the release train (src/cli/train-release.js); history in CHANGELOG.md.
import fs from 'fs';
import os from 'os';
import { runDeploy } from '../cli/deploy.js';
import { notify } from '../core/notify.js';
import { compareVersions, q, tryAcquireReleaseLock } from '../core/release-lock.js';
import { connectFromEnv } from '../core/ssh.js';
import { cloneDirFor, ensureClone, ensureDeps, loadBootstrap, withCloneLock } from './clone.js';
import { readState, recentOf, validatedPath, writeState } from './state.js';
import { BUILD_TIMEOUT_MS, GIT_TIMEOUT_MS, label, LOCAL, log, POLL_MS, run, runAsync, sh, sleep } from './util.js';
import { validateMode } from './validator.js';
import { nextVersion, pushTagAsync, releaseTags, setVersion, writeBuildInfo } from './version.js';

/** Rollback: rebuild an earlier release tag, deploy it as a new version, block the current tip until a new push. */
export async function rollback(callerDir, target, toVersion, { onlyIfCommit = null, reason = null } = {}) {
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
  try { return await withCloneLock(cloneDir, async () => {
    const branch = b.REPO_BRANCH;
    // by the bootstrap of main as it is now — the old release's bootstrap (loaded below) may not know the mode yet
    const marksValidated = validateMode(b) === 'after' && !!(process.env.RELEASE_VALIDATE_CMD || b.VALIDATE_CMD);
    await runAsync(LOCAL ? 'git fetch origin --tags --force --quiet' : 'git fetch origin --tags --force --prune --quiet', cloneDir, null, { timeoutMs: GIT_TIMEOUT_MS });
    const state = await readState(ssh, b, target);
    if (!state.version) throw new Error('Nothing known to be live — no rollback target.');
    // v0.9.3 (validator): a newer release went live while we waited for the lock — it is checked on its own
    if (onlyIfCommit && state.commit !== onlyIfCommit) { log(`ℹ️  ${String(state.commit).slice(0, 7)} is live by now, not ${onlyIfCommit.slice(0, 7)} — no rollback.`); return false; }
    const tags = releaseTags(cloneDir);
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
    await ensureDeps(cloneDir);
    // the same steps as the driver: version without starting npm, release commit only the tag carries
    const version = nextVersion([state.version], tags);
    setVersion(version, cloneDir);
    try { sh(`git commit -q -a --no-verify -m "release v${version} (rollback to v${backTo})"`, cloneDir); }
    catch (e) { if (sh('git status --porcelain --untracked-files=no', cloneDir)) throw e; }
    const releaseCommit = sh('git rev-parse HEAD', cloneDir);
    await runAsync('npm run build', cloneDir, { BUILD_TARGET: target }, { timeoutMs: BUILD_TIMEOUT_MS });   // no validation: this code was validated when it first went live
    writeBuildInfo(cloneDir, b.DIST_DIR, { version, branch, tip: base });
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
  }); } finally { await lock.release(); }
}
