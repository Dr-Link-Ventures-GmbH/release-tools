#!/usr/bin/env node
// src/cli/probe-release.js — can THIS machine release this project? Checks everything up to the deploy and delivers
// nothing (v0.11.0).
//
//   node node_modules/@linkventures/release-tools/src/cli/probe-release.js [<target>]      (default: production)
//   npx release-probe [<target>]
//
// Loads the project's bootstrap and env file the way a release does (including this machine's credentials helper,
// core/machine-creds.js), logs in to the deploy server, reads the release state and — when the deploy needs sudo
// (a post-deploy command starting with "sudo", or composer) — checks that the sudo password is accepted with
// "sudo -k; sudo -S true". Exit 0 = a release from here would get as far as the build. Nothing is written anywhere.
// Projects that build on the deploy server (releaseTrain.build "server") are checked against that server.
//
// Rule of the house (22.12.2026): every project can be released from every machine — this is how to find out
// without releasing. The file name ends with "release.js" on purpose: project bootstraps load their SSH secrets only
// for that script name.
import fs from 'fs';
import path from 'path';
import loadProjectBootstrap from '../core/load-project-bootstrap.js';
import { connectFromEnv } from '../core/ssh.js';

const target = process.argv.slice(2).find((a) => !a.startsWith('--')) || 'production';
// the project bootstrap takes the target from argv (and would ask for one): the default has to be there as well
if (!process.argv.slice(2).includes(target)) process.argv.push(target);
const name = path.basename(process.cwd());
const say = (ok, text) => { console.log(`${ok ? '✅' : '❌'} PROBE ${name} ${target}: ${text}`); process.exit(ok ? 0 : 1); };

try {
  const b = await loadProjectBootstrap();
  let version = '?';
  try { version = JSON.parse(fs.readFileSync(new URL('../../package.json', import.meta.url), 'utf8')).version; } catch { /* keep */ }
  const ssh = await connectFromEnv(b.ENV_FILE);
  try {
    const base = b.REMOTE_BASE_PATH.replace(/\/+$/, '');
    const st = await ssh.execCommand(`cat ${base}/.release-state-${target}.json 2>/dev/null`);
    let live = 'nothing recorded'; try { live = JSON.parse(st.stdout).version || live; } catch { /* first release */ }
    let sudo = 'not needed';
    if ((b.POST_DEPLOY_COMMANDS || []).some((c) => String(c).trim().startsWith('sudo ')) || b.RUN_COMPOSER) {
      const pw = process.env.SSH_SUDO_PASSWORD || process.env.SSH_PASSPHRASE || '';
      const r = await ssh.execCommand("sudo -k; sudo -S -p '' true && echo SUDO-OK", { stdin: `${pw}\n` });
      if (!/SUDO-OK/.test(r.stdout)) say(false, `SSH ok as ${process.env.SSH_USER}@${process.env.SSH_HOST}, but sudo REFUSED (${String(r.stderr).split('\n')[0].slice(0, 80)})`);
      sudo = 'ok';
    }
    say(true, `SSH ok as ${process.env.SSH_USER}@${process.env.SSH_HOST}, live ${live}, sudo ${sudo}, release-tools ${version}`);
  } finally { try { ssh.dispose(); } catch { /* closed */ } }
} catch (e) {
  say(false, String(e?.message ?? e).split('\n')[0].slice(0, 220));
}
