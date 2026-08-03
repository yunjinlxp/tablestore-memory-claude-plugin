// src/core/state.mjs
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { types as utilTypes } from "node:util";
import { isSafeErrorCategory, safeErrorCategory } from "./error-category.mjs";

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
const MAX_DREAM_ERROR_BYTES = 2000;
const MAX_LOCK_IDENTITY_BYTES = 1024;
const MAX_STATE_TEMP_ATTEMPTS = 8;
export const MAX_SESSION_STATE_BYTES = 8 * 1024 * 1024;
const LOCAL_STATE_READ_ERROR = "cannot read local state JSON";
const LOCAL_STATE_DIRECTORY_ERROR = "invalid local state directory";
const LOCAL_STATE_LOCK_ERROR = "invalid state lock";
const STATE_DIRECTORY_CALLBACK_ERROR = "state directory callback must be synchronous";
const STATE_LOCK_CALLBACK_ERROR = "state lock callback must be synchronous";
const STATE_SIZE_ERROR = Symbol("stateSizeError");
const HELD_DIRECTORIES = new WeakMap();
const DREAM_TASK_TYPES = new Set(["memory", "profile", "skill"]);
const DREAM_STATUSES = new Set([
  "queued",
  "running",
  "planning",
  "applying",
  "completed",
  "completed_with_failures",
  "failed",
  "cancelled",
]);
const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const WAITER = new Int32Array(new SharedArrayBuffer(4));

function mkdirPrivate(target, { recursive = false } = {}) {
  if (process.platform === "win32") {
    return fs.mkdirSync(target, { recursive, mode: PRIVATE_DIRECTORY_MODE });
  }
  const previousUmask = process.umask(0);
  try {
    return fs.mkdirSync(target, { recursive, mode: PRIVATE_DIRECTORY_MODE });
  } finally {
    process.umask(previousUmask);
  }
}

function invalidStateDirectory() {
  return new Error(LOCAL_STATE_DIRECTORY_ERROR);
}

function stateSizeError() {
  const error = new RangeError("local state JSON exceeds its durable size limit");
  error[STATE_SIZE_ERROR] = true;
  return error;
}

function sameIdentity(left, right) {
  return left.dev === right.dev && left.ino === right.ino;
}

function isThenable(value) {
  if (value == null || (typeof value !== "object" && typeof value !== "function")) return false;
  if (utilTypes.isProxy(value)) return true;
  try { return Reflect.has(value, "then"); }
  catch { return true; }
}

function directoryOpenFlags() {
  return fs.constants.O_RDONLY
    | (fs.constants.O_DIRECTORY ?? 0)
    | (fs.constants.O_NOFOLLOW ?? 0)
    | (fs.constants.O_NONBLOCK ?? 0);
}

function anchorCandidates(descriptor) {
  if (process.platform === "linux") {
    return [`/proc/self/fd/${descriptor}`, `/dev/fd/${descriptor}`];
  }
  if (["darwin", "freebsd", "openbsd", "netbsd", "dragonfly"].includes(process.platform)) {
    return [`/dev/fd/${descriptor}`, `/proc/self/fd/${descriptor}`];
  }
  return [`/proc/self/fd/${descriptor}`, `/dev/fd/${descriptor}`];
}

function resolveDirectoryAnchor(descriptor, identity) {
  for (const candidate of anchorCandidates(descriptor)) {
    try {
      const root = fs.statSync(candidate);
      const childTraversal = fs.statSync(`${candidate}/.`);
      if (root.isDirectory() && childTraversal.isDirectory()
        && sameIdentity(root, identity) && sameIdentity(childTraversal, identity)) {
        return candidate;
      }
    } catch { /* Try the next platform-supported descriptor filesystem. */ }
  }
  throw invalidStateDirectory();
}

function heldDirectoryData(directory, errorFactory = invalidStateDirectory) {
  const data = directory != null && (typeof directory === "object" || typeof directory === "function")
    ? HELD_DIRECTORIES.get(directory)
    : undefined;
  if (!data || data.closed) throw errorFactory();
  return data;
}

function createHeldDirectory(data) {
  const directory = Object.freeze(Object.create(null));
  HELD_DIRECTORIES.set(directory, { ...data, closed: false });
  return directory;
}

function heldDirectoryPath(directory, basename) {
  const data = heldDirectoryData(directory);
  if (typeof basename !== "string" || basename.length === 0
    || basename === "." || basename === ".." || path.basename(basename) !== basename) {
    throw invalidStateDirectory();
  }
  return path.join(data.anchor, basename);
}

function verifyHeldDirectory(directory, errorFactory = invalidStateDirectory) {
  try {
    const data = heldDirectoryData(directory, errorFactory);
    if (data.descriptor !== undefined) {
      const descriptorStat = fs.fstatSync(data.descriptor);
      const anchorStat = fs.statSync(data.anchor);
      if (!descriptorStat.isDirectory() || !anchorStat.isDirectory()
        || !sameIdentity(descriptorStat, data.identity)
        || !sameIdentity(anchorStat, data.identity)) throw errorFactory();
    }
  } catch {
    throw errorFactory();
  }
}

function verifyHeldDirectoryPath(directory, errorFactory = invalidStateDirectory) {
  try {
    verifyHeldDirectory(directory, errorFactory);
    const data = heldDirectoryData(directory, errorFactory);
    const current = fs.lstatSync(data.userPath);
    if (current.isSymbolicLink() || !current.isDirectory()
      || !sameIdentity(current, data.identity)) throw errorFactory();
  } catch {
    throw errorFactory();
  }
}

function closeHeldDirectory(directory, errorFactory = invalidStateDirectory) {
  const data = heldDirectoryData(directory, errorFactory);
  const descriptor = data.descriptor;
  data.closed = true;
  data.descriptor = undefined;
  if (descriptor === undefined) return;
  try { fs.closeSync(descriptor); }
  catch { throw errorFactory(); }
}

function openHeldDirectory(target, {
  allowedModes = [PRIVATE_DIRECTORY_MODE],
  errorFactory = invalidStateDirectory,
  missing = false,
  migrateLegacy = false,
} = {}) {
  let pathStat;
  try {
    pathStat = fs.lstatSync(target);
  } catch (error) {
    if (missing && error?.code === "ENOENT") return undefined;
    throw errorFactory();
  }
  const posix = process.platform !== "win32";
  if (pathStat.isSymbolicLink() || !pathStat.isDirectory()
    || (posix && pathStat.uid !== process.getuid())) throw errorFactory();

  if (!posix) {
    return createHeldDirectory({
      anchor: target,
      descriptor: undefined,
      identity: { dev: pathStat.dev, ino: pathStat.ino },
      originalStat: pathStat,
      secureAnchor: false,
      userPath: target,
    });
  }

  let descriptor;
  try {
    descriptor = fs.openSync(target, directoryOpenFlags());
    let descriptorStat = fs.fstatSync(descriptor);
    if (!descriptorStat.isDirectory() || descriptorStat.uid !== process.getuid()
      || !sameIdentity(pathStat, descriptorStat)) throw errorFactory();
    const mode = descriptorStat.mode & 0o777;
    if (!allowedModes.includes(mode)) {
      if (!migrateLegacy) throw errorFactory();
      fs.fchmodSync(descriptor, PRIVATE_DIRECTORY_MODE);
      descriptorStat = fs.fstatSync(descriptor);
    }
    if (!descriptorStat.isDirectory() || descriptorStat.uid !== process.getuid()
      || !allowedModes.includes(descriptorStat.mode & 0o777)
      || !sameIdentity(pathStat, descriptorStat)) throw errorFactory();
    const anchor = resolveDirectoryAnchor(descriptor, descriptorStat);
    const held = createHeldDirectory({
      anchor,
      descriptor,
      identity: { dev: descriptorStat.dev, ino: descriptorStat.ino },
      originalStat: pathStat,
      secureAnchor: true,
      userPath: target,
    });
    verifyHeldDirectoryPath(held, errorFactory);
    return held;
  } catch {
    if (descriptor !== undefined) {
      try { fs.closeSync(descriptor); } catch { /* Preserve the fixed validation error. */ }
    }
    throw errorFactory();
  }
}

function withOpenedStateDirectory(dir, {
  create = false,
  missing = false,
  migrateLegacy = true,
  pathMismatchErrorFactory = invalidStateDirectory,
} = {}, fn) {
  let exists = true;
  try { fs.lstatSync(dir); }
  catch (error) {
    if (error?.code !== "ENOENT") throw invalidStateDirectory();
    exists = false;
  }
  if (!exists) {
    if (!create) {
      if (missing) return undefined;
      throw invalidStateDirectory();
    }
    try { mkdirPrivate(dir, { recursive: true }); }
    catch { throw invalidStateDirectory(); }
  }
  const directory = openHeldDirectory(dir, { migrateLegacy });
  let result;
  let failure;
  try {
    result = fn(directory);
    if (isThenable(result)) throw new TypeError(STATE_DIRECTORY_CALLBACK_ERROR);
  } catch (error) {
    failure = error;
  }
  try { verifyHeldDirectoryPath(directory); }
  catch { failure = pathMismatchErrorFactory(); }
  try { closeHeldDirectory(directory); }
  catch (error) { failure ??= error; }
  if (failure) throw failure;
  return result;
}

export function stateDir(home = os.homedir()) {
  return path.join(home, ".tablestore-memory");
}

export function readJson(file, { maxBytes = MAX_SESSION_STATE_BYTES } = {}) {
  const source = readPrivateJson(file, maxBytes);
  return source === undefined ? {} : source;
}

function stateTempFlags() {
  return fs.constants.O_WRONLY
    | fs.constants.O_CREAT
    | fs.constants.O_EXCL
    | (process.platform !== "win32" ? (fs.constants.O_NOFOLLOW ?? 0) : 0);
}

function openStateTempAt(directory, basename) {
  for (let attempt = 0; attempt < MAX_STATE_TEMP_ATTEMPTS; attempt += 1) {
    const temporary = `${basename}.tmp.${process.pid}.${randomUUID()}`;
    const temporaryPath = heldDirectoryPath(directory, temporary);
    let descriptor;
    try {
      descriptor = fs.openSync(temporaryPath, stateTempFlags(), PRIVATE_FILE_MODE);
      return {
        descriptor,
        identity: fs.fstatSync(descriptor),
        temporary,
      };
    } catch (error) {
      if (descriptor !== undefined) {
        try { fs.closeSync(descriptor); } catch { /* Preserve the creation failure. */ }
      }
      if (error?.code === "EEXIST") continue;
      throw error;
    }
  }
  throw new Error("cannot create local state temporary file");
}

function removeOwnedStateTempAt(directory, temporary, identity) {
  try {
    const temporaryPath = heldDirectoryPath(directory, temporary);
    const current = fs.lstatSync(temporaryPath);
    if (!sameIdentity(current, identity)) return;
    fs.unlinkSync(temporaryPath);
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
  }
}

export function writeJsonAt(
  directory,
  basename,
  obj,
  { maxBytes = MAX_SESSION_STATE_BYTES } = {},
) {
  if ((maxBytes !== Number.POSITIVE_INFINITY
      && (!Number.isSafeInteger(maxBytes) || maxBytes < 0))) {
    throw new TypeError("local state JSON size limit must be a non-negative safe integer");
  }
  let serialized;
  try {
    serialized = JSON.stringify(obj, null, 2);
  } catch (error) {
    if (maxBytes !== Number.POSITIVE_INFINITY && error instanceof RangeError) {
      throw stateSizeError();
    }
    throw error;
  }
  if (Buffer.byteLength(serialized, "utf8") > maxBytes) {
    throw stateSizeError();
  }
  verifyHeldDirectory(directory);
  const { descriptor, identity: temporaryIdentity, temporary } = openStateTempAt(
    directory,
    basename,
  );
  let descriptorOpen = true;
  let failure;
  try {
    if (process.platform !== "win32") fs.fchmodSync(descriptor, PRIVATE_FILE_MODE);
    fs.writeFileSync(descriptor, serialized, { encoding: "utf8" });
    fs.closeSync(descriptor);
    descriptorOpen = false;
  } catch (error) {
    failure = error;
  }
  if (descriptorOpen) {
    try { fs.closeSync(descriptor); }
    catch (error) { failure ??= error; }
  }
  if (failure) {
    try { removeOwnedStateTempAt(directory, temporary, temporaryIdentity); }
    catch { /* Preserve the write failure. */ }
    throw failure;
  }
  try {
    verifyHeldDirectory(directory);
    const temporaryPath = heldDirectoryPath(directory, temporary);
    const current = fs.lstatSync(temporaryPath);
    if (!validPrivateFileStat(current, process.platform !== "win32")
      || !sameIdentity(current, temporaryIdentity)) {
      throw new Error("local state temporary file identity changed");
    }
    fs.renameSync(temporaryPath, heldDirectoryPath(directory, basename));
    verifyHeldDirectory(directory);
  } catch (error) {
    try { removeOwnedStateTempAt(directory, temporary, temporaryIdentity); }
    catch { /* Preserve the commit failure. */ }
    throw error;
  }
}

export function writeJson(file, obj, options = {}) {
  const dir = path.dirname(file);
  const basename = path.basename(file);
  return withOpenedStateDirectory(dir, { create: true, migrateLegacy: true }, (directory) =>
    writeJsonAt(directory, basename, obj, options));
}

export function isStateSizeError(error) {
  try { return error?.[STATE_SIZE_ERROR] === true; } catch { return false; }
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

function invalidStateLock() {
  return new Error(LOCAL_STATE_LOCK_ERROR);
}

function verifyVisibleLock(stateDirectory, lockDirectory) {
  try {
    verifyHeldDirectory(stateDirectory, invalidStateLock);
    verifyHeldDirectory(lockDirectory, invalidStateLock);
    const lockData = heldDirectoryData(lockDirectory, invalidStateLock);
    const current = fs.lstatSync(heldDirectoryPath(stateDirectory, ".state.lock"));
    if (current.isSymbolicLink() || !current.isDirectory()
      || !sameIdentity(current, lockData.identity)) throw invalidStateLock();
  } catch {
    throw invalidStateLock();
  }
}

function removeQuarantinedLock(stateDirectory, lockDirectory, quarantineName) {
  let names;
  try {
    verifyHeldDirectory(lockDirectory, invalidStateLock);
    names = fs.readdirSync(heldDirectoryData(lockDirectory, invalidStateLock).anchor);
  } catch {
    throw invalidStateLock();
  }
  if (names.some((name) => name !== LOCK_OWNER_FILE && name !== LOCK_RECLAIM_FILE)) {
    throw invalidStateLock();
  }
  for (const name of names) {
    const file = heldDirectoryPath(lockDirectory, name);
    let stat;
    try { stat = fs.lstatSync(file); } catch { throw invalidStateLock(); }
    if (stat.isSymbolicLink()
      || !validPrivateFileStat(stat, process.platform !== "win32")
      || stat.size > MAX_LOCK_IDENTITY_BYTES) throw invalidStateLock();
    try { fs.unlinkSync(file); } catch { throw invalidStateLock(); }
  }
  try {
    const quarantine = heldDirectoryPath(stateDirectory, quarantineName);
    const current = fs.lstatSync(quarantine);
    const lockData = heldDirectoryData(lockDirectory, invalidStateLock);
    if (current.isSymbolicLink() || !current.isDirectory()
      || !sameIdentity(current, lockData.identity)) throw invalidStateLock();
    fs.rmdirSync(quarantine);
  } catch {
    throw invalidStateLock();
  }
}

function lockIdentityFlags(write = false) {
  let flags = write
    ? fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL
    : fs.constants.O_RDONLY;
  if (process.platform !== "win32") {
    flags |= (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0);
  }
  return flags;
}

function writeLockIdentity(lockDirectory, basename, identity) {
  verifyHeldDirectory(lockDirectory, invalidStateLock);
  const file = heldDirectoryPath(lockDirectory, basename);
  const descriptor = fs.openSync(file, lockIdentityFlags(true), PRIVATE_FILE_MODE);
  try {
    if (process.platform !== "win32") fs.fchmodSync(descriptor, PRIVATE_FILE_MODE);
    fs.writeFileSync(descriptor, JSON.stringify(identity), { encoding: "utf8" });
    const stat = fs.fstatSync(descriptor);
    if (!validPrivateFileStat(stat, process.platform !== "win32")) throw invalidStateLock();
  } finally {
    fs.closeSync(descriptor);
  }
  verifyHeldDirectory(lockDirectory, invalidStateLock);
}

function readLockIdentity(lockDirectory, basename) {
  let descriptor;
  try {
    verifyHeldDirectory(lockDirectory, invalidStateLock);
    const file = heldDirectoryPath(lockDirectory, basename);
    const pathStat = fs.lstatSync(file);
    if (pathStat.isSymbolicLink()
      || !validPrivateFileStat(pathStat, process.platform !== "win32")
      || pathStat.size > MAX_LOCK_IDENTITY_BYTES) return { status: "unsafe" };
    descriptor = fs.openSync(file, lockIdentityFlags());
    const before = fs.fstatSync(descriptor);
    if (!validPrivateFileStat(before, process.platform !== "win32")
      || before.size > MAX_LOCK_IDENTITY_BYTES || !sameIdentity(pathStat, before)) {
      return { status: "unsafe" };
    }
    const buffer = Buffer.allocUnsafe(before.size);
    let offset = 0;
    while (offset < buffer.length) {
      const count = fs.readSync(descriptor, buffer, offset, buffer.length - offset, null);
      if (count === 0) break;
      offset += count;
    }
    const after = fs.fstatSync(descriptor);
    const current = fs.lstatSync(file);
    verifyHeldDirectory(lockDirectory, invalidStateLock);
    if (offset !== before.size || after.size !== before.size
      || after.dev !== before.dev || after.ino !== before.ino
      || after.mtimeMs !== before.mtimeMs || after.ctimeMs !== before.ctimeMs
      || current.isSymbolicLink() || !sameIdentity(current, before)) {
      return { status: "changed" };
    }
    const parsed = JSON.parse(buffer.toString("utf8"));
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
  } finally {
    if (descriptor !== undefined) {
      try { fs.closeSync(descriptor); } catch { /* Treat the parsed identity as unusable below. */ }
    }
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

function removeIdentityFile(lockDirectory, basename, identity) {
  const current = readLockIdentity(lockDirectory, basename);
  if (current.status !== "valid" || !sameLockIdentity(current.identity, identity)) return;
  verifyHeldDirectory(lockDirectory, invalidStateLock);
  try { fs.unlinkSync(heldDirectoryPath(lockDirectory, basename)); }
  catch (error) { if (error?.code !== "ENOENT") throw error; }
  verifyHeldDirectory(lockDirectory, invalidStateLock);
}

function acquireReclaimMarker(lockDirectory, identity) {
  try {
    writeLockIdentity(lockDirectory, LOCK_RECLAIM_FILE, identity);
    return true;
  } catch (error) {
    if (error?.code !== "EEXIST") {
      if (error?.code === "ENOENT") return false;
      throw error;
    }
    const existing = readLockIdentity(lockDirectory, LOCK_RECLAIM_FILE);
    if (existing.status === "unsafe") throw invalidStateLock();
    if (existing.status === "valid" && !lockOwnerIsLive(existing.identity)) {
      removeIdentityFile(lockDirectory, LOCK_RECLAIM_FILE, existing.identity);
    }
    return false;
  }
}

function openLockDirectory(stateDirectory, { missing = false } = {}) {
  const lockPath = heldDirectoryPath(stateDirectory, ".state.lock");
  try {
    return openHeldDirectory(lockPath, {
      allowedModes: process.platform === "win32" ? [PRIVATE_DIRECTORY_MODE] : [0o700, 0o755],
      errorFactory: invalidStateLock,
      missing,
    });
  } catch {
    if (missing) {
      try { fs.lstatSync(lockPath); }
      catch (error) { if (error?.code === "ENOENT") return undefined; }
    }
    throw invalidStateLock();
  }
}

function recoverableLock(stateDirectory, staleMs) {
  const lockDirectory = openLockDirectory(stateDirectory, { missing: true });
  if (!lockDirectory) return { recoverable: true };
  const lockData = heldDirectoryData(lockDirectory, invalidStateLock);
  let stat = lockData.originalStat;
  const mode = process.platform === "win32" ? PRIVATE_DIRECTORY_MODE : stat.mode & 0o777;
  if (process.platform !== "win32" && mode === 0o755) {
    let names;
    try { names = fs.readdirSync(lockData.anchor); }
    catch {
      closeHeldDirectory(lockDirectory, invalidStateLock);
      throw invalidStateLock();
    }
    if (names.length !== 0) {
      closeHeldDirectory(lockDirectory, invalidStateLock);
      throw invalidStateLock();
    }
    if (Date.now() - stat.mtimeMs <= staleMs) {
      return { recoverable: false, lockDirectory, stat, legacy: true };
    }
    try {
      fs.fchmodSync(lockData.descriptor, PRIVATE_DIRECTORY_MODE);
      const hardened = fs.fstatSync(lockData.descriptor);
      if ((hardened.mode & 0o777) !== PRIVATE_DIRECTORY_MODE
        || !sameIdentity(hardened, lockData.identity)) throw invalidStateLock();
      verifyVisibleLock(stateDirectory, lockDirectory);
    } catch {
      closeHeldDirectory(lockDirectory, invalidStateLock);
      throw invalidStateLock();
    }
    return { recoverable: true, lockDirectory, stat, legacy: true };
  }
  try {
    const owner = readLockIdentity(lockDirectory, LOCK_OWNER_FILE);
    if (owner.status === "unsafe") throw invalidStateLock();
    if (owner.status === "changed") return { recoverable: false, stat, lockDirectory };
    if (owner.status === "valid") {
      return { recoverable: !lockOwnerIsLive(owner.identity), stat, lockDirectory };
    }
    return {
      recoverable: Date.now() - stat.mtimeMs > staleMs,
      stat,
      lockDirectory,
    };
  } catch (error) {
    closeHeldDirectory(lockDirectory, invalidStateLock);
    throw error;
  }
}

function quarantineLock(stateDirectory, lockDirectory, identity, reason) {
  const quarantineName = `.state.lock.${reason}.${identity.pid}.${identity.nonce}`;
  try {
    verifyVisibleLock(stateDirectory, lockDirectory);
    fs.renameSync(
      heldDirectoryPath(stateDirectory, ".state.lock"),
      heldDirectoryPath(stateDirectory, quarantineName),
    );
  } catch (error) {
    if (error?.code === "ENOENT") return false;
    throw invalidStateLock();
  }
  try {
    const quarantinePath = heldDirectoryPath(stateDirectory, quarantineName);
    const quarantined = fs.lstatSync(quarantinePath);
    const lockData = heldDirectoryData(lockDirectory, invalidStateLock);
    if (quarantined.isSymbolicLink() || !quarantined.isDirectory()
      || !sameIdentity(quarantined, lockData.identity)) throw invalidStateLock();
    if (!lockData.secureAnchor) {
      lockData.anchor = quarantinePath;
      lockData.userPath = quarantinePath;
    }
    removeQuarantinedLock(stateDirectory, lockDirectory, quarantineName);
    return true;
  } catch {
    throw invalidStateLock();
  }
}

function reclaimLock(stateDirectory, staleMs, identity) {
  const candidate = recoverableLock(stateDirectory, staleMs);
  if (!candidate.lockDirectory) return true;
  const { lockDirectory } = candidate;
  try {
    if (!candidate.recoverable) return false;
    verifyVisibleLock(stateDirectory, lockDirectory);
    if (!acquireReclaimMarker(lockDirectory, identity)) return false;

    const currentOwner = readLockIdentity(lockDirectory, LOCK_OWNER_FILE);
    if (currentOwner.status === "unsafe") throw invalidStateLock();
    if (currentOwner.status === "changed") {
      removeIdentityFile(lockDirectory, LOCK_RECLAIM_FILE, identity);
      return false;
    }
    const currentRecoverable = currentOwner.status !== "valid"
      || !lockOwnerIsLive(currentOwner.identity);
    if (!currentRecoverable) {
      removeIdentityFile(lockDirectory, LOCK_RECLAIM_FILE, identity);
      return false;
    }
    return quarantineLock(stateDirectory, lockDirectory, identity, "reclaimed");
  } finally {
    closeHeldDirectory(lockDirectory, invalidStateLock);
  }
}

function releaseLock(stateDirectory, lockDirectory, identity) {
  const owner = readLockIdentity(lockDirectory, LOCK_OWNER_FILE);
  if (owner.status !== "valid" || !sameLockIdentity(owner.identity, identity)) return;
  quarantineLock(stateDirectory, lockDirectory, identity, "released");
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
  const identity = lockIdentity();
  return withOpenedStateDirectory(dir, { create: true, migrateLegacy: true }, (stateDirectory) => {
    const deadline = Date.now() + waitMs;
    let acquiredLock;
    for (;;) {
      try {
        verifyHeldDirectoryPath(stateDirectory);
        mkdirPrivate(heldDirectoryPath(stateDirectory, ".state.lock"));
        acquiredLock = openLockDirectory(stateDirectory);
        try {
          writeLockIdentity(acquiredLock, LOCK_OWNER_FILE, identity);
          verifyVisibleLock(stateDirectory, acquiredLock);
          const owner = readLockIdentity(acquiredLock, LOCK_OWNER_FILE);
          if (owner.status !== "valid" || !sameLockIdentity(owner.identity, identity)) {
            const lost = new Error("state lock ownership changed during acquisition");
            lost.code = "EEXIST";
            throw lost;
          }
        } catch (error) {
          try { releaseLock(stateDirectory, acquiredLock, identity); }
          catch {
            try { removeIdentityFile(acquiredLock, LOCK_OWNER_FILE, identity); }
            catch { /* Leave only the held original lock on a path mismatch. */ }
          }
          closeHeldDirectory(acquiredLock, invalidStateLock);
          acquiredLock = undefined;
          throw error;
        }
        break;
      } catch (error) {
        if (error?.code !== "EEXIST") throw error;
        if (reclaimLock(stateDirectory, staleMs, identity)) continue;
        if (Date.now() >= deadline) throw new Error("timed out acquiring state lock");
        Atomics.wait(WAITER, 0, 0, LOCK_RETRY_MS);
      }
    }
    try {
      verifyHeldDirectoryPath(stateDirectory);
      const result = fn(stateDirectory);
      if (isThenable(result)) throw new TypeError(STATE_LOCK_CALLBACK_ERROR);
      return result;
    } finally {
      try { releaseLock(stateDirectory, acquiredLock, identity); }
      finally { closeHeldDirectory(acquiredLock, invalidStateLock); }
    }
  });
}

const CURSORS_FILENAME = "writeback-state.json";
const DREAM_FILENAME = "dream-state.json";
const SESSIONS_FILENAME = "session-state.json";
const cursorsFile = (dir) => path.join(dir, CURSORS_FILENAME);
const dreamFile = (dir) => path.join(dir, DREAM_FILENAME);
const sessionsFile = (dir) => path.join(dir, SESSIONS_FILENAME);

function writeSessionState(directory, sessions) {
  writeJsonAt(directory, SESSIONS_FILENAME, sessions, { maxBytes: MAX_SESSION_STATE_BYTES });
}

function readStateMap(file) {
  const source = readJson(file, { maxBytes: MAX_SESSION_STATE_BYTES });
  if (source == null || typeof source !== "object" || Array.isArray(source)) {
    throw new Error(LOCAL_STATE_READ_ERROR);
  }
  return stateMapFrom(source);
}

function readStateMapAt(directory, basename) {
  const source = readPrivateJsonAt(directory, basename, MAX_SESSION_STATE_BYTES);
  if (source == null || typeof source !== "object" || Array.isArray(source)) {
    if (source === undefined) return Object.create(null);
    throw new Error(LOCAL_STATE_READ_ERROR);
  }
  return stateMapFrom(source);
}

function validPrivateFileStat(stat, posix) {
  return stat.isFile()
    && Number.isSafeInteger(stat.size)
    && stat.size >= 0
    && (!posix || (stat.uid === process.getuid() && (stat.mode & 0o077) === 0));
}

export function readPrivateBytesAt(directory, basename, maxBytes) {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) {
    throw new TypeError("local state JSON read limit must be a non-negative safe integer");
  }
  const posix = process.platform !== "win32";
  verifyHeldDirectory(directory);
  const file = heldDirectoryPath(directory, basename);

  let pathStat;
  try {
    pathStat = fs.lstatSync(file);
    if (pathStat.isSymbolicLink() || !pathStat.isFile()
      || (posix && pathStat.uid !== process.getuid())) throw new Error();
  } catch (error) {
    if (error?.code === "ENOENT") return undefined;
    throw new Error(LOCAL_STATE_READ_ERROR);
  }

  let descriptor;
  try {
    const flags = fs.constants.O_RDONLY
      | (posix ? (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0) : 0);
    descriptor = fs.openSync(file, flags);
  } catch (error) {
    if (error?.code === "ENOENT") return undefined;
    throw new Error(LOCAL_STATE_READ_ERROR);
  }

  let result;
  let failed = false;
  try {
    let before = fs.fstatSync(descriptor);
    if (!before.isFile() || (posix && before.uid !== process.getuid())
      || before.size > maxBytes || !sameIdentity(pathStat, before)) {
      throw new Error();
    }
    if (posix && (before.mode & 0o077) !== 0) {
      fs.fchmodSync(descriptor, PRIVATE_FILE_MODE);
      before = fs.fstatSync(descriptor);
      const hardened = fs.lstatSync(file);
      if (!validPrivateFileStat(before, posix) || hardened.isSymbolicLink()
        || !sameIdentity(before, hardened) || !sameIdentity(pathStat, before)) throw new Error();
      pathStat = hardened;
    }

    const buffer = Buffer.allocUnsafe(before.size);
    let offset = 0;
    while (offset < buffer.length) {
      const count = fs.readSync(descriptor, buffer, offset, buffer.length - offset, null);
      if (count === 0) break;
      offset += count;
    }
    const after = fs.fstatSync(descriptor);
    if (offset !== before.size
      || after.size !== before.size
      || after.dev !== before.dev
      || after.ino !== before.ino
      || after.mtimeMs !== before.mtimeMs
      || after.ctimeMs !== before.ctimeMs) {
      throw new Error();
    }
    result = buffer;
  } catch {
    failed = true;
  }
  try { fs.closeSync(descriptor); } catch { failed = true; }
  try { verifyHeldDirectory(directory); } catch { failed = true; }
  if (failed) throw new Error(LOCAL_STATE_READ_ERROR);
  return result;
}

export function readPrivateBytes(file, maxBytes) {
  const dir = path.dirname(file);
  const basename = path.basename(file);
  try {
    return withOpenedStateDirectory(
      dir,
      {
        create: false,
        missing: true,
        migrateLegacy: true,
        pathMismatchErrorFactory: () => new Error(LOCAL_STATE_READ_ERROR),
      },
      (directory) => readPrivateBytesAt(directory, basename, maxBytes),
    );
  } catch (error) {
    if (error?.message === LOCAL_STATE_DIRECTORY_ERROR) throw error;
    if (error?.message === LOCAL_STATE_READ_ERROR) throw error;
    throw new Error(LOCAL_STATE_READ_ERROR);
  }
}

function parsePrivateJson(content) {
  if (content === undefined) return undefined;
  try { return JSON.parse(content.toString("utf8")); }
  catch { throw new Error(LOCAL_STATE_READ_ERROR); }
}

export function readPrivateJson(file, maxBytes) {
  return parsePrivateJson(readPrivateBytes(file, maxBytes));
}

export function readPrivateJsonAt(directory, basename, maxBytes) {
  return parsePrivateJson(readPrivateBytesAt(directory, basename, maxBytes));
}

function stateMapFromStrictSnapshot(content) {
  const source = parsePrivateJson(content);
  if (source === undefined) return Object.create(null);
  if (source == null || typeof source !== "object" || Array.isArray(source)) {
    throw new Error(LOCAL_STATE_READ_ERROR);
  }
  return stateMapFrom(source);
}

function stateMapFrom(source) {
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
  if (!DREAM_TASK_TYPES.has(value)) {
    throw new TypeError("Dream task type must be memory, profile, or skill");
  }
  return value;
}

function dreamId(value) {
  if (typeof value !== "string" || value.length === 0
    || Buffer.byteLength(value, "utf8") > MAX_DREAM_ID_BYTES) {
    throw new TypeError("Dream ID must be a bounded non-empty string");
  }
  return value;
}

function dreamStatus(value) {
  if (!DREAM_STATUSES.has(value)) {
    throw new TypeError("Dream status is invalid");
  }
  return value;
}

function dreamLastError(value) {
  if (value !== "" && !isSafeErrorCategory(value)) {
    throw new TypeError("Dream last error must be empty or a safe category");
  }
  return value;
}

function normalizePersistedDreamLastError(value) {
  if (typeof value !== "string"
    || Buffer.byteLength(value, "utf8") > MAX_DREAM_ERROR_BYTES) {
    throw new TypeError("Dream last error must be a bounded string");
  }
  return safeErrorCategory(value, { allowEmpty: true });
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

function normalizeDreamPendingTargets(value, taskType = "memory") {
  if (value == null || typeof value !== "object" || Array.isArray(value)) {
    throw new TypeError("Dream pending targets must be an object");
  }
  const keys = Reflect.ownKeys(value);
  if (keys.length > 1 || keys.some((key) => key !== taskType)) {
    throw new TypeError("Dream pending targets have invalid task types");
  }
  if (!keys.length) return undefined;
  const descriptor = Object.getOwnPropertyDescriptor(value, taskType);
  if (!descriptor?.enumerable || !Object.hasOwn(descriptor, "value")) {
    throw new TypeError("Dream pending target must be an enumerable data property");
  }
  return { [taskType]: dreamTargetTurn(descriptor.value) };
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
  const requiredKeys = completion
    ? ["taskType", "ownerId", "targetTurn", "dreamId", "now"]
    : (renewal
      ? ["taskType", "ownerId", "targetTurn", "now"]
      : ["taskType", "ownerId", "targetTurn"]);
  const optionalKeys = completion ? ["dreamStatus", "dreamLastError"] : [];
  if (options == null || typeof options !== "object" || Array.isArray(options)) {
    throw new TypeError("Dream lease options must be an object");
  }
  const allowed = new Set([...requiredKeys, ...optionalKeys]);
  const keys = Reflect.ownKeys(options);
  if (requiredKeys.some((key) => !keys.includes(key))
    || keys.some((key) => typeof key !== "string" || !allowed.has(key))) {
    throw new TypeError("Dream lease options have invalid fields");
  }
  const source = Object.create(null);
  for (const key of keys) {
    const descriptor = Object.getOwnPropertyDescriptor(options, key);
    if (!descriptor?.enumerable || !Object.hasOwn(descriptor, "value")) {
      throw new TypeError(`Dream lease options.${key} must be an enumerable data property`);
    }
    source[key] = descriptor.value;
  }
  const canonical = {
    taskType: dreamTaskType(source.taskType),
    ownerId: dreamOwnerId(source.ownerId),
    targetTurn: dreamTargetTurn(source.targetTurn),
  };
  if (completion) {
    if (source.dreamId != null) canonical.dreamId = dreamId(source.dreamId);
    if (Object.hasOwn(source, "dreamStatus")) {
      canonical.dreamStatus = dreamStatus(source.dreamStatus);
    }
    if (Object.hasOwn(source, "dreamLastError")) {
      canonical.dreamLastError = dreamLastError(source.dreamLastError);
    }
  }
  if (completion || renewal) canonical.now = dreamClaimedAt(source.now);
  return canonical;
}

function canonicalDreamFailureOptions(options) {
  const source = ownDataObject(
    options,
    ["taskType", "ownerId", "targetTurn", "dreamLastError"],
    "Dream failure options",
  );
  return {
    taskType: dreamTaskType(source.taskType),
    ownerId: dreamOwnerId(source.ownerId),
    targetTurn: dreamTargetTurn(source.targetTurn),
    dreamLastError: dreamLastError(source.dreamLastError),
  };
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

function ownDataSubset(value, allowedKeys, location, { missing = false } = {}) {
  if (value === undefined && missing) return Object.create(null);
  if (value == null || typeof value !== "object" || Array.isArray(value)) {
    throw new TypeError(`${location} must be an object`);
  }
  const allowed = new Set(allowedKeys);
  const output = Object.create(null);
  for (const key of Reflect.ownKeys(value)) {
    if (typeof key !== "string" || !allowed.has(key)) {
      throw new TypeError(`${location} has invalid fields`);
    }
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!descriptor?.enumerable || !Object.hasOwn(descriptor, "value")) {
      throw new TypeError(`${location}.${String(key)} must be an enumerable data property`);
    }
    output[key] = descriptor.value;
  }
  return output;
}

function nonNegativeSafeInteger(value, location) {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new TypeError(`${location} must be a non-negative safe integer`);
  }
  return value;
}

function normalizeDreamState(value, taskType) {
  const source = ownDataSubset(value, [
    "lastDreamTurn",
    "dreamId",
    "dreamStatus",
    "dreamLastError",
    "dreamLease",
    "pendingTarget",
  ], `Dream state for ${taskType}`);
  const state = {
    lastDreamTurn: Object.hasOwn(source, "lastDreamTurn")
      ? nonNegativeSafeInteger(source.lastDreamTurn, "last Dream turn")
      : 0,
  };
  if (Object.hasOwn(source, "dreamId")) state.dreamId = dreamId(source.dreamId);
  if (Object.hasOwn(source, "dreamStatus")) {
    state.dreamStatus = dreamStatus(source.dreamStatus);
  }
  if (Object.hasOwn(source, "dreamLastError")) {
    state.dreamLastError = normalizePersistedDreamLastError(source.dreamLastError);
  }
  if (Object.hasOwn(source, "dreamLease")) {
    state.dreamLease = normalizeDreamLease(source.dreamLease);
    if (state.dreamLease.taskType !== taskType) {
      throw new TypeError("Dream lease task type must match its Dream state");
    }
  }
  if (Object.hasOwn(source, "pendingTarget")) {
    state.pendingTarget = dreamTargetTurn(source.pendingTarget);
  }
  return state;
}

function normalizeDreams(value) {
  const source = ownDataSubset(
    value,
    [...DREAM_TASK_TYPES],
    "session dreams",
    { missing: true },
  );
  const dreams = Object.create(null);
  for (const taskType of Object.keys(source)) {
    setStateMapValue(dreams, taskType, normalizeDreamState(source[taskType], taskType));
  }
  return dreams;
}

const LEGACY_DREAM_FIELDS = [
  "lastDreamTurn",
  "dreamId",
  "dreamStatus",
  "dreamLastError",
  "dreamLease",
  "dreamPendingTargets",
];
const SESSION_STATE_FIELDS = [
  "completedTurns",
  "dreams",
  "legacyTranscriptEpoch",
  "pendingLegacyReset",
  ...LEGACY_DREAM_FIELDS,
];

function normalizeSessionState(value) {
  const source = ownDataSubset(
    value,
    SESSION_STATE_FIELDS,
    "session state",
    { missing: true },
  );
  const completedTurns = Object.hasOwn(source, "completedTurns")
    ? nonNegativeSafeInteger(source.completedTurns, "completed turns")
    : 0;
  const hasLegacyDream = LEGACY_DREAM_FIELDS.some((key) => Object.hasOwn(source, key));
  if (Object.hasOwn(source, "dreams") && hasLegacyDream) {
    throw new TypeError("session state cannot mix legacy Dream fields with dreams");
  }
  const state = {
    completedTurns,
    dreams: normalizeDreams(source.dreams),
  };
  if (hasLegacyDream) {
    const memory = {
      lastDreamTurn: Object.hasOwn(source, "lastDreamTurn")
        ? source.lastDreamTurn
        : 0,
      ...(Object.hasOwn(source, "dreamId") ? { dreamId: source.dreamId } : {}),
      ...(Object.hasOwn(source, "dreamStatus") ? { dreamStatus: source.dreamStatus } : {}),
      ...(Object.hasOwn(source, "dreamLastError")
        ? { dreamLastError: source.dreamLastError }
        : {}),
      ...(Object.hasOwn(source, "dreamLease") ? { dreamLease: source.dreamLease } : {}),
    };
    if (Object.hasOwn(source, "dreamPendingTargets")) {
      const pending = normalizeDreamPendingTargets(source.dreamPendingTargets, "memory");
      if (pending) memory.pendingTarget = pending.memory;
    }
    setStateMapValue(state.dreams, "memory", normalizeDreamState(memory, "memory"));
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
  for (const taskType of Object.keys(state.dreams)) {
    const dream = state.dreams[taskType];
    if (dream.dreamLease?.targetTurn > state.completedTurns
      || dream.pendingTarget > state.completedTurns) {
      throw new TypeError("Dream lease targets cannot exceed completed turns");
    }
  }
  return state;
}

function sessionDreamState(state, taskType, { create = false } = {}) {
  const existing = stateMapValue(state.dreams, taskType);
  if (existing) return existing;
  const empty = { lastDreamTurn: 0 };
  if (create) setStateMapValue(state.dreams, taskType, empty);
  return empty;
}

function publicSessionState(state, taskType = "memory") {
  dreamTaskType(taskType);
  const dream = sessionDreamState(state, taskType);
  return {
    completedTurns: state.completedTurns,
    lastDreamTurn: dream.lastDreamTurn,
    ...(Object.hasOwn(dream, "dreamId") ? { dreamId: dream.dreamId } : {}),
    ...(Object.hasOwn(dream, "dreamStatus") ? { dreamStatus: dream.dreamStatus } : {}),
    ...(Object.hasOwn(dream, "dreamLastError")
      ? { dreamLastError: dream.dreamLastError }
      : {}),
    ...(dream.dreamLease ? { dreamLease: { ...dream.dreamLease } } : {}),
    ...(dream.pendingTarget ? { dreamPendingTargets: { [taskType]: dream.pendingTarget } } : {}),
  };
}

function currentLegacyTranscriptEpoch(state) {
  return state.legacyTranscriptEpoch ?? null;
}

export function getCursor(dir, sessionId) {
  const n = stateMapValue(readStateMap(cursorsFile(dir)), sessionId);
  return Number.isInteger(n) ? n : 0;
}
export function setCursor(dir, sessionId, n) {
  withStateLock(dir, (anchoredDir) => {
    const all = readStateMapAt(anchoredDir, CURSORS_FILENAME);
    setStateMapValue(all, sessionId, n);
    writeJsonAt(anchoredDir, CURSORS_FILENAME, all, { maxBytes: MAX_SESSION_STATE_BYTES });
  });
}
export function getDreamWatermark(dir, key) {
  return stateMapValue(readStateMap(dreamFile(dir)), key) ?? null;
}
export function setDreamWatermark(dir, key, value) {
  withStateLock(dir, (anchoredDir) => {
    const all = readStateMapAt(anchoredDir, DREAM_FILENAME);
    setStateMapValue(all, key, value);
    writeJsonAt(anchoredDir, DREAM_FILENAME, all, { maxBytes: MAX_SESSION_STATE_BYTES });
  });
}
export function getSessionState(dir, sessionId, taskType = "memory") {
  dreamTaskType(taskType);
  return publicSessionState(
    normalizeSessionState(stateMapValue(readStateMap(sessionsFile(dir)), sessionId)),
    taskType,
  );
}

export function snapshotSessionDiagnostics(dir) {
  return readPrivateBytes(sessionsFile(dir), MAX_SESSION_STATE_BYTES);
}

export function snapshotSessionDiagnosticsAt(directory) {
  return readPrivateBytesAt(directory, SESSIONS_FILENAME, MAX_SESSION_STATE_BYTES);
}

export function sessionDiagnosticsFromSnapshot(snapshot, taskType = "memory") {
  dreamTaskType(taskType);
  try {
    const sessions = stateMapFromStrictSnapshot(snapshot);
    const diagnostics = Object.create(null);
    for (const sessionId of Object.keys(sessions)) {
      const state = normalizeSessionState(stateMapValue(sessions, sessionId));
      const dream = sessionDreamState(state, taskType);
      setStateMapValue(diagnostics, sessionId, {
        lastDreamRecord: dream.lastDreamTurn,
        ...(Object.hasOwn(dream, "dreamId") ? { dreamId: dream.dreamId } : {}),
        ...(Object.hasOwn(dream, "dreamStatus") ? { status: dream.dreamStatus } : {}),
        lastError: dream.dreamLastError ?? "",
      });
    }
    return diagnostics;
  } catch {
    throw new Error("invalid local session state");
  }
}

export function readSessionDiagnostics(dir, taskType = "memory") {
  return sessionDiagnosticsFromSnapshot(snapshotSessionDiagnostics(dir), taskType);
}
export function updateSessionState(dir, sessionId, patch, taskType = "memory") {
  dreamTaskType(taskType);
  const change = ownDataSubset(patch, [
    "completedTurns",
    "lastDreamTurn",
    "dreamId",
    "dreamStatus",
    "dreamLastError",
    "dreamLease",
    "dreamPendingTargets",
  ], "session state patch");
  return withStateLock(dir, (anchoredDir) => {
    const all = readStateMapAt(anchoredDir, SESSIONS_FILENAME);
    const current = normalizeSessionState(stateMapValue(all, sessionId));
    if (Object.hasOwn(change, "completedTurns")) {
      current.completedTurns = nonNegativeSafeInteger(change.completedTurns, "completed turns");
    }
    const dream = sessionDreamState(current, taskType, { create: true });
    if (Object.hasOwn(change, "lastDreamTurn")) {
      dream.lastDreamTurn = nonNegativeSafeInteger(change.lastDreamTurn, "last Dream turn");
    }
    if (Object.hasOwn(change, "dreamId")) dream.dreamId = dreamId(change.dreamId);
    if (Object.hasOwn(change, "dreamStatus")) {
      dream.dreamStatus = dreamStatus(change.dreamStatus);
    }
    if (Object.hasOwn(change, "dreamLastError")) {
      dream.dreamLastError = dreamLastError(change.dreamLastError);
    }
    if (Object.hasOwn(change, "dreamLease")) {
      dream.dreamLease = normalizeDreamLease(change.dreamLease);
      if (dream.dreamLease.taskType !== taskType) {
        throw new TypeError("Dream lease task type must match its Dream state");
      }
    }
    if (Object.hasOwn(change, "dreamPendingTargets")) {
      const pending = normalizeDreamPendingTargets(change.dreamPendingTargets, taskType);
      if (pending) dream.pendingTarget = pending[taskType];
      else delete dream.pendingTarget;
    }
    const next = normalizeSessionState(current);
    setStateMapValue(all, sessionId, next);
    writeSessionState(anchoredDir, all);
    return publicSessionState(next, taskType);
  });
}

export function advanceSessionCompletedTurns(
  dir,
  sessionId,
  completedTurns,
  taskType = "memory",
) {
  dreamTaskType(taskType);
  if (!Number.isSafeInteger(completedTurns) || completedTurns < 0) {
    throw new TypeError("completed turns must be a non-negative safe integer");
  }
  return withStateLock(dir, (anchoredDir) => {
    const all = readStateMapAt(anchoredDir, SESSIONS_FILENAME);
    const current = normalizeSessionState(stateMapValue(all, sessionId));
    current.completedTurns = Math.max(current.completedTurns, completedTurns);
    const next = normalizeSessionState(current);
    setStateMapValue(all, sessionId, next);
    writeSessionState(anchoredDir, all);
    return publicSessionState(next, taskType);
  });
}

export function getLegacyWritebackSnapshot(dir, sessionId) {
  return withStateLock(dir, (anchoredDir) => {
    const cursors = readStateMapAt(anchoredDir, CURSORS_FILENAME);
    const cursor = stateMapValue(cursors, sessionId);
    const sessions = readStateMapAt(anchoredDir, SESSIONS_FILENAME);
    const session = normalizeSessionState(stateMapValue(sessions, sessionId));
    return {
      cursor: Number.isInteger(cursor) ? cursor : 0,
      legacyTranscriptEpoch: currentLegacyTranscriptEpoch(session),
    };
  });
}

export function checkpointLegacyWritebackCursor(dir, sessionId, options) {
  const checkpoint = canonicalLegacyCursorOptions(options);
  return withStateLock(dir, (anchoredDir) => {
    const sessions = readStateMapAt(anchoredDir, SESSIONS_FILENAME);
    const session = normalizeSessionState(stateMapValue(sessions, sessionId));
    if (session.pendingLegacyReset
      || currentLegacyTranscriptEpoch(session) !== checkpoint.legacyTranscriptEpoch) {
      return { status: "stale" };
    }
    const cursors = readStateMapAt(anchoredDir, CURSORS_FILENAME);
    setStateMapValue(cursors, sessionId, checkpoint.cursor);
    writeJsonAt(anchoredDir, CURSORS_FILENAME, cursors, { maxBytes: MAX_SESSION_STATE_BYTES });
    return { status: "updated" };
  });
}

export function commitLegacySessionCompletedTurns(dir, sessionId, options) {
  const completion = canonicalLegacyCompletedTurnsOptions(options);
  return withStateLock(dir, (anchoredDir) => {
    const all = readStateMapAt(anchoredDir, SESSIONS_FILENAME);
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
    writeSessionState(anchoredDir, all);
    return { status: "updated", state: publicSessionState(next) };
  });
}

export function rebaseLegacySessionDreamProgress(dir, sessionId, options) {
  const rebase = canonicalLegacyDreamRebaseOptions(options);
  return withStateLock(dir, (anchoredDir) => {
    const all = readStateMapAt(anchoredDir, SESSIONS_FILENAME);
    const current = normalizeSessionState(stateMapValue(all, sessionId));
    const cursors = readStateMapAt(anchoredDir, CURSORS_FILENAME);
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
      dreams: Object.create(null),
      legacyTranscriptEpoch,
      pendingLegacyReset: {
        legacyTranscriptEpoch,
        cursor: rebase.resetCursor,
      },
    };
    setStateMapValue(all, sessionId, next);
    writeSessionState(anchoredDir, all);
    return { status: "rebased", legacyTranscriptEpoch };
  });
}

function finalizeLegacySessionResetLocked(
  anchoredDir,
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

  const cursors = readStateMapAt(anchoredDir, CURSORS_FILENAME);
  setStateMapValue(cursors, sessionId, pending.cursor);
  writeJsonAt(anchoredDir, CURSORS_FILENAME, cursors, { maxBytes: MAX_SESSION_STATE_BYTES });

  const next = { ...current };
  delete next.pendingLegacyReset;
  setStateMapValue(sessions, sessionId, next);
  writeSessionState(anchoredDir, sessions);
  return { status: "finalized", cursor: pending.cursor };
}

export function finalizeLegacySessionReset(dir, sessionId, options) {
  const owner = canonicalLegacyResetOwnerOptions(options);
  return withStateLock(dir, (anchoredDir) => {
    const sessions = readStateMapAt(anchoredDir, SESSIONS_FILENAME);
    const current = normalizeSessionState(stateMapValue(sessions, sessionId));
    return finalizeLegacySessionResetLocked(
      anchoredDir,
      sessionId,
      sessions,
      current,
      owner.legacyTranscriptEpoch,
    );
  });
}

export function recoverLegacySessionReset(dir, sessionId) {
  return withStateLock(dir, (anchoredDir) => {
    const sessions = readStateMapAt(anchoredDir, SESSIONS_FILENAME);
    const current = normalizeSessionState(stateMapValue(sessions, sessionId));
    const pending = current.pendingLegacyReset;
    if (pending) {
      const result = finalizeLegacySessionResetLocked(
        anchoredDir,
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
    const cursors = readStateMapAt(anchoredDir, CURSORS_FILENAME);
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

function pendingDreamTarget(dream) {
  return dream.pendingTarget ?? 0;
}

function setPendingDreamTarget(dream, targetTurn) {
  if (targetTurn > dream.lastDreamTurn) dream.pendingTarget = targetTurn;
  else delete dream.pendingTarget;
}

function claimSessionDreamWithEpoch(dir, sessionId, claim, legacyTranscriptEpoch) {
  return withStateLock(dir, (anchoredDir) => {
    const all = readStateMapAt(anchoredDir, SESSIONS_FILENAME);
    const current = normalizeSessionState(stateMapValue(all, sessionId));
    if (legacyTranscriptEpoch !== undefined
      && (current.pendingLegacyReset
        || currentLegacyTranscriptEpoch(current) !== legacyTranscriptEpoch)) {
      return { status: "stale" };
    }
    if (claim.targetTurn > current.completedTurns) {
      throw new RangeError("Dream target turn cannot exceed completed turns");
    }
    const dream = sessionDreamState(current, claim.taskType, { create: true });
    const liveLease = dream.dreamLease
      && claim.now - dream.dreamLease.claimedAt < claim.leaseTtlMs;
    if (liveLease) {
      const pendingTarget = Math.max(pendingDreamTarget(dream), claim.targetTurn);
      if (pendingTarget > dream.dreamLease.targetTurn) {
        setPendingDreamTarget(dream, pendingTarget);
        setStateMapValue(all, sessionId, current);
        writeSessionState(anchoredDir, all);
      }
      return {
        status: "blocked",
        targetTurn: dream.dreamLease.targetTurn,
        ...(pendingDreamTarget(dream) > dream.dreamLease.targetTurn
          ? { pendingTarget: pendingDreamTarget(dream) }
          : {}),
      };
    }
    const targetTurn = Math.max(
      claim.targetTurn,
      dream.dreamLease?.targetTurn ?? 0,
      pendingDreamTarget(dream),
    );
    if (dream.lastDreamTurn >= targetTurn) {
      delete dream.dreamLease;
      delete dream.pendingTarget;
      setStateMapValue(all, sessionId, current);
      writeSessionState(anchoredDir, all);
      return { status: "complete", targetTurn };
    }
    dream.dreamLease = {
      taskType: claim.taskType,
      ownerId: claim.ownerId,
      targetTurn,
      claimedAt: claim.now,
    };
    delete dream.pendingTarget;
    setStateMapValue(all, sessionId, current);
    writeSessionState(anchoredDir, all);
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
  return withStateLock(dir, (anchoredDir) => {
    const all = readStateMapAt(anchoredDir, SESSIONS_FILENAME);
    const current = normalizeSessionState(stateMapValue(all, sessionId));
    const dream = sessionDreamState(current, owner.taskType);
    if (!sameDreamLease(dream.dreamLease, owner)) return { status: "lost" };
    dream.dreamLease.claimedAt = owner.now;
    setStateMapValue(all, sessionId, current);
    writeSessionState(anchoredDir, all);
    return { status: "renewed" };
  });
}

export function releaseSessionDream(dir, sessionId, options) {
  const owner = canonicalDreamOwnerOptions(options);
  return withStateLock(dir, (anchoredDir) => {
    const all = readStateMapAt(anchoredDir, SESSIONS_FILENAME);
    const current = normalizeSessionState(stateMapValue(all, sessionId));
    const dream = sessionDreamState(current, owner.taskType);
    if (!sameDreamLease(dream.dreamLease, owner)) return { status: "lost" };
    const pendingTarget = Math.max(pendingDreamTarget(dream), owner.targetTurn);
    setPendingDreamTarget(dream, pendingTarget);
    delete dream.dreamLease;
    setStateMapValue(all, sessionId, current);
    writeSessionState(anchoredDir, all);
    return { status: "released", pendingTarget };
  });
}

export function completeSessionDream(dir, sessionId, options) {
  const owner = canonicalDreamOwnerOptions(options, { completion: true });
  return withStateLock(dir, (anchoredDir) => {
    const all = readStateMapAt(anchoredDir, SESSIONS_FILENAME);
    const current = normalizeSessionState(stateMapValue(all, sessionId));
    const dream = sessionDreamState(current, owner.taskType);
    if (!sameDreamLease(dream.dreamLease, owner)) return { status: "lost" };
    dream.lastDreamTurn = Math.max(dream.lastDreamTurn, owner.targetTurn);
    if (owner.dreamId != null) dream.dreamId = owner.dreamId;
    if (Object.hasOwn(owner, "dreamStatus")) dream.dreamStatus = owner.dreamStatus;
    if (Object.hasOwn(owner, "dreamLastError")) {
      dream.dreamLastError = owner.dreamLastError;
    }
    const pendingTarget = pendingDreamTarget(dream);
    if (pendingTarget > dream.lastDreamTurn) {
      dream.dreamLease = {
        taskType: owner.taskType,
        ownerId: owner.ownerId,
        targetTurn: pendingTarget,
        claimedAt: owner.now,
      };
      delete dream.pendingTarget;
      setStateMapValue(all, sessionId, current);
      writeSessionState(anchoredDir, all);
      return {
        status: "continued",
        lastDreamTurn: dream.lastDreamTurn,
        targetTurn: pendingTarget,
      };
    }
    delete dream.dreamLease;
    delete dream.pendingTarget;
    setStateMapValue(all, sessionId, current);
    writeSessionState(anchoredDir, all);
    return { status: "committed", lastDreamTurn: dream.lastDreamTurn };
  });
}

export function failSessionDream(dir, sessionId, options) {
  const failure = canonicalDreamFailureOptions(options);
  return withStateLock(dir, (anchoredDir) => {
    const all = readStateMapAt(anchoredDir, SESSIONS_FILENAME);
    const current = normalizeSessionState(stateMapValue(all, sessionId));
    const dream = sessionDreamState(current, failure.taskType);
    if (!sameDreamLease(dream.dreamLease, failure)) return { status: "lost" };
    const pendingTarget = Math.max(pendingDreamTarget(dream), failure.targetTurn);
    setPendingDreamTarget(dream, pendingTarget);
    delete dream.dreamLease;
    dream.dreamStatus = "failed";
    dream.dreamLastError = failure.dreamLastError;
    setStateMapValue(all, sessionId, current);
    writeSessionState(anchoredDir, all);
    return { status: "failed", pendingTarget };
  });
}
