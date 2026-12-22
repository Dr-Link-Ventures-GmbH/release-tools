// src/train/state.js — Release state on the deploy server: .release-state-<target>.json and .release-validated-<target>.json.
// Part of the release train (src/cli/train-release.js); history in CHANGELOG.md.
import { q } from '../core/release-lock.js';

export const statePath = (b, target) => `${b.REMOTE_BASE_PATH.replace(/\/+$/, '')}/.release-state-${target}.json`;

export async function readState(ssh, b, target) {
  const r = await ssh.execCommand(`cat ${q(statePath(b, target))} 2>/dev/null`);
  let state = {};
  try { state = JSON.parse(r.stdout); } catch { /* none yet */ }
  if (!state.commit) {
    // fallback for the first train run: what an earlier release deployed (build.info of the first dir item)
    const item = b.DEPLOY_ITEMS.find((i) => i.isDir);
    if (item) {
      const dir = `${b.REMOTE_BASE_PATH}${target}${item.remoteSubdir ? `/${item.remoteSubdir}` : ''}`;
      const bi = await ssh.execCommand(`cat ${q(dir + '/build.info')} 2>/dev/null`);
      try { const j = JSON.parse(bi.stdout); state.commit = j.commit; state.version = j.version; } catch { /* nothing */ }
    }
  }
  return state;
}

export async function writeState(ssh, b, target, patch) {
  const cur = await readState(ssh, b, target);
  const next = { ...cur, ...patch };
  await ssh.execCommand(`printf %s ${q(JSON.stringify(next))} > ${q(statePath(b, target) + '.tmp')} && mv ${q(statePath(b, target) + '.tmp')} ${q(statePath(b, target))}`);
  return next;
}

export const validatedPath = (b, target) => `${b.REMOTE_BASE_PATH.replace(/\/+$/, '')}/.release-validated-${target}.json`;

/** v0.9.1: the last ten releases, newest first — a server-mode caller pushes their tags if they are missing on origin */
export const recentOf = (state, version, commit) =>
  [{ version, commit }, ...(Array.isArray(state.recent) ? state.recent : []).filter((r) => r?.version && r.version !== version)].slice(0, 10);
