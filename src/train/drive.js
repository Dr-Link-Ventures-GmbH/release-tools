// src/train/drive.js — The driver: builds the tip of the branch in the release clone and deploys it — only while it holds the lock.
// Part of the release train (src/cli/train-release.js); history in CHANGELOG.md.
import fs from 'fs';
import os from 'os';
import { runDeploy } from '../cli/deploy.js';
import { notify } from '../core/notify.js';
import { q } from '../core/release-lock.js';
import { ensureDeps, loadBootstrap, trainConfig, withCloneLock } from './clone.js';
import { gates, MAX_BUSY, serverBusy } from './gates.js';
import { readState, recentOf, validatedPath, writeState } from './state.js';
import { BUILD_TIMEOUT_MS, GIT_TIMEOUT_MS, isAncestor, label, LOCAL, log, POLL_MS, run, runAsync, sh, sleep } from './util.js';
import { startValidator, validateMode } from './validator.js';
import { dropTag, nextVersion, pushTagAsync, releaseTags, setVersion, writeBuildInfo } from './version.js';

/** Driver: build the current tip in the release clone and deploy it. Runs only while holding the lock. */
export async function drive(ssh, b0, cloneDir, target, opts = {}) {
  return withCloneLock(cloneDir, () => driveLocked(ssh, b0, cloneDir, target, opts));
}

async function driveLocked(ssh, b0, cloneDir, target, { tip: ownTip = null, pushed = null, lock = null } = {}) {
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
  if (process.env.RELEASE_TRAIN_BUSY_CHECK === undefined) gates.busyCheck = trainConfig(cloneDir).busyCheck || gates.busyCheck;
  if (trainConfig(cloneDir).maxBusyMin !== undefined) gates.maxBusyMin = trainConfig(cloneDir).maxBusyMin;   // v0.8.9: main decides

  const state = await readState(ssh, b, target);
  if (state.commit && (state.commit === tip || isAncestor(tip, state.commit, cloneDir))) { log(`✅ ${tip.slice(0, 7)} is already live (${state.version}).`); return state.commit; }
  if (state.failed?.commit === tip) {
    throw new Error(`Tip ${tip.slice(0, 7)} already failed (${state.failed.host}, ${state.failed.at}): ${state.failed.error} — push a fix, then release again.`);
  }

  // dependencies: install only when the lockfile changed since the last install in this clone
  await ensureDeps(cloneDir);

  // version: highest tag (or package.json on the branch, whichever is higher) + 1, CalVer
  const pkg = JSON.parse(fs.readFileSync(b.PACKAGE_JSON_FILE, 'utf8'));
  const version = nextVersion([pkg.version, state.version], releaseTags(cloneDir));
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
