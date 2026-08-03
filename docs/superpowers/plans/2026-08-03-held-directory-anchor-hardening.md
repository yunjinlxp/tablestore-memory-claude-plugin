# Held Directory Anchor Hardening Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Replace path-revalidation state and lock operations with held-directory capabilities so concurrent path replacement cannot redirect child I/O outside the originally opened directory.

**Architecture:** Open each POSIX state/lock directory with `O_DIRECTORY|O_NOFOLLOW`, validate its descriptor identity, keep the descriptor alive, and address children through a runtime-validated `/proc/self/fd/<fd>` or `/dev/fd/<fd>` anchor. Pass an opaque anchored handle into every lock callback, retain a documented best-effort non-recursive Windows backend, and preserve bounded reads, nonce ownership, stale recovery, and legacy permission migration.

**Tech Stack:** Node.js ESM, synchronous `node:fs`, `/proc/self/fd` or `/dev/fd`, `node:test`, esbuild.

---

### Task 1: Prove the current path-swap and compatibility failures

**Files:**
- Modify: `test/state.test.mjs`
- Modify: `test/config.test.mjs`

- [ ] Add a lock-owner test which renames `.state.lock` and replaces it with an external-directory symlink immediately before the exclusive owner open. Assert the external directory never receives `owner.json` and the callback is not entered.
- [ ] Add a quarantine test which swaps the visible quarantine directory immediately before `readdirSync`. Assert an external `owner.json` remains byte-for-byte intact.
- [ ] Add a state-parent test which swaps the state directory immediately before the first state-file `lstatSync`. Assert the external `session-state.json` remains mode `0644`, its bytes remain unchanged, and its contents are not returned.
- [ ] Add a same-UID empty `0755` stale-lock fixture. Assert it is hardened, reclaimed, and the callback runs; add nonempty/live rejection or waiting assertions.
- [ ] Add a thenable callback test. Assert `withStateLock` throws a fixed synchronous-callback error and releases its lock before returning.
- [ ] Add instructions cases for 4000 bytes plus LF/CRLF, raw 4096, raw 4097, and trimmed 4001.
- [ ] Run `node --test --test-name-pattern='path swap|quarantine|0755|thenable|instructions.*(?:LF|raw)' test/state.test.mjs test/config.test.mjs` and record failures caused by the current path-string architecture and 4001-byte raw cap.

### Task 2: Introduce and validate HeldDirectory

**Files:**
- Modify: `src/core/state.mjs`
- Modify: `test/state.test.mjs`

- [ ] Define a private brand and a `withOpenedStateDirectory(userPath, options, callback)` lifecycle. On POSIX, open with `O_RDONLY|O_DIRECTORY|O_NOFOLLOW|O_NONBLOCK`, validate `lstat`/`fstat` dev, ino, UID and mode, and keep the descriptor open through the synchronous callback.
- [ ] Resolve anchor candidates in platform order: Linux `/proc/self/fd` then `/dev/fd`; Darwin/BSD `/dev/fd` then `/proc/self/fd`. Validate both `stat(anchor)` identity and `stat(anchor + '/.')` child traversal identity. Fail with a fixed redacted error on POSIX if no candidate works.
- [ ] Represent Windows as an explicit best-effort held handle using the validated user path. Keep final-component validation, exclusive creates, bounded reads, and non-recursive cleanup without claiming POSIX TOCTOU guarantees.
- [ ] Reject callback thenables before closing the handle. Verify the user path still names the opened identity after the operation; report a fixed error on mismatch.
- [ ] Add `readPrivateBytesAt(handle, basename, maxBytes)` and `writeJsonAt(handle, basename, value, options)`. Validate basenames, use only the held anchor for all child operations, retain `O_NOFOLLOW`, descriptor permission migration, bounded reads, random exclusive temps, and atomic rename.
- [ ] Make public path-based `readPrivateBytes`, `readPrivateJson`, `readJson`, and `writeJson` wrappers open the parent handle once and delegate to the `*At` operations. Missing read-only state must return missing without creating its parent.
- [ ] Run the state-parent RED and ordinary state tests until green.

### Task 3: Anchor locks and quarantine cleanup

**Files:**
- Modify: `src/core/state.mjs`
- Modify: `test/state.test.mjs`

- [ ] Open `.state.lock` relative to the held state anchor and keep a second HeldDirectory descriptor through acquisition, callback, and release.
- [ ] Read and write `owner.json` and `reclaim.json` only through the lock anchor. Preserve maximum sizes, regular-file/UID/mode checks, fatal malformed identities, PID start identity, liveness, nonce comparison, and `O_EXCL` reclaim marker arbitration.
- [ ] Accept only a real same-UID exact-`0755`, empty, already-stale legacy lock. Snapshot mtime before `fchmod(fd, 0700)` and base recovery on that snapshot. Reject nonempty legacy locks; wait or time out for live-age empty legacy locks.
- [ ] Before entering the callback, verify the state-anchor `.state.lock` final component still names the held lock identity. On mismatch, clean only exact owned identities through the lock handle and fail without touching the replacement path.
- [ ] Reclaim/release by renaming the expected final lock entry through the state anchor to a nonce quarantine name, then compare quarantine identity with the held lock descriptor.
- [ ] Enumerate quarantine contents through the held lock anchor, accept only `owner.json` and `reclaim.json`, and unlink only those anchored known children. Never call recursive removal.
- [ ] Before final `rmdir`, verify the quarantine final component identity through the state anchor. On mismatch or failed removal, leave it and throw a fixed error; never attempt repair.
- [ ] Change `withStateLock` to call `fn(anchoredDir)`, reject returned thenables, and preserve compatibility with callbacks that ignore the argument.
- [ ] Run the lock-owner, quarantine, stale lock, replacement owner, liveness, and concurrent-process tests until green.

### Task 4: Remove outer-directory capture from internal closures

**Files:**
- Modify: `src/core/state.mjs`
- Modify: `src/core/capture-state.mjs`
- Modify: `test/capture-state.test.mjs`
- Modify: `test/cli.test.mjs`

- [ ] Change every `withStateLock(dir, () => ...)` callback in `state.mjs` to receive `anchoredDir` and pass that handle to state-map reads/writes and nested helpers.
- [ ] Change `writeSessionState`, `finalizeLegacySessionResetLocked`, `claimSessionDreamWithEpoch`, diagnostics snapshots, cursor, Dream and session helpers to consume anchored handles or explicit basename operations.
- [ ] Change capture mutation and diagnostic lock callbacks to receive the anchored handle. Read and write `capture-state.json` through anchored operations, never through captured outer `dir`.
- [ ] Keep direct read-only capture/state APIs path-compatible by routing them through the public held-directory wrappers.
- [ ] Run `rg -n 'withStateLock\([^,]+, \(\) =>' src` and require no internal matches.
- [ ] Run `node --test test/state.test.mjs test/capture-state.test.mjs test/cli.test.mjs` until green.

### Task 5: Restore trimmed instructions semantics within a bounded envelope

**Files:**
- Modify: `src/core/config.mjs`
- Modify: `test/config.test.mjs`
- Modify: `README.md`
- Modify: `CHANGELOG.md`

- [ ] Define a private 4096-byte raw file envelope while retaining the public 4000-byte trimmed UTF-8 limit.
- [ ] Reject non-regular, symlink, wrong-owner, FIFO, invalid UTF-8 and read-race inputs exactly as before. Read no more than 4097 bytes and avoid allocation based on an untrusted large stat size.
- [ ] Decode with fatal UTF-8, trim, then compare the trimmed UTF-8 byte count to 4000. Accept 4000 plus LF/CRLF and raw 4096 when its trimmed content fits; reject raw 4097 and trimmed 4001 with fixed errors.
- [ ] Document only the trimmed 4000-byte contract, not the internal envelope.
- [ ] Run `node --test test/config.test.mjs` until green.

### Task 6: Verify, build, and commit

**Files:**
- Regenerate: `dist/cli.mjs`
- Regenerate: `dist/hooks/consolidate.mjs`
- Regenerate: `dist/hooks/retrieve.mjs`
- Regenerate: `dist/hooks/writeback.mjs`
- Regenerate: `dist/mcp/server.mjs`

- [ ] Run `node --test test/state.test.mjs test/capture-state.test.mjs test/config.test.mjs test/cli.test.mjs`.
- [ ] Run the multi-process lock test five times and require five clean passes.
- [ ] Run `npm test`, `npm run check`, and `git diff --check`.
- [ ] Run `npm run build`, then rerun `npm test` and `npm run check` against the generated tree.
- [ ] Run direct dist CLI, npm-style symlink, package archive/import, and five-dist-file smoke checks.
- [ ] Confirm package version and lockfile are unchanged, inspect the full diff, and commit without push, tag, version, or reviewer actions.
