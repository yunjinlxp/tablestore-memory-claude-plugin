// src/core/state.mjs
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";

const LOCK_WAIT_MS = 5000;
const LOCK_STALE_MS = 30000;
const LOCK_RETRY_MS = 10;
const PRIVATE_DIRECTORY_MODE = 0o700;
const PRIVATE_FILE_MODE = 0o600;
const LOCK_OWNER_FILE = "owner.json";
const LOCK_RECLAIM_FILE = "reclaim.json";
const MAX_PROCESS_STAT_BYTES = 4096;
const MAX_PROCESS_IDENTITY_OUTPUT_BYTES = 4096;
const PROCESS_IDENTITY_TIMEOUT_MS = 1000;
const PROCESS_IDENTITY_FALLBACK_GRACE_MS = 5 * 60 * 1000;
const MAX_DREAM_OWNER_BYTES = 128;
const MAX_DREAM_ID_BYTES = 512;
const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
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
  const createdAt = Date.now();
  return {
    pid: process.pid,
    nonce: randomUUID(),
    processStartIdentity: resolveProcessStartIdentity(process.pid)
      ?? `fallback:${process.platform}`,
    createdAt,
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
      ["pid", "nonce", "processStartIdentity", "createdAt"],
      "state lock owner",
    );
    if (!Number.isSafeInteger(source.pid) || source.pid < 1
      || typeof source.nonce !== "string"
      || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(source.nonce)
      || typeof source.processStartIdentity !== "string"
      || Buffer.byteLength(source.processStartIdentity, "utf8") > 256
      || !validProcessStartIdentity(source.processStartIdentity)
      || !Number.isSafeInteger(source.createdAt) || source.createdAt < 0) {
      return { status: "invalid" };
    }
    return {
      status: "valid",
      identity: {
        pid: source.pid,
        nonce: source.nonce,
        processStartIdentity: source.processStartIdentity,
        createdAt: source.createdAt,
      },
    };
  } catch (error) {
    return { status: error?.code === "ENOENT" ? "missing" : "invalid" };
  }
}

function sameLockIdentity(left, right) {
  return left?.pid === right?.pid
    && left?.nonce === right?.nonce
    && left?.processStartIdentity === right?.processStartIdentity
    && left?.createdAt === right?.createdAt;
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

function hashedProcessIdentity(tag, command, args, env) {
  const output = execFileSync(command, args, {
    encoding: "utf8",
    timeout: PROCESS_IDENTITY_TIMEOUT_MS,
    maxBuffer: MAX_PROCESS_IDENTITY_OUTPUT_BYTES,
    stdio: ["ignore", "pipe", "ignore"],
    windowsHide: true,
    ...(env ? { env } : {}),
  }).trim();
  if (!output || Buffer.byteLength(output, "utf8") > MAX_PROCESS_IDENTITY_OUTPUT_BYTES) {
    throw new Error("process identity output is empty or oversized");
  }
  const digest = createHash("sha256").update(output).digest("hex");
  return `${tag}:${digest}`;
}

export function psProcessStartIdentity(pid, platform) {
  return hashedProcessIdentity(
    `ps:${platform}`,
    "ps",
    ["-p", String(pid), "-o", "lstart="],
    { ...process.env, TZ: "UTC", LC_ALL: "C", LANG: "C" },
  );
}

function windowsProcessStartIdentity(pid) {
  const script = [
    "$id = [int]$args[0]",
    "$p = Get-CimInstance Win32_Process -Filter ('ProcessId=' + $id)",
    "if ($null -eq $p) { exit 3 }",
    "[Console]::Out.Write($p.CreationDate.ToUniversalTime().Ticks)",
  ].join("; ");
  return hashedProcessIdentity(
    "windows",
    "powershell.exe",
    ["-NoProfile", "-NonInteractive", "-Command", script, String(pid)],
  );
}

function validProcessStartIdentity(value) {
  return /^linux:[0-9a-f-]{16,64}:[0-9]{1,32}$/i.test(value)
    || /^ps:(darwin|freebsd|openbsd|netbsd|dragonfly):[0-9a-f]{64}$/i.test(value)
    || /^windows:[0-9a-f]{64}$/i.test(value)
    || /^fallback:[a-z0-9._-]{1,32}$/i.test(value);
}

function resolveProcessStartIdentity(pid) {
  if (!Number.isSafeInteger(pid) || pid < 1) return null;
  try {
    if (process.platform === "linux") return linuxProcessStartIdentity(pid);
    if (["darwin", "freebsd", "openbsd", "netbsd", "dragonfly"].includes(process.platform)) {
      return psProcessStartIdentity(pid, process.platform);
    }
    if (process.platform === "win32") return windowsProcessStartIdentity(pid);
  } catch {
    return null;
  }
  return null;
}

export function evaluateLockOwnerLiveness(identity, {
  now = Date.now(),
  processExists: exists = processExists,
  resolveProcessStartIdentity: resolveIdentity = resolveProcessStartIdentity,
} = {}) {
  if (!exists(identity.pid)) return false;
  const age = now - identity.createdAt;
  if (identity.processStartIdentity.startsWith("fallback:")) {
    return age < PROCESS_IDENTITY_FALLBACK_GRACE_MS;
  }
  let currentIdentity = null;
  try { currentIdentity = resolveIdentity(identity.pid); } catch { /* Provider failure. */ }
  if (typeof currentIdentity === "string" && validProcessStartIdentity(currentIdentity)) {
    return currentIdentity === identity.processStartIdentity;
  }
  return age < PROCESS_IDENTITY_FALLBACK_GRACE_MS;
}

function lockOwnerIsLive(identity) {
  return evaluateLockOwnerLiveness(identity);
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

function readStateMap(file) {
  const source = readJson(file);
  const output = Object.create(null);
  if (source == null || typeof source !== "object" || Array.isArray(source)) return output;
  for (const key of Object.keys(source)) {
    const descriptor = Object.getOwnPropertyDescriptor(source, key);
    if (!descriptor?.enumerable || !Object.hasOwn(descriptor, "value")) continue;
    Object.defineProperty(output, key, {
      value: descriptor.value,
      enumerable: true,
      configurable: true,
      writable: true,
    });
  }
  return output;
}

function stateMapValue(map, key) {
  return Object.hasOwn(map, key) ? map[key] : undefined;
}

function setStateMapValue(map, key, value) {
  Object.defineProperty(map, key, {
    value,
    enumerable: true,
    configurable: true,
    writable: true,
  });
}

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

function normalizeDreamPendingTargets(value) {
  if (value == null || typeof value !== "object" || Array.isArray(value)) {
    throw new TypeError("Dream pending targets must be an object");
  }
  const keys = Reflect.ownKeys(value);
  if (keys.length > 1 || keys.some((key) => key !== "memory")) {
    throw new TypeError("Dream pending targets have invalid task types");
  }
  if (!keys.length) return undefined;
  const descriptor = Object.getOwnPropertyDescriptor(value, "memory");
  if (!descriptor?.enumerable || !Object.hasOwn(descriptor, "value")) {
    throw new TypeError("Dream pending target must be an enumerable data property");
  }
  return { memory: dreamTargetTurn(descriptor.value) };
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

function canonicalDreamOwnerOptions(options, { completion = false, renewal = false } = {}) {
  const keys = completion
    ? ["taskType", "ownerId", "targetTurn", "dreamId", "now"]
    : (renewal
      ? ["taskType", "ownerId", "targetTurn", "now"]
      : ["taskType", "ownerId", "targetTurn"]);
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
  if (completion || renewal) canonical.now = dreamClaimedAt(source.now);
  return canonical;
}

function canonicalLegacyDreamRebaseOptions(options) {
  const source = ownDataObject(
    options,
    [
      "taskType",
      "completedTurns",
      "expectedLegacyTranscriptEpoch",
      "expectedCursor",
      "resetCursor",
    ],
    "Dream progress rebase options",
  );
  if (!Number.isSafeInteger(source.completedTurns) || source.completedTurns < 0) {
    throw new TypeError("completed turns must be a non-negative safe integer");
  }
  if (!Number.isSafeInteger(source.expectedCursor) || source.expectedCursor < 0) {
    throw new TypeError("expected cursor must be a non-negative safe integer");
  }
  if (!Number.isSafeInteger(source.resetCursor) || source.resetCursor < 0) {
    throw new TypeError("reset cursor must be a non-negative safe integer");
  }
  return {
    taskType: dreamTaskType(source.taskType),
    completedTurns: source.completedTurns,
    expectedLegacyTranscriptEpoch: normalizeLegacyTranscriptEpoch(
      source.expectedLegacyTranscriptEpoch,
      { nullable: true },
    ),
    expectedCursor: source.expectedCursor,
    resetCursor: source.resetCursor,
  };
}

function normalizeLegacyTranscriptEpoch(value, { nullable = false } = {}) {
  if (nullable && value === null) return null;
  if (typeof value !== "string" || !UUID_V4.test(value)) {
    throw new TypeError("legacy transcript epoch must be a UUID or null");
  }
  return value;
}

function normalizePendingLegacyReset(value) {
  const source = ownDataObject(
    value,
    ["legacyTranscriptEpoch", "cursor"],
    "pending legacy reset",
  );
  if (!Number.isSafeInteger(source.cursor) || source.cursor < 0) {
    throw new TypeError("pending legacy reset cursor must be a non-negative safe integer");
  }
  return {
    legacyTranscriptEpoch: normalizeLegacyTranscriptEpoch(source.legacyTranscriptEpoch),
    cursor: source.cursor,
  };
}

function canonicalLegacyResetOwnerOptions(options) {
  const source = ownDataObject(
    options,
    ["legacyTranscriptEpoch"],
    "legacy reset owner options",
  );
  return {
    legacyTranscriptEpoch: normalizeLegacyTranscriptEpoch(source.legacyTranscriptEpoch),
  };
}

function canonicalLegacyCursorOptions(options) {
  const source = ownDataObject(
    options,
    ["legacyTranscriptEpoch", "cursor"],
    "legacy writeback cursor options",
  );
  if (!Number.isSafeInteger(source.cursor) || source.cursor < 0) {
    throw new TypeError("legacy writeback cursor must be a non-negative safe integer");
  }
  return {
    legacyTranscriptEpoch: normalizeLegacyTranscriptEpoch(
      source.legacyTranscriptEpoch,
      { nullable: true },
    ),
    cursor: source.cursor,
  };
}

function canonicalLegacyCompletedTurnsOptions(options) {
  const source = ownDataObject(
    options,
    ["legacyTranscriptEpoch", "completedTurns"],
    "legacy writeback completion options",
  );
  if (!Number.isSafeInteger(source.completedTurns) || source.completedTurns < 0) {
    throw new TypeError("completed turns must be a non-negative safe integer");
  }
  return {
    legacyTranscriptEpoch: normalizeLegacyTranscriptEpoch(
      source.legacyTranscriptEpoch,
      { nullable: true },
    ),
    completedTurns: source.completedTurns,
  };
}

function canonicalLegacyDreamClaimOptions(options) {
  const source = ownDataObject(
    options,
    ["taskType", "ownerId", "targetTurn", "now", "leaseTtlMs", "legacyTranscriptEpoch"],
    "legacy Dream claim options",
  );
  return {
    ...canonicalDreamClaimOptions({
      taskType: source.taskType,
      ownerId: source.ownerId,
      targetTurn: source.targetTurn,
      now: source.now,
      leaseTtlMs: source.leaseTtlMs,
    }),
    legacyTranscriptEpoch: normalizeLegacyTranscriptEpoch(
      source.legacyTranscriptEpoch,
      { nullable: true },
    ),
  };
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
  if (Object.hasOwn(source, "dreamPendingTargets")) {
    const pending = normalizeDreamPendingTargets(source.dreamPendingTargets);
    if (pending) state.dreamPendingTargets = pending;
  }
  if (Object.hasOwn(source, "legacyTranscriptEpoch")) {
    state.legacyTranscriptEpoch = normalizeLegacyTranscriptEpoch(source.legacyTranscriptEpoch);
  }
  if (Object.hasOwn(source, "pendingLegacyReset")) {
    state.pendingLegacyReset = normalizePendingLegacyReset(source.pendingLegacyReset);
    if (state.pendingLegacyReset.legacyTranscriptEpoch !== state.legacyTranscriptEpoch) {
      throw new TypeError(
        "pending legacy reset epoch must match the legacy transcript epoch",
      );
    }
  }
  if (state.dreamLease?.targetTurn > state.completedTurns
    || state.dreamPendingTargets?.memory > state.completedTurns) {
    throw new TypeError("Dream lease targets cannot exceed completed turns");
  }
  return state;
}

function publicSessionState(state) {
  const output = { ...state };
  delete output.legacyTranscriptEpoch;
  delete output.pendingLegacyReset;
  return output;
}

function currentLegacyTranscriptEpoch(state) {
  return state.legacyTranscriptEpoch ?? null;
}

export function getCursor(dir, sessionId) {
  const n = stateMapValue(readStateMap(cursorsFile(dir)), sessionId);
  return Number.isInteger(n) ? n : 0;
}
export function setCursor(dir, sessionId, n) {
  withStateLock(dir, () => {
    const all = readStateMap(cursorsFile(dir));
    setStateMapValue(all, sessionId, n);
    writeJson(cursorsFile(dir), all);
  });
}
export function getDreamWatermark(dir, key) {
  return stateMapValue(readStateMap(dreamFile(dir)), key) ?? null;
}
export function setDreamWatermark(dir, key, value) {
  withStateLock(dir, () => {
    const all = readStateMap(dreamFile(dir));
    setStateMapValue(all, key, value);
    writeJson(dreamFile(dir), all);
  });
}
export function getSessionState(dir, sessionId) {
  return publicSessionState(
    normalizeSessionState(stateMapValue(readStateMap(sessionsFile(dir)), sessionId)),
  );
}
export function updateSessionState(dir, sessionId, patch) {
  return withStateLock(dir, () => {
    const all = readStateMap(sessionsFile(dir));
    const next = normalizeSessionState({
      ...normalizeSessionState(stateMapValue(all, sessionId)),
      ...patch,
    });
    setStateMapValue(all, sessionId, next);
    writeJson(sessionsFile(dir), all);
    return publicSessionState(next);
  });
}

export function advanceSessionCompletedTurns(dir, sessionId, completedTurns) {
  if (!Number.isSafeInteger(completedTurns) || completedTurns < 0) {
    throw new TypeError("completed turns must be a non-negative safe integer");
  }
  return withStateLock(dir, () => {
    const all = readStateMap(sessionsFile(dir));
    const current = normalizeSessionState(stateMapValue(all, sessionId));
    const next = normalizeSessionState({
      ...current,
      completedTurns: Math.max(current.completedTurns, completedTurns),
    });
    setStateMapValue(all, sessionId, next);
    writeJson(sessionsFile(dir), all);
    return publicSessionState(next);
  });
}

export function getLegacyWritebackSnapshot(dir, sessionId) {
  return withStateLock(dir, () => {
    const cursors = readStateMap(cursorsFile(dir));
    const cursor = stateMapValue(cursors, sessionId);
    const sessions = readStateMap(sessionsFile(dir));
    const session = normalizeSessionState(stateMapValue(sessions, sessionId));
    return {
      cursor: Number.isInteger(cursor) ? cursor : 0,
      legacyTranscriptEpoch: currentLegacyTranscriptEpoch(session),
    };
  });
}

export function checkpointLegacyWritebackCursor(dir, sessionId, options) {
  const checkpoint = canonicalLegacyCursorOptions(options);
  return withStateLock(dir, () => {
    const sessions = readStateMap(sessionsFile(dir));
    const session = normalizeSessionState(stateMapValue(sessions, sessionId));
    if (session.pendingLegacyReset
      || currentLegacyTranscriptEpoch(session) !== checkpoint.legacyTranscriptEpoch) {
      return { status: "stale" };
    }
    const cursors = readStateMap(cursorsFile(dir));
    setStateMapValue(cursors, sessionId, checkpoint.cursor);
    writeJson(cursorsFile(dir), cursors);
    return { status: "updated" };
  });
}

export function commitLegacySessionCompletedTurns(dir, sessionId, options) {
  const completion = canonicalLegacyCompletedTurnsOptions(options);
  return withStateLock(dir, () => {
    const all = readStateMap(sessionsFile(dir));
    const current = normalizeSessionState(stateMapValue(all, sessionId));
    if (current.pendingLegacyReset
      || currentLegacyTranscriptEpoch(current) !== completion.legacyTranscriptEpoch) {
      return { status: "stale" };
    }
    const next = normalizeSessionState({
      ...current,
      completedTurns: completion.completedTurns,
    });
    setStateMapValue(all, sessionId, next);
    writeJson(sessionsFile(dir), all);
    return { status: "updated", state: publicSessionState(next) };
  });
}

export function rebaseLegacySessionDreamProgress(dir, sessionId, options) {
  const rebase = canonicalLegacyDreamRebaseOptions(options);
  return withStateLock(dir, () => {
    const all = readStateMap(sessionsFile(dir));
    const current = normalizeSessionState(stateMapValue(all, sessionId));
    const cursors = readStateMap(cursorsFile(dir));
    const cursor = stateMapValue(cursors, sessionId);
    const currentCursor = Number.isInteger(cursor) ? cursor : 0;
    if (current.pendingLegacyReset
      || currentLegacyTranscriptEpoch(current) !== rebase.expectedLegacyTranscriptEpoch
      || currentCursor !== rebase.expectedCursor) {
      return { status: "stale" };
    }
    const legacyTranscriptEpoch = randomUUID();
    const next = {
      completedTurns: rebase.completedTurns,
      lastDreamTurn: 0,
      legacyTranscriptEpoch,
      pendingLegacyReset: {
        legacyTranscriptEpoch,
        cursor: rebase.resetCursor,
      },
    };
    setStateMapValue(all, sessionId, next);
    writeJson(sessionsFile(dir), all);
    return { status: "rebased", legacyTranscriptEpoch };
  });
}

function finalizeLegacySessionResetLocked(
  dir,
  sessionId,
  sessions,
  current,
  legacyTranscriptEpoch,
) {
  const pending = current.pendingLegacyReset;
  if (!pending
    || currentLegacyTranscriptEpoch(current) !== legacyTranscriptEpoch
    || pending.legacyTranscriptEpoch !== legacyTranscriptEpoch) {
    return { status: "stale" };
  }

  const cursors = readStateMap(cursorsFile(dir));
  setStateMapValue(cursors, sessionId, pending.cursor);
  writeJson(cursorsFile(dir), cursors);

  const next = { ...current };
  delete next.pendingLegacyReset;
  setStateMapValue(sessions, sessionId, next);
  writeJson(sessionsFile(dir), sessions);
  return { status: "finalized", cursor: pending.cursor };
}

export function finalizeLegacySessionReset(dir, sessionId, options) {
  const owner = canonicalLegacyResetOwnerOptions(options);
  return withStateLock(dir, () => {
    const sessions = readStateMap(sessionsFile(dir));
    const current = normalizeSessionState(stateMapValue(sessions, sessionId));
    return finalizeLegacySessionResetLocked(
      dir,
      sessionId,
      sessions,
      current,
      owner.legacyTranscriptEpoch,
    );
  });
}

export function recoverLegacySessionReset(dir, sessionId) {
  return withStateLock(dir, () => {
    const sessions = readStateMap(sessionsFile(dir));
    const current = normalizeSessionState(stateMapValue(sessions, sessionId));
    const pending = current.pendingLegacyReset;
    if (pending) {
      const result = finalizeLegacySessionResetLocked(
        dir,
        sessionId,
        sessions,
        current,
        pending.legacyTranscriptEpoch,
      );
      return {
        status: "recovered",
        cursor: result.cursor,
        legacyTranscriptEpoch: pending.legacyTranscriptEpoch,
      };
    }
    const cursors = readStateMap(cursorsFile(dir));
    const cursor = stateMapValue(cursors, sessionId);
    return {
      status: "ready",
      cursor: Number.isInteger(cursor) ? cursor : 0,
      legacyTranscriptEpoch: currentLegacyTranscriptEpoch(current),
    };
  });
}

function sameDreamLease(lease, options) {
  return lease?.taskType === options.taskType
    && lease?.ownerId === options.ownerId
    && lease?.targetTurn === options.targetTurn;
}

function memoryPendingTarget(state) {
  return state.dreamPendingTargets?.memory ?? 0;
}

function setMemoryPendingTarget(state, targetTurn) {
  if (targetTurn > state.lastDreamTurn) state.dreamPendingTargets = { memory: targetTurn };
  else delete state.dreamPendingTargets;
}

function claimSessionDreamWithEpoch(dir, sessionId, claim, legacyTranscriptEpoch) {
  return withStateLock(dir, () => {
    const all = readStateMap(sessionsFile(dir));
    const current = normalizeSessionState(stateMapValue(all, sessionId));
    if (legacyTranscriptEpoch !== undefined
      && (current.pendingLegacyReset
        || currentLegacyTranscriptEpoch(current) !== legacyTranscriptEpoch)) {
      return { status: "stale" };
    }
    if (claim.targetTurn > current.completedTurns) {
      throw new RangeError("Dream target turn cannot exceed completed turns");
    }
    const liveLease = current.dreamLease
      && claim.now - current.dreamLease.claimedAt < claim.leaseTtlMs;
    if (liveLease) {
      const pendingTarget = Math.max(memoryPendingTarget(current), claim.targetTurn);
      if (pendingTarget > current.dreamLease.targetTurn) {
        setMemoryPendingTarget(current, pendingTarget);
        setStateMapValue(all, sessionId, current);
        writeJson(sessionsFile(dir), all);
      }
      return {
        status: "blocked",
        targetTurn: current.dreamLease.targetTurn,
        ...(memoryPendingTarget(current) > current.dreamLease.targetTurn
          ? { pendingTarget: memoryPendingTarget(current) }
          : {}),
      };
    }
    const targetTurn = Math.max(
      claim.targetTurn,
      current.dreamLease?.targetTurn ?? 0,
      memoryPendingTarget(current),
    );
    if (current.lastDreamTurn >= targetTurn) {
      delete current.dreamLease;
      delete current.dreamPendingTargets;
      setStateMapValue(all, sessionId, current);
      writeJson(sessionsFile(dir), all);
      return { status: "complete", targetTurn };
    }
    current.dreamLease = {
      taskType: claim.taskType,
      ownerId: claim.ownerId,
      targetTurn,
      claimedAt: claim.now,
    };
    delete current.dreamPendingTargets;
    setStateMapValue(all, sessionId, current);
    writeJson(sessionsFile(dir), all);
    return { status: "claimed", targetTurn };
  });
}

export function claimSessionDream(dir, sessionId, options) {
  return claimSessionDreamWithEpoch(
    dir,
    sessionId,
    canonicalDreamClaimOptions(options),
    undefined,
  );
}

export function claimLegacySessionDream(dir, sessionId, options) {
  const claim = canonicalLegacyDreamClaimOptions(options);
  return claimSessionDreamWithEpoch(
    dir,
    sessionId,
    claim,
    claim.legacyTranscriptEpoch,
  );
}

export function renewSessionDream(dir, sessionId, options) {
  const owner = canonicalDreamOwnerOptions(options, { renewal: true });
  return withStateLock(dir, () => {
    const all = readStateMap(sessionsFile(dir));
    const current = normalizeSessionState(stateMapValue(all, sessionId));
    if (!sameDreamLease(current.dreamLease, owner)) return { status: "lost" };
    current.dreamLease.claimedAt = owner.now;
    setStateMapValue(all, sessionId, current);
    writeJson(sessionsFile(dir), all);
    return { status: "renewed" };
  });
}

export function releaseSessionDream(dir, sessionId, options) {
  const owner = canonicalDreamOwnerOptions(options);
  return withStateLock(dir, () => {
    const all = readStateMap(sessionsFile(dir));
    const current = normalizeSessionState(stateMapValue(all, sessionId));
    if (!sameDreamLease(current.dreamLease, owner)) return { status: "lost" };
    const pendingTarget = Math.max(memoryPendingTarget(current), owner.targetTurn);
    setMemoryPendingTarget(current, pendingTarget);
    delete current.dreamLease;
    setStateMapValue(all, sessionId, current);
    writeJson(sessionsFile(dir), all);
    return { status: "released", pendingTarget };
  });
}

export function completeSessionDream(dir, sessionId, options) {
  const owner = canonicalDreamOwnerOptions(options, { completion: true });
  return withStateLock(dir, () => {
    const all = readStateMap(sessionsFile(dir));
    const current = normalizeSessionState(stateMapValue(all, sessionId));
    if (!sameDreamLease(current.dreamLease, owner)) return { status: "lost" };
    current.lastDreamTurn = Math.max(current.lastDreamTurn, owner.targetTurn);
    if (owner.dreamId != null) current.dreamId = owner.dreamId;
    const pendingTarget = memoryPendingTarget(current);
    if (pendingTarget > current.lastDreamTurn) {
      current.dreamLease = {
        taskType: owner.taskType,
        ownerId: owner.ownerId,
        targetTurn: pendingTarget,
        claimedAt: owner.now,
      };
      delete current.dreamPendingTargets;
      setStateMapValue(all, sessionId, current);
      writeJson(sessionsFile(dir), all);
      return {
        status: "continued",
        lastDreamTurn: current.lastDreamTurn,
        targetTurn: pendingTarget,
      };
    }
    delete current.dreamLease;
    delete current.dreamPendingTargets;
    setStateMapValue(all, sessionId, current);
    writeJson(sessionsFile(dir), all);
    return { status: "committed", lastDreamTurn: current.lastDreamTurn };
  });
}
