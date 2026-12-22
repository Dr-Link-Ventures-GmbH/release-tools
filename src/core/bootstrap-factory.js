// src/core/bootstrap-factory.js
//
// Projects expose their release config via scripts/bootstrap.js by calling
// makeBootstrap({...}). The returned Promise resolves to a bootstrap object
// consumed by src/cli/release.js and src/cli/deploy.js.

import path from 'path';
import fs from 'fs';
import readline from 'readline';

function parseArgs(argv) {
  const args = argv.slice(2);
  const flags = {
    silent: args.includes('--silent'),
    allowFail: args.includes('--allow-fail'),
    noGit: args.includes('--no-git'),
  };
  const positionalArgs = args.filter(a => !a.startsWith('--'));
  return { args, flags, positionalArgs };
}

/**
 * Asks for the target. v0.11.0: until then a closed stdin (an agent, a script) left the question unanswered for ever —
 * the process ended with exit 0, having done nothing, so a mistyped target looked like a successful release. Now the
 * question fails when stdin ends, and without a terminal after RELEASE_TARGET_PROMPT_SEC (default 60) — a human in
 * Git Bash/mintty, where stdin is a pipe and no TTY, can still answer.
 */
async function askChoice(questionText, validChoices, defaultChoice) {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  let done = false;
  const nobody = new Promise((_, reject) => {
    rl.on('close', () => { if (!done) reject(new Error('stdin closed')); });
    const sec = Number(process.env.RELEASE_TARGET_PROMPT_SEC || 60);
    if (!process.stdin.isTTY && sec > 0) setTimeout(() => { if (!done) reject(new Error(`no answer within ${sec} s`)); }, sec * 1000).unref();
  });
  nobody.catch(() => {});
  const question = (q) => Promise.race([new Promise((resolve) => rl.question(q, resolve)), nobody]);

  try {
    let choice = null;
    while (!validChoices.includes(choice)) {
      const answer = (await question(questionText)).trim().toLowerCase();
      if (!answer && defaultChoice) {
        choice = defaultChoice;
        break;
      }
      if (validChoices.includes(answer)) {
        choice = answer;
      } else {
        console.log('❌ Invalid choice.');
      }
    }
    return choice;
  } finally {
    done = true;
    rl.close();
  }
}

export default function makeBootstrap(config) {
  const validTargets = config.validTargets ?? ['development', 'testing', 'staging', 'production'];
  const remoteBasePath = config.remoteBasePath;
  if (!remoteBasePath) throw new Error('bootstrap config missing: remoteBasePath');

  const repoBranch = config.repoBranch ?? 'main';
  const distDir = config.distDir ?? 'dist';

  return (async () => {
    const { args, flags, positionalArgs } = parseArgs(process.argv);

    let target = positionalArgs.find(a => validTargets.includes(a)) ?? null;

    const argv1 = (process.argv[1] || '').replaceAll('\\', '/');
    const isReleaseScript = argv1.endsWith('release.js');
    const isDeployScript =
      argv1.endsWith('deploy.js') ||
      argv1.endsWith('deploy.mjs') ||
      argv1.endsWith('deploy.cjs');

    if ((isReleaseScript || isDeployScript) && !target) {
      const given = positionalArgs.filter((a) => !validTargets.includes(a));
      try {
        target = await askChoice(
          `🎯 Target? (${validTargets.join(', ')}): `,
          validTargets,
          config.defaultTarget ?? 'staging'
        );
      } catch (e) {
        throw new Error(`No valid target${given.length ? ` (${given.map((g) => `"${g}"`).join(', ')} is none of them)` : ''} — valid: ${validTargets.join(', ')} (${e.message}).`);
      }
    }

    const rootDir = process.cwd();
    const packageJsonFile = path.join(rootDir, 'package.json');
    const packageJson = fs.existsSync(packageJsonFile)
      ? JSON.parse(fs.readFileSync(packageJsonFile, 'utf8'))
      : {};

    const envFile = config.envFile
      ? path.join(rootDir, config.envFile)
      : path.join(rootDir, `.env.${target || (config.defaultTarget ?? 'staging')}`);

    const deployItems = (config.deployItems ?? []).map(item => {
      const p = item.path.startsWith('.') || item.path.startsWith('/') || item.path.includes(':')
        ? item.path
        : path.join(rootDir, item.path);

      return {
        path: p,
        isDir: !!item.isDir,
        remoteSubdir: item.remoteSubdir ?? '',
        // Subdirectory names under the remote target that the clean-step
        // should LEAVE ALONE. Used for runtime data (uploads/, config/)
        // that lives inside the deploy target but is not part of the build.
        // Without this, the default `rm -rf ${remoteTargetDir}` wipes them.
        preserveSubdirs: Array.isArray(item.preserveSubdirs) ? item.preserveSubdirs : [],
      };
    });

    return {
      ROOT_DIR: rootDir,
      PACKAGE_JSON_FILE: packageJsonFile,
      ENV_FILE: envFile,
      REMOTE_BASE_PATH: remoteBasePath,
      REPO_BRANCH: repoBranch,
      DIST_DIR: path.join(rootDir, distDir),
      args,
      flags,
      target,
      packageJson,
      DEPLOY_ITEMS: deployItems,
      RUN_COMPOSER: !!config.runComposer,
      POST_DEPLOY_COMMANDS: Array.isArray(config.postDeployCommands) ? config.postDeployCommands : [],
      VALIDATE_CMD: config.validateCmd || null,
      // v0.9.3: 'after' = deploy first, validate afterwards in a separate worktree, roll back automatically when red
      VALIDATE_MODE: config.validateMode === 'after' ? 'after' : 'before',
    };
  })();
}
