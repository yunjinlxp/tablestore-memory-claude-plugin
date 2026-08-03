// src/core/state.mjs
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";

const LOCK_WAIT_MS = 5000;
const LOCK_STALE_MS = 30000;
const LOCK_RETRY_MS = 10;
const PRIVATE_DIRECTORY_MODE = 0o700;
const PRIVATE_FILE_MODE = 0o600;
const LOCK_OWNER_FILE = "owner.json";
const LOCK_RECLAIM_FILE = "reclaim.json";
const WAITER = new Int32Array(new SharedArrayBuffer(4));

function hardenMode(target, mode) {
  if (process.platform !== "win32") fs.chmodSync(target, mode);
}

function ensurePrivateDirectory(dir) {
  fs.mkdirSync(dir, { recursive: true, mode: PRIVATE_DIRECTORY_MODE });
  hardenMode(dir, PRIVATE_DIRECTORY_MODE);
}

export function stateDir(home = os.homedir()) {
  return path.join(home, ".tablestore-memory");
}

export function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, "utf8")); } catch { return {}; }
}
export function writeJson(file, obj) {
  ensurePrivateDirectory(path.dirname(file));
  const tmp = `${file}.tmp.${process.pid}`;
  const descriptor = fs.openSync(tmp, "w", PRIVATE_FILE_MODE);
  try {
    if (process.platform !== "win32") fs.fchmodSync(descriptor, PRIVATE_FILE_MODE);
    fs.writeFileSync(descriptor, JSON.stringify(obj, null, 2), { encoding: "utf8" });
  } finally {
    fs.closeSync(descriptor);
  }
  hardenMode(tmp, PRIVATE_FILE_MODE);
  fs.renameSync(tmp, file);
  hardenMode(file, PRIVATE_FILE_MODE);
}

function lockIdentity() {
  return { pid: process.pid, nonce: randomUUID() };
}

function writeLockIdentity(file, identity) {
  const descriptor = fs.openSync(file, "wx", PRIVATE_FILE_MODE);
  try {
    if (process.platform !== "win32") fs.fchmodSync(descriptor, PRIVATE_FILE_MODE);
    fs.writeFileSync(descriptor, JSON.stringify(identity), { encoding: "utf8" });
  } finally {
    fs.closeSync(descriptor);
  }
  hardenMode(file, PRIVATE_FILE_MODE);
}

function readLockIdentity(file) {
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (error) {
    return { status: error?.code === "ENOENT" ? "missing" : "invalid" };
  }
  if (parsed == null || typeof parsed !== "object" || Array.isArray(parsed)
    || !Number.isSafeInteger(parsed.pid) || parsed.pid < 1
    || typeof parsed.nonce !== "string" || parsed.nonce.length < 16
    || parsed.nonce.length > 128) {
    return { status: "invalid" };
  }
  return { status: "valid", identity: { pid: parsed.pid, nonce: parsed.nonce } };
}

function sameLockIdentity(left, right) {
  return left?.pid === right?.pid && left?.nonce === right?.nonce;
}

function processIsAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (error?.code === "ESRCH") return false;
    return true;
  }
}

function removeIdentityFile(file, identity) {
  const current = readLockIdentity(file);
  if (current.status !== "valid" || !sameLockIdentity(current.identity, identity)) return;
  try { fs.unlinkSync(file); } catch (error) { if (error?.code !== "ENOENT") throw error; }
}

function acquireReclaimMarker(lock, identity) {
  const marker = path.join(lock, LOCK_RECLAIM_FILE);
  try {
    writeLockIdentity(marker, identity);
    return true;
  } catch (error) {
    if (error?.code !== "EEXIST") {
      if (error?.code === "ENOENT") return false;
      throw error;
    }
    const existing = readLockIdentity(marker);
    if (existing.status === "valid" && !processIsAlive(existing.identity.pid)) {
      removeIdentityFile(marker, existing.identity);
    }
    return false;
  }
}

function recoverableLock(lock, staleMs) {
  let stat;
  try {
    stat = fs.statSync(lock);
  } catch (error) {
    if (error?.code === "ENOENT") return { recoverable: true };
    throw error;
  }
  const owner = readLockIdentity(path.join(lock, LOCK_OWNER_FILE));
  if (owner.status === "valid") {
    return { recoverable: !processIsAlive(owner.identity.pid), stat };
  }
  return { recoverable: Date.now() - stat.mtimeMs > staleMs, stat };
}

function reclaimLock(lock, staleMs, identity) {
  const candidate = recoverableLock(lock, staleMs);
  if (!candidate.recoverable) return false;
  if (!candidate.stat) return true;
  if (!acquireReclaimMarker(lock, identity)) return false;

  let currentStat;
  try {
    currentStat = fs.statSync(lock);
  } catch (error) {
    if (error?.code === "ENOENT") return true;
    throw error;
  }
  const currentOwner = readLockIdentity(path.join(lock, LOCK_OWNER_FILE));
  const currentRecoverable = currentOwner.status !== "valid"
    || !processIsAlive(currentOwner.identity.pid);
  if (!currentRecoverable
    || currentStat.dev !== candidate.stat.dev
    || currentStat.ino !== candidate.stat.ino) {
    removeIdentityFile(path.join(lock, LOCK_RECLAIM_FILE), identity);
    return false;
  }

  const quarantine = `${lock}.reclaimed.${identity.pid}.${identity.nonce}`;
  try {
    fs.renameSync(lock, quarantine);
  } catch (error) {
    if (error?.code === "ENOENT") return true;
    throw error;
  }
  fs.rmSync(quarantine, { recursive: true, force: true });
  return true;
}

function releaseLock(lock, identity) {
  const owner = readLockIdentity(path.join(lock, LOCK_OWNER_FILE));
  if (owner.status !== "valid" || !sameLockIdentity(owner.identity, identity)) return;
  const quarantine = `${lock}.released.${identity.pid}.${identity.nonce}`;
  try {
    fs.renameSync(lock, quarantine);
  } catch (error) {
    if (error?.code === "ENOENT") return;
    throw error;
  }
  fs.rmSync(quarantine, { recursive: true, force: true });
}

function canonicalLockOptions(options) {
  if (options == null || typeof options !== "object" || Array.isArray(options)) {
    throw new TypeError("state lock options must be an object");
  }
  const waitMs = options.waitMs ?? LOCK_WAIT_MS;
  const staleMs = options.staleMs ?? LOCK_STALE_MS;
  if (!Number.isFinite(waitMs) || waitMs < 0
    || !Number.isFinite(staleMs) || staleMs < 0) {
    throw new TypeError("state lock wait and stale times must be finite non-negative numbers");
  }
  return { waitMs, staleMs };
}

export function withStateLock(dir, fn, options = {}) {
  const { waitMs, staleMs } = canonicalLockOptions(options);
  ensurePrivateDirectory(dir);
  const lock = path.join(dir, ".state.lock");
  const identity = lockIdentity();
  const deadline = Date.now() + waitMs;
  for (;;) {
    try {
      fs.mkdirSync(lock, { mode: PRIVATE_DIRECTORY_MODE });
      hardenMode(lock, PRIVATE_DIRECTORY_MODE);
      try {
        writeLockIdentity(path.join(lock, LOCK_OWNER_FILE), identity);
      } catch (error) {
        fs.rmSync(lock, { recursive: true, force: true });
        throw error;
      }
      break;
    } catch (e) {
      if (e?.code !== "EEXIST") throw e;
      if (reclaimLock(lock, staleMs, identity)) continue;
      if (Date.now() >= deadline) throw new Error(`timed out acquiring state lock: ${lock}`);
      Atomics.wait(WAITER, 0, 0, LOCK_RETRY_MS);
    }
  }
  try {
    return fn();
  } finally {
    releaseLock(lock, identity);
  }
}

const cursorsFile = (dir) => path.join(dir, "writeback-state.json");
const dreamFile = (dir) => path.join(dir, "dream-state.json");
const sessionsFile = (dir) => path.join(dir, "session-state.json");

function normalizeSessionState(value = {}) {
  const state = {
    completedTurns: Number.isInteger(value.completedTurns) ? value.completedTurns : 0,
    lastDreamTurn: Number.isInteger(value.lastDreamTurn) ? value.lastDreamTurn : 0,
  };
  if (typeof value.dreamId === "string" && value.dreamId) state.dreamId = value.dreamId;
  return state;
}

export function getCursor(dir, sessionId) {
  const n = readJson(cursorsFile(dir))[sessionId];
  return Number.isInteger(n) ? n : 0;
}
export function setCursor(dir, sessionId, n) {
  withStateLock(dir, () => {
    const all = readJson(cursorsFile(dir));
    all[sessionId] = n;
    writeJson(cursorsFile(dir), all);
  });
}
export function getDreamWatermark(dir, key) {
  return readJson(dreamFile(dir))[key] ?? null;
}
export function setDreamWatermark(dir, key, value) {
  withStateLock(dir, () => {
    const all = readJson(dreamFile(dir));
    all[key] = value;
    writeJson(dreamFile(dir), all);
  });
}
export function getSessionState(dir, sessionId) {
  return normalizeSessionState(readJson(sessionsFile(dir))[sessionId]);
}
export function updateSessionState(dir, sessionId, patch) {
  return withStateLock(dir, () => {
    const all = readJson(sessionsFile(dir));
    const next = normalizeSessionState({
      ...normalizeSessionState(all[sessionId]),
      ...patch,
    });
    all[sessionId] = next;
    writeJson(sessionsFile(dir), all);
    return next;
  });
}
