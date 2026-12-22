// src/train/gates.js — Blackout windows and the busy check of the deploy server.
// Part of the release train (src/cli/train-release.js); history in CHANGELOG.md.


/** Blackout windows and busy check — filled by main() from package.json "releaseTrain" (and by drive() from main). */
export const gates = {
  blackout: [],      // [[startMin, endMin], …] — releaseTrain.blackout (Europe/Berlin)
  busyCheck: null,   // shell command — releaseTrain.busyCheck (v0.8.6)
  maxBusyMin: null,  // releaseTrain.maxBusyMin; 0 = no limit (v0.8.9)
};

/** v0.8.6: what the deploy server reports as running (one line per job), or null when free / no check / check error. */
export async function serverBusy(ssh) {
  if (!gates.busyCheck || process.env.RELEASE_IGNORE_BUSY === '1') return null;
  try {
    const r = await ssh.execCommand(gates.busyCheck);
    const out = String(r.stdout || '').trim();
    return r.code === 0 && out ? out.split(/\r?\n/).map((l) => l.trim()).filter(Boolean).join('; ') : null;
  } catch { return null; }   // a broken check must never block every release
}

export const MAX_BUSY = () => {
  const min = Number(process.env.RELEASE_TRAIN_MAX_BUSY_MIN ?? gates.maxBusyMin ?? 240);
  return min > 0 ? min * 60_000 : Infinity;
};
export function parseBlackout(list) {
  return (Array.isArray(list) ? list : String(list || '').split(','))
    .map((w) => String(w).trim().match(/^(\d{1,2}):(\d{2})-(\d{1,2}):(\d{2})$/))
    .filter(Boolean).map((m) => [Number(m[1]) * 60 + Number(m[2]), Number(m[3]) * 60 + Number(m[4])]);
}
export const fmt = (min) => `${String(Math.floor(min / 60)).padStart(2, '0')}:${String(min % 60).padStart(2, '0')}`;
/** The blackout window we are in right now (Europe/Berlin), or null. Windows may wrap midnight (23:50-00:10). */
export function activeBlackout(now = new Date()) {
  if (process.env.RELEASE_IGNORE_BLACKOUT === '1') return null;
  const [h, m] = new Intl.DateTimeFormat('de-DE', { timeZone: 'Europe/Berlin', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
    .format(now).split(':').map(Number);
  const cur = h * 60 + m;
  return gates.blackout.find(([a, b]) => (a <= b ? cur >= a && cur < b : cur >= a || cur < b)) || null;
}
