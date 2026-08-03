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
const MAX_PROCESS_STAT_BYTES = 4096;
const MAX_DREAM_OWNER_BYTES = 128;
const MAX_DREAM_ID_BYTES = 512;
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
  return {
    pid: process.pid,
    nonce: randomUUID(),
    processStartIdentity: processStartIdentity(process.pid),
  };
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
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
    const source = ownDataObject(
      parsed,
      ["pid", "nonce", "processStartIdentity"],
      "state lock owner",
    );
    if (!Number.isSafeInteger(source.pid) || source.pid < 1
      || typeof source.nonce !== "string"
      || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(source.nonce)
      || typeof source.processStartIdentity !== "string"
      || Buffer.byteLength(source.processStartIdentity, "utf8") > 256
      || (!/^linux:[0-9a-f-]{16,64}:[0-9]{1,32}$/i.test(source.processStartIdentity)
        && !/^pid-only:[a-z0-9._-]{1,32}$/i.test(source.processStartIdentity))) {
      return { status: "invalid" };
    }
    return {
      status: "valid",
      identity: {
        pid: source.pid,
        nonce: source.nonce,
        processStartIdentity: source.processStartIdentity,
      },
    };
  } catch (error) {
    return { status: error?.code === "ENOENT" ? "missing" : "invalid" };
  }
}

function sameLockIdentity(left, right) {
  return left?.pid === right?.pid
    && left?.nonce === right?.nonce
    && left?.processStartIdentity === right?.processStartIdentity;
}

function processExists(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (error?.code === "ESRCH") return false;
    return true;
  }
}

function linuxProcessStartIdentity(pid) {
  const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
  if (Buffer.byteLength(stat, "utf8") > MAX_PROCESS_STAT_BYTES) {
    throw new Error("process stat exceeds the bounded identity size");
  }
  // `comm` is parenthesized and may itself contain spaces or `)` characters.
  // Field 3 starts after the final `)`, so field 22 is remainder token 19.
  const close = stat.lastIndexOf(")");
  if (close < 2) throw new Error("process stat has no bounded comm field");
  const fields = stat.slice(close + 1).trim().split(/\s+/);
  const startTime = fields[19];
  if (!/^[0-9]{1,32}$/.test(startTime ?? "")) {
    throw new Error("process stat has no valid start time");
  }
  const bootId = fs.readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
  if (!/^[0-9a-f-]{16,64}$/i.test(bootId)) throw new Error("invalid Linux boot ID");
  return `linux:${bootId}:${startTime}`;
}

function processStartIdentity(pid) {
  if (process.platform === "linux") {
    try { return linuxProcessStartIdentity(pid); } catch { /* Safe fallback below. */ }
  }
  // Platforms without a trustworthy process-start source use a conservative
  // PID-only identity: a live PID is never reclaimed merely because of age.
  return `pid-only:${process.platform}`;
}

function lockOwnerIsLive(identity) {
  if (!processExists(identity.pid)) return false;
  if (!identity.processStartIdentity.startsWith("linux:")) return true;
  try {
    return linuxProcessStartIdentity(identity.pid) === identity.processStartIdentity;
  } catch {
    // If procfs becomes unreadable, conservatively retain a live PID's lock.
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
    if (existing.status === "valid" && !lockOwnerIsLive(existing.identity)) {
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
    return { recoverable: !lockOwnerIsLive(owner.identity), stat };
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
    || !lockOwnerIsLive(currentOwner.identity);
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
        const owner = readLockIdentity(path.join(lock, LOCK_OWNER_FILE));
        if (owner.status !== "valid" || !sameLockIdentity(owner.identity, identity)) {
          const lost = new Error(`state lock ownership changed during acquisition: ${lock}`);
          lost.code = "EEXIST";
          throw lost;
        }
      } catch (error) {
        // Another contender may have reclaimed the ownerless mkdir/open gap.
        // Only nonce-checked release is allowed to clean up this path.
        releaseLock(lock, identity);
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

function ownDataObject(source, expectedKeys, location) {
  if (source == null || typeof source !== "object" || Array.isArray(source)) {
    throw new TypeError(`${location} must be an object`);
  }
  const expected = new Set(expectedKeys);
  const keys = Reflect.ownKeys(source);
  if (keys.length !== expected.size
    || keys.some((key) => typeof key !== "string" || !expected.has(key))) {
    throw new TypeError(`${location} has invalid fields`);
  }
  const output = Object.create(null);
  for (const key of expectedKeys) {
    const descriptor = Object.getOwnPropertyDescriptor(source, key);
    if (!descriptor?.enumerable || !Object.hasOwn(descriptor, "value")) {
      throw new TypeError(`${location}.${key} must be an enumerable data property`);
    }
    output[key] = descriptor.value;
  }
  return output;
}

function dreamTaskType(value) {
  if (value !== "memory") throw new TypeError("Dream task type must be memory");
  return value;
}

function dreamOwnerId(value) {
  if (typeof value !== "string" || value.length === 0
    || Buffer.byteLength(value, "utf8") > MAX_DREAM_OWNER_BYTES) {
    throw new TypeError("Dream lease ownerId must be a bounded non-empty string");
  }
  return value;
}

function dreamTargetTurn(value) {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new TypeError("Dream target turn must be a positive safe integer");
  }
  return value;
}

function dreamClaimedAt(value) {
  if (!Number.isFinite(value) || value < 0) {
    throw new TypeError("Dream lease claimedAt must be a finite non-negative number");
  }
  return value;
}

function dreamLeaseTtl(value) {
  if (!Number.isFinite(value) || value <= 0) {
    throw new TypeError("Dream lease TTL must be a finite positive number");
  }
  return value;
}

function normalizeDreamLease(value, location = "Dream lease") {
  const source = ownDataObject(
    value,
    ["taskType", "ownerId", "targetTurn", "claimedAt"],
    location,
  );
  return {
    taskType: dreamTaskType(source.taskType),
    ownerId: dreamOwnerId(source.ownerId),
    targetTurn: dreamTargetTurn(source.targetTurn),
    claimedAt: dreamClaimedAt(source.claimedAt),
  };
}

function canonicalDreamClaimOptions(options) {
  const source = ownDataObject(
    options,
    ["taskType", "ownerId", "targetTurn", "now", "leaseTtlMs"],
    "Dream claim options",
  );
  return {
    taskType: dreamTaskType(source.taskType),
    ownerId: dreamOwnerId(source.ownerId),
    targetTurn: dreamTargetTurn(source.targetTurn),
    now: dreamClaimedAt(source.now),
    leaseTtlMs: dreamLeaseTtl(source.leaseTtlMs),
  };
}

function canonicalDreamOwnerOptions(options, { completion = false } = {}) {
  const keys = completion
    ? ["taskType", "ownerId", "targetTurn", "dreamId"]
    : ["taskType", "ownerId", "targetTurn"];
  const source = ownDataObject(options, keys, "Dream lease options");
  const canonical = {
    taskType: dreamTaskType(source.taskType),
    ownerId: dreamOwnerId(source.ownerId),
    targetTurn: dreamTargetTurn(source.targetTurn),
  };
  if (completion) {
    if (source.dreamId != null
      && (typeof source.dreamId !== "string" || source.dreamId.length === 0
        || Buffer.byteLength(source.dreamId, "utf8") > MAX_DREAM_ID_BYTES)) {
      throw new TypeError("Dream ID must be a bounded non-empty string");
    }
    canonical.dreamId = source.dreamId;
  }
  return canonical;
}

function normalizeSessionState(value = {}) {
  const source = value != null && typeof value === "object" && !Array.isArray(value)
    ? value
    : {};
  const state = {
    completedTurns: Number.isSafeInteger(source.completedTurns) && source.completedTurns >= 0
      ? source.completedTurns
      : 0,
    lastDreamTurn: Number.isSafeInteger(source.lastDreamTurn) && source.lastDreamTurn >= 0
      ? source.lastDreamTurn
      : 0,
  };
  if (typeof source.dreamId === "string" && source.dreamId) state.dreamId = source.dreamId;
  if (Object.hasOwn(source, "dreamLease")) {
    state.dreamLease = normalizeDreamLease(source.dreamLease);
  }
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

export function advanceSessionCompletedTurns(dir, sessionId, completedTurns) {
  if (!Number.isSafeInteger(completedTurns) || completedTurns < 0) {
    throw new TypeError("completed turns must be a non-negative safe integer");
  }
  return withStateLock(dir, () => {
    const all = readJson(sessionsFile(dir));
    const current = normalizeSessionState(all[sessionId]);
    const next = normalizeSessionState({
      ...current,
      completedTurns: Math.max(current.completedTurns, completedTurns),
    });
    all[sessionId] = next;
    writeJson(sessionsFile(dir), all);
    return next;
  });
}

function sameDreamLease(lease, options) {
  return lease?.taskType === options.taskType
    && lease?.ownerId === options.ownerId
    && lease?.targetTurn === options.targetTurn;
}

export function claimSessionDream(dir, sessionId, options) {
  const claim = canonicalDreamClaimOptions(options);
  return withStateLock(dir, () => {
    const all = readJson(sessionsFile(dir));
    const current = normalizeSessionState(all[sessionId]);
    if (claim.targetTurn > current.completedTurns) {
      throw new RangeError("Dream target turn cannot exceed completed turns");
    }
    if (current.lastDreamTurn >= claim.targetTurn) {
      return { status: "complete", targetTurn: claim.targetTurn };
    }
    if (current.dreamLease
      && claim.now - current.dreamLease.claimedAt < claim.leaseTtlMs) {
      return { status: "blocked", targetTurn: current.dreamLease.targetTurn };
    }
    current.dreamLease = {
      taskType: claim.taskType,
      ownerId: claim.ownerId,
      targetTurn: claim.targetTurn,
      claimedAt: claim.now,
    };
    all[sessionId] = current;
    writeJson(sessionsFile(dir), all);
    return { status: "claimed", targetTurn: claim.targetTurn };
  });
}

export function releaseSessionDream(dir, sessionId, options) {
  const owner = canonicalDreamOwnerOptions(options);
  return withStateLock(dir, () => {
    const all = readJson(sessionsFile(dir));
    const current = normalizeSessionState(all[sessionId]);
    if (!sameDreamLease(current.dreamLease, owner)) return { status: "lost" };
    delete current.dreamLease;
    all[sessionId] = current;
    writeJson(sessionsFile(dir), all);
    return { status: "released" };
  });
}

export function completeSessionDream(dir, sessionId, options) {
  const owner = canonicalDreamOwnerOptions(options, { completion: true });
  return withStateLock(dir, () => {
    const all = readJson(sessionsFile(dir));
    const current = normalizeSessionState(all[sessionId]);
    if (!sameDreamLease(current.dreamLease, owner)) return { status: "lost" };
    current.lastDreamTurn = Math.max(current.lastDreamTurn, owner.targetTurn);
    if (owner.dreamId != null) current.dreamId = owner.dreamId;
    delete current.dreamLease;
    all[sessionId] = current;
    writeJson(sessionsFile(dir), all);
    return { status: "committed", lastDreamTurn: current.lastDreamTurn };
  });
}
