# Changelog — @linkventures/release-tools

Newest first from 0.11.0 on. Everything before 0.11.0 is the former header comment of src/cli/train-release.js, kept as it was
(it is not strictly ordered by version).

## 0.11.1 (23.12.2026)

- The heartbeat of the release lock sends one sign of life at a time. On a stalled connection they piled up every 20 s, each
  waiting for a channel (Node: MaxListenersExceededWarning, 11 error listeners, ScalamentoWebsite5 release of 23.12.2026).

## 0.11.0 (22.12.2026)

- src/cli/train-release.js (1123 lines) split into src/train/: util, clone, state, version, gates, drive, rollback, validator. The CLI keeps
  argument handling, the caller's wait loop (runTrain) and main(). Imports checked with the TypeScript checker (no undefined names).
- Steps that existed twice or four times are one now: ensureDeps() (driver, rollback, clone set-up, validator), nextVersion() and
  releaseTags() (driver, rollback). The rollback no longer starts npm for the version and writes build.info in-process like the driver —
  before, after a move of the file, it would have called write-version-info.js under a wrong path.
- One driver per release clone on a machine (withCloneLock): staging and production share a clone; two drivers for different targets
  built in the same directory at once. Taken after the server lock, always in that order.
- A mistyped or missing target no longer ends with exit 0 after doing nothing: the question for the target fails as soon as stdin
  ends, and without a terminal after RELEASE_TARGET_PROMPT_SEC (default 60) — a human in Git Bash/mintty can still answer.
- After an independent review: the clone lock waits as long as the other driver may legitimately work (install + build + 30 min,
  RELEASE_CLONE_LOCK_MAX_WAIT_MIN overrides); a taker that judged a local lock dead puts back what it renamed if that was
  somebody else's fresh lock; setVersion() sets the lockfile's own version by structure (a v1 lockfile lost a dependency's version
  in the release commit); bin entries have a shebang.
- server-trigger pushes the branch with --no-verify like the train itself.
- New command release-probe (src/cli/probe-release.js, default target production): can this machine release this project? Login,
  release state, sudo — delivers nothing. Covered by scenario 1 of the end-to-end test.
- Tests: test/logic.test.mjs (offline: CalVer, version in package.json, delta, tar writer, blackout, local locks, clone lock, mistyped
  target); the end-to-end test runs the packed copy of the tools, not the working tree, so edits during a run do not change it.
- Known and left as it is: callers older than 0.9.2 check the production address after a staging release on the server and report an
  error although staging is live (the server side hands over to the right clone since 0.10.2).

## Before 0.11.0 (former header of train-release.js)

```text
src/cli/train-release.js — the release train (v0.7.0).

Problem it solves: 5–10 agents work on the same product and each released its own commit. Releases queued behind
one lock, the version commit on main collided with the other agents' pushes, killed agents left locks behind.

Model ("ride along instead of queueing up"):
  - An agent only pushes its commit to origin/<branch> and calls `release-train <target>`.
  - Exactly one process at a time drives the train: whoever gets the server lock. The driver builds the CURRENT
    tip of origin/<branch> — all commits pushed so far, from every agent — in a dedicated release clone where
    nobody edits (projects/_release/<repo>), deploys it, tags it and writes the release state to the server.
  - Everybody else waits and checks whether their commit is already contained in what is live. Then they are done
    without building anything. Ten agents → one or two builds instead of ten.
  - No version commit on the branch any more: the version (CalVer YYYY.M.PATCH) is computed from the highest tag,
    written into package.json only inside the release clone (so vite/webpack see it) and pushed as a tag. Pushing a
    tag never collides with somebody's push to main.
  - A failed build of tip X is recorded; the other waiters stop instead of rebuilding the same broken X. The next
    push (new tip) gets a fresh try.

CLI: release-train <target> [<branch>] [--branch=<name>] [--push] [--sha=<commit>] [--latest]
  <branch> / --branch  release that branch: it is rebased onto origin/<main> IN ITS OWN WORKTREE (a temporary
            detached one if it has none locally, e.g. pushed from the NUC) and pushed as main (implies --push).
            Replaces the per-project release-locked.mjs wrappers (NAKPortal, NAKBase) since v0.8.1.
  --rollback[=<version>]  put the previous release (or <version>) back live — as a NEW version number, since the
            server never goes backwards. The tip of main at that moment is marked failed, so riders stop and
            nobody re-ships it by accident; the next push (the fix) releases normally again. v0.8.2.
package.json "releaseTrain" (optional, read from the caller's checkout before anything else):
  { "clone": "main-checkout" | "<path>",   release clone = the repo's main checkout (NAKPortal, NAKBase)
    "env": { "NODE_OPTIONS": "…" },        env defaults for build/validation
    "blackout": ["06:25-07:00"] }          Europe/Berlin times in which nobody starts a build (TomicFunds daily
                                           run); riders wait until the window ends. RELEASE_TRAIN_BLACKOUT
                                           overrides the list, RELEASE_IGNORE_BLACKOUT=1 ignores it; --rollback
                                           always ignores it (emergency).
    "busyCheck": "<shell command>" }       v0.8.6: run on the deploy server before a build starts and again right
                                           before the deploy. Non-empty output (exit 0) = a long job is running
                                           there (TomicFunds: daily run, model release) that a service restart
                                           would break off; the train waits until it is empty. Errors count as
                                           free. RELEASE_TRAIN_BUSY_CHECK overrides it, RELEASE_IGNORE_BUSY=1
                                           skips it, RELEASE_TRAIN_MAX_BUSY_MIN or "maxBusyMin" (default
                                           240, 0 = no limit, v0.8.9) ends the wait with an error; --rollback
                                           ignores it.
  --push    HEAD not on origin yet: rebase onto origin/<branch> and push HEAD:<branch> (3 attempts)
  --sha     wait for this commit instead of HEAD
  --latest  release whatever origin/<branch> is now (default when run inside the release clone)
Env: RELEASE_CLONE_DIR (override clone path), RELEASE_TRAIN_MAX_WAIT_MIN (default 90), RELEASE_FORCE=1 (as deploy).

v0.9.0 — build on the server (package.json "releaseTrain": { "build": "server", "server": { … } }):
  The caller only pushes its commit and starts the train ON the deploy server with one short SSH call
  (`systemd-run --user`, unit release-train-<repo>-<target>, so a dropped connection never kills the build).
  There server-train.js runs this very script with RELEASE_LOCAL=1 in a server-side release clone: lock, riders,
  blackout, CalVer, build.info/version.json, post-deploy steps, Slack and rollback work as before, only that
  "SSH" is local and nothing is uploaded. The caller waits with short, independently retried HTTPS requests on the
  public status file (server.statusUrl) and finally checks the product itself (server.liveUrl, field version).
  server: { clone: "/home/u/release-train/<Repo>", statusDir: "/var/www/release-status",
            statusUrl: "https://…/release-status/<Repo>-<target>.json", liveUrl: "https://…/version.json" }
  RELEASE_TRAIN_BUILD=local builds on this machine as before (fallback).

v0.9.2 — releaseTrain.server.targets.<target> overrides clone/statusUrl/liveUrl per target ("{repo}"/"{target}" work
  too), so one repo can have staging and production on the same server, each with its own server clone and live check.
v0.9.1 — a version number is never used twice, and a tag that is already on origin no longer stops a release
(06.12.2026, TomicFundsApp: a worktree whose node_modules still carried 0.8.2 drove locally right after the server
train; the server's tag v2026.12.264 was not on GitHub yet, so the local driver built ANOTHER commit as 264 and
then died at "git push … refs/tags/v2026.12.264 — already exists"):
  - the next version counts from the release state on the server as well (state.version), not only from the tags
    this clone can see — a server train's tag reaches GitHub late (its caller pushes it) or never (caller gone);
  - pushTag: tag already on origin with the same commit = done; with another commit = the number was taken in the
    meantime → the driver builds again under the next number (twice at most) instead of failing;
  - the release state keeps the last ten releases ("recent": [{ version, commit }]); a server-mode caller pushes
    every one of them that is missing on origin, not only its own;
  - the caller's package.json pins a newer release-tools than the one running (stale node_modules, e.g. a
    worktree linked to a main checkout nobody ran npm install in) → stop with that message instead of running
    an old train. RELEASE_TOOLS_STALE_OK=1 overrides.

v0.9.3 — fast releases: validation AFTER going live (bootstrap config validateMode: 'after'), and less idle time.
  - The driver builds, deploys and returns; it no longer waits for validateCmd. A detached validator
    (this script with --validate-after) checks what is live in its own worktree (<…>/_release/<clone>-validate,
    own node_modules, never the release clone — the next driver may reset that one mid-test), with
    RELEASE_PREV_COMMIT = the last commit that passed. One validator per machine and clone; a second one waits
    and then checks whatever is live by then, so a burst of releases costs one or two test runs.
  - Green: <base>/.release-validated-<target>.json on the server = { commit, version, at }.
    Red: Slack message with the end of the log, then an automatic rollback to the last version that passed
    (only if the red commit is still the live one — a newer release, maybe the fix, is checked instead). The red
    tip is blocked as after every rollback until the next push.
  - Not on the deploy server itself (releaseTrain.build "server"): there validation stays in front of the deploy.
  - Less idle time for every project: no second fetch before the rebase, the SSH connection opens while git
    works, the tag is pushed while the build runs (taken back if the build fails), the deploy reuses the lock's
    connection, and the driver does not poll once more for what it has just made live.
  - Push and build at the same time: when the caller's commit still has to be pushed, the release clone can see
    it without a fetch (clone = main checkout, the worktrees share its repository) and the train is free, the
    caller takes the lock first, pushes in the background and builds its own rebased commit meanwhile. Nothing
    is deployed before the push has succeeded; a push that loses the race to another agent throws the build
    away and takes the normal road (rebase again, push, ride or drive). Not with blackout or busyCheck.
    RELEASE_TRAIN_FAST=0 switches it off.
v0.10.3 — SSH credentials from the machine (core/machine-creds.js): one helper per machine instead of a secret or a
  machine-specific snippet in every project, so that every project can be released from every machine.
v0.10.2 — build "server": the server side makes sure it runs in the clone that belongs to the target (server-train.js).
v0.10.1 — preserveSubdirs keeps a symlink whose target is missing at that moment (deploy.js).
v0.10.0 — hardening after a code review (20.12.2026). Nothing new for the good case, three holes closed:
  LOCK (core/release-lock.js): the lock has an owner token. Long commands under the lock (fetch, npm install, build)
    run with spawn instead of execSync, so the heartbeat keeps beating — before, a build blocked the event loop and
    after 3 minutes a waiter could break the lock of a living driver. The driver asks "still mine?" before it
    deploys, and the deploy's swap command carries the same test, so a driver that lost its lock (lid closed, lock
    broken) puts nothing live; it lets the new driver go and rides along. Network git calls have a time limit
    (RELEASE_GIT_TIMEOUT_SEC, default 180), install and build too (RELEASE_INSTALL_TIMEOUT_MIN 30,
    RELEASE_BUILD_TIMEOUT_MIN 120).
  VALIDATOR: it can no longer fail silently — its local lock needs a sign of life (not just a pid), the validation
    has a time limit (RELEASE_VALIDATE_TIMEOUT_MIN, default 30: no verdict, no rollback, Slack 🟠), and whatever
    makes it stop is reported to Slack. A red run is repeated once before production is taken back (red/green =
    Slack 🟡, no rollback). The validated mark never goes back to an older commit.
  AFTER A ROLLBACK the release state carries a gate: until a release has passed, validation runs BEFORE the deploy
    again (as with validateMode 'before'). Otherwise the next push of another agent — which still contains the red
    commit — went live and was rolled back again, on and on. A rollback (automatic or by hand) also resets the
    validated mark to what it put live, so the automat never returns to a state a human has discarded, and
    --rollback without a version takes the release that was live before (state.recent), not just the highest tag.
v0.9.9 — fewer process starts. On Windows every git call costs 80–100 ms, and a release made about thirty of them
  before the build began, many twice (the same HEAD, the same common dir, the same ancestor test): results are
  kept, checkout + reset is one command, the release commit needs no status and no rev-parse, build.info is
  written in-process instead of by a separate node. RELEASE_TRACE=1 prints every command with its duration.
v0.9.8 — no more console windows from the validator (Windows). It is started detached so that it survives the
  release command — and a detached process has NO console, so every command it ran (git, npm install, the
  validation itself) got a new one, which Windows 11 shows as a Windows Terminal window: with several agents
  releasing, windows titled "Terminal" / "npm" popped up on the desktop every minute (20.12.2026). Now the
  detached process only starts one worker with a hidden console (windowsHide) and waits for it; everything the
  worker runs inherits that console. (A worker alone, not detached, does not survive the release command.)
v0.9.7 — the validator after a release runs at the lowest process priority.
v0.9.6 — delta deploy (cli/deploy.js, core/delta.js): only new or changed files are uploaded, the server builds the
  new directory from hard links to the live one and the result is verified there by checksum; any doubt means a
  full upload as before. RELEASE_DELTA=0 switches it off.
v0.9.5 — the deploy archive is packed in Node (core/pack.js; Windows' tar.exe needed 9–10 s for a fresh bundle),
  and the fast path starts without a fetch: the caller rebases onto the origin/<branch> this repository already
  knows and lets the push decide — a branch that moved in the meantime refuses the push, the build is thrown
  away and the normal road (fetch, rebase, push, ride or drive) takes over.
v0.9.4 — the train pushes the branch with --no-verify: it is the gate itself (validateCmd, before or after the
  deploy), and a pre-push hook that runs the whole test suite (NAKPortal: 3 min) made every release wait twice.
  RELEASE_VALIDATE_MODE=before|after overrides, RELEASE_VALIDATE_DIR moves the validation worktree.

File name ends with "release.js" on purpose: project bootstraps load their SSH secrets only for that script name.
```
