// test/train.test.mjs — end-to-end test of the release train against a throwaway target on alpha.
//
//   npm test                    (from the release-tools repo, on a machine with alpha access)
//   ONLY=5 npm test             (scenario 1 + a subset)
//
// Builds a dummy project in a temp dir: a local bare repo as "origin", a main checkout, worktrees as agents, a
// release clone created by the train itself, and a deploy target /home/temruk/rt-test/ on alpha (no sudo, no
// Apache, no product touched). The project depends on a packed copy of THIS working tree (npm pack), so the code
// under test is exactly what is checked out here. Scenarios — each one a bug or a promise of the train:
//   1. four agents push and release at once, the release clone does not exist yet (clone setup race, 0.7.6/0.7.8:
//      the git-ignored config the preinstall check needs is copied) → all live, fewer builds than agents,
//      versions only as tags, no release commit on main
//   2. a driver is killed mid-build → the next one breaks the dead lock via heartbeat and releases
//   3. a broken build of main is remembered → a rider fails fast without rebuilding; a fix push heals it
//   4. a rebase conflict on --push aborts cleanly (no rebase left in progress)
//   5. a commit that changes the bootstrap is deployed with the NEW bootstrap (0.7.5)
//   6. the old path (release.js, deploy.js) is refused in a train project (0.8.0)
//   7. release by branch name, with and without a local worktree (0.8.1)
//   8. --rollback puts the previous content back live under a new version and blocks the bad tip (0.8.2)
//   9. blackout window: no build starts inside it (0.8.3)
//  10. busy check: while the server reports a running job, no build starts; it goes once the job is done (0.8.6)
//  11. an agent with an older checkout (no busyCheck) still waits: the check of main in the release clone counts (0.8.8)
//  12. a version number is never used twice (0.9.1): the live version counts even when its tag is not on origin
//      yet, and a tag pushed by another train while this one builds makes the driver build again under the next
//      number instead of failing; stale node_modules (package.json pins a newer release-tools) stop the train
//  13. validation after going live (0.9.3): the release returns without waiting for the tests; a detached validator
//      checks the live commit in its own worktree and records it; a red commit is rolled back automatically to the
//      last one that passed (Slack 🔴 + ⏪), and the fix releases normally again
//  14. push and build at the same time (0.9.3): with the main checkout as release clone the caller takes the lock,
//      pushes in the background and builds its own commit meanwhile; a push that fails throws that build away,
//      nothing of it goes live, and the normal road releases the commit
//  (1 also checks the deploy archive packed in Node, 0.9.5: long paths, spaces/umlauts, empty directories)
//  15. delta deploy (0.9.6): the second release uploads only changed files, staging is built from hard links and
//      verified on the server; a file changed behind the deploy's back makes it upload everything again
//  16. the release lock has an owner (0.10.0): a build longer than the heartbeat limit keeps its lock (the heartbeat
//      runs while it builds), and a driver whose lock was taken over deploys nothing and rides along
//  17. the validator cannot fail silently and does not roll back lightly (0.10.0): red then green = no rollback but a
//      Slack 🟡; a hanging validation is stopped (🟠, no rollback); a validator that cannot start is reported; after a
//      rollback the gate is closed — the next push that still contains the red commit is stopped BEFORE the deploy,
//      the fix opens the gate again
//  18. runtime data inside the deploy target (preserveSubdirs, 0.10.0): it survives a deploy; when one directory
//      cannot be moved, the deploy stops, what was already moved is put back and the old version stays live
// Everything is removed afterwards (temp dir, remote dir) unless KEEP=1.
import { execSync, spawn, spawnSync } from 'node:child_process';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { compareVersions } from '../src/core/release-lock.js';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
// the packed copy installed in the test project (setup): edits to the working tree during a run do not change it
let TRAIN = path.join(ROOT, 'src', 'cli', 'train-release.js');
const A = require(process.env.ALPHA_CREDS || 'C:/Users/mail/projects/Claude/alpha-creds.cjs');
// A = { host, connect(), pass() } and optionally user / keyPath / remoteDir (machines other than the notebook)
const REMOTE = A.remoteDir || '/home/temruk/rt-test';
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'rt-test-'));
const RUNLOG = path.join(os.tmpdir(), 'rt-test-last-runs.log');
fs.writeFileSync(RUNLOG, '');
const fwd = (p) => p.replaceAll('\\', '/');

const sh = (cmd, cwd) => execSync(cmd, { cwd, stdio: ['ignore', 'pipe', 'pipe'] }).toString().trim();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// local stand-in for slack.com/api: every chat.postMessage of the train lands here (never real Slack)
const slackMessages = [];
const slackMock = http.createServer((req, res) => {
  let body = '';
  req.on('data', (d) => { body += d; });
  req.on('end', () => { try { slackMessages.push(JSON.parse(body).text); } catch { /* ignore */ } res.setHeader('Content-Type', 'application/json'); res.end('{"ok":true}'); });
});
await new Promise((r) => slackMock.listen(0, '127.0.0.1', r));
const SLACK_ENV = { RELEASE_SLACK_API: `http://127.0.0.1:${slackMock.address().port}`, RELEASE_SLACK_TOKEN: 'xoxb-test', RELEASE_SLACK_CHANNEL: 'CTEST' };
let failures = 0;
let lastOut = '';   // output of the last finished train run, printed when a check fails
function check(ok, what, detail = null) {
  console.log(`${ok ? '  ✅' : '  ❌'} ${what}`);
  if (!ok) { failures++; console.log(String(detail ?? lastOut).split(/\r?\n/).slice(-25).map((l) => `      | ${l}`).join('\n')); }
}

async function remote(cmd) {
  const ssh = await A.connect();
  try { return (await ssh.execCommand(cmd)).stdout.trim(); } finally { ssh.dispose(); }
}

/** One agent's train run; resolves with { code, out }. */
function train(cwd, args, env = {}) {
  let out = '';
  const child = spawn(process.execPath, [TRAIN, 'test', ...args], {
    cwd, env: { ...process.env, ...SLACK_ENV, RELEASE_TRAIN_POLL_MS: '2000', RELEASE_CLONE_DIR: fwd(path.join(TMP, '_release', 'proj')), ...env },
  });
  child.stdout.on('data', (d) => { out += d; });
  child.stderr.on('data', (d) => { out += d; });
  const done = new Promise((res) => child.on('close', (code) => { lastOut = out; fs.appendFileSync(RUNLOG, `\n===== ${path.basename(cwd)} ${args.join(' ')} → exit ${code}\n${out}`); res({ code, out }); }));
  return { child, done, get out() { return out; } };
}
const builds = (runs) => runs.reduce((n, r) => n + (r.out.match(/🚂 Driving/g) || []).length, 0);

function commit(dir, file, content, msg) {
  fs.writeFileSync(path.join(dir, file), content);
  sh(`git add -A && git commit -q -m "${msg}"`, dir);
}
function removeAndCommit(dir, file, msg) { sh(`git rm -q ${file} && git commit -q -m "${msg}"`, dir); }

function agent(name) {
  const dir = path.join(TMP, `agent-${name}`);
  sh(`git fetch -q origin && git worktree add -q "${fwd(dir)}" -b agent/${name} origin/main`, path.join(TMP, 'main'));
  return dir;
}

async function setup() {
  console.log(`🧪 temp: ${TMP}`);
  const tgz = sh(`npm pack --silent --pack-destination "${fwd(TMP)}"`, ROOT).split('\n').pop();
  sh(`git init -q --bare -b main origin.git`, TMP);
  const main = path.join(TMP, 'main');
  sh(`git clone -q "${fwd(path.join(TMP, 'origin.git'))}" main`, TMP);
  fs.mkdirSync(path.join(main, 'scripts'));
  fs.writeFileSync(path.join(main, 'package.json'), JSON.stringify({
    name: 'rt-test', version: '2026.1.0', private: true, type: 'module',
    scripts: {
      // 0.7.8: the release clone needs this git-ignored file before npm install even starts
      preinstall: "node -e \"require('fs').accessSync('.env.test')\"",
      build: 'node build.mjs',
    },
    dependencies: { '@linkventures/release-tools': `file:${fwd(path.join(TMP, tgz))}` },   // absolute: main checkout and release clone sit at different depths
  }, null, 2));
  fs.writeFileSync(path.join(main, 'build.mjs'), [
    "import fs from 'node:fs';",
    "if (fs.existsSync('FAIL_BUILD')) { console.error('build broken on purpose'); process.exit(1); }",
    "if (fs.existsSync('SLOW_BUILD')) await new Promise((r) => setTimeout(r, 90_000));",
    "if (fs.existsSync('PAUSE_BUILD')) await new Promise((r) => setTimeout(r, 25_000));",
    "const v = JSON.parse(fs.readFileSync('package.json', 'utf8')).version;",
    "fs.mkdirSync('dist', { recursive: true }); fs.writeFileSync('dist/index.txt', v + '\\n');",
    // 0.9.5 (own packer): a path longer than a tar header field, a name with a space and an umlaut, an empty directory
    "fs.mkdirSync('dist/deep/' + 'd'.repeat(90) + '/sub', { recursive: true }); fs.mkdirSync('dist/empty', { recursive: true });",
    "fs.writeFileSync('dist/deep/' + 'd'.repeat(90) + '/sub/' + 'x'.repeat(120) + '.txt', 'long\\n'); fs.writeFileSync('dist/deep/mit leerzeichen ü.txt', 'umlaut\\n');",
    // which repo content went live (rollback check)
    "fs.writeFileSync('dist/files.txt', fs.readdirSync('.').filter((n) => n.endsWith('.txt')).sort().join('\\n') + '\\n');",
  ].join('\n'));
  fs.writeFileSync(path.join(main, 'scripts', 'bootstrap.js'), bootstrapSource([]));
  fs.writeFileSync(path.join(main, '.gitignore'), 'node_modules/\ndist/\n.env.test\n');
  fs.writeFileSync(path.join(main, '.env.test'), `SSH_USER=${A.user || 'temruk'}\nSSH_KEY=${fwd(A.keyPath || path.join(os.homedir(), '.ssh', 'temruk@alpha.irenia.de.ed25519'))}\n`);
  // the release clone is a sibling of the main checkout's parent: <TMP>/_release/proj (RELEASE_CLONE_DIR)
  sh('npm install --no-audit --no-fund --silent && git add -A && git commit -q -m init && git push -q origin main', main);
  await remote(`rm -rf ${REMOTE} && mkdir -p ${REMOTE}`);
  TRAIN = path.join(main, 'node_modules', '@linkventures', 'release-tools', 'src', 'cli', 'train-release.js');
  if (!fs.existsSync(TRAIN)) throw new Error('packed release-tools not installed in the test project');
}

function bootstrapSource(postDeploy, preserve = []) {
  return `import { createRequire } from 'node:module';
import makeBootstrap from '@linkventures/release-tools/src/core/bootstrap-factory.js';
const require = createRequire(import.meta.url);
const A = require(${JSON.stringify(fwd(process.env.ALPHA_CREDS || 'C:/Users/mail/projects/Claude/alpha-creds.cjs'))});
process.env.SSH_HOST = A.host;
process.env.SSH_PASSPHRASE = A.pass();
export default makeBootstrap({
  remoteBasePath: '${REMOTE}/',
  validTargets: ['test'],
  defaultTarget: 'test',
  deployItems: [{ path: 'dist', isDir: true, remoteSubdir: 'dist', preserveSubdirs: ${JSON.stringify(preserve)} }],
  postDeployCommands: ${JSON.stringify(postDeploy)},
});
`;
}

async function scenarioParallel() {
  console.log('\n1. Vier Agenten gleichzeitig, Release-Klon existiert noch nicht');
  const dirs = ['a', 'b', 'c', 'd'].map(agent);
  dirs.forEach((d, i) => commit(d, `feature-${i}.txt`, `${i}\n`, `feature ${i}`));
  const runs = dirs.map((d) => train(d, ['--push']));
  const res = await Promise.all(runs.map((r) => r.done));
  check(res.every((r) => r.code === 0), `alle vier fertig (Exitcodes ${res.map((r) => r.code).join(',')})`);
  if (res.some((r) => r.code !== 0)) res.forEach((r, i) => r.code && console.log(`--- agent ${i}\n${r.out.slice(-1500)}`));
  const n = builds(runs);
  check(n >= 1 && n < 4, `weniger Builds als Agenten (${n})`);
  const live = await remote(`cat ${REMOTE}/test/dist/index.txt`);
  const tip = sh('git rev-parse main', path.join(TMP, 'origin.git'));
  const state = JSON.parse((await remote(`cat ${REMOTE}/.release-state-test.json`)) || '{}');
  check(state.commit === tip, `live = Spitze von main (${String(state.commit).slice(0, 7)})`);
  check(live === state.version, `ausgelieferte Version ${live} = Tag-Version`);
  const subjects = sh('git log main --format=%s', path.join(TMP, 'origin.git'));
  check(!/^release v/m.test(subjects), 'kein Release-Commit auf main');
  check(sh('git tag -l "v*"', path.join(TMP, 'origin.git')).split('\n').filter(Boolean).length === n, 'ein Tag je Build');
  check(fs.existsSync(path.join(TMP, '_release', 'proj', '.env.test')), 'ignorierte Konfiguration in den Klon kopiert');
  // 0.11.0: release-probe — login, release state, delivers nothing
  const probe = (...a) => spawnSync(process.execPath, [path.join(path.dirname(TRAIN), 'probe-release.js'), ...a], { cwd: path.join(TMP, 'main'), encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 120_000 });
  const p1 = probe('test');
  check(p1.status === 0 && new RegExp(`PROBE main test: SSH ok .* live ${state.version}`).test(p1.stdout), 'release-probe: Anmeldung und Live-Stand, liefert nichts aus', p1.stdout + p1.stderr);
  const p2 = probe();
  check(p2.status === 1 && /No valid target .*valid: test/.test(p2.stdout), 'release-probe ohne Ziel: Standard production kommt beim Projekt an (hier ungültig, sauber abgelehnt)', p2.stdout + p2.stderr);
  const packed = await remote(`cd ${REMOTE}/test/dist && cat deep/${'d'.repeat(90)}/sub/${'x'.repeat(120)}.txt && cat 'deep/mit leerzeichen ü.txt' && test -d empty && echo dir-ok && stat -c %A index.txt`);
  check(packed.replace(/\s+/g, ' ') === 'long umlaut dir-ok -rw-r--r--', 'eigener Packer: langer Pfad, Leerzeichen/Umlaut, leerer Ordner, lesbar für den Webserver');
}

async function scenarioKilledDriver() {
  console.log('\n2. Fahrer wird mitten im Build abgeschossen');
  const dir = agent('slow');
  commit(dir, 'SLOW_BUILD', '1\n', 'slow build');
  const run = train(dir, ['--push']);
  for (let i = 0; i < 120 && !/🚂 Driving/.test(run.out); i++) await sleep(1000);
  check(/🚂 Driving/.test(run.out), 'langsamer Build läuft');
  // kill the whole tree (the build is a grandchild): a dead agent, as after a tool timeout
  try { if (process.platform === 'win32') execSync(`taskkill /F /T /PID ${run.child.pid}`, { stdio: 'ignore' }); } catch { /* tree partly gone already */ }
  if (process.platform !== 'win32') run.child.kill('SIGKILL');
  await run.done;
  removeAndCommit(dir, 'SLOW_BUILD', 'fast again');
  const t0 = Date.now();
  const next = train(dir, ['--push'], { RELEASE_LOCK_HEARTBEAT_STALE_MIN: '0.5' });
  const r = await next.done;
  check(r.code === 0, `nächster Lauf übernimmt und released (${Math.round((Date.now() - t0) / 1000)} s)`);
  check(/Broke a dead release lock/.test(r.out), 'toter Lock per Herzschlag erkannt');
}

async function scenarioBrokenBuild() {
  console.log('\n3. Kaputter Build von main');
  const dir = agent('broken');
  commit(dir, 'FAIL_BUILD', '1\n', 'break the build');
  const first = await train(dir, ['--push']).done;
  check(first.code !== 0 && /build broken on purpose|Command failed/.test(first.out), 'Fahrer scheitert am Build');
  const rider = train(dir, ['--latest']);
  const second = await rider.done;
  check(second.code !== 0 && !/🚂 Driving/.test(second.out) && /failed/.test(second.out), 'Mitfahrer bricht sofort ab, ohne neu zu bauen');
  removeAndCommit(dir, 'FAIL_BUILD', 'fix the build');
  const third = await train(dir, ['--push']).done;
  check(third.code === 0, 'nach dem Fix wieder live');
  check(slackMessages.some((m) => m.startsWith('🔴') && /Build von main/.test(m)), 'Slack-Meldung 🔴 zum kaputten Build');
  check(slackMessages.some((m) => m.startsWith('🟢')), 'Slack-Meldung 🟢 wieder grün');
}

async function scenarioConflict() {
  console.log('\n4. Rebase-Konflikt bei --push');
  const x = agent('x');
  const y = agent('y');
  commit(x, 'shared.txt', 'from x\n', 'x edits shared');
  commit(y, 'shared.txt', 'from y\n', 'y edits shared');
  check((await train(x, ['--push']).done).code === 0, 'erster Agent released');
  const r = await train(y, ['--push']).done;
  check(r.code !== 0 && /conflicts/.test(r.out), 'zweiter Agent bekommt Konfliktmeldung');
  const mid = ['rebase-merge', 'rebase-apply'].some((d) => fs.existsSync(path.resolve(y, sh(`git rev-parse --git-path ${d}`, y))));
  check(!mid, 'kein halber Rebase im Worktree');
}

async function scenarioBootstrapChange() {
  console.log('\n5. Commit ändert die Projekt-Konfiguration');
  const dir = agent('boot');
  const marker = `${REMOTE}/marker-${Date.now()}`;
  commit(path.join(dir), 'scripts/bootstrap.js', bootstrapSource([`touch ${marker}`]), 'post-deploy marker');
  const r = await train(dir, ['--push']).done;
  check(r.code === 0, 'released');
  check((await remote(`test -f ${marker} && echo yes`)) === 'yes', 'neuer Post-Deploy-Befehl wurde ausgeführt');
}

async function scenarioLegacyRefused() {
  console.log('\n6. Alter Weg (release.js / deploy.js) in einem Zug-Projekt');
  const main = path.join(TMP, 'main');
  const run = (script, args) => new Promise((res) => {
    let out = '';
    const c = spawn(process.execPath, [path.join(path.dirname(TRAIN), script), 'test', ...args], { cwd: main });
    c.stdout.on('data', (d) => { out += d; }); c.stderr.on('data', (d) => { out += d; });
    c.on('close', (code) => res({ code, out }));
  });
  const before = sh('git rev-parse main', path.join(TMP, 'origin.git'));
  const rel = await run('release.js', ['--patch', '--branch=none']);
  check(rel.code !== 0 && /release train/.test(rel.out), 'npm run release wird abgewiesen');
  const dep = await run('deploy.js', []);
  check(dep.code !== 0 && /release train/.test(dep.out), 'npm run deploy wird abgewiesen');
  check(sh('git rev-parse main', path.join(TMP, 'origin.git')) === before, 'main unverändert');
}

async function scenarioBranch() {
  console.log('\n7. Release per Branch-Name (ersetzt die Wrapper von NAKPortal/NAKBase)');
  const main = path.join(TMP, 'main');
  const origin = path.join(TMP, 'origin.git');
  const live = async () => JSON.parse((await remote(`cat ${REMOTE}/.release-state-test.json`)) || '{}').commit;
  const onMainLive = async (subject) => {
    const sha = sh(`git log main --format=%H --grep="^${subject}$"`, origin).split('\n')[0];
    return !!sha && sh(`git merge-base --is-ancestor ${sha} ${await live()} && echo yes || echo no`, origin) === 'yes';
  };
  // a) branch with its own worktree, called from the main checkout as `release:prod -- agent/b7`
  const b7 = agent('b7');
  commit(b7, 'b7.txt', '7\n', 'b7 feature');
  const r1 = await train(main, ['agent/b7']).done;
  check(r1.code === 0 && /from its worktree/.test(r1.out), 'Branch mit Worktree released');
  if (r1.code !== 0) console.log(r1.out.slice(-1200));
  check(await onMainLive('b7 feature'), 'Commit von agent/b7 ist live');
  // b) branch only on origin (pushed from another machine), no local worktree, no local branch
  const b8 = agent('b8');
  commit(b8, 'b8.txt', '8\n', 'b8 feature');
  sh('git push -q origin agent/b8', b8);
  sh(`git worktree remove --force "${fwd(b8)}" && git branch -D -q agent/b8`, main);
  const r2 = await train(main, ['--branch=agent/b8']).done;
  check(r2.code === 0 && /temporary one/.test(r2.out), 'Branch nur auf origin released (temporärer Worktree)');
  check(await onMainLive('b8 feature'), 'Commit von agent/b8 ist live');
  check(!/release-train-/.test(sh('git worktree list', main)), 'temporärer Worktree wieder entfernt');
}

async function scenarioRollback() {
  console.log('\n8. Rollback auf die vorige Version');
  const main = path.join(TMP, 'main');
  const state = async () => JSON.parse((await remote(`cat ${REMOTE}/.release-state-test.json`)) || '{}');
  const files = async () => remote(`cat ${REMOTE}/test/dist/files.txt`);
  const dir = agent('bad');
  commit(dir, 'bad.txt', 'oops\n', 'bad change');
  check((await train(dir, ['--push']).done).code === 0, 'fehlerhafte Version released');
  const bad = await state();
  check((await files()).includes('bad.txt'), 'bad.txt ist live');
  const rb = await train(main, ['--rollback']).done;
  const after = await state();
  check(rb.code === 0 && /Rolling back/.test(rb.out), 'Rollback läuft durch');
  check(!(await files()).includes('bad.txt'), 'bad.txt ist nicht mehr live');
  check(compareVersions(after.version, bad.version) > 0 && after.rolledBack?.from === bad.version,
    `neue Versionsnummer ${after.version} > ${bad.version}, Rollback auf ${after.rolledBack?.to}`);
  check(slackMessages.some((m) => m.startsWith('⏪') && /Rollback/.test(m)), 'Slack-Meldung ⏪ zum Rollback');
  const rider = await train(dir, ['--latest']).done;
  check(rider.code !== 0 && /rolled back/.test(rider.out) && !/🚂 Driving/.test(rider.out), 'Mitfahrer liefert den zurückgerollten Stand nicht erneut aus');
  removeAndCommit(dir, 'bad.txt', 'fix: drop bad change');
  check((await train(dir, ['--push']).done).code === 0, 'Fix danach normal released');
  check(!(await files()).includes('bad.txt') && (await state()).commit === sh('git rev-parse main', path.join(TMP, 'origin.git')), 'live = neue Spitze ohne bad.txt');
}

async function scenarioBlackout() {
  console.log('\n9. Sperrzeit (z. B. TomicFunds-Tageslauf 06:25–07:00)');
  // a window from the current Berlin minute to the start of the minute after next: 1–2 minutes of blackout
  const berlin = () => new Intl.DateTimeFormat('de-DE', { timeZone: 'Europe/Berlin', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
    .format(new Date()).split(':').map(Number);
  const [h, m] = berlin();
  const hm = (x) => `${String(Math.floor(x / 60) % 24).padStart(2, '0')}:${String(x % 60).padStart(2, '0')}`;
  const window = `${hm(h * 60 + m)}-${hm(h * 60 + m + 2)}`;
  const dir = agent('blackout');
  commit(dir, 'blackout.txt', '9\n', 'commit during blackout');
  const t0 = Date.now();
  const r = await train(dir, ['--push'], { RELEASE_TRAIN_BLACKOUT: window }).done;
  const waited = Math.round((Date.now() - t0) / 1000);
  check(/⏸ Blackout/.test(r.out), `Sperrzeit ${window} erkannt`);
  check(r.code === 0 && /🚂 Driving/.test(r.out), `nach der Sperrzeit gebaut und live (${waited} s)`);
  const drivingAt = (r.out.match(/\[(\d\d:\d\d):\d\d\] 🚂 Driving/) || [])[1];
  check(!!drivingAt && drivingAt >= hm(h * 60 + m + 2).slice(0, 5), `Build erst ab ${hm(h * 60 + m + 2)} gestartet (${drivingAt})`);
}

async function scenarioBusy() {
  console.log('\n10. Server beschäftigt (z. B. TomicFunds-Tageslauf oder Modell-Freigabe läuft)');
  await remote(`echo "assess-all 97 of 2579" > ${REMOTE}/BUSY`);
  const dir = agent('busy');
  commit(dir, 'busy.txt', '10\n', 'commit while server busy');
  const run = train(dir, ['--push'], { RELEASE_TRAIN_BUSY_CHECK: `cat ${REMOTE}/BUSY 2>/dev/null` });
  await sleep(15_000);
  check(/⏸ Server busy \(assess-all 97 of 2579\)/.test(run.out), 'laufender Job erkannt');
  check(!/🚂 Driving/.test(run.out), 'kein Build, solange der Job läuft');
  await remote(`rm -f ${REMOTE}/BUSY`);
  const r = await run.done;
  check(r.code === 0 && /🚂 Driving/.test(r.out) && /is live on test/.test(r.out), 'nach Ende des Jobs gebaut und live');
  const bad = await train(dir, [], { RELEASE_TRAIN_BUSY_CHECK: 'exit 7' }).done;
  check(bad.code === 0, 'fehlerhafte Prüfung blockiert nicht');
}

async function scenarioBusyFromMain() {
  console.log('\n11. Älterer Checkout ohne busyCheck: es gilt die Prüfung von main im Release-Klon');
  const old = agent('busy-old');                                   // created before main gets the busy check
  const a = agent('busy-cfg');
  const pkg = JSON.parse(fs.readFileSync(path.join(a, 'package.json'), 'utf8'));
  pkg.releaseTrain = { ...(pkg.releaseTrain || {}), busyCheck: `cat ${REMOTE}/BUSY 2>/dev/null` };
  fs.writeFileSync(path.join(a, 'package.json'), JSON.stringify(pkg, null, 2));
  sh('git add package.json && git commit -q -m "busy check on main"', a);
  const first = await train(a, ['--push']).done;
  check(first.code === 0, 'main mit busyCheck released');
  await remote(`echo "Modell-Freigabe 5 von 9" > ${REMOTE}/BUSY`);
  commit(old, 'old.txt', '11\n', 'commit from an older checkout');
  const run = train(old, ['--push']);
  await sleep(15_000);
  check(/⏸ (Server busy|Built .* but the server is busy)/.test(run.out), 'älterer Checkout wartet trotzdem');
  check(!/is live on test/.test(run.out), 'kein Deploy, solange der Job läuft');
  await remote(`rm -f ${REMOTE}/BUSY`);
  const r = await run.done;
  check(r.code === 0 && /is live on test/.test(r.out), 'nach Ende des Jobs live');
}

async function scenarioVersionTaken() {
  console.log('\n12. Versionsnummer schon vergeben (Marke eines anderen Zugs)');
  const origin = path.join(TMP, 'origin.git');
  const state = async () => JSON.parse((await remote(`cat ${REMOTE}/.release-state-test.json`)) || '{}');
  const next = (v) => { const [y, m, p] = v.split('.').map(Number); return `${y}.${m}.${p + 1}`; };
  // a) a server train released "ahead", its tag has not reached origin yet (the caller pushes it later or never)
  const before = await state();
  const ahead = next(before.version);
  await remote(`printf %s '${JSON.stringify({ ...before, version: ahead })}' > ${REMOTE}/.release-state-test.json`);
  const dir = agent('taken');
  commit(dir, 'taken-a.txt', '12\n', 'commit after an untagged server release');
  const r1 = await train(dir, ['--push']).done;
  const s1 = await state();
  check(r1.code === 0 && compareVersions(s1.version, ahead) > 0, `live Version ${ahead} ohne Marke auf origin: nächster Build nimmt ${s1.version}, nicht noch einmal ${ahead}`);
  check(!sh('git tag -l "v*"', origin).split('\n').includes(`v${ahead}`), `v${ahead} wurde nicht ein zweites Mal vergeben`);
  check(Array.isArray(s1.recent) && s1.recent[0]?.version === s1.version && s1.recent[0]?.commit === s1.commit, 'Release-Stand führt die letzten Releases (recent)');
  // b) another train pushes "our" tag while we build
  commit(dir, 'PAUSE_BUILD', '1\n', 'build pauses 25 s');
  const run = train(dir, ['--push']);
  let v = null;
  for (let i = 0; i < 120 && !v; i++) { v = (run.out.match(/🚂 Driving (\S+)/) || [])[1] || null; if (!v) await sleep(500); }
  check(!!v, `Fahrer baut ${v}`);
  sh(`git tag v${v} ${before.commit}`, origin);   // the other train's push
  const r2 = await run.done;
  const s2 = await state();
  check(r2.code === 0 && /was taken by another train/.test(r2.out), 'vergebene Nummer erkannt, kein Abbruch');
  check((r2.out.match(/🚂 Driving/g) || []).length === 2 && compareVersions(s2.version, v) > 0, `neu gebaut und live als ${s2.version}`);
  check(sh(`git rev-parse v${v}`, origin) === before.commit, `Marke v${v} des anderen Zugs unverändert`);
  check((await remote(`cat ${REMOTE}/test/dist/index.txt`)) === s2.version, 'ausgelieferte Version = Release-Stand');
  removeAndCommit(dir, 'PAUSE_BUILD', 'no pause');
  // c) package.json pins a newer release-tools than the one that runs
  const pkgFile = path.join(dir, 'package.json');
  const pkg = JSON.parse(fs.readFileSync(pkgFile, 'utf8'));
  const keep = pkg.dependencies['@linkventures/release-tools'];
  pkg.dependencies['@linkventures/release-tools'] = 'github:Dr-Link-Ventures-GmbH/release-tools#v99.0.0';
  fs.writeFileSync(pkgFile, JSON.stringify(pkg, null, 2));
  const r3 = await train(dir, ['--latest']).done;
  check(r3.code !== 0 && /node_modules is stale/.test(r3.out), 'veraltetes node_modules: Zug hält mit klarer Meldung an');
  pkg.dependencies['@linkventures/release-tools'] = keep;
  fs.writeFileSync(pkgFile, JSON.stringify(pkg, null, 2));
}

async function scenarioValidateAfter() {
  console.log('\n13. Prüfung nach dem Livegang, Rot rollt automatisch zurück');
  const env = { RELEASE_VALIDATE_MODE: 'after', RELEASE_VALIDATE_CMD: 'node validate.mjs' };
  const state = async () => JSON.parse((await remote(`cat ${REMOTE}/.release-state-test.json`)) || '{}');
  const good = async () => JSON.parse((await remote(`cat ${REMOTE}/.release-validated-test.json 2>/dev/null`)) || '{}');
  const files = async () => remote(`cat ${REMOTE}/test/dist/files.txt`);
  const until = async (fn, secs) => { for (const t0 = Date.now(); Date.now() - t0 < secs * 1000; await sleep(2000)) if (await fn()) return true; return false; };
  const idle = () => until(() => !fs.existsSync(path.join(TMP, '_release', 'proj-validate.running')) && !fs.existsSync(path.join(TMP, '_release', 'proj-validate.waiting')), 240);
  const before = await state();
  const dir = agent('val');
  // the "tests": slow enough that waiting for them would show, red while RED.txt exists
  commit(dir, 'validate.mjs', "import fs from 'node:fs';\nawait new Promise((r) => setTimeout(r, 8000));\nif (fs.existsSync('RED.txt')) { console.error('test suite red on purpose'); process.exit(1); }\nfs.accessSync('node_modules/@linkventures/release-tools/package.json');\n", 'add validation');
  const t1 = Date.now();
  const r1 = await train(dir, ['--push'], env).done;
  const tookMs = Date.now() - t1;
  const s1 = await state();
  check(r1.code === 0 && /Validation runs after the release/.test(r1.out) && !/Validation in parallel/.test(r1.out), 'Release kehrt zurück, ohne auf die Prüfung zu warten');
  check((await good()).commit === before.commit, `vorher live gewesener Stand ${before.version} gilt als geprüft`);
  check(await until(async () => (await good()).commit === s1.commit, 240), `Prüfer trägt ${s1.version} danach als geprüft ein (Release selbst: ${Math.round(tookMs / 1000)} s)`);
  await idle();
  commit(dir, 'RED.txt', 'x\n', 'break the tests');
  const r2 = await train(dir, ['--push'], env).done;
  const s2 = await state();
  check(r2.code === 0 && (await files()).includes('RED.txt'), `rote Version ${s2.version} ist zunächst live`);
  check(await until(async () => !(await files()).includes('RED.txt'), 240), 'Prüfer rollt automatisch zurück: RED.txt ist nicht mehr live');
  await idle();
  const s3 = await state();
  check(s3.rolledBack?.to === s1.version && s3.commit === s1.commit && compareVersions(s3.version, s2.version) > 0, `zurück auf den Stand von ${s1.version}, live als ${s3.version}`);
  check((await good()).commit === s1.commit, 'geprüfter Stand bleibt der letzte grüne');
  check(slackMessages.some((m) => m.startsWith('🔴') && /NACH dem Livegang/.test(m) && /red on purpose/.test(m)), 'Slack-Meldung 🔴 mit dem Ende des Prüfprotokolls');
  const rider = await train(dir, ['--latest'], env).done;
  check(rider.code !== 0 && !/🚂 Driving/.test(rider.out), 'rote Spitze wird nicht erneut ausgeliefert');
  removeAndCommit(dir, 'RED.txt', 'fix the tests');
  check((await train(dir, ['--push'], env).done).code === 0, 'Fix danach normal released');
  const s4 = await state();
  check(await until(async () => (await good()).commit === s4.commit, 240), `Fix ${s4.version} ist geprüft`);
  await idle();
}

async function scenarioFastPath() {
  console.log('\n14. Push und Bau gleichzeitig (Haupt-Checkout als Release-Klon)');
  const main = path.join(TMP, 'main');
  // no busy check here: scenario 11 leaves one on main, and with one the train deliberately takes the normal road
  const env = { RELEASE_CLONE_DIR: fwd(main), RELEASE_TRAIN_BUSY_CHECK: '' };
  const state = async () => JSON.parse((await remote(`cat ${REMOTE}/.release-state-test.json`)) || '{}');
  const originTip = () => sh('git rev-parse main', path.join(TMP, 'origin.git'));
  const tags = () => sh('git tag -l "v*"', path.join(TMP, 'origin.git')).split('\n').filter(Boolean);
  const dir = agent('fast');
  commit(dir, 'fast1.txt', '1\n', 'fast one');
  const r1 = await train(dir, ['--push'], env).done;   // first run here also stamps node_modules of the main checkout
  const s1 = await state();
  check(r1.code === 0 && /⚡ Train is free/.test(r1.out) && (r1.out.match(/🚂 Driving/g) || []).length === 1, 'Schnellweg: Sperre zuerst, ein Bau');
  check(s1.commit === originTip() && s1.commit === sh('git rev-parse HEAD', dir), 'live = gepushte Spitze von main');
  check(tags().includes(`v${s1.version}`), `Tag v${s1.version} liegt auf origin`);
  // the push fails once (stand-in for losing the race to another agent)
  // the train pushes with --no-verify (0.9.4), so origin itself refuses: once, and only the branch, not the tag
  const hook = path.join(TMP, 'origin.git', 'hooks', 'pre-receive');
  const marker = fwd(path.join(TMP, 'fail-push-once'));
  fs.writeFileSync(marker, '');
  fs.writeFileSync(hook, `#!/bin/sh\nwhile read old new ref; do\n  if [ "$ref" = "refs/heads/main" ] && [ -e "${marker}" ]; then rm -f "${marker}"; exit 1; fi\ndone\nexit 0\n`, { mode: 0o755 });
  commit(dir, 'fast2.txt', '2\n', 'fast two');
  const n0 = tags().length;
  const r2 = await train(dir, ['--push'], env).done;
  fs.rmSync(hook, { force: true });
  const s2 = await state();
  check(r2.code === 0 && /lost the race/.test(r2.out) && /taking the normal road/.test(r2.out), 'verlorener Push: Bau verworfen, normaler Weg');
  check(s2.commit === originTip() && s2.commit === sh('git rev-parse HEAD', dir) && compareVersions(s2.version, s1.version) > 0, `danach live: ${s2.version} = Spitze von main`);
  check(tags().length === n0 + 1, 'genau ein neuer Tag (der des verworfenen Baus ist zurückgenommen)');
}

async function scenarioDelta() {
  console.log('\n15. Nur geänderte Dateien hochladen, auf dem Server geprüft');
  const main = path.join(TMP, 'main');
  const env = { RELEASE_CLONE_DIR: fwd(main), RELEASE_TRAIN_BUSY_CHECK: '' };
  const files = async () => remote(`cat ${REMOTE}/test/dist/files.txt`);
  const umlaut = async () => remote(`cat '${REMOTE}/test/dist/deep/mit leerzeichen ü.txt'`);
  const dir = agent('delta');
  commit(dir, 'delta1.txt', '1\n', 'delta one');
  const r1 = await train(dir, ['--push'], env).done;   // writes the manifest (the deploy before may have had none)
  check(r1.code === 0 && (await remote(`test -s ${REMOTE}/test/.deploy-manifest-dist.json && echo ja`)) === 'ja', 'Release schreibt das Verzeichnis der ausgelieferten Dateien');
  const inode = await remote(`stat -c %i '${REMOTE}/test/dist/deep/mit leerzeichen ü.txt'`);
  removeAndCommit(dir, 'delta1.txt', 'delta one away');
  commit(dir, 'delta2.txt', '2\n', 'delta two');
  const r2 = await train(dir, ['--push'], env).done;
  const m = r2.out.match(/Delta: (\d+) of (\d+) files changed/);
  check(r2.code === 0 && m && Number(m[1]) < Number(m[2]) && /Staging verified on the server/.test(r2.out), `nur geänderte Dateien hochgeladen (${m ? `${m[1]} von ${m[2]}` : 'kein Delta'}), Ergebnis auf dem Server geprüft`);
  const f2 = await files();
  check(f2.includes('delta2.txt') && !f2.includes('delta1.txt') && (await remote(`cat ${REMOTE}/test/dist/index.txt`)) === JSON.parse(await remote(`cat ${REMOTE}/.release-state-test.json`)).version, 'Inhalt stimmt: neu da, altes weg, Version aktuell');
  check((await remote(`stat -c %i '${REMOTE}/test/dist/deep/mit leerzeichen ü.txt'`)) === inode && (await umlaut()) === 'umlaut' && (await remote(`test -d ${REMOTE}/test/dist/empty && echo ja`)) === 'ja', 'unveränderte Datei wurde nicht neu übertragen, leerer Ordner bleibt');
  // somebody edits a file on the server: the next delta must not trust what is there
  await remote(`echo manipuliert >> '${REMOTE}/test/dist/deep/mit leerzeichen ü.txt'`);
  commit(dir, 'delta3.txt', '3\n', 'delta three');
  const r3 = await train(dir, ['--push'], env).done;
  check(r3.code === 0 && /does not match the build/.test(r3.out) && /uploading everything/.test(r3.out), 'auf dem Server veränderte Datei: Delta verworfen, alles neu hochgeladen');
  check((await umlaut()) === 'umlaut' && (await files()).includes('delta3.txt'), 'danach ist der Inhalt wieder der gebaute');
}

async function scenarioLockOwner() {
  console.log('\n16. Die Sperre hat einen Eigentümer');
  const state = async () => JSON.parse((await remote(`cat ${REMOTE}/.release-state-test.json`)) || '{}');
  const until = async (fn, secs) => { for (const t0 = Date.now(); Date.now() - t0 < secs * 1000; await sleep(1000)) if (await fn()) return true; return false; };
  const a = agent('lock-a');
  const rider = agent('lock-r');
  commit(a, 'PAUSE_BUILD', 'x\n', 'slow build (25 s)');
  // a) 25 s of build, heartbeat every 3 s, a waiter that would break a lock silent for 12 s
  const drv = train(a, ['--push'], { RELEASE_LOCK_HEARTBEAT_SEC: '3' });
  await sleep(6000);
  const rid = train(rider, ['--latest'], { RELEASE_LOCK_HEARTBEAT_STALE_MIN: '0.2' });
  const [d1, r1] = [await drv.done, await rid.done];
  check(d1.code === 0 && r1.code === 0 && !/Broke a dead release lock/.test(r1.out) && builds([d1, r1]) === 1, 'langer Bau behält seine Sperre: der Wartende bricht sie nicht und fährt mit');
  // b) the lock is taken over mid-build
  commit(a, 'lock2.txt', '2\n', 'second slow release');
  const run = train(a, ['--push']);
  const locked = await until(() => /🚂 Driving/.test(run.out), 40);
  await sleep(4000);
  await remote(`echo '{"host":"another driver"}' > ${REMOTE}/.release-lock-test/owner.json`);
  const lost = await until(() => /lock was taken over/.test(run.out), 60);
  const mid = await state();
  check(locked && lost && mid.commit !== sh('git rev-parse HEAD', a), 'übernommene Sperre: der alte Fahrer liefert nichts aus');
  check((await remote(`cat ${REMOTE}/.release-lock-test/owner.json`)).includes('another driver'), 'und lässt die fremde Sperre stehen');
  await remote(`rm -rf ${REMOTE}/.release-lock-test`);
  const r2 = await run.done;
  check(r2.code === 0 && (await state()).commit === sh('git rev-parse HEAD', a), 'danach fährt er mit bzw. neu und der Commit geht live');
  removeAndCommit(a, 'PAUSE_BUILD', 'fast build again');
  check((await train(a, ['--push']).done).code === 0, 'aufgeräumt');
}

async function scenarioValidatorHardened() {
  console.log('\n17. Prüfer fällt nicht lautlos aus und rollt nicht leichtfertig zurück');
  const env = { RELEASE_VALIDATE_MODE: 'after', RELEASE_VALIDATE_CMD: 'node validate.mjs' };
  const state = async () => JSON.parse((await remote(`cat ${REMOTE}/.release-state-test.json`)) || '{}');
  const good = async () => JSON.parse((await remote(`cat ${REMOTE}/.release-validated-test.json 2>/dev/null`)) || '{}');
  const files = async () => remote(`cat ${REMOTE}/test/dist/files.txt`);
  const until = async (fn, secs) => { for (const t0 = Date.now(); Date.now() - t0 < secs * 1000; await sleep(2000)) if (await fn()) return true; return false; };
  const idle = () => until(() => !fs.existsSync(path.join(TMP, '_release', 'proj-validate.running')) && !fs.existsSync(path.join(TMP, '_release', 'proj-validate.waiting')), 240);
  const validated = async () => { const s = await state(); return (await until(async () => (await good()).commit === s.commit, 240)) && s; };
  const dir = agent('hard');
  const flakyId = `${Date.now()}`;
  commit(dir, 'validate.mjs', [
    "import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path';",
    "if (fs.existsSync('HANG.txt')) await new Promise((r) => setTimeout(r, 600_000));",
    "if (fs.existsSync('FLAKY.txt')) { const m = path.join(os.tmpdir(), 'rt-flaky-' + fs.readFileSync('FLAKY.txt', 'utf8').trim()); if (!fs.existsSync(m)) { fs.writeFileSync(m, ''); console.error('flaky test red once'); process.exit(1); } }",
    "if (fs.existsSync('RED.txt')) { console.error('test suite red on purpose'); process.exit(1); }",
  ].join('\n') + '\n', 'validation with switches');
  check((await train(dir, ['--push'], env).done).code === 0 && !!(await validated()), 'Ausgangsstand geprüft');
  await idle();

  // red once, then green
  commit(dir, 'FLAKY.txt', `${flakyId}\n`, 'a test that wobbles');
  check((await train(dir, ['--push'], env).done).code === 0, 'wackeliger Stand released');
  const sF = await validated();
  check(!!sF && (await files()).includes('FLAKY.txt') && sF.commit === sh('git rev-parse HEAD', dir), 'erster Lauf rot, zweiter grün: geprüft, kein Rollback');
  check(slackMessages.some((x) => x.startsWith('🟡') && /ersten Lauf rot/.test(x) && /flaky test red once/.test(x)), 'Slack-Meldung 🟡 zum wackeligen Test');
  await idle();
  try { fs.rmSync(path.join(os.tmpdir(), `rt-flaky-${flakyId}`)); } catch { /* not there */ }

  // a validation that never ends
  commit(dir, 'HANG.txt', 'x\n', 'a validation that hangs');
  check((await train(dir, ['--push'], { ...env, RELEASE_VALIDATE_TIMEOUT_MIN: '0.15' }).done).code === 0, 'hängender Stand released');
  const sH = await state();
  check(await until(() => slackMessages.some((x) => x.startsWith('🟠') && /Zeitlimit/.test(x)), 120), 'hängende Prüfung wird abgebrochen und gemeldet (🟠)');
  await idle();
  check((await files()).includes('HANG.txt') && (await good()).commit !== sH.commit && (await state()).commit === sH.commit, 'ohne Urteil: nicht als geprüft vermerkt, kein Rollback');
  removeAndCommit(dir, 'HANG.txt', 'no hang any more');
  check((await train(dir, ['--push'], env).done).code === 0 && !!(await validated()), 'danach wieder normal geprüft');
  await idle();

  // a validator that cannot start
  fs.writeFileSync(path.join(TMP, 'blocker'), 'a file where a directory is expected');
  commit(dir, 'nostart.txt', 'x\n', 'validator cannot start');
  const n0 = slackMessages.length;
  const rN = await train(dir, ['--push'], { ...env, RELEASE_VALIDATE_DIR: fwd(path.join(TMP, 'blocker', 'sub', 'validate')) }).done;
  check(rN.code === 0 && (await files()).includes('nostart.txt'), 'Prüfer startet nicht: der Release ist trotzdem sauber durch');
  check(await until(() => slackMessages.slice(n0).some((x) => x.startsWith('🟠') && /NICHT geprüft/.test(x)), 30), 'und es wird gemeldet (🟠)');
  commit(dir, 'again.txt', 'x\n', 'validated again');
  check((await train(dir, ['--push'], env).done).code === 0 && !!(await validated()), 'nächster Release holt die Prüfung nach');
  await idle();
  const sGood = await state();

  // red twice → rollback → gate
  commit(dir, 'RED.txt', 'x\n', 'break the tests');
  check((await train(dir, ['--push'], env).done).code === 0, 'roter Stand released');
  check(await until(async () => !(await files()).includes('RED.txt'), 240), 'zwei rote Läufe: automatisch zurückgerollt');
  await idle();
  const sR = await state();
  check(sR.commit === sGood.commit && !!sR.gate && (await good()).commit === sGood.commit, 'Schranke gesetzt, geprüfter Stand = zurückgerollter Stand');
  const other = agent('hard-other');   // another agent: its push still contains the red commit
  commit(other, 'other.txt', 'x\n', 'unrelated change on top of the red commit');
  const rO = await train(other, ['--push'], env).done;
  check(rO.code !== 0 && /\(gate\)/.test(rO.out) && /Validation failed/.test(rO.out), 'fremder Push auf den roten Stand: Prüfung VOR dem Livegang hält ihn auf');
  const fO = await files();
  check(!fO.includes('RED.txt') && !fO.includes('other.txt') && (await state()).commit === sGood.commit, 'live bleibt der gute Stand');
  sh('git pull -q --rebase origin main', dir);
  removeAndCommit(dir, 'RED.txt', 'fix the tests');
  const rF = await train(dir, ['--push'], env).done;
  const sFix = await state();
  check(rF.code === 0 && /Gate open again/.test(rF.out) && !sFix.gate && (await good()).commit === sFix.commit, 'der Fix besteht vor dem Livegang, Schranke wieder offen, Stand geprüft');
  check((await files()).includes('other.txt') && !(await files()).includes('RED.txt'), 'live: Fix samt der fremden Änderung');
  await idle();
}

async function scenarioPreserve() {
  console.log('\n18. Laufzeitdaten im Zielordner überleben, ein Fehler stellt alles zurück');
  const live = `${REMOTE}/test/dist`;
  const version = async () => remote(`cat ${live}/index.txt`);
  const data = async () => remote(`cat ${live}/uploads/a.jpg 2>&1; cat '${live}/data dir/x.txt' 2>&1`);
  const dir = agent('keep');
  commit(dir, 'scripts/bootstrap.js', bootstrapSource([], ['uploads', 'data dir', 'link']), 'runtime data inside dist');
  check((await train(dir, ['--push']).done).code === 0, 'Konfiguration mit preserveSubdirs released');
  await remote(`mkdir -p ${live}/uploads '${live}/data dir' && echo foto > ${live}/uploads/a.jpg && echo daten > '${live}/data dir/x.txt' && ln -s /nonexistent/target-of-a-link ${live}/link`);
  commit(dir, 'keep1.txt', '1\n', 'release over runtime data');
  const r1 = await train(dir, ['--push']).done;
  const v1 = await version();
  check(r1.code === 0 && /preserve kept uploads/.test(r1.out) && /preserve kept data dir/.test(r1.out) && (await data()) === 'foto\ndaten', 'Deploy läuft durch, beide Ordner samt Inhalt sind noch da');
  check((await remote(`readlink ${live}/link`)) === '/nonexistent/target-of-a-link', 'eine Verknüpfung mit (gerade) fehlendem Ziel wird mitgenommen');
  // the second directory cannot be moved (a directory needs write permission on itself to get a new parent)
  await remote(`chmod a-w '${live}/data dir'`);
  commit(dir, 'keep2.txt', '2\n', 'release that cannot move the data');
  const r2 = await train(dir, ['--push']).done;
  check(r2.code !== 0 && /preserve-failed data dir/.test(r2.out), 'nicht verschiebbarer Ordner: Deploy bricht ab');
  check((await version()) === v1 && (await data()) === 'foto\ndaten', 'alte Version bleibt live, der schon verschobene Ordner ist zurück, nichts fehlt');
  check(slackMessages.some((x) => x.startsWith('🔴') && /Deploy von/.test(x) && /preserve-failed/.test(x)), 'Slack-Meldung 🔴 nennt den Grund');
  await remote(`chmod u+w '${live}/data dir'`);
  const r3 = await train(dir, ['--latest']).done;
  check(r3.code === 0 && (await version()) !== v1 && (await data()) === 'foto\ndaten', 'nach behobener Ursache geht derselbe Stand live, Daten unverändert');
}

async function main() {
  const t0 = Date.now();
  try {
    await setup();
    // ONLY=1,5 runs a subset (scenario 1 always runs first: it sets up the release clone)
    const only = (process.env.ONLY || '').split(',').filter(Boolean);
    const want = (n) => !only.length || only.includes(String(n));
    const timed = async (fn) => { const t = Date.now(); await fn(); console.log(`  ⏱ ${Math.round((Date.now() - t) / 1000)} s`); };
    await timed(scenarioParallel);
    if (want(2)) await timed(scenarioKilledDriver);
    if (want(3)) await timed(scenarioBrokenBuild);
    if (want(4)) await timed(scenarioConflict);
    if (want(5)) await timed(scenarioBootstrapChange);
    if (want(6)) await timed(scenarioLegacyRefused);
    if (want(7)) await timed(scenarioBranch);
    if (want(8)) await timed(scenarioRollback);
    if (want(9)) await timed(scenarioBlackout);
    if (want(10)) await timed(scenarioBusy);
    if (want(11)) await timed(scenarioBusyFromMain);
    if (want(12)) await timed(scenarioVersionTaken);
    if (want(13)) await timed(scenarioValidateAfter);
    if (want(14)) await timed(scenarioFastPath);
    if (want(15)) await timed(scenarioDelta);
    if (want(16)) await timed(scenarioLockOwner);
    if (want(17)) await timed(scenarioValidatorHardened);
    if (want(18)) await timed(scenarioPreserve);
  } finally {
    if (process.env.KEEP !== '1') {
      await remote(`rm -rf ${REMOTE}`).catch(() => {});
      try { sh('git worktree prune', path.join(TMP, 'main')); } catch { /* ignore */ }
      fs.rmSync(TMP, { recursive: true, force: true, maxRetries: 3 });
    }
  }
  console.log(`\n${failures ? `❌ ${failures} Prüfung(en) fehlgeschlagen` : '✅ alle Prüfungen grün'} (${Math.round((Date.now() - t0) / 1000)} s)`);
  slackMock.close();
  process.exit(failures ? 1 : 0);
}

main().catch((e) => { console.error('❌', e); process.exit(1); });
