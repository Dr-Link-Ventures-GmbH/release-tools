// test/server-clone.test.mjs — offline test (no server, no network): the right server clone for a target (v0.10.2).
//
//   node test/server-clone.test.mjs
//
// 1. expectedClone(): base clone, per-target clone, placeholders, missing configuration.
// 2. server-train.js started in the WRONG clone (as a caller older than 0.9.2 does it) hands over to the
//    server-train of the right clone; started in the right clone it does not; a target whose clone does not
//    exist is refused with a message that names the reason.
import { execSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expectedClone } from '../src/core/server-clone.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SERVER_TRAIN = path.join(ROOT, 'src', 'cli', 'server-train.js');
const fwd = (p) => p.replaceAll('\\', '/');
let failures = 0;
const check = (ok, what, detail = '') => { console.log(`${ok ? '  ✅' : '  ❌'} ${what}`); if (!ok) { failures++; if (detail) console.log(String(detail).split('\n').slice(-12).map((l) => `      | ${l}`).join('\n')); } };

console.log('1. Welcher Klon gehört zu welchem Ziel');
const cfg = (server) => ({ releaseTrain: { build: 'server', server } });
check(expectedClone(cfg({ clone: '/srv/App' }), 'production', 'App') === '/srv/App', 'ohne Ziel-Einstellungen gilt der Grundklon');
check(expectedClone(cfg({ clone: '/srv/App', targets: { staging: { clone: '/srv/staging/App' } } }), 'staging', 'App') === '/srv/staging/App', 'Ziel mit eigenem Klon');
check(expectedClone(cfg({ clone: '/srv/App', targets: { staging: { clone: '/srv/staging/App' } } }), 'production', 'App') === '/srv/App', 'anderes Ziel bleibt beim Grundklon');
check(expectedClone(cfg({ clone: '/srv/{target}/{repo}', targets: { staging: { liveUrl: 'x' } } }), 'staging', 'App') === '/srv/staging/App', 'Platzhalter {repo} und {target}');
check(expectedClone({}, 'production', 'App') === null && expectedClone(cfg({}), 'production', 'App') === null && expectedClone(null, 'x', 'y') === null, 'ohne Angabe: keine Aussage (null)');

console.log('\n2. server-train im falschen Klon');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'rt-clone-'));
const sh = (cmd, cwd) => execSync(cmd, { cwd, stdio: ['ignore', 'pipe', 'pipe'] }).toString().trim();
try {
  const prod = path.join(TMP, 'prod', 'App');
  const stag = path.join(TMP, 'staging', 'App');
  const missing = path.join(TMP, 'nowhere', 'App');
  sh('git init -q --bare -b main origin.git', TMP);
  fs.mkdirSync(path.dirname(prod), { recursive: true });
  sh(`git clone -q "${fwd(path.join(TMP, 'origin.git'))}" "${fwd(prod)}"`, TMP);
  fs.writeFileSync(path.join(prod, 'package.json'), JSON.stringify({
    name: 'app', version: '1.0.0', type: 'module',
    releaseTrain: { build: 'server', server: { clone: fwd(prod), targets: { staging: { clone: fwd(stag) }, preview: { clone: fwd(missing) } } } },
  }, null, 2));
  sh('git add -A && git -c user.name=t -c user.email=t@t commit -q -m init && git push -q origin HEAD:main', prod);
  // the staging clone: a clone with release-tools "installed" — here a stand-in that only reports where it runs
  fs.mkdirSync(path.dirname(stag), { recursive: true });
  sh(`git clone -q "${fwd(path.join(TMP, 'origin.git'))}" "${fwd(stag)}"`, TMP);
  const stub = path.join(stag, 'node_modules', '@linkventures', 'release-tools', 'src', 'cli');
  fs.mkdirSync(stub, { recursive: true });
  fs.writeFileSync(path.join(stub, 'server-train.js'),
    "console.log('STUB in ' + process.cwd().replaceAll('\\\\\\\\', '/') + ' args=' + process.argv.slice(2).join(',') + ' clone=' + process.env.RELEASE_CLONE_DIR + ' handed=' + process.env.RELEASE_TRAIN_HANDED_OVER);\nprocess.exit(7);\n");
  fs.writeFileSync(path.join(stag, 'node_modules', '@linkventures', 'release-tools', 'package.json'), '{"type":"module"}');

  const status = path.join(TMP, 'status.json');
  const run = (cwd, args) => spawnSync(process.execPath, [SERVER_TRAIN, ...args], {
    cwd, encoding: 'utf8', timeout: 60_000,
    env: { ...process.env, RELEASE_LOCAL: '1', RELEASE_CLONE_DIR: fwd(prod), RELEASE_STATUS_FILE: status, RELEASE_STATE_FILE: path.join(TMP, 'state.json'), RELEASE_TRAIN_HANDED_OVER: '' },
  });

  const a = run(prod, ['staging']);
  const outA = `${a.stdout}${a.stderr}`;
  check(/Handing over/.test(outA) && /STUB in .*staging\/App /.test(outA), 'Staging im Production-Klon gestartet: Übergabe an den Staging-Klon', outA);
  check(/args=staging/.test(outA) && outA.includes(`clone=${fwd(stag)}`) && /handed=1/.test(outA) && a.status === 7, 'mit denselben Argumenten, dem richtigen Klon in der Umgebung und dessen Exit-Code', outA);

  const b = run(prod, ['production']);
  const outB = `${b.stdout}${b.stderr}`;
  check(!/Handing over/.test(outB) && !/STUB in/.test(outB), 'Production im Production-Klon: keine Übergabe', outB);

  const c = run(prod, ['preview']);
  const outC = `${c.stdout}${c.stderr}`;
  let st = {}; try { st = JSON.parse(fs.readFileSync(status, 'utf8')); } catch { /* none */ }
  check(c.status === 1 && /belongs to the clone/.test(outC) && /is not a clone/.test(outC) && !/STUB in/.test(outC), 'Ziel, dessen Klon es nicht gibt: abgelehnt, mit Grund', outC);
  check(/belongs to the clone/.test(String(st.lastRun?.error)) && st.running === null, 'der Grund steht in der Statusdatei, die der Aufrufer liest', JSON.stringify(st));

  const d = spawnSync(process.execPath, [SERVER_TRAIN, 'staging'], { cwd: prod, encoding: 'utf8', timeout: 60_000, env: { ...process.env, RELEASE_LOCAL: '1', RELEASE_STATUS_FILE: status, RELEASE_TRAIN_HANDED_OVER: '1' } });
  check(d.status === 1 && /handed over once already/.test(`${d.stdout}${d.stderr}`), 'keine Endlosschleife: nur eine Übergabe');
} finally {
  fs.rmSync(TMP, { recursive: true, force: true, maxRetries: 3 });
}

console.log(`\n${failures ? `❌ ${failures} Prüfung(en) fehlgeschlagen` : '✅ alle Prüfungen grün'}`);
process.exit(failures ? 1 : 0);
