// src/core/ssh.js — one SSH connection from the project's env (SSH_HOST/USER/KEY/PASSPHRASE).
// v0.9.0: RELEASE_LOCAL=1 (the train runs ON the deploy server, releaseTrain.build "server") returns a local stand-in
// with the same surface (execCommand / putFile / dispose): lock, state, deploy and post-deploy steps stay unchanged.
import dotenv from 'dotenv';
import fs from 'fs';
import path from 'path';
import { spawn } from 'child_process';
import { NodeSSH } from 'node-ssh';
import { applyMachineCreds, SSH_KEYS } from './machine-creds.js';

/** Local stand-in for a NodeSSH connection: commands run in bash on this machine, putFile copies. */
export function localConnection() {
  return {
    local: true,
    execCommand(cmd, opts = {}) {
      return new Promise((resolve, reject) => {
        const p = spawn('bash', ['-c', cmd], { cwd: opts.cwd || process.cwd(), stdio: ['pipe', 'pipe', 'pipe'] });
        let stdout = '', stderr = '';
        p.stdout.on('data', (d) => { stdout += d; });
        p.stderr.on('data', (d) => { stderr += d; });
        p.on('error', reject);
        p.on('close', (code) => resolve({ stdout: stdout.trim(), stderr: stderr.trim(), code }));
        p.stdin.on('error', () => {});
        p.stdin.end(opts.stdin || '');
      });
    },
    async putFile(local, remote) {
      fs.mkdirSync(path.dirname(remote), { recursive: true });
      fs.copyFileSync(local, remote);
    },
    dispose() {},
  };
}

export async function connectFromEnv(envFile) {
  if (process.env.RELEASE_LOCAL === '1') return localConnection();
  // v0.10.3: what the caller set itself (project bootstrap, fleet pre-step) keeps the last word; what only the env
  // file says may be replaced by this machine's own credentials helper (core/machine-creds.js)
  const preset = new Set(SSH_KEYS.filter((k) => process.env[k] !== undefined && process.env[k] !== ''));
  dotenv.config({ path: envFile });
  await applyMachineCreds({ preset, envFile });
  const cfg = {
    host: process.env.SSH_HOST,
    username: process.env.SSH_USER,
    privateKeyPath: process.env.SSH_KEY,
    passphrase: process.env.SSH_PASSPHRASE,
    readyTimeout: 30000,
    // v0.8.5: keep idle connections alive (long builds, blackout waits) so they do not drop with ECONNRESET
    keepaliveInterval: 15000,
    keepaliveCountMax: 8,
  };
  if (!cfg.host || !cfg.username || !cfg.privateKeyPath) {
    throw new Error(`Missing SSH env vars. Need SSH_HOST, SSH_USER, SSH_KEY (and optional SSH_PASSPHRASE). Expected in: ${envFile}`);
  }
  const ssh = new NodeSSH();
  await ssh.connect(cfg);
  // swallow late socket errors (ECONNRESET on a dropped idle connection) so they never crash the process as an
  // uncaught 'error' event; a pending command still rejects and the caller's retry/poll loop handles it
  try { ssh.connection?.on('error', () => {}); } catch { /* ignore */ }
  // v0.8.1: alpha sporadically refuses a channel when many releases run at once ("Channel open failure",
  // 23.11.2026: 13 parallel releases, and in the e2e test). A command never started on the server, so it is
  // safe to retry — with backoff, on the same connection.
  for (const fn of ['execCommand', 'putFile']) {
    const orig = ssh[fn].bind(ssh);
    ssh[fn] = async (...a) => {
      for (let i = 1; ; i++) {
        try { return await orig(...a); }
        catch (e) {
          if (i >= 6 || !/Channel open failure|open failed/i.test(String(e?.message))) throw e;
          await new Promise((r) => setTimeout(r, 500 * i * i));
        }
      }
    };
  }
  return ssh;
}
