// src/cli/server-train.js — server side of releaseTrain.build "server" (v0.9.0).
//
// Started by server-trigger.js as a transient systemd user unit in the server-side release clone (cwd):
//   systemd-run --user --unit=release-train-<repo>-<target> … node …/server-train.js <target> [--rollback[=v]]
// Runs train-release.js with RELEASE_LOCAL=1 (local "SSH", no upload), round after round as long as new commits
// arrived on main while it built, and mirrors the release state plus its own progress into a public status file
// (RELEASE_STATUS_FILE) that callers poll over HTTPS:
//   { …release state (commit, version, failed, rolledBack…), repo, target,
//     running: { startedAt, pid, round, phase } | null, lastRun: { startedAt, endedAt, exit, tip, error } }
// The file is public (callers poll it over HTTPS): no log tail in it, the full log is in the journal
// (journalctl --user -u release-train-<repo>-<target>).
// Times are milliseconds of the server clock (the trigger answers with the same clock).
//
// v0.10.2 — the right clone for the target. The caller chooses the clone, and a caller older than 0.9.2 starts every
// target in the base clone (see core/server-clone.js). Before anything is built, this script compares its own
// directory with the clone the project's configuration (package.json on origin/main) assigns to the target. If
// they differ it hands over to the server-train of the right clone — same unit, same status file, same lock — and
// only refuses when that clone does not exist or carries no release-tools yet.

import { execSync, spawn } from 'child_process';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { expectedClone } from '../core/server-clone.js';

const args = process.argv.slice(2);
const target = args.find((a) => !a.startsWith('--'));
const rollback = args.find((a) => a === '--rollback' || a.startsWith('--rollback='));
const clone = process.cwd();
const statusFile = process.env.RELEASE_STATUS_FILE;
const stateFile = process.env.RELEASE_STATE_FILE;
const train = path.join(path.dirname(fileURLToPath(import.meta.url)), 'train-release.js');
const log = (...a) => console.log(`[server-train ${new Date().toLocaleTimeString('de-DE')}]`, ...a);

const readJson = (f) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return null; } };
let status = { ...(readJson(statusFile) || {}) };
function writeStatus(patch) {
  status = { ...status, ...(readJson(stateFile) || {}), repo: path.basename(clone), target, ...patch, updatedAt: Date.now() };
  if (!statusFile) return;
  try {
    fs.mkdirSync(path.dirname(statusFile), { recursive: true });
    fs.writeFileSync(`${statusFile}.tmp`, JSON.stringify(status, null, 1));
    fs.chmodSync(`${statusFile}.tmp`, 0o644);
    fs.renameSync(`${statusFile}.tmp`, statusFile);
  } catch (e) { log(`⚠️  status file: ${e.message}`); }
}

const git = (cmd) => execSync(`git ${cmd}`, { cwd: clone, stdio: ['ignore', 'pipe', 'pipe'], timeout: 120_000 }).toString().trim();
const isAncestor = (a, b) => { try { execSync(`git merge-base --is-ancestor ${a} ${b}`, { cwd: clone, stdio: 'ignore' }); return true; } catch { return false; } };
const PHASES = [[/Driving /, 'build'], [/Validation|npm run build|vite|tsc/, 'build'], [/Packing|Swapping|Unpacking/, 'deploy'],
  [/Post-deploy/, 'post-deploy'], [/Blackout/, 'blackout'], [/busy/i, 'server busy'], [/Train is running/, 'waiting for lock']];

function runTrain(round) {
  return new Promise((resolve) => {
    const tail = [];
    const p = spawn(process.execPath, [train, target, rollback || '--latest'], {
      cwd: clone, env: { ...process.env, RELEASE_LOCAL: '1', RELEASE_CLONE_DIR: clone }, stdio: ['ignore', 'pipe', 'pipe'],
    });
    let phase = 'start';
    const onData = (d, out) => {
      out.write(d);
      for (const line of String(d).split(/\r?\n/).filter(Boolean)) {
        tail.push(line); if (tail.length > 40) tail.shift();
        const ph = PHASES.find(([re]) => re.test(line));
        if (ph && ph[1] !== phase) { phase = ph[1]; writeStatus({ running: { ...status.running, round, phase } }); }
      }
    };
    p.stdout.on('data', (d) => onData(d, process.stdout));
    p.stderr.on('data', (d) => onData(d, process.stderr));
    p.on('close', (code) => resolve({ code: code ?? 1, tail }));
  });
}

/** The clone this target belongs to according to the project itself (origin/main, else the checked-out file). */
function cloneForTarget() {
  let raw = null;
  try { git('fetch -q origin main'); } catch { /* offline: use what is here */ }
  try { raw = git('show origin/main:package.json'); } catch { try { raw = fs.readFileSync(path.join(clone, 'package.json'), 'utf8'); } catch { /* none */ } }
  let pkg = null; try { pkg = JSON.parse(raw); } catch { return null; }
  let repo = ''; try { repo = path.basename(git('config --get remote.origin.url')).replace(/\.git$/, ''); } catch { /* no origin */ }
  return expectedClone(pkg, target, repo);
}

/** v0.10.2: started in the wrong clone → run the server-train of the right one instead. Resolves true when handed over. */
function handOver() {
  const want = cloneForTarget();
  if (!want || path.resolve(want) === path.resolve(clone)) return false;
  const other = path.join(want, 'node_modules', '@linkventures', 'release-tools', 'src', 'cli', 'server-train.js');
  const why = process.env.RELEASE_TRAIN_HANDED_OVER === '1' ? 'handed over once already'
    : !fs.existsSync(path.join(want, '.git')) ? `${want} is not a clone`
    : !fs.existsSync(other) ? `${want} has no release-tools installed yet` : null;
  if (why) {
    throw new Error(`Target "${target}" belongs to the clone ${want}, but this train was started in ${clone} (${why}). ` +
      'The caller runs release-tools older than 0.9.2, which do not know releaseTrain.server.targets — run "npm install" in the checkout you release from.');
  }
  log(`↪ Target "${target}" belongs to ${want}, not to this clone (${clone}) — the caller's release-tools are older than 0.9.2. Handing over.`);
  const p = spawn(process.execPath, [other, ...args], {
    cwd: want, stdio: 'inherit', env: { ...process.env, RELEASE_CLONE_DIR: want, RELEASE_TRAIN_HANDED_OVER: '1' },
  });
  p.on('error', (e) => { log('❌', e.message); process.exit(1); });
  p.on('close', (code) => process.exit(code ?? 1));
  return true;
}

async function main() {
  if (!target) throw new Error('Usage: server-train.js <target> [--rollback[=<version>]]');
  if (handOver()) return;   // the other clone's server-train writes the status file and ends this process
  const startedAt = Date.now();
  writeStatus({ running: { startedAt, pid: process.pid, round: 1, phase: 'start' } });
  let res = { code: 0, tail: [] };
  let tip = null;
  for (let round = 1; round <= 8; round++) {
    writeStatus({ running: { startedAt, pid: process.pid, round, phase: 'start' } });
    res = await runTrain(round);
    if (rollback || res.code !== 0) break;
    // commits pushed while this round built → another round (a caller triggered while we were active)
    try { tip = git('ls-remote origin refs/heads/main').split(/\s/)[0]; } catch { break; }
    const live = readJson(stateFile)?.commit;
    if (!tip || tip === live) break;
    try { git('fetch -q origin main'); } catch { /* checked below */ }
    if (live && isAncestor(tip, live)) break;
    log(`🔁 main moved to ${tip.slice(0, 7)} while building — next round`);
  }
  const lastErr = [...res.tail].reverse().find((l) => /❌|Error|failed/i.test(l));
  writeStatus({
    running: null,
    lastRun: { startedAt, endedAt: Date.now(), exit: res.code, tip, error: res.code ? (lastErr || '').slice(0, 300) : null },
  });
  process.exit(res.code);
}

main().catch((e) => {
  log('❌', e?.message ?? e);
  writeStatus({ running: null, lastRun: { startedAt: status.running?.startedAt || Date.now(), endedAt: Date.now(), exit: 1, error: String(e?.message ?? e).slice(0, 400) } });
  process.exit(1);
});
