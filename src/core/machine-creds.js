// src/core/machine-creds.js — SSH credentials from the machine, not from the project (v0.10.3).
//
// Rule of the house: every project can be released from every machine (notebook, NUC), and no password sits in a
// configuration file. Until now each project had to bring its own way: a secret in a local .env.<target>, or a few
// lines in its bootstrap that only knew one machine. On 22.12.2026 four projects could not be released from the NUC
// because the passphrase in their .env files had gone stale after a password change, one because a helper file
// existed only on the notebook, and two could not be released from the notebook for the opposite reason.
//
// Now a machine may carry ONE helper that knows how this machine gets its secrets:
//
//   ~/.release-tools/ssh-creds.cjs        (or the file named by RELEASE_CREDS_HELPER)
//   module.exports.forHost = async ({ host, user, keyPath, envFile }) =>
//     ({ passphrase, sudo, host?, username?, keyPath?, source? })   // or null: "not my server"
//
// connectFromEnv() asks it after reading the env file. What the helper returns replaces what the .env file said —
// but never what was already in the environment before (a project bootstrap or the fleet's 1Password pre-step
// that supplies the secret itself keeps the last word). No helper, RELEASE_CREDS=0, a helper that returns null or
// fails: everything stays as it was, the .env file counts.
import fs from 'fs';
import os from 'os';
import path from 'path';
import { createRequire } from 'module';

export const SSH_KEYS = ['SSH_HOST', 'SSH_USER', 'SSH_KEY', 'SSH_PASSPHRASE', 'SSH_SUDO_PASSWORD'];
const FIELDS = { host: 'SSH_HOST', username: 'SSH_USER', keyPath: 'SSH_KEY', passphrase: 'SSH_PASSPHRASE', sudo: 'SSH_SUDO_PASSWORD' };
const asked = new Map();   // one question per server and process: polls reconnect every few seconds
let said = false;

export const helperFile = () => process.env.RELEASE_CREDS_HELPER || path.join(os.homedir(), '.release-tools', 'ssh-creds.cjs');

/**
 * @param preset  names of the SSH_* variables that were set before the env file was read — those are never changed
 * @returns the helper's answer when something was applied, else null
 */
export async function applyMachineCreds({ preset = new Set(), envFile = null, file = helperFile(), log = console.log } = {}) {
  if (process.env.RELEASE_CREDS === '0' || !fs.existsSync(file)) return null;
  if (preset.has('SSH_PASSPHRASE')) return null;   // the secret came with the caller: nothing to add
  const key = `${file}|${process.env.SSH_HOST}|${process.env.SSH_USER}`;
  let answer = asked.get(key);
  if (answer === undefined) {
    try {
      const mod = createRequire(import.meta.url)(file);
      const forHost = mod.forHost || mod.default?.forHost;
      if (typeof forHost !== 'function') throw new Error('it exports no forHost()');
      answer = await forHost({ host: process.env.SSH_HOST, user: process.env.SSH_USER, keyPath: process.env.SSH_KEY, envFile }) || null;
    } catch (e) {
      log(`ℹ️  Machine credentials (${file}) not available: ${String(e?.message ?? e).split('\n')[0].slice(0, 160)} — using ${envFile || 'the environment'} as it is.`);
      answer = null;
    }
    asked.set(key, answer);
  }
  if (!answer) return null;
  let applied = false;
  for (const [field, name] of Object.entries(FIELDS)) {
    if (!(field in answer) || answer[field] === undefined || answer[field] === null || preset.has(name)) continue;
    process.env[name] = String(answer[field]);   // '' is a valid passphrase: a key without one
    applied = true;
  }
  if (applied && !said) { log(`🔐 SSH credentials from this machine (${answer.source || path.basename(file)}).`); said = true; }
  return applied ? answer : null;
}

/** tests only */
export const _reset = () => { asked.clear(); said = false; };
