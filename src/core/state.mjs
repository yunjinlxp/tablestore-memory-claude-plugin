// src/core/state.mjs
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const LOCK_WAIT_MS = 5000;
const LOCK_STALE_MS = 30000;
const LOCK_RETRY_MS = 10;
const PRIVATE_DIRECTORY_MODE = 0o700;
const PRIVATE_FILE_MODE = 0o600;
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

export function withStateLock(dir, fn) {
  ensurePrivateDirectory(dir);
  const lock = path.join(dir, ".state.lock");
  const deadline = Date.now() + LOCK_WAIT_MS;
  for (;;) {
    try {
      fs.mkdirSync(lock, { mode: PRIVATE_DIRECTORY_MODE });
      hardenMode(lock, PRIVATE_DIRECTORY_MODE);
      break;
    } catch (e) {
      if (e?.code !== "EEXIST") throw e;
      try {
        if (Date.now() - fs.statSync(lock).mtimeMs > LOCK_STALE_MS) {
          fs.rmSync(lock, { recursive: true, force: true });
          continue;
        }
      } catch (statError) {
        if (statError?.code === "ENOENT") continue;
        throw statError;
      }
      if (Date.now() >= deadline) throw new Error(`timed out acquiring state lock: ${lock}`);
      Atomics.wait(WAITER, 0, 0, LOCK_RETRY_MS);
    }
  }
  try {
    return fn();
  } finally {
    fs.rmSync(lock, { recursive: true, force: true });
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
