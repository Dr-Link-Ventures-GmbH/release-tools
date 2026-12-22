// src/train/version.js — Version numbers, release tags and build.info.
// Part of the release train (src/cli/train-release.js); history in CHANGELOG.md.
import { execSync, spawn } from 'child_process';
import fs from 'fs';
import path from 'path';
import { compareVersions } from '../core/release-lock.js';
import { calverNext, GIT_TIMEOUT_MS, killTree, limitTimer, LOCAL, log, originUrlOf, run, runAsync, sh, shTry, TREE } from './util.js';

// v0.9.0: running ON the deploy server (releaseTrain.build "server"): its read-only deploy key cannot push tags. The
// tag stays in the server clone (authoritative for the next version number); the caller pushes it to GitHub
// afterwards (best effort). Everywhere else a failed tag push still stops the release, as before.
// v0.9.1: a rejected push is looked at before it stops anything — the tag may simply be there already (same commit),
// or another train took the number while we built (other commit): then the caller of drive() builds again.

/** Why was the tag push refused? Returns when the tag is fine after all, throws versionTaken or the reason. */
export function tagVerdict(version, cloneDir) {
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
export function pushTagAsync(version, cloneDir) {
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
export async function dropTag(version, cloneDir, pushedByUs) {
  shTry(`git tag -d v${version}`, cloneDir);
  if (pushedByUs && !LOCAL) await runAsync(`git push -q --no-verify origin :refs/tags/v${version}`, cloneDir, null, { timeoutMs: GIT_TIMEOUT_MS }).catch(() => {});
}

/** v0.9.9: <dist>/build.info, the same content cli/write-version-info.js writes — without a node start of its own */
export function writeBuildInfo(cloneDir, distDir, { version, branch, tip }) {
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
export function setVersion(version, cloneDir) {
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
    // the lockfile's own version: the root field and, in lockfile v2/v3, packages[""].version (v0.11.0: by structure —
    // "the first two version fields" also hit a dependency in a v1 lockfile)
    const raw = fs.readFileSync(lf, 'utf8');
    let lock; try { lock = JSON.parse(raw); } catch { continue; }
    if ('version' in lock) lock.version = version;
    if (lock.packages?.['']?.version !== undefined) lock.packages[''].version = version;
    const indent = (raw.match(/^\{\r?\n([ \t]+)"/) || [])[1] || '  ';
    const eol = raw.includes('\r\n') ? '\r\n' : '\n';
    fs.writeFileSync(lf, JSON.stringify(lock, null, indent).replace(/\n/g, eol) + (raw.endsWith('\n') ? eol : ''));
  }
  log(`v${version}`);
}

/** Release tags of a clone: "v2026.12.3" → "2026.12.3", only YYYY.M.PATCH. */
export function releaseTags(cloneDir) {
  return sh('git tag -l "v*"', cloneDir).split('\n').map((s) => s.replace(/^v/, '')).filter((v) => /^\d+\.\d+\.\d+$/.test(v));
}

/** The next free CalVer above every known version (package.json of the tip, the live version — a server train's tag may
 *  not be on origin yet — and every tag). Shared by the driver and the rollback (v0.11.0). */
export function nextVersion(known, tags) {
  const max = [...known, ...tags].filter(Boolean).reduce((a, x) => (compareVersions(x, a) > 0 ? x : a), '0.0.0');
  let version = calverNext(max);
  while (tags.includes(version)) version = calverNext(version);
  return version;
}
