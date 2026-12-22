// test/logic.test.mjs — offline test of the train's pure logic (no server, no network), v0.11.0.
//
//   node test/logic.test.mjs
//
// CalVer and the next version, the version in package.json/lockfile, delta deploy decisions, the tar writer (unpacked
// with the system's tar), blackout windows, local locks, the clone lock, and a mistyped target.
import { execSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { calverNext, takeLocalLock, dropLocalLock, touchLocalLock } from '../src/train/util.js';
import { nextVersion, setVersion } from '../src/train/version.js';
import { gates, parseBlackout, activeBlackout } from '../src/train/gates.js';
import { withCloneLock } from '../src/train/clone.js';
import { diff, plainNames, localManifest, digestOf } from '../src/core/delta.js';
import { packDir } from '../src/core/pack.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
let failures = 0;
const check = (ok, what, detail = '') => { console.log(`${ok ? '  ✅' : '  ❌'} ${what}`); if (!ok) { failures++; if (detail) console.log(`      | ${String(detail).slice(0, 400)}`); } };
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'rt-logic-'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const origLog = console.log;
const quiet = (fn) => { console.log = () => {}; try { return fn(); } finally { console.log = origLog; } };

try {
  // ── 1. CalVer ────────────────────────────────────────────────────────────────────────────────────────────────────
  console.log('1. Versionsnummern');
  const now = new Date(); const Y = now.getFullYear(); const M = now.getMonth() + 1;
  check(calverNext(`${Y}.${M}.7`) === `${Y}.${M}.8`, 'gleicher Monat: Patch +1');
  check(calverNext(`${Y - 1}.12.99`) === `${Y}.${M}.0`, 'neuer Monat: Patch beginnt bei 0');
  check(calverNext(null) === `${Y}.${M}.0`, 'nichts bekannt: Monatsbeginn');
  check(nextVersion([`${Y}.${M}.5`, null], [`${Y}.${M}.7`, `${Y}.${M}.8`, `${Y}.${M}.3`]) === `${Y}.${M}.9`, 'höchster Tag zählt, nicht nur die bekannten Versionen');
  check(nextVersion([`${Y}.${M}.12`], [`${Y}.${M}.9`]) === `${Y}.${M}.13`, 'Live-Version über allen Tags zählt (Tag eines Server-Zugs noch nicht auf origin)');
  check(nextVersion([], [`${Y}.${M}.1`, `${Y}.${M}.2`]) === `${Y}.${M}.3`, 'nur Tags');

  // ── 2. version in package.json and lockfile ──────────────────────────────────────────────────────────────────────
  console.log('\n2. Version in package.json und Lockfile, ohne npm');
  const pdir = path.join(TMP, 'pkg');
  fs.mkdirSync(pdir);
  fs.writeFileSync(path.join(pdir, 'package.json'), JSON.stringify({ name: 'p', version: '1.0.0', dependencies: { a: '^1.0.0' } }, null, 2));
  fs.writeFileSync(path.join(pdir, 'package-lock.json'), JSON.stringify({ name: 'p', version: '1.0.0', lockfileVersion: 3, packages: { '': { name: 'p', version: '1.0.0' }, 'node_modules/a': { version: '1.0.0' } } }, null, 2));
  quiet(() => setVersion('2026.12.42', pdir));
  const pj = JSON.parse(fs.readFileSync(path.join(pdir, 'package.json'), 'utf8'));
  const lk = JSON.parse(fs.readFileSync(path.join(pdir, 'package-lock.json'), 'utf8'));
  check(pj.version === '2026.12.42' && pj.dependencies.a === '^1.0.0', 'package.json: Version gesetzt, Rest unverändert');
  check(lk.version === '2026.12.42' && lk.packages[''].version === '2026.12.42' && lk.packages['node_modules/a'].version === '1.0.0', 'Lockfile: nur die eigenen zwei Versionsfelder, keine Abhängigkeit');
  fs.writeFileSync(path.join(pdir, 'package-lock.json'), JSON.stringify({ name: 'p', version: '1.0.0', lockfileVersion: 1, requires: true, dependencies: { a: { version: '1.0.0' } } }, null, 2) + '\n');
  quiet(() => setVersion('2026.12.43', pdir));
  const lk1 = JSON.parse(fs.readFileSync(path.join(pdir, 'package-lock.json'), 'utf8'));
  check(lk1.version === '2026.12.43' && lk1.dependencies.a.version === '1.0.0', 'Lockfile v1: Abhängigkeit bleibt unberührt');

  // ── 3. delta ─────────────────────────────────────────────────────────────────────────────────────────────────────
  console.log('\n3. Delta-Deploy: was hochgeladen und was gelöscht wird');
  const files = new Map([['a.js', '1'], ['b.js', '2'], ['img/c.png', '3']]);
  const prev = { files: { 'a.js': '1', 'b.js': 'alt', 'weg.js': '9' } };
  const d = diff(files, prev);
  check([...d.upload].sort().join(',') === 'b.js,img/c.png' && d.remove.join(',') === 'weg.js', 'geändert und neu hoch, entfallen gelöscht, gleich bleibt');
  check(plainNames(files) && !plainNames(new Map([['a\\b', 'x']])) && !plainNames(new Map([['a\nb', 'x']])), 'Namen mit Backslash oder Zeilenumbruch: kein Delta');
  check(digestOf(new Map([['b', '2'], ['a', '1']])) === digestOf(new Map([['a', '1'], ['b', '2']])), 'Prüfsumme hängt nicht von der Reihenfolge ab');

  // ── 4. tar writer ────────────────────────────────────────────────────────────────────────────────────────────────
  console.log('\n4. Eigener Packer, mit dem tar des Systems entpackt');
  const src = path.join(TMP, 'dist');
  const long = `${'d'.repeat(90)}/${'e'.repeat(70)}`;
  fs.mkdirSync(path.join(src, long), { recursive: true });
  fs.mkdirSync(path.join(src, 'leer'), { recursive: true });
  fs.writeFileSync(path.join(src, long, `${'x'.repeat(120)}.txt`), 'lang\n');
  fs.writeFileSync(path.join(src, 'mit leerzeichen ü.txt'), 'umlaut\n');
  fs.writeFileSync(path.join(src, 'block.bin'), Buffer.alloc(512, 7));
  fs.writeFileSync(path.join(src, 'leer.txt'), '');
  const tgz = path.join(TMP, 'out.tgz');
  const r = await packDir(src, tgz);
  const into = path.join(TMP, 'unpacked');
  fs.mkdirSync(into);
  let unpackErr = '';
  // GNU tar, as on the deploy server. Windows: Git's tar.exe, with paths relative to cwd (it reads "C:\\…" as host:path);
  // the Windows bsdtar would decode non-ASCII names with the console code page, which says nothing about the server.
  const gitTar = path.join(process.env.ProgramFiles || 'C:/Program Files', 'Git', 'usr', 'bin', 'tar.exe');
  const tarBin = process.platform === 'win32' ? gitTar : 'tar';
  try { execSync(`"${tarBin}" -xzf out.tgz -C unpacked`, { cwd: TMP, stdio: ['ignore', 'pipe', 'pipe'] }); } catch (e) { unpackErr = String(e.stderr || e.message); }
  const a = localManifest(src); const b = localManifest(into);
  check(!unpackErr && r.files === 4 && a.digest === b.digest && fs.existsSync(path.join(into, 'leer')), 'Inhalt identisch: langer Pfad, Umlaut, 512-Byte-Grenze, leere Datei und leerer Ordner', unpackErr || JSON.stringify(r));
  const only = path.join(TMP, 'only.tgz');
  const r2 = await packDir(src, only, { only: new Set(['block.bin']) });
  check(r2.files === 1 && r2.bytes === 512, 'nur ausgewählte Dateien (Delta)');

  // ── 5. blackout ──────────────────────────────────────────────────────────────────────────────────────────────────
  console.log('\n5. Sperrzeiten (Europe/Berlin)');
  const keep = gates.blackout;
  gates.blackout = parseBlackout(['06:25-07:00', '23:50-00:10', 'kaputt']);
  check(gates.blackout.length === 2, 'ungültige Angaben werden übergangen');
  check(!!activeBlackout(new Date('2026-12-22T05:30:00Z')), '06:30 Berlin (Winterzeit): gesperrt');
  check(!!activeBlackout(new Date('2026-07-22T04:30:00Z')), '06:30 Berlin (Sommerzeit): gesperrt');
  check(!!activeBlackout(new Date('2026-12-22T22:55:00Z')) && !!activeBlackout(new Date('2026-12-22T23:05:00Z')), 'Fenster über Mitternacht');
  check(!activeBlackout(new Date('2026-12-22T11:00:00Z')), '12:00 Berlin: frei');
  gates.blackout = keep;

  // ── 6. local locks ───────────────────────────────────────────────────────────────────────────────────────────────
  console.log('\n6. Lokale Sperren');
  const ld = path.join(TMP, 'lock');
  check(takeLocalLock(ld) && !takeLocalLock(ld), 'erste nimmt, zweite (lebender Besitzer, frisch) nicht');
  const old = new Date(Date.now() - 20 * 60_000);
  fs.utimesSync(ld, old, old);
  check(takeLocalLock(ld), 'Besitzer lebt, aber 20 min ohne Lebenszeichen: wird übernommen');
  fs.writeFileSync(path.join(ld, 'pid'), '999999');
  check(takeLocalLock(ld), 'Besitzer tot: wird übernommen');
  touchLocalLock(ld);
  fs.writeFileSync(path.join(ld, 'pid'), String(process.pid + 1000000));
  dropLocalLock(ld);
  check(fs.existsSync(ld), 'fremde Sperre wird beim Freigeben nicht gelöscht');
  fs.writeFileSync(path.join(ld, 'pid'), String(process.pid));
  dropLocalLock(ld);
  check(!fs.existsSync(ld), 'eigene Sperre wird freigegeben');

  // ── 7. clone lock ────────────────────────────────────────────────────────────────────────────────────────────────
  console.log('\n7. Ein Fahrer je Release-Klon (zwei Ziele, ein Klon)');
  const repo = path.join(TMP, 'repo');
  fs.mkdirSync(repo);
  execSync('git init -q', { cwd: repo });
  const events = [];
  const job = (name, ms) => quiet(() => withCloneLock(repo, async () => { events.push(`${name}+`); await sleep(ms); events.push(`${name}-`); }));
  await Promise.all([job('staging', 1500), sleep(200).then(() => job('production', 100))]);
  check(events.join(' ') === 'staging+ staging- production+ production-', `nacheinander, nie gleichzeitig (${events.join(' ')})`);
  check(!fs.existsSync(path.join(repo, '.git', 'release-train.clone-lock')), 'Sperre danach wieder frei');
  let threw = false;
  try { await quiet(() => withCloneLock(repo, async () => { throw new Error('Bau kaputt'); })); } catch { threw = true; }
  check(threw && !fs.existsSync(path.join(repo, '.git', 'release-train.clone-lock')), 'auch nach einem Fehler wieder frei');

  // ── 8. mistyped target ───────────────────────────────────────────────────────────────────────────────────────────
  console.log('\n8. Vertipptes Ziel');
  const bdir = path.join(TMP, 'boot');
  fs.mkdirSync(bdir);
  const factory = pathToFileURL(path.join(ROOT, 'src', 'core', 'bootstrap-factory.js')).href;
  fs.writeFileSync(path.join(bdir, 'typo-release.js'), `import makeBootstrap from '${factory}';\nconst b = await makeBootstrap({ remoteBasePath: '/x/', validTargets: ['staging', 'production'] });\nconsole.log('TARGET', b.target);\n`);
  const t1 = spawnSync(process.execPath, [path.join(bdir, 'typo-release.js'), 'prodution'], { cwd: bdir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 20_000 });
  check(t1.status !== 0 && /No valid target \("prodution" is none of them\) — valid: staging, production \(stdin closed\)/.test(t1.stderr), 'Eingabe geschlossen: sofort Abbruch mit den gültigen Zielen statt Exit 0', `${t1.status} ${t1.stdout} ${t1.stderr}`);
  const t3 = spawnSync(process.execPath, [path.join(bdir, 'typo-release.js'), 'prodution'], { cwd: bdir, encoding: 'utf8', input: 'production\n', timeout: 20_000 });
  check(t3.status === 0 && /TARGET production/.test(t3.stdout), 'Mensch ohne Terminal (Git Bash/mintty, Eingabe per Pipe): Antwort wird angenommen', `${t3.status} ${t3.stderr}`);
  const t2 = spawnSync(process.execPath, [path.join(bdir, 'typo-release.js'), 'production'], { cwd: bdir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 20_000 });
  check(t2.status === 0 && /TARGET production/.test(t2.stdout), 'gültiges Ziel läuft wie bisher', t2.stderr);
} finally {
  fs.rmSync(TMP, { recursive: true, force: true, maxRetries: 3 });
}
console.log(`\n${failures ? `❌ ${failures} Prüfung(en) fehlgeschlagen` : '✅ alle Prüfungen grün'}`);
process.exit(failures ? 1 : 0);
