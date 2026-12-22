// src/core/server-clone.js — which server-side release clone belongs to a target (v0.10.2).
//
// package.json "releaseTrain.server": { clone, targets: { <target>: { clone, … } } } — a target may have a clone of
// its own (staging next to production, v0.9.2). The CALLER picks the clone when it starts the train on the server.
// A caller with release-tools older than 0.9.2 does not know "targets" and starts every target in the base clone:
// on 22.12.2026 a staging release of TomicFundsApp was built in the production clone that way (35 worktrees still
// carried 0.9.0 in their own node_modules). The server side therefore checks for itself.

/** The clone directory the project's own configuration assigns to `target`, or null when it names none. */
export function expectedClone(pkg, target, repo) {
  const server = pkg?.releaseTrain?.server;
  if (!server || typeof server !== 'object') return null;
  const clone = server.targets?.[target]?.clone || server.clone;
  if (typeof clone !== 'string' || !clone) return null;
  return clone.replaceAll('{repo}', repo || '').replaceAll('{target}', target);
}
