// test/machine-creds.test.mjs — offline: SSH credentials from the machine's helper (v0.10.3).
//
//   node test/machine-creds.test.mjs
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { applyMachineCreds, SSH_KEYS, _reset } from '../src/core/machine-creds.js';

let failures = 0;
const check = (ok, what, detail = '') => { console.log(`${ok ? '  ✅' : '  ❌'} ${what}`); if (!ok) { failures++; if (detail) console.log(`      | ${detail}`); } };
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'rt-creds-'));
const helper = (name, body) => { const f = path.join(TMP, name); fs.writeFileSync(f, body); return f; };
const setEnv = (o) => { for (const k of SSH_KEYS) delete process.env[k]; Object.assign(process.env, o); _reset(); };
const said = [];
const log = (m) => said.push(m);

try {
  console.log('Zugangsdaten vom Rechner');
  const good = helper('good.cjs', "let n = 0; module.exports.calls = () => n; module.exports.forHost = async ({ host }) => { n++; return host.includes('alpha') ? { host: '100.0.0.1', passphrase: 'neu', sudo: 'sudoneu', source: 'test' } : null; };");

  // the .env file had a stale passphrase: the machine's answer replaces it
  setEnv({ SSH_HOST: 'alpha.example', SSH_USER: 'u', SSH_KEY: 'k', SSH_PASSPHRASE: 'veraltet' });
  let r = await applyMachineCreds({ preset: new Set(), envFile: '.env.production', file: good, log });
  check(!!r && process.env.SSH_PASSPHRASE === 'neu' && process.env.SSH_SUDO_PASSWORD === 'sudoneu' && process.env.SSH_HOST === '100.0.0.1' && process.env.SSH_USER === 'u',
    'veraltete Passphrase aus der .env wird ersetzt, Host und sudo kommen dazu, der Rest bleibt', JSON.stringify(process.env.SSH_PASSPHRASE));
  check(said.some((m) => /SSH credentials from this machine \(test\)/.test(m)), 'es wird gesagt, woher die Zugangsdaten kommen');

  // the secret came with the caller (project bootstrap, fleet pre-step): hands off
  setEnv({ SSH_HOST: 'alpha.example', SSH_USER: 'u', SSH_KEY: 'k', SSH_PASSPHRASE: 'vom-aufrufer' });
  r = await applyMachineCreds({ preset: new Set(['SSH_PASSPHRASE', 'SSH_HOST']), file: good, log });
  check(r === null && process.env.SSH_PASSPHRASE === 'vom-aufrufer' && process.env.SSH_HOST === 'alpha.example', 'vom Aufrufer gesetzte Passphrase bleibt unangetastet');

  // only the host was preset (e.g. a tunnel): the secret is filled in, the host stays
  setEnv({ SSH_HOST: 'alpha.example', SSH_USER: 'u', SSH_KEY: 'k' });
  r = await applyMachineCreds({ preset: new Set(['SSH_HOST']), file: good, log });
  check(!!r && process.env.SSH_HOST === 'alpha.example' && process.env.SSH_PASSPHRASE === 'neu', 'vorgegebener Host bleibt, das Geheimnis wird ergänzt');

  // not this helper's server
  setEnv({ SSH_HOST: 'other.example', SSH_USER: 'u', SSH_KEY: 'k', SSH_PASSPHRASE: 'aus-env' });
  r = await applyMachineCreds({ preset: new Set(), file: good, log });
  check(r === null && process.env.SSH_PASSPHRASE === 'aus-env', 'fremder Server (Helfer antwortet null): die .env gilt');

  // a key without passphrase
  const empty = helper('empty.cjs', "module.exports.forHost = async () => ({ passphrase: '', sudo: 's' });");
  setEnv({ SSH_HOST: 'beta', SSH_USER: 'u', SSH_KEY: 'k', SSH_PASSPHRASE: 'veraltet' });
  r = await applyMachineCreds({ preset: new Set(), file: empty, log });
  check(!!r && process.env.SSH_PASSPHRASE === '' && process.env.SSH_SUDO_PASSWORD === 's', 'leere Passphrase (Schlüssel ohne Passphrase) wird übernommen');

  // a helper that fails must not stop a release that would work with the .env file
  const broken = helper('broken.cjs', "module.exports.forHost = async () => { throw new Error('1Password nicht erreichbar'); };");
  setEnv({ SSH_HOST: 'alpha.example', SSH_USER: 'u', SSH_KEY: 'k', SSH_PASSPHRASE: 'aus-env' });
  said.length = 0;
  r = await applyMachineCreds({ preset: new Set(), envFile: '.env.production', file: broken, log });
  check(r === null && process.env.SSH_PASSPHRASE === 'aus-env' && said.some((m) => /not available: 1Password nicht erreichbar/.test(m)), 'Helfer scheitert: die .env gilt weiter, mit Hinweis');

  // asked once per server, however often the train reconnects
  const { calls } = (await import('node:module')).createRequire(import.meta.url)(good);
  setEnv({ SSH_HOST: 'alpha.example', SSH_USER: 'u', SSH_KEY: 'k' });
  const before = calls();
  for (let i = 0; i < 5; i++) { for (const k of ['SSH_PASSPHRASE', 'SSH_SUDO_PASSWORD']) delete process.env[k]; process.env.SSH_HOST = 'alpha.example'; await applyMachineCreds({ preset: new Set(), file: good, log }); }
  check(calls() - before === 1 && process.env.SSH_PASSPHRASE === 'neu', 'je Server nur eine Abfrage, auch bei vielen Verbindungen');

  // switched off / no helper
  setEnv({ SSH_HOST: 'alpha.example', SSH_USER: 'u', SSH_KEY: 'k', SSH_PASSPHRASE: 'aus-env' });
  process.env.RELEASE_CREDS = '0';
  r = await applyMachineCreds({ preset: new Set(), file: good, log });
  delete process.env.RELEASE_CREDS;
  const none = await applyMachineCreds({ preset: new Set(), file: path.join(TMP, 'gibt-es-nicht.cjs'), log });
  check(r === null && none === null && process.env.SSH_PASSPHRASE === 'aus-env', 'abgeschaltet (RELEASE_CREDS=0) oder kein Helfer: alles wie bisher');
} finally {
  fs.rmSync(TMP, { recursive: true, force: true });
}
console.log(`\n${failures ? `❌ ${failures} Prüfung(en) fehlgeschlagen` : '✅ alle Prüfungen grün'}`);
process.exit(failures ? 1 : 0);
