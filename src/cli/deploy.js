// src/cli/deploy.js
//
// Uploads each item from bootstrap DEPLOY_ITEMS via SSH (node-ssh).
// Adopted from NAKPortal: pre-upload permission check, clean target
// directory, chmod o+rX after upload so Apache (www-data) can read.
//
// Can be invoked as a CLI (`node deploy.js <target>`) or imported as
// `runDeploy(bootstrap)` from release.js.

import path from 'path';
import fs from 'fs';
import os from 'os';
import { execSync } from 'child_process';
import { connectFromEnv } from '../core/ssh.js';
import { packDir } from '../core/pack.js';
import { localManifest, diff, plainNames, REMOTE_DIGEST } from '../core/delta.js';
import { compareVersions, assertNotTrainProject } from '../core/release-lock.js';
import { pathToFileURL } from 'url';
import loadProjectBootstrap from '../core/load-project-bootstrap.js';

export async function runDeploy(bootstrap) {
  const {
    REMOTE_BASE_PATH,
    ENV_FILE,
    target,
    DEPLOY_ITEMS,
    RUN_COMPOSER = false,
    POST_DEPLOY_COMMANDS = [],
    flags = {},
  } = bootstrap;

  const log = (...args) => { if (!flags.silent) console.log(...args); };

  if (!target) throw new Error('No target specified');

  const remoteBase = `${REMOTE_BASE_PATH}${target}`;

  log(`🔐 Connecting to server (${target})...`);
  // v0.9.3: the train hands in the connection its lock already holds (one SSH handshake less); it stays open
  const own = !bootstrap.ssh;
  const ssh = bootstrap.ssh || await connectFromEnv(ENV_FILE);
  // v0.8.0: a direct deploy (npm run deploy / release.js) is refused in train projects; the train passes viaTrain
  if (!bootstrap.viaTrain) {
    try { await assertNotTrainProject(ssh, REMOTE_BASE_PATH, target); } catch (e) { ssh.dispose(); throw e; }
  }

  // v0.6.0: never overwrite a newer version. Another agent may have released (or deployed by hand) in the meantime;
  // its build.info / version.json on the server then carries a higher version than ours. RELEASE_FORCE=1 overrides.
  // read fresh: release.js bumps package.json after the bootstrap was loaded
  let localVersion = bootstrap.packageJson?.version;
  try { localVersion = JSON.parse(fs.readFileSync(bootstrap.PACKAGE_JSON_FILE, 'utf8')).version || localVersion; } catch { /* keep */ }
  if (localVersion && process.env.RELEASE_FORCE !== '1') {
    for (const item of DEPLOY_ITEMS.filter(i => i.isDir)) {
      const dir = item.remoteSubdir ? `${remoteBase}/${item.remoteSubdir}` : remoteBase;
      const r = await ssh.execCommand(`cat "${dir}/build.info" 2>/dev/null || cat "${dir}/version.json" 2>/dev/null`);
      let remoteVersion = null;
      try { remoteVersion = JSON.parse(r.stdout).version; } catch { /* nothing deployed yet or no version file */ }
      if (remoteVersion && compareVersions(remoteVersion, localVersion) > 0) {
        if (own) ssh.dispose();
        throw new Error(`Server already runs ${remoteVersion} in ${dir}, newer than this release ${localVersion} — ` +
          'someone else released in the meantime. Pull, rebase and release again (RELEASE_FORCE=1 overrides).');
      }
      if (remoteVersion) log(`🔎 Server ${dir}: ${remoteVersion} → ${localVersion}`);
    }
  }

  try {
    for (const item of DEPLOY_ITEMS) {
      if (!fs.existsSync(item.path)) {
        console.warn(`⚠️  Skipping: '${item.path}' does not exist.`);
        continue;
      }

      const remoteTargetDir = item.remoteSubdir ? `${remoteBase}/${item.remoteSubdir}` : remoteBase;
      const remoteTargetFile = `${remoteTargetDir}/${path.basename(item.path)}`;

      if (item.isDir) {
        // Tar-based deploy: pack locally, upload ONE archive, unpack into a
        // staging dir next to the target and swap directories. Hundreds of
        // per-file SFTP round trips collapse into a single upload, and the
        // swap (two mv calls) replaces the old rm-rf + slow re-upload window
        // during which Apache served a half-empty dir.
        const parent = path.posix.dirname(remoteTargetDir);
        const base = path.posix.basename(remoteTargetDir);
        const staging = `${remoteTargetDir}.staging`;
        const trash = `${remoteTargetDir}.old-${Date.now()}`;
        const remoteTar = `${parent}/.deploy-${base}.tgz`;

        const sq = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;
        const manifestFile = `${parent}/.deploy-manifest-${base}.json`;
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'deploy-'));
        const localTar = path.join(tmpDir, `${base}.tgz`);
        const preserve = item.preserveSubdirs ?? [];

        // v0.10.0: the train hands in a shell test "do I still own the release lock?" (bootstrap.swapGuard). It stands in
        // front of EVERY remote command that changes staging or the live directory — a driver whose lock was taken
        // over must neither wipe the new driver's staging nor move runtime data out of the live directory.
        const guard = bootstrap.swapGuard ? `{ ${bootstrap.swapGuard} || { echo lock-lost; exit 9; }; } && ` : '';
        const lostLock = (res) => {
          if (String(res?.stdout).includes('lock-lost')) {
            throw Object.assign(new Error('The release lock was taken over by another driver — nothing went live'), { lockLost: true });
          }
        };

        log('🧪 Permission check (parent dir writable, remote tar present)...');
        const permRes = await ssh.execCommand(
          `mkdir -p "${parent}" && echo ok > "${parent}/.deploy-test" && rm -f "${parent}/.deploy-test" && command -v tar >/dev/null && echo "write-ok"; echo "--manifest--"; cat ${sq(manifestFile)} 2>/dev/null`
        );
        if (!permRes.stdout.includes('write-ok')) {
          console.error('❌ Parent dir not writable or remote tar missing.');
          if (permRes.stderr) console.error('   STDERR:', permRes.stderr);
          throw new Error('Deploy step failed (see above).');
        }

        // v0.9.6 delta deploy (core/delta.js): upload only what changed, build staging from hard links to the live
        // directory, verify the result on the server. Not with preserveSubdirs (runtime data inside the target),
        // not with RELEASE_PACK=tar, RELEASE_DELTA=0 switches it off. Any doubt → the full upload below.
        let manifest = null;
        let staged = false;
        if (process.env.RELEASE_PACK !== 'tar') {
          try { manifest = localManifest(item.path); } catch (e) { log(`ℹ️  No manifest of ${item.path} (${e.message})`); }
        }
        if (manifest && process.env.RELEASE_DELTA !== '0' && !preserve.length && plainNames(manifest.files)) {
          let previous = null;
          try { previous = JSON.parse(permRes.stdout.split('--manifest--')[1]); } catch { /* first deploy with a manifest */ }
          if (previous?.files) {
            try {
              const { upload, remove } = diff(manifest.files, previous);
              const packed = await packDir(item.path, localTar, { only: upload });
              log(`📦 Delta: ${upload.size} of ${manifest.files.size} files changed (${(packed.bytes / 1e6).toFixed(1)} MB), ${remove.length} removed`);
              await ssh.putFile(localTar, remoteTar);
              const res = await ssh.execCommand(
                `${guard}rm -rf ${sq(staging)} && cp -al ${sq(remoteTargetDir)} ${sq(staging)} && cd ${sq(staging)} && xargs -d '\\n' -r rm -f -- && ` +
                `{ find . -mindepth 1 -type d -empty -delete; true; } && tar --unlink-first -xzf ${sq(remoteTar)} -C ${sq(staging)} && rm -f ${sq(remoteTar)} && ` +
                `chmod -R o+rX ${sq(staging)} && echo "digest=$(${REMOTE_DIGEST})"`,
                { stdin: `./.deploy-nothing-to-remove\n${remove.map((r) => `./${r}\n`).join('')}` });
              lostLock(res);
              const got = (String(res.stdout).match(/digest=([0-9a-f]{40})/) || [])[1];
              if (got === manifest.digest) { staged = true; log(`✅ Staging verified on the server (${got.slice(0, 12)})`); }
              else log(`ℹ️  Delta staging does not match the build (${got ? got.slice(0, 12) : String(res.stderr).split('\n')[0].slice(0, 120) || 'no digest'}) — uploading everything.`);
            } catch (e) { if (e.lockLost) throw e; log(`ℹ️  Delta deploy not possible (${String(e.message).split('\n')[0]}) — uploading everything.`); }
          }
        }

        if (!staged) {
          log(`📦 Packing ${item.path} ...`);
          // v0.9.5: packed in Node (core/pack.js) — Windows' tar.exe took 9–10 s for a bundle built a moment ago.
          // RELEASE_PACK=tar brings the system tar back (bsdtar on Windows: Git Bash's GNU tar reads "C:\..." as host:path).
          if (process.env.RELEASE_PACK === 'tar') {
            const tarBin = process.platform === 'win32'
              ? path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe')
              : 'tar';
            execSync(process.platform === 'win32'
              ? `"${tarBin}" -c --gzip --options gzip:compression-level=1 -f "${localTar}" -C "${item.path}" .`
              : `tar -I 'gzip -1' -cf "${localTar}" -C "${item.path}" .`, { stdio: 'inherit' });
          } else {
            await packDir(item.path, localTar);
          }

          log(`📤 Uploading archive → ${remoteTar} ...`);
          await ssh.putFile(localTar, remoteTar);

          log(`📂 Unpacking into staging: ${staging}`);
          const unpackRes = await ssh.execCommand(
            `${guard}rm -rf "${staging}" && mkdir -p "${staging}" && tar -xzf "${remoteTar}" -C "${staging}" && rm -f "${remoteTar}" && chmod -R o+rX "${staging}" && echo "unpack-ok"`
          );
          lostLock(unpackRes);
          if (!unpackRes.stdout.includes('unpack-ok')) {
            console.error('❌ Remote unpack failed.');
            if (unpackRes.stderr) console.error('   STDERR:', unpackRes.stderr);
            throw new Error('Deploy step failed (see above).');
          }
        }
        fs.rmSync(tmpDir, { recursive: true, force: true });

        // Runtime data (preserveSubdirs, e.g. uploads/) moves from the live dir into staging and then the directories
        // are swapped (NAKBase 2026-05-29: 89 image files lost because rm -rf silently skipped www-data-owned subdirs
        // while shredding temruk-owned ones — hence move, not clean).
        // v0.10.0: ONE remote script, behind the lock guard, and with the way back. Before, every move was its own
        // command whose failure was only logged: a preserve that failed still let the swap happen (and the cleanup
        // delete the data with the old directory), and a failure after the moves left the data in staging, where the
        // next deploy's "rm -rf staging" took it. Now: any failure moves back what was moved, puts the old directory
        // back if it was already moved away, and the deploy stops with nothing changed.
        log(`🔁 Swapping ${staging} → ${remoteTargetDir}${preserve.length ? ` (keeping ${preserve.join(', ')})` : ''}`);
        const L = sq(remoteTargetDir), S = sq(staging), T = sq(trash);
        const sub = (dir, name) => sq(`${dir}/${name}`);
        const script = [
          `back() { ${preserve.map((n, i) => `if [ "$m${i}" = 1 ] && [ ! -e ${sub(remoteTargetDir, n)} ] && [ ! -L ${sub(remoteTargetDir, n)} ] && { [ -e ${sub(staging, n)} ] || [ -L ${sub(staging, n)} ]; }; then mv ${sub(staging, n)} ${sub(remoteTargetDir, n)}; fi;`).join(' ')} :; }`,
          `fail() { back; echo "$1"; exit 3; }`,
          bootstrap.swapGuard ? `${bootstrap.swapGuard} || { echo lock-lost; exit 9; }` : ':',
          ...preserve.map((n, i) =>
            // -L as well: a symlink whose target is missing right now (NAKBase keeps uploads as a link to /var/lib) is still
            // runtime data to keep — with -e alone it counted as absent and was gone after the swap (v0.10.1)
            `m${i}=0; if [ -e ${sub(remoteTargetDir, n)} ] || [ -L ${sub(remoteTargetDir, n)} ]; then { rm -rf ${sub(staging, n)} && mv ${sub(remoteTargetDir, n)} ${sub(staging, n)}; } || fail ${sq(`preserve-failed ${n}`)}; m${i}=1; echo ${sq(`kept ${n}`)}; else echo ${sq(`absent ${n}`)}; fi`),
          `moved=0; if [ -e ${L} ]; then mv ${L} ${T} || fail swap-failed; moved=1; fi`,
          `mv ${S} ${L} || { if [ "$moved" = 1 ]; then mv ${T} ${L}; fi; fail swap-failed; }`,
          'echo swap-ok',
        ].join('\n');
        const swapRes = await ssh.execCommand(script);
        for (const line of String(swapRes.stdout).split('\n')) if (/^(kept|absent) /.test(line)) log(`♻️  preserve ${line.trim()}`);
        lostLock(swapRes);
        if (!String(swapRes.stdout).includes('swap-ok')) {
          const why = (String(swapRes.stdout).match(/^(preserve-failed .*|swap-failed)$/m) || [])[1] || 'no result';
          console.error(`❌ Swap failed (${why}) — the previous version is still live, runtime data was put back.`);
          if (swapRes.stderr) console.error('   STDERR:', swapRes.stderr);
          throw new Error(`Deploy step failed: ${why}${swapRes.stderr ? ` — ${String(swapRes.stderr).split('\n')[0]}` : ''}`);
        }
        // what is live now — the next deploy uploads only the difference (a stale or missing file just means a full upload)
        if (manifest && !preserve.length) {
          await ssh.execCommand(`cat > ${sq(manifestFile + '.tmp')} && mv ${sq(manifestFile + '.tmp')} ${sq(manifestFile)}`,
            { stdin: JSON.stringify({ v: 1, digest: manifest.digest, files: Object.fromEntries(manifest.files) }) }).catch(() => {});
        } else {
          await ssh.execCommand(`rm -f ${sq(manifestFile)}`).catch(() => {});
        }

        // Cleanup of the swapped-out dir plus leftovers of earlier releases (<target>.old-<digits> only).
        // A post-deploy step running as root (e.g. pip install -e writing *.egg-info) leaves root-owned files
        // the deploy user cannot remove; then the same paths go once more through sudo, password on stdin
        // (v0.6.2, TomicFundsBase 17.11.2026). Still best effort: the new version is already live.
        const oldGlob = `"${remoteTargetDir}".old-[0-9]*`;
        const rmRes = await ssh.execCommand(`rm -rf "${trash}" ${oldGlob} 2>/dev/null; ls -d ${oldGlob} 2>/dev/null`);
        const left = rmRes.stdout.trim().split('\n').filter((p) => /\.old-\d+$/.test(p) && p.startsWith(`${remoteTargetDir}.old-`));
        if (left.length) {
          const pwd = process.env.SSH_SUDO_PASSWORD || process.env.SSH_PASSPHRASE || '';
          const quoted = left.map((p) => `'${p.replace(/'/g, `'\\''`)}'`).join(' ');
          const sudoRes = pwd
            ? await ssh.execCommand(`sudo -S -p '' rm -rf ${quoted}; ls -d ${oldGlob} 2>/dev/null`, { stdin: `${pwd}\n` })
            : { stdout: left.join('\n') };
          const still = (sudoRes.stdout || '').trim();
          if (still) console.error(`❗ OLD-DIR CLEANUP: could not remove ${still.split('\n').join(', ')}`);
          else log(`🧹 Removed old dirs with sudo: ${left.join(', ')}`);
        }
      } else {
        log(`📤 Uploading file ${item.path} → ${remoteTargetFile} ...`);
        const fileGuard = bootstrap.swapGuard ? `{ ${bootstrap.swapGuard} || { echo lock-lost; exit 9; }; } && ` : '';
        const mk = await ssh.execCommand(`${fileGuard}mkdir -p "${remoteTargetDir}"`);
        if (String(mk.stdout).includes('lock-lost')) throw Object.assign(new Error('The release lock was taken over by another driver — nothing went live'), { lockLost: true });
        await ssh.putFile(item.path, remoteTargetFile);
        await ssh.execCommand(`chmod o+r "${remoteTargetFile}"`);
      }

      log(`✅ Uploaded ${item.path}`);
    }

    if (RUN_COMPOSER || process.env.DEPLOY_RUN_COMPOSER === '1') {
      log('📦 Running composer install remotely ...');
      const { stdout, stderr } = await ssh.execCommand(
        `cd ${remoteBase} && composer install --no-dev --optimize-autoloader`
      );
      if (stdout) log(stdout);
      if (stderr) console.error(stderr);
    }

    // Post-deploy commands (e.g. "sudo systemctl reload apache2" to flush the PHP opcache).
    // A command starting with "sudo " gets SSH_SUDO_PASSWORD (fallback SSH_PASSPHRASE) on stdin — never on the
    // command line, where it would show up in `ps` on the server (v0.5.4; before: echo "<pw>" | sudo -S …).
    // Every command must exit 0, otherwise the release stops here (a failed restart is not a release).
    for (const rawCmd of POST_DEPLOY_COMMANDS) {
      const cmd = String(rawCmd || '').trim();
      if (!cmd) continue;
      let execCmd = cmd;
      const opts = {};
      if (cmd.startsWith('sudo ')) {
        const pwd = process.env.SSH_SUDO_PASSWORD || process.env.SSH_PASSPHRASE || '';
        execCmd = `sudo -S -p '' ${cmd.slice(5)}`;
        opts.stdin = `${pwd}
`;
      }
      log(`🔧 Post-deploy: ${cmd}`);
      const { stdout, stderr, code } = await ssh.execCommand(execCmd, opts);
      if (stdout) log(stdout.trim());
      if (stderr && !stderr.includes('password for')) console.error(stderr.trim());
      if (code !== 0 && code !== null) {
        throw new Error(`Post-deploy command failed (exit ${code}): ${cmd}`);
      }
    }
  } finally {
    if (own) ssh.dispose();
  }

  log(`🚀 Deployment to ${target} completed.`);
}

// Run as CLI when invoked directly (not when imported)
const isMainModule = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMainModule) {
  try {
    const bootstrap = await loadProjectBootstrap();
    await runDeploy(bootstrap);
    process.exit(0);
  } catch (err) {
    console.error('❌ Deployment failed:', err?.message ?? err);
    process.exit(1);
  }
}
