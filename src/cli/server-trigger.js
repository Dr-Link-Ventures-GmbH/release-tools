// src/cli/server-trigger.js — caller side of releaseTrain.build "server" (v0.9.0; per-target overrides v0.9.2).
//
// Why: on a shaky link (iPhone hotspot) the old train broke off in long TCP connections — clone fetch, npm, the dist
// upload over SSH, idle lock connections — and every break threw the whole train back (30.11.2026: 20+ min for one
// App release). Now this machine only does short, individually retried steps:
//   1. push the commit (as before, every git call with a time limit),
//   2. ONE short SSH call that starts the train on the deploy server as a transient systemd user unit
//      (`systemd-run --user`, unit release-train-<repo>-<target>): a dropped connection cannot kill the build,
//      a second caller finds the unit active and simply rides along,
//   3. wait with short HTTPS requests on the public status file (server.statusUrl) until the commit is live,
//   4. check the product itself (server.liveUrl, field "version"), then push the CalVer tag to GitHub (best effort —
//      the server's deploy key is read-only; its own clone keeps the tag for the next version number). v0.9.1: also
//      the tags of the last releases (state "recent") that are missing there.
// The server side is server-train.js, which runs train-release.js with RELEASE_LOCAL=1 (lock, riders, blackout,
// build.info/version.json, post-deploy, Slack, rollback unchanged).

import { execSync } from 'child_process';
import fs from 'fs';
import path from 'path';
import { pathToFileURL } from 'url';
import { connectFromEnv } from '../core/ssh.js';
import { q } from '../core/release-lock.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const POLL_MS = Number(process.env.RELEASE_TRAIN_POLL_MS || 5_000);
const GIT_TIMEOUT = Number(process.env.RELEASE_GIT_TIMEOUT_SEC || 90) * 1000;

const git = (cmd, cwd, timeout = GIT_TIMEOUT) =>
  execSync(`git ${cmd}`, { cwd, stdio: ['ignore', 'pipe', 'pipe'], timeout }).toString().trim();
const gitTry = (cmd, cwd, timeout) => { try { return git(cmd, cwd, timeout); } catch { return null; } };
const isAncestor = (a, b, cwd) => {
  if (!a || !b) return false;
  try { execSync(`git merge-base --is-ancestor ${a} ${b}`, { cwd, stdio: 'ignore', timeout: 30_000 }); return true; } catch { return false; }
};

async function retry(fn, what, log, n = 6) {
  for (let i = 1; ; i++) {
    try { return await fn(); } catch (e) {
      if (e.fatal || i >= n) throw e;
      log(`↻ ${what} failed (attempt ${i}: ${String(e.message).split('\n')[0].slice(0, 120)}) — retrying`);
      await sleep(2000 * i);
    }
  }
}

const withTimeout = (p, ms, what) => Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error(`${what}: no answer within ${ms / 1000}s`)), ms))]);

function trainCfg(dir) {
  try { return JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')).releaseTrain || {}; } catch { return {}; }
}

/** The project bootstrap (SSH secrets, remote base path, branch). Worktrees may lack node_modules: try the caller's
 *  checkout (which runs this script from its node_modules) and the main checkout as well. */
async function loadBootstrap(agentDir) {
  const common = gitTry('rev-parse --git-common-dir', agentDir);
  const main = common ? path.dirname(path.resolve(agentDir, common)) : agentDir;
  let lastErr;
  for (const dir of [...new Set([agentDir, process.cwd(), main])]) {
    const p = path.join(dir, 'scripts', 'bootstrap.js');
    if (!fs.existsSync(p)) continue;
    const cwd = process.cwd();
    try {
      process.chdir(agentDir);   // makeBootstrap reads package.json / env file from cwd
      return await (await import(`${pathToFileURL(p).href}?t=${Date.now()}`)).default;
    } catch (e) { lastErr = e; } finally { process.chdir(cwd); }
  }
  throw lastErr || new Error(`Project bootstrap not found in ${agentDir}`);
}

async function fetchJson(url) {
  const r = await fetch(`${url}${url.includes('?') ? '&' : '?'}t=${Date.now()}`, { cache: 'no-store', signal: AbortSignal.timeout(10_000), headers: { 'cache-control': 'no-cache' } });
  if (r.status === 404) return null;
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  return r.json();
}

export async function runServerTrain({ agentDir, target, forcePush = false, push = false, sha = null, latest = false, rollback = null, log = console.log }) {
  const t0 = Date.now();
  // v0.9.2: per-target overrides (releaseTrain.server.targets.<target>, e.g. staging needs its own clone and liveUrl);
  // "{repo}"/"{target}" work in clone, statusUrl and liveUrl.
  const base = trainCfg(agentDir).server || {};
  const cfg = { ...base, ...((base.targets || {})[target] || {}) };
  delete cfg.targets;
  for (const k of ['clone', 'statusDir', 'statusUrl']) if (!cfg[k]) throw new Error(`package.json releaseTrain.server.${k} missing (build "server").`);
  const b = await loadBootstrap(agentDir);
  const branch = b.REPO_BRANCH || 'main';
  const repo = path.basename(git('config --get remote.origin.url', agentDir)).replace(/\.git$/, '');
  const fill = (v) => (typeof v === 'string' ? v.replaceAll('{repo}', repo).replaceAll('{target}', target) : v);
  for (const k of ['clone', 'statusUrl', 'liveUrl']) cfg[k] = fill(cfg[k]);
  const statusUrl = cfg.statusUrl;
  const statusFile = `${cfg.statusDir.replace(/\/+$/, '')}/${repo}-${target}.json`;
  const stateFile = `${b.REMOTE_BASE_PATH.replace(/\/+$/, '')}/.release-state-${target}.json`;

  // ── 1. which commit, push it if needed ─────────────────────────────────────────────────────────────────────────
  let want = null;
  if (!rollback) {
    await retry(() => git(`fetch -q origin ${branch}`, agentDir), 'fetch', log);
    if (sha) want = git(`rev-parse ${sha}`, agentDir);
    else if (latest) want = (await retry(() => git(`ls-remote origin refs/heads/${branch}`, agentDir), 'ls-remote', log)).split(/\s/)[0];
    else {
      want = git('rev-parse HEAD', agentDir);
      if (!isAncestor(want, `origin/${branch}`, agentDir)) {
        if (!forcePush && !push) throw new Error(`HEAD ${want.slice(0, 7)} is not on origin/${branch} — push it first (or call with --push).`);
        if (git('status --porcelain --untracked-files=no', agentDir)) throw new Error('Uncommitted changes — commit first.');
        for (let i = 1; ; i++) {
          try {
            try { git(`pull -q --rebase origin ${branch}`, agentDir); }
            catch (e) {
              const midRebase = ['rebase-merge', 'rebase-apply'].some((d) => fs.existsSync(path.resolve(agentDir, git(`rev-parse --git-path ${d}`, agentDir))));
              if (!midRebase) throw e;
              gitTry('rebase --abort', agentDir);
              throw Object.assign(new Error(`Rebase onto origin/${branch} has conflicts — resolve them in ${agentDir}, commit, then run again.`), { fatal: true });
            }
            git(`push -q --no-verify origin HEAD:${branch}`, agentDir);   // the train is the gate (as train-release.js, v0.9.4)
            break;
          } catch (e) {
            if (e.fatal || i >= 8) throw e;
            log(`↻ Push failed (attempt ${i}: ${String(e.message).split('\n')[0].slice(0, 120)}) — retrying`);
            await sleep(1000 + Math.random() * 2000 * i);
          }
        }
        want = git('rev-parse HEAD', agentDir);
        log(`⬆️  Pushed ${want.slice(0, 7)} to origin/${branch}`);
      }
    }
  }
  const tPushed = Date.now();

  // ── 2. start the train on the server (short SSH call, retried on its own) ──────────────────────────────────────
  const unit = `release-train-${repo}-${target}`.replace(/[^A-Za-z0-9_.-]/g, '-');
  const trainArgs = [target, rollback].filter(Boolean).map(q).join(' ');
  const triggerCmd = [
    `U=${unit}`,
    `if systemctl --user is-active -q "$U"; then echo "RUNNING $(date +%s%3N)"; exit 0; fi`,
    `systemctl --user reset-failed "$U" 2>/dev/null || true`,
    'T=$(date +%s%3N)',
    `systemd-run --user --quiet --collect --unit="$U" --working-directory=${q(cfg.clone)}` +
      ` --setenv=RELEASE_LOCAL=1 --setenv=RELEASE_CLONE_DIR=${q(cfg.clone)}` +
      ` --setenv=RELEASE_STATUS_FILE=${q(statusFile)} --setenv=RELEASE_STATE_FILE=${q(stateFile)}` +
      ` --setenv=PATH=/usr/local/bin:/usr/bin:/bin --setenv=HOME="$HOME"` +
      ` "$(command -v node)" ${q(cfg.clone + '/node_modules/@linkventures/release-tools/src/cli/server-train.js')} ${trainArgs}` +
      ' && echo "STARTED $T"',
  ].join('; ');
  const trigger = () => retry(async () => {
    const ssh = await withTimeout(connectFromEnv(b.ENV_FILE), 45_000, 'SSH connect');
    try {
      const r = await withTimeout(ssh.execCommand(triggerCmd), 45_000, 'SSH trigger');
      const m = String(r.stdout).match(/(STARTED|RUNNING) (\d+)/);
      if (!m) throw new Error(`trigger failed (exit ${r.code}): ${(r.stderr || r.stdout).slice(0, 300)}`);
      return { how: m[1], at: Number(m[2]) };
    } finally { try { ssh.dispose(); } catch { /* ignore */ } }
  }, 'server trigger', log, 10);

  let trig = await trigger();
  let triggers = 1;
  let triggeredAt = Date.now();
  log(trig.how === 'STARTED'
    ? `🛰  Train started on the server (${unit})${want ? ` — waiting for ${want.slice(0, 7)}` : ''}`
    : `🛰  Train already running on the server (${unit}) — your commit rides along`);

  // ── 3. wait: short HTTPS polls on the status file ──────────────────────────────────────────────────────────────
  const maxWait = Number(process.env.RELEASE_TRAIN_MAX_WAIT_MIN || 90) * 60_000;
  const contained = (commit) => {
    if (!want || !commit) return false;
    if (commit === want) return true;
    if (gitTry(`cat-file -e ${commit}`, agentDir, 10_000) === null) gitTry(`fetch -q origin ${branch}`, agentDir, 60_000);
    return isAncestor(want, commit, agentDir);
  };
  let said = '';
  const say = (key, msg) => { if (said !== key) { log(msg); said = key; } };
  let st = null;
  for (;;) {
    if (Date.now() - t0 > maxWait) throw new Error(`Timed out after ${Math.round(maxWait / 60_000)} min waiting for the server train (${statusUrl}).`);
    try { st = await fetchJson(statusUrl); }
    catch (e) { say(`err:${e.message}`, `↻ Status not reachable (${String(e.message).slice(0, 80)}) — retrying`); await sleep(POLL_MS); continue; }
    const ended = st?.lastRun && !st.running && Number(st.lastRun.endedAt) >= trig.at;
    if (!rollback && st && contained(st.commit)) break;
    if (rollback && ended && st.lastRun.exit === 0) break;
    if (ended && st.lastRun.exit !== 0) {
      const ours = rollback || (st.failed?.commit && contained(st.failed.commit));
      if (ours || triggers >= 3) {
        const why = st.failed?.error || st.lastRun.error || `exit ${st.lastRun.exit}`;
        throw Object.assign(new Error(`Server train failed: ${why} — full log on the server: journalctl --user -u ${unit}`), { fatal: true });
      }
    }
    if (ended || (!st?.running && Date.now() - triggeredAt > 120_000 && (!st?.lastRun || Number(st.lastRun.endedAt) < trig.at))) {
      // the run that was active when we triggered ended without our commit (race), or the unit never reported: again
      if (triggers >= 4) throw new Error('Server train ended three times without your commit — see journalctl --user -u ' + unit);
      trig = await trigger(); triggers++; triggeredAt = Date.now();
      log(`🛰  Re-triggered the server train (${trig.how.toLowerCase()})`);
      await sleep(POLL_MS);
      continue;
    }
    if (st?.running) {
      const r = st.running;
      say(`run:${r.phase || ''}:${r.round || ''}`, `⏳ Server train running${r.phase ? ` (${r.phase})` : ''}${r.round > 1 ? `, round ${r.round}` : ''} — live is ${st.version || '—'}`);
    }
    await sleep(POLL_MS);
  }

  // ── 4. check the product itself, then the tag on GitHub ───────────────────────────────────────────────────────
  const version = st.version;
  if (cfg.liveUrl) {
    const t1 = Date.now();
    for (;;) {
      let v = null;
      try { v = (await fetchJson(cfg.liveUrl))?.version || null; } catch { /* retry */ }
      if (v && v === version) { log(`🔎 ${cfg.liveUrl} → ${v}`); break; }
      if (Date.now() - t1 > 180_000) throw new Error(`Server reports ${version} live, but ${cfg.liveUrl} shows ${v || 'nothing'} after 3 min.`);
      await sleep(3000);
    }
  }
  // v0.9.1: ours and every recent release whose tag is missing on origin — a rider's commit can go live in a later
  // round after its caller is gone (06.12.2026: v2026.12.265 never reached GitHub), and then nobody pushed that tag
  const remoteTags = gitTry('ls-remote --tags origin', agentDir, 30_000);
  const onOrigin = (v) => remoteTags !== null && remoteTags.split(/\r?\n/).some((l) => l.endsWith(`refs/tags/v${v}`));
  const done = new Set();
  for (const r of [{ version, commit: st.commit }, ...(Array.isArray(st.recent) ? st.recent : [])]) {
    if (!r?.version || !r.commit || done.has(r.version)) continue;
    done.add(r.version);
    if (onOrigin(r.version)) continue;
    const tries = r.version === version ? 3 : 1;
    let pushed = false;
    for (let i = 1; i <= tries && !pushed; i++) {
      pushed = gitTry(`push -q --no-verify origin ${r.commit}:refs/tags/v${r.version}`, agentDir, 60_000) !== null;
      if (!pushed && i < tries) await sleep(3000 * i);
    }
    log(pushed ? `🏷  Tag v${r.version} pushed` : `ℹ️  Tag v${r.version} not pushed — it stays in the server clone.`);
  }
  const secs = Math.round((Date.now() - tPushed) / 1000);
  log(rollback
    ? `⏪ Rollback done: ${version} is live on ${target} (${secs}s).`
    : `✅ ${want.slice(0, 7)} is live on ${target} in ${version} (${String(st.commit).slice(0, 7)}) — ${secs}s from push to live.`);
}
