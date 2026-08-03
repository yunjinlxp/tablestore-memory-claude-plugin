// test/state.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import {
  MAX_CAPTURE_STATE_BYTES,
  MAX_CONFIGURED_PENDING_BYTES,
} from "../src/core/capture-limits.mjs";
import * as captureLimits from "../src/core/capture-limits.mjs";
import * as stateModule from "../src/core/state.mjs";
import {
  withStateLock,
  getCursor,
  setCursor,
  getDreamWatermark,
  setDreamWatermark,
  getSessionState,
  updateSessionState,
} from "../src/core/state.mjs";

const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const SESSION_STATE_LIMIT_BYTES = stateModule.MAX_SESSION_STATE_BYTES;

function tmp() { return fs.mkdtempSync(path.join(os.tmpdir(), "tsm-")); }

function writePrivateStateFixture(file, content) {
  fs.writeFileSync(file, content, { mode: 0o600 });
  if (process.platform !== "win32") fs.chmodSync(file, 0o600);
}

function isStateTempPath(candidate, file) {
  return typeof candidate === "string"
    && path.basename(candidate).startsWith(`${path.basename(file)}.tmp.`);
}

function waitForFile(file, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  const waiter = new Int32Array(new SharedArrayBuffer(4));
  while (!fs.existsSync(file)) {
    if (Date.now() >= deadline) throw new Error(`timed out waiting for ${path.basename(file)}`);
    Atomics.wait(waiter, 0, 0, 5);
  }
}

function spawnLockHolder(t, dir, { crash = false } = {}) {
  const moduleUrl = new URL("../src/core/state.mjs", import.meta.url).href;
  const ready = path.join(dir, `holder-ready-${Date.now()}-${Math.random()}`);
  const release = path.join(dir, `holder-release-${Date.now()}-${Math.random()}`);
  const code = `
    import fs from "node:fs";
    import { withStateLock } from ${JSON.stringify(moduleUrl)};
    const [dir, ready, release, crash] = process.argv.slice(1);
    const waiter = new Int32Array(new SharedArrayBuffer(4));
    withStateLock(dir, () => {
      fs.writeFileSync(ready, "ready");
      if (crash === "true") process.kill(process.pid, "SIGKILL");
      while (!fs.existsSync(release)) Atomics.wait(waiter, 0, 0, 5);
    });
  `;
  const child = spawn(process.execPath, [
    "--input-type=module", "-e", code, dir, ready, release, String(crash),
  ]);
  const exited = new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("exit", (code, signal) => {
      if (code === 0 || (crash && signal === "SIGKILL")) resolve();
      else reject(new Error(`lock holder exited code=${code} signal=${signal}`));
    });
  });
  t.after(async () => {
    if (child.exitCode == null && child.signalCode == null) child.kill("SIGKILL");
    await exited.catch(() => {});
  });
  waitForFile(ready);
  return { child, exited, release };
}

test("cursor round-trips and defaults to 0", () => {
  const dir = tmp();
  assert.equal(getCursor(dir, "s1"), 0);
  setCursor(dir, "s1", 7);
  assert.equal(getCursor(dir, "s1"), 7);
});

test("state writes enforce an exact serialized byte ceiling atomically", (t) => {
  const dir = tmp();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "bounded.json");
  const initial = { value: "first" };
  const replacement = { value: "replacement" };
  const initialBytes = Buffer.byteLength(JSON.stringify(initial, null, 2), "utf8");
  const replacementBytes = Buffer.byteLength(JSON.stringify(replacement, null, 2), "utf8");

  stateModule.writeJson(file, initial, { maxBytes: initialBytes });
  const before = fs.readFileSync(file, "utf8");
  assert.throws(
    () => stateModule.writeJson(file, replacement, { maxBytes: replacementBytes - 1 }),
    (error) => error instanceof RangeError
      && error.message === "local state JSON exceeds its durable size limit",
  );

  assert.equal(fs.readFileSync(file, "utf8"), before);
});

test("state writes ignore the old predictable temp symlink and atomically replace a regular file", {
  skip: process.platform === "win32",
}, (t) => {
  const dir = tmp();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "state.json");
  const target = path.join(dir, "temp-target-canary.txt");
  const predictable = `${file}.tmp.${process.pid}`;
  fs.writeFileSync(file, "ORIGINAL STATE", { mode: 0o600 });
  fs.writeFileSync(target, "ORIGINAL CANARY", { mode: 0o600 });
  fs.symlinkSync(target, predictable);

  stateModule.writeJson(file, { replacement: true });

  assert.equal(fs.readFileSync(target, "utf8"), "ORIGINAL CANARY");
  assert.equal(fs.lstatSync(predictable).isSymbolicLink(), true);
  assert.equal(fs.lstatSync(file).isFile(), true);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), { replacement: true });
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
});

test("state writes retry an exclusive temp collision without unlinking an attacker path", {
  skip: process.platform === "win32",
}, (t) => {
  const dir = tmp();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "state.json");
  const target = path.join(dir, "collision-target-canary.txt");
  fs.writeFileSync(file, "ORIGINAL STATE", { mode: 0o600 });
  fs.writeFileSync(target, "ORIGINAL CANARY", { mode: 0o600 });
  const originalOpenSync = fs.openSync;
  let collisionPath = "";
  let successfulFlags = 0;
  fs.openSync = function collideOnce(candidate, flags, ...args) {
    if (isStateTempPath(candidate, file)) {
      if (!collisionPath) {
        collisionPath = path.join(dir, path.basename(candidate));
        fs.symlinkSync(target, candidate);
      } else {
        successfulFlags = flags;
      }
    }
    return Reflect.apply(originalOpenSync, this, [candidate, flags, ...args]);
  };
  t.after(() => { fs.openSync = originalOpenSync; });

  stateModule.writeJson(file, { replacement: true });

  assert.ok(collisionPath);
  assert.equal(fs.lstatSync(collisionPath).isSymbolicLink(), true);
  assert.equal(fs.readFileSync(target, "utf8"), "ORIGINAL CANARY");
  assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), { replacement: true });
  assert.equal(successfulFlags & fs.constants.O_CREAT, fs.constants.O_CREAT);
  assert.equal(successfulFlags & fs.constants.O_EXCL, fs.constants.O_EXCL);
  assert.equal(successfulFlags & fs.constants.O_WRONLY, fs.constants.O_WRONLY);
  if (fs.constants.O_NOFOLLOW) {
    assert.equal(successfulFlags & fs.constants.O_NOFOLLOW, fs.constants.O_NOFOLLOW);
  }
});

function assertFailedStateWriteCleansOwnedTemp(t, phase, installFailure) {
  const dir = tmp();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "state.json");
  fs.writeFileSync(file, "ORIGINAL STATE", { mode: 0o600 });
  const restore = installFailure(file);
  t.after(restore);

  assert.throws(
    () => stateModule.writeJson(file, { replacement: phase }),
    new RegExp(`forced ${phase} failure`),
  );

  restore();
  assert.equal(fs.readFileSync(file, "utf8"), "ORIGINAL STATE");
  assert.deepEqual(
    fs.readdirSync(dir).filter((name) => name.startsWith("state.json.tmp.")),
    [],
  );
}

test("state write failure removes only its owned temp before replacing the destination", (t) => {
  const originalWriteFileSync = fs.writeFileSync;
  assertFailedStateWriteCleansOwnedTemp(t, "write", () => {
    fs.writeFileSync = function failTempWrite(target, ...args) {
      if (typeof target === "number") throw new Error("forced write failure");
      return Reflect.apply(originalWriteFileSync, this, [target, ...args]);
    };
    return () => { fs.writeFileSync = originalWriteFileSync; };
  });
});

test("state close failure removes its owned temp before replacing the destination", (t) => {
  const originalOpenSync = fs.openSync;
  const originalCloseSync = fs.closeSync;
  let tempDescriptor = -1;
  assertFailedStateWriteCleansOwnedTemp(t, "close", (file) => {
    fs.openSync = function rememberTemp(candidate, ...args) {
      const descriptor = Reflect.apply(originalOpenSync, this, [candidate, ...args]);
      if (isStateTempPath(candidate, file)) {
        tempDescriptor = descriptor;
      }
      return descriptor;
    };
    fs.closeSync = function failTempClose(descriptor) {
      const result = Reflect.apply(originalCloseSync, this, [descriptor]);
      if (descriptor === tempDescriptor) throw new Error("forced close failure");
      return result;
    };
    return () => {
      fs.openSync = originalOpenSync;
      fs.closeSync = originalCloseSync;
    };
  });
});

test("state harden failure removes its owned temp before replacing the destination", {
  skip: process.platform === "win32",
}, (t) => {
  const originalOpenSync = fs.openSync;
  const originalFchmodSync = fs.fchmodSync;
  let tempDescriptor = -1;
  assertFailedStateWriteCleansOwnedTemp(t, "harden", (file) => {
    fs.openSync = function rememberTemp(candidate, ...args) {
      const descriptor = Reflect.apply(originalOpenSync, this, [candidate, ...args]);
      if (isStateTempPath(candidate, file)) {
        tempDescriptor = descriptor;
      }
      return descriptor;
    };
    fs.fchmodSync = function failTempHarden(descriptor, ...args) {
      if (descriptor === tempDescriptor) throw new Error("forced harden failure");
      return Reflect.apply(originalFchmodSync, this, [descriptor, ...args]);
    };
    return () => {
      fs.openSync = originalOpenSync;
      fs.fchmodSync = originalFchmodSync;
    };
  });
});

test("state rename failure cleans its owned temp and preserves the destination", (t) => {
  const originalRenameSync = fs.renameSync;
  assertFailedStateWriteCleansOwnedTemp(t, "rename", (file) => {
    fs.renameSync = function failTempRename(source, destination) {
      if (isStateTempPath(source, file)
        && typeof destination === "string"
        && path.basename(destination) === path.basename(file)) {
        throw new Error("forced rename failure");
      }
      return Reflect.apply(originalRenameSync, this, [source, destination]);
    };
    return () => { fs.renameSync = originalRenameSync; };
  });
});

test("state temp creation remains exclusive without O_NOFOLLOW on the Windows fallback", (t) => {
  const dir = tmp();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const moduleUrl = new URL("../src/core/state.mjs", import.meta.url).href;
  const result = spawnSync(process.execPath, ["--input-type=module", "-e", `
    import fs from "node:fs";
    import path from "node:path";
    Object.defineProperty(process, "platform", { value: "win32" });
    const { writeJson } = await import(${JSON.stringify(moduleUrl)});
    const file = path.join(process.argv[1], "fallback.json");
    const originalOpenSync = fs.openSync;
    let tempFlags = 0;
    fs.openSync = function observe(candidate, flags, ...args) {
      if (typeof candidate === "string" && candidate.startsWith(file + ".tmp.")) {
        tempFlags = flags;
      }
      return Reflect.apply(originalOpenSync, this, [candidate, flags, ...args]);
    };
    writeJson(file, { ok: true });
    if ((tempFlags & fs.constants.O_CREAT) !== fs.constants.O_CREAT
      || (tempFlags & fs.constants.O_EXCL) !== fs.constants.O_EXCL
      || (tempFlags & fs.constants.O_WRONLY) !== fs.constants.O_WRONLY) process.exit(2);
  `, dir], { encoding: "utf8" });

  assert.equal(result.status, 0, result.stderr);
});

test("Windows best-effort state and lock fallback remains functional", (t) => {
  const dir = tmp();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const moduleUrl = new URL("../src/core/state.mjs", import.meta.url).href;
  const result = spawnSync(process.execPath, ["--input-type=module", "-e", `
    import fs from "node:fs";
    Object.defineProperty(process, "platform", { value: "win32" });
    const { getCursor, setCursor, withStateLock } = await import(${JSON.stringify(moduleUrl)});
    const dir = process.argv[1];
    setCursor(dir, "fallback", 9);
    if (getCursor(dir, "fallback") !== 9) process.exit(2);
    let entered = false;
    withStateLock(dir, () => { entered = true; });
    if (!entered) process.exit(3);
    if (fs.existsSync(dir + "/.state.lock")) process.exit(4);
    if (fs.readdirSync(dir).some((name) => name.startsWith(".state.lock."))) process.exit(5);
  `, dir], { encoding: "utf8" });

  assert.equal(result.status, 0, result.stderr);
});

test("POSIX state access fails closed when no descriptor anchor supports child traversal", {
  skip: process.platform !== "linux",
}, (t) => {
  const dir = tmp();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  if (process.platform !== "win32") fs.chmodSync(dir, 0o700);
  const file = path.join(dir, "writeback-state.json");
  writePrivateStateFixture(file, JSON.stringify({ retained: 3 }));
  const originalStatSync = fs.statSync;
  fs.statSync = function hideDescriptorFilesystems(target, ...args) {
    if (typeof target === "string"
      && (target.startsWith("/proc/self/fd/") || target.startsWith("/dev/fd/"))
      && target.endsWith("/.")) {
      const error = new Error("anchor-secret-canary");
      error.code = "ENOENT";
      throw error;
    }
    return Reflect.apply(originalStatSync, this, [target, ...args]);
  };
  t.after(() => { fs.statSync = originalStatSync; });

  assert.throws(
    () => getCursor(dir, "retained"),
    (error) => error.message === "invalid local state directory"
      && !error.stack.includes("anchor-secret-canary"),
  );
  assert.equal(fs.readFileSync(file, "utf8"), JSON.stringify({ retained: 3 }));
});

test("session-state writers accept the ceiling and atomically reject bytes beyond it", (t) => {
  const calibration = tmp();
  const exactDir = tmp();
  const overflowCalibration = tmp();
  const overflowDir = tmp();
  t.after(() => {
    for (const dir of [calibration, exactDir, overflowCalibration, overflowDir]) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  updateSessionState(calibration, "x", { completedTurns: 1 });
  const oneSessionOverhead = fs.statSync(path.join(
    calibration,
    "session-state.json",
  )).size - 1;
  const exactSessionId = "x".repeat(SESSION_STATE_LIMIT_BYTES - oneSessionOverhead);

  updateSessionState(exactDir, exactSessionId, { completedTurns: 1 });

  const exactFile = path.join(exactDir, "session-state.json");
  assert.equal(fs.statSync(exactFile).size, SESSION_STATE_LIMIT_BYTES);
  assert.equal(getSessionState(exactDir, exactSessionId).completedTurns, 1);

  for (const dir of [overflowCalibration, overflowDir]) {
    updateSessionState(dir, "retained", { completedTurns: 7 });
  }
  updateSessionState(overflowCalibration, "x", { completedTurns: 1 });
  const twoSessionOverhead = fs.statSync(path.join(
    overflowCalibration,
    "session-state.json",
  )).size - 1;
  const canaryPrefix = "session-state-overflow-secret-canary-";
  const overflowingSessionId = canaryPrefix + "x".repeat(
    (SESSION_STATE_LIMIT_BYTES + 1) - twoSessionOverhead - canaryPrefix.length,
  );
  const overflowFile = path.join(overflowDir, "session-state.json");
  const before = fs.readFileSync(overflowFile, "utf8");

  assert.throws(
    () => updateSessionState(overflowDir, overflowingSessionId, { completedTurns: 1 }),
    (error) => error instanceof RangeError
      && error.message === "local state JSON exceeds its durable size limit"
      && !error.stack.includes(canaryPrefix),
  );
  assert.equal(fs.readFileSync(overflowFile, "utf8"), before);
  assert.equal(getSessionState(overflowDir, "retained").completedTurns, 7);
});

test("capture data and absolute limits reserve proven operational headroom", () => {
  assert.equal(MAX_CONFIGURED_PENDING_BYTES, 100 * 1024 * 1024);
  const expectedDataBytes = (2 * MAX_CONFIGURED_PENDING_BYTES) + (64 * 1024 * 1024);
  const expectedHeadroomBytes = 512 * 1024;
  const expectedMetadataFieldReserveBytes = (6 * (64 + 1024)) + 128;
  const worstCaseBase64Bytes = 4 * Math.ceil(MAX_CONFIGURED_PENDING_BYTES / 3);
  const maxClaimGrowth = 100 * ((6 * 512) + 128);
  const maxMetadataGrowth = 16 * expectedMetadataFieldReserveBytes;
  const recoveryMarkersAndFormatting = 64 * 1024;
  const maxKey = "\0".repeat(64);
  const maxValue = "\0".repeat(1024);
  const emptyMetadataJson = JSON.stringify({ metadata: {} }, null, 2);
  const fullMetadataJson = JSON.stringify({ metadata: { [maxKey]: maxValue } }, null, 2);
  const actualMaxFieldGrowth = Buffer.byteLength(fullMetadataJson, "utf8")
    - Buffer.byteLength(emptyMetadataJson, "utf8");

  assert.equal(captureLimits.MAX_CAPTURE_DATA_BYTES, expectedDataBytes);
  assert.equal(
    captureLimits.CAPTURE_REQUIRED_METADATA_FIELD_RESERVE_BYTES,
    expectedMetadataFieldReserveBytes,
  );
  assert.equal(captureLimits.CAPTURE_OPERATIONAL_HEADROOM_BYTES, expectedHeadroomBytes);
  assert.equal(MAX_CAPTURE_STATE_BYTES, expectedDataBytes + expectedHeadroomBytes);
  assert.equal(Object.hasOwn(captureLimits, "MAX_CAPTURE_PRECLAIM_BYTES"), false);
  assert.ok(actualMaxFieldGrowth <= expectedMetadataFieldReserveBytes);
  assert.ok(maxMetadataGrowth <= 64 * 1024 * 1024);
  assert.ok(maxClaimGrowth + recoveryMarkersAndFormatting
    <= expectedHeadroomBytes);
  assert.ok(worstCaseBase64Bytes + (64 * 1024 * 1024)
    <= captureLimits.MAX_CAPTURE_DATA_BYTES);
  assert.equal(Number.isSafeInteger(MAX_CAPTURE_STATE_BYTES), true);
});

test("state locks remain private and usable under a restrictive umask", {
  skip: process.platform === "win32",
}, (t) => {
  const parent = tmp();
  t.after(() => fs.rmSync(parent, { recursive: true, force: true }));
  const dir = path.join(parent, "new-state");
  const moduleUrl = new URL("../src/core/state.mjs", import.meta.url).href;
  const result = spawnSync(process.execPath, ["--input-type=module", "-e", `
    import fs from "node:fs";
    import path from "node:path";
    import { withStateLock } from ${JSON.stringify(moduleUrl)};
    const dir = process.argv[1];
    process.umask(0o777);
    withStateLock(dir, () => {
      const lock = path.join(dir, ".state.lock");
      const owner = path.join(lock, "owner.json");
      if ((fs.statSync(lock).mode & 0o777) !== 0o700) process.exit(2);
      if ((fs.statSync(owner).mode & 0o777) !== 0o600) process.exit(3);
    });
  `, dir], { encoding: "utf8" });

  assert.equal(result.status, 0, result.stderr);
  assert.equal(fs.statSync(dir).mode & 0o777, 0o700);
});

test("atomic state writes harden their directory and file under an extreme umask", {
  skip: process.platform === "win32",
}, (t) => {
  const parent = tmp();
  t.after(() => fs.rmSync(parent, { recursive: true, force: true }));
  const dir = path.join(parent, "new-state");
  const moduleUrl = new URL("../src/core/state.mjs", import.meta.url).href;
  const result = spawnSync(process.execPath, ["--input-type=module", "-e", `
    import fs from "node:fs";
    import path from "node:path";
    import { writeJson } from ${JSON.stringify(moduleUrl)};
    const dir = process.argv[1];
    const file = path.join(dir, "state.json");
    process.umask(0o777);
    writeJson(file, { safe: true });
    if ((fs.statSync(dir).mode & 0o777) !== 0o700) process.exit(2);
    if ((fs.statSync(file).mode & 0o777) !== 0o600) process.exit(3);
    if (fs.readdirSync(dir).some((name) => name.startsWith("state.json.tmp."))) process.exit(4);
  `, dir], { encoding: "utf8" });

  assert.equal(result.status, 0, result.stderr);
});

test("private JSON fallback rejects final-component symlinks", {
  skip: process.platform === "win32",
}, (t) => {
  const dir = tmp();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const target = path.join(dir, "fallback-target-secret-canary.json");
  const link = path.join(dir, "fallback-link.json");
  fs.writeFileSync(target, JSON.stringify({ secret: "fallback-content-secret-canary" }), {
    mode: 0o600,
  });
  fs.symlinkSync(target, link);
  const moduleUrl = new URL("../src/core/state.mjs", import.meta.url).href;
  const result = spawnSync(process.execPath, ["--input-type=module", "-e", `
    Object.defineProperty(process, "platform", { value: "win32" });
    const { readPrivateJson } = await import(${JSON.stringify(moduleUrl)});
    try {
      readPrivateJson(process.argv[1], 1024);
    } catch (error) {
      if (error?.message === "cannot read local state JSON"
        && !error.stack.includes("fallback-target-secret-canary")
        && !error.stack.includes("fallback-content-secret-canary")) process.exit(0);
      throw error;
    }
    throw new Error("fallback reader followed a state-file symlink");
  `, link], { encoding: "utf8" });

  assert.equal(result.status, 0, result.stderr);
});

function assertFixedLocalStateReadError(operation, canary = "") {
  assert.throws(
    operation,
    (error) => error.message === "cannot read local state JSON"
      && (!canary || !error.stack.includes(canary)),
  );
}

test("ordinary state reads reject corrupt, non-file, and oversized state", {
  skip: process.platform === "win32",
}, (t) => {
  const cases = [
    ["corrupt", (file) => fs.writeFileSync(file, "state-content-secret-canary", { mode: 0o600 })],
    ["non-object-root", (file) => fs.writeFileSync(file, "[]", { mode: 0o600 })],
    ["non-file", (file) => fs.mkdirSync(file, { mode: 0o700 })],
    ["oversized", (file) => {
      const descriptor = fs.openSync(file, "w", 0o600);
      try { fs.ftruncateSync(descriptor, SESSION_STATE_LIMIT_BYTES + 1); }
      finally { fs.closeSync(descriptor); }
    }],
  ];

  for (const [name, prepare] of cases) {
    const dir = tmp();
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const file = path.join(dir, "session-state.json");
    prepare(file);
    const before = name === "non-file" ? null : fs.statSync(file).size;

    assertFixedLocalStateReadError(
      () => getSessionState(dir, "s1"),
      "state-content-secret-canary",
    );

    if (before !== null) assert.equal(fs.statSync(file).size, before);
  }
});

test("ordinary state reads reject final symlinks without touching their target", {
  skip: process.platform === "win32",
}, (t) => {
  const dir = tmp();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const target = path.join(dir, "state-target-secret-canary.json");
  const link = path.join(dir, "session-state.json");
  const serialized = JSON.stringify({ s1: { completedTurns: 9, dreams: {} } });
  fs.writeFileSync(target, serialized, { mode: 0o644 });
  fs.chmodSync(target, 0o644);
  fs.symlinkSync(target, link);

  assertFixedLocalStateReadError(
    () => getSessionState(dir, "s1"),
    "state-target-secret-canary",
  );
  assert.equal(fs.readFileSync(target, "utf8"), serialized);
  assert.equal(fs.statSync(target).mode & 0o777, 0o644);
  assert.equal(fs.lstatSync(link).isSymbolicLink(), true);
});

test("ordinary state reads safely harden a same-owner legacy parent", {
  skip: process.platform === "win32",
}, (t) => {
  const root = tmp();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dir = path.join(root, "permissive-state-secret-canary");
  fs.mkdirSync(dir, { mode: 0o755 });
  fs.chmodSync(dir, 0o755);
  const file = path.join(dir, "session-state.json");
  fs.writeFileSync(file, JSON.stringify({ s1: { completedTurns: 4 } }), { mode: 0o600 });

  assert.deepEqual(getSessionState(dir, "s1"), {
    completedTurns: 4,
    lastDreamTurn: 0,
  });
  assert.equal(fs.statSync(dir).mode & 0o777, 0o700);
  assert.equal(fs.existsSync(path.join(dir, ".state.lock")), false);
});

test("ordinary missing state reads keep their defaults without creating the directory", (t) => {
  const root = tmp();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dir = path.join(root, "missing-state");

  assert.equal(getCursor(dir, "s1"), 0);
  assert.equal(getDreamWatermark(dir, "s1"), null);
  assert.deepEqual(getSessionState(dir, "s1"), {
    completedTurns: 0,
    lastDreamTurn: 0,
  });
  assert.equal(fs.existsSync(dir), false);
});

test("ordinary state reads reject a parent identity swap after the file snapshot", {
  skip: process.platform === "win32",
}, (t) => {
  const root = tmp();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dir = path.join(root, "state");
  const moved = path.join(root, "state-original");
  fs.mkdirSync(dir, { mode: 0o700 });
  const file = path.join(dir, "session-state.json");
  fs.writeFileSync(file, JSON.stringify({ s1: { completedTurns: 7 } }), { mode: 0o600 });
  const originalOpenSync = fs.openSync;
  const originalCloseSync = fs.closeSync;
  let stateDescriptor = -1;
  let swapped = false;
  fs.openSync = function rememberStateFile(candidate, ...args) {
    const descriptor = Reflect.apply(originalOpenSync, this, [candidate, ...args]);
    if (typeof candidate === "string"
      && path.basename(candidate) === path.basename(file)) stateDescriptor = descriptor;
    return descriptor;
  };
  fs.closeSync = function swapAfterSnapshot(descriptor) {
    const result = Reflect.apply(originalCloseSync, this, [descriptor]);
    if (descriptor === stateDescriptor && !swapped) {
      fs.renameSync(dir, moved);
      fs.mkdirSync(dir, { mode: 0o700 });
      swapped = true;
    }
    return result;
  };
  t.after(() => {
    fs.openSync = originalOpenSync;
    fs.closeSync = originalCloseSync;
  });

  assertFixedLocalStateReadError(() => getSessionState(dir, "s1"));
  assert.equal(swapped, true);
  assert.equal(fs.existsSync(path.join(dir, "session-state.json")), false);
  assert.equal(fs.readFileSync(path.join(moved, "session-state.json"), "utf8"),
    JSON.stringify({ s1: { completedTurns: 7 } }));
});

test("state parent path swap before child lstat cannot open or chmod the replacement file", {
  skip: process.platform !== "linux",
}, (t) => {
  const root = tmp();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dir = path.join(root, "state");
  const moved = path.join(root, "state-original");
  const outside = path.join(root, "outside-secret-canary");
  fs.mkdirSync(dir, { mode: 0o700 });
  fs.mkdirSync(outside, { mode: 0o700 });
  const originalFile = path.join(dir, "session-state.json");
  const outsideFile = path.join(outside, "session-state.json");
  writePrivateStateFixture(originalFile, JSON.stringify({ s1: { completedTurns: 7 } }));
  const outsideContent = JSON.stringify({ s1: { completedTurns: 99, secret: "outside" } });
  fs.writeFileSync(outsideFile, outsideContent, { mode: 0o644 });
  fs.chmodSync(outsideFile, 0o644);
  const outsideIdentity = fs.statSync(outsideFile);
  const originalLstatSync = fs.lstatSync;
  const originalOpenSync = fs.openSync;
  let swapped = false;
  let outsideOpened = false;
  fs.lstatSync = function swapParentBeforeChild(target, ...args) {
    if (!swapped && typeof target === "string"
      && path.basename(target) === "session-state.json") {
      swapped = true;
      fs.renameSync(dir, moved);
      fs.symlinkSync(outside, dir);
    }
    return Reflect.apply(originalLstatSync, this, [target, ...args]);
  };
  fs.openSync = function observeOpenedState(target, ...args) {
    const descriptor = Reflect.apply(originalOpenSync, this, [target, ...args]);
    if (typeof target === "string" && path.basename(target) === "session-state.json") {
      const opened = fs.fstatSync(descriptor);
      if (opened.dev === outsideIdentity.dev && opened.ino === outsideIdentity.ino) {
        outsideOpened = true;
      }
    }
    return descriptor;
  };
  t.after(() => {
    fs.lstatSync = originalLstatSync;
    fs.openSync = originalOpenSync;
  });

  assertFixedLocalStateReadError(() => getSessionState(dir, "s1"));
  assert.equal(swapped, true);
  assert.equal(outsideOpened, false);
  assert.equal(fs.readFileSync(outsideFile, "utf8"), outsideContent);
  assert.equal(fs.statSync(outsideFile).mode & 0o777, 0o644);
});

test("cursor and Dream state writers reject the same 8 MiB bound their readers enforce", (t) => {
  for (const [name, write, read] of [
    ["cursor", (dir, key) => setCursor(dir, key, 1), (dir) => getCursor(dir, "retained")],
    ["dream", (dir, key) => setDreamWatermark(dir, key, { ok: true }),
      (dir) => getDreamWatermark(dir, "retained")],
  ]) {
    const dir = tmp();
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    if (name === "cursor") setCursor(dir, "retained", 3);
    else setDreamWatermark(dir, "retained", { ok: true });
    const file = path.join(dir, name === "cursor" ? "writeback-state.json" : "dream-state.json");
    const before = fs.readFileSync(file, "utf8");

    assert.throws(
      () => write(dir, "x".repeat(SESSION_STATE_LIMIT_BYTES)),
      (error) => error instanceof RangeError
        && error.message === "local state JSON exceeds its durable size limit",
    );
    assert.equal(fs.readFileSync(file, "utf8"), before);
    assert.deepEqual(read(dir), name === "cursor" ? 3 : { ok: true });
  }
});

test("an existing private real state directory remains usable", (t) => {
  const dir = tmp();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  if (process.platform !== "win32") fs.chmodSync(dir, 0o700);

  let entered = false;
  withStateLock(dir, () => { entered = true; });

  assert.equal(entered, true);
  if (process.platform !== "win32") assert.equal(fs.statSync(dir).mode & 0o777, 0o700);
});

test("dream watermark round-trips", () => {
  const dir = tmp();
  assert.equal(getDreamWatermark(dir, "a\tt"), null);
  setDreamWatermark(dir, "a\tt", { lastRunAt: 123, dreamId: "d1" });
  assert.deepEqual(getDreamWatermark(dir, "a\tt"), { lastRunAt: 123, dreamId: "d1" });
});

test("session Dream progress defaults and merges atomically", () => {
  const dir = tmp();
  assert.deepEqual(getSessionState(dir, "s1"), {
    completedTurns: 0,
    lastDreamTurn: 0,
  });
  updateSessionState(dir, "s1", { completedTurns: 20 });
  updateSessionState(dir, "s1", { lastDreamTurn: 20, dreamId: "d1" });
  assert.deepEqual(getSessionState(dir, "s1"), {
    completedTurns: 20,
    lastDreamTurn: 20,
    dreamId: "d1",
  });
  assert.deepEqual(getSessionState(dir, "s2"), {
    completedTurns: 0,
    lastDreamTurn: 0,
  });
});

test("session Dream progress is isolated per task type over shared completed turns", () => {
  const dir = tmp();
  updateSessionState(dir, "s1", {
    completedTurns: 20,
    lastDreamTurn: 20,
    dreamId: "m1",
    dreamStatus: "queued",
    dreamLastError: "",
  }, "memory");
  updateSessionState(dir, "s1", {
    lastDreamTurn: 10,
    dreamId: "s1",
    dreamStatus: "failed",
    dreamLastError: "network",
  }, "skill");

  assert.deepEqual(getSessionState(dir, "s1", "memory"), {
    completedTurns: 20,
    lastDreamTurn: 20,
    dreamId: "m1",
    dreamStatus: "queued",
    dreamLastError: "",
  });
  assert.deepEqual(getSessionState(dir, "s1", "skill"), {
    completedTurns: 20,
    lastDreamTurn: 10,
    dreamId: "s1",
    dreamStatus: "failed",
    dreamLastError: "network",
  });
  assert.deepEqual(getSessionState(dir, "s1", "profile"), {
    completedTurns: 20,
    lastDreamTurn: 0,
  });
});

test("different Dream task types hold independent leases and continuations", (t) => {
  const dir = tmp();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  updateSessionState(dir, "s1", { completedTurns: 30 });

  assert.deepEqual(stateModule.claimSessionDream(dir, "s1", {
    taskType: "memory",
    ownerId: "memory-owner",
    targetTurn: 20,
    now: 1000,
    leaseTtlMs: 100,
  }), { status: "claimed", targetTurn: 20 });
  assert.deepEqual(stateModule.claimSessionDream(dir, "s1", {
    taskType: "profile",
    ownerId: "profile-owner",
    targetTurn: 25,
    now: 1000,
    leaseTtlMs: 100,
  }), { status: "claimed", targetTurn: 25 });
  assert.equal(getSessionState(dir, "s1", "memory").dreamLease.ownerId, "memory-owner");
  assert.equal(getSessionState(dir, "s1", "profile").dreamLease.ownerId, "profile-owner");

  assert.deepEqual(stateModule.claimSessionDream(dir, "s1", {
    taskType: "profile",
    ownerId: "blocked-profile",
    targetTurn: 30,
    now: 1010,
    leaseTtlMs: 100,
  }), { status: "blocked", targetTurn: 25, pendingTarget: 30 });
  assert.deepEqual(stateModule.completeSessionDream(dir, "s1", {
    taskType: "profile",
    ownerId: "profile-owner",
    targetTurn: 25,
    dreamId: "p25",
    dreamStatus: "queued",
    dreamLastError: "",
    now: 1020,
  }), { status: "continued", lastDreamTurn: 25, targetTurn: 30 });
  assert.equal(getSessionState(dir, "s1", "profile").dreamLease.targetTurn, 30);
  assert.equal(getSessionState(dir, "s1", "memory").dreamLease.targetTurn, 20);
});

test("legacy flat session state migrates losslessly to dreams.memory on the next write", (t) => {
  const dir = tmp();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "session-state.json");
  const epoch = "00000000-0000-4000-8000-000000000001";
  writePrivateStateFixture(file, JSON.stringify({
    s1: {
      completedTurns: 20,
      lastDreamTurn: 10,
      dreamId: "legacy-memory",
      dreamStatus: "running",
      dreamLastError: "",
      dreamLease: {
        taskType: "memory",
        ownerId: "legacy-owner",
        targetTurn: 15,
        claimedAt: 1000,
      },
      dreamPendingTargets: { memory: 20 },
      legacyTranscriptEpoch: epoch,
      pendingLegacyReset: { legacyTranscriptEpoch: epoch, cursor: 40 },
    },
  }));

  assert.equal(getSessionState(dir, "s1").dreamId, "legacy-memory");
  assert.deepEqual(getSessionState(dir, "s1").dreamPendingTargets, { memory: 20 });
  updateSessionState(dir, "s1", {
    lastDreamTurn: 5,
    dreamId: "skill-5",
  }, "skill");

  const persisted = JSON.parse(fs.readFileSync(file, "utf8")).s1;
  assert.equal(Object.hasOwn(persisted, "lastDreamTurn"), false);
  assert.equal(persisted.legacyTranscriptEpoch, epoch);
  assert.deepEqual(persisted.pendingLegacyReset, { legacyTranscriptEpoch: epoch, cursor: 40 });
  assert.deepEqual(persisted.dreams.memory, {
    lastDreamTurn: 10,
    dreamId: "legacy-memory",
    dreamStatus: "running",
    dreamLastError: "",
    dreamLease: {
      taskType: "memory",
      ownerId: "legacy-owner",
      targetTurn: 15,
      claimedAt: 1000,
    },
    pendingTarget: 20,
  });
  assert.deepEqual(persisted.dreams.skill, {
    lastDreamTurn: 5,
    dreamId: "skill-5",
  });
});

test("legacy transcript rebases invalidate and clear every Dream task type", (t) => {
  const dir = tmp();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  setCursor(dir, "s1", 60);
  updateSessionState(dir, "s1", { completedTurns: 30, lastDreamTurn: 20 }, "memory");
  updateSessionState(dir, "s1", { lastDreamTurn: 10, dreamId: "skill-old" }, "skill");
  assert.equal(stateModule.claimSessionDream(dir, "s1", {
    taskType: "profile",
    ownerId: "profile-old",
    targetTurn: 30,
    now: 1000,
    leaseTtlMs: 100,
  }).status, "claimed");
  const snapshot = stateModule.getLegacyWritebackSnapshot(dir, "s1");
  const reset = stateModule.rebaseLegacySessionDreamProgress(dir, "s1", {
    taskType: "skill",
    completedTurns: 2,
    expectedLegacyTranscriptEpoch: snapshot.legacyTranscriptEpoch,
    expectedCursor: snapshot.cursor,
    resetCursor: 4,
  });

  assert.equal(reset.status, "rebased");
  for (const taskType of ["memory", "profile", "skill"]) {
    assert.deepEqual(getSessionState(dir, "s1", taskType), {
      completedTurns: 2,
      lastDreamTurn: 0,
    });
  }
  assert.deepEqual(stateModule.completeSessionDream(dir, "s1", {
    taskType: "profile",
    ownerId: "profile-old",
    targetTurn: 30,
    dreamId: "late-profile",
    now: 1010,
  }), { status: "lost" });
});

test("per-type Dream state rejects unknown keys and accessor patches fail closed", (t) => {
  const dir = tmp();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "session-state.json");
  writePrivateStateFixture(
    file,
    '{"s1":{"completedTurns":20,"dreams":{"__proto__":{"lastDreamTurn":1}}}}',
  );
  assert.throws(() => getSessionState(dir, "s1"), /Dream task type|dreams/i);

  writePrivateStateFixture(file, JSON.stringify({ s1: { completedTurns: 20, dreams: {} } }));
  let accessed = false;
  const patch = { lastDreamTurn: 10 };
  Object.defineProperty(patch, "dreamStatus", {
    enumerable: true,
    get() {
      accessed = true;
      return "queued";
    },
  });
  assert.throws(
    () => updateSessionState(dir, "s1", patch, "skill"),
    /data property/i,
  );
  assert.equal(accessed, false);
  assert.throws(() => getSessionState(dir, "s1", "__proto__"), /Dream task type/i);
});

test("Dream status and error fields are strict, bounded, and owner-committed", (t) => {
  const dir = tmp();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  updateSessionState(dir, "s1", { completedTurns: 20 });
  const file = path.join(dir, "session-state.json");
  for (const dreamStatus of [
    "queued",
    "running",
    "planning",
    "applying",
    "completed",
    "completed_with_failures",
    "failed",
    "cancelled",
  ]) {
    assert.equal(
      updateSessionState(dir, "s1", { dreamStatus }).dreamStatus,
      dreamStatus,
    );
  }
  const afterStatuses = fs.readFileSync(file, "utf8");
  assert.throws(
    () => updateSessionState(dir, "s1", { dreamStatus: "unknown" }),
    /Dream status/i,
  );
  assert.throws(
    () => updateSessionState(dir, "s1", { dreamLastError: "secret raw error" }),
    /Dream last error.*category/i,
  );
  assert.throws(
    () => updateSessionState(dir, "s1", { dreamLastError: "中".repeat(700) }),
    /Dream last error.*category/i,
  );
  assert.equal(fs.readFileSync(file, "utf8"), afterStatuses);

  stateModule.claimSessionDream(dir, "s1", {
    taskType: "memory",
    ownerId: "owner-new",
    targetTurn: 20,
    now: 1000,
    leaseTtlMs: 100,
  });
  assert.deepEqual(stateModule.failSessionDream(dir, "s1", {
    taskType: "memory",
    ownerId: "owner-stale",
    targetTurn: 20,
    dreamLastError: "network",
  }), { status: "lost" });
  assert.equal(getSessionState(dir, "s1").dreamStatus, "cancelled");
  assert.deepEqual(stateModule.failSessionDream(dir, "s1", {
    taskType: "memory",
    ownerId: "owner-new",
    targetTurn: 20,
    dreamLastError: "timeout",
  }), { status: "failed", pendingTarget: 20 });
  assert.equal(getSessionState(dir, "s1").dreamStatus, "failed");
  assert.equal(getSessionState(dir, "s1").dreamLastError, "timeout");
  assert.equal(getSessionState(dir, "s1").lastDreamTurn, 0);
});

test("safe completed-turn advances are atomic, monotonic, and reject invalid snapshots", (t) => {
  const dir = tmp();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const advance = stateModule.advanceSessionCompletedTurns;
  assert.equal(typeof advance, "function");

  updateSessionState(dir, "s1", { completedTurns: 5, lastDreamTurn: 4 });
  assert.deepEqual(advance(dir, "s1", 2), {
    completedTurns: 5,
    lastDreamTurn: 4,
  });
  assert.deepEqual(advance(dir, "s1", 8), {
    completedTurns: 8,
    lastDreamTurn: 4,
  });
  assert.deepEqual(advance(dir, "s1", Number.MAX_SAFE_INTEGER), {
    completedTurns: Number.MAX_SAFE_INTEGER,
    lastDreamTurn: 4,
  });

  const file = path.join(dir, "session-state.json");
  const before = fs.readFileSync(file, "utf8");
  for (const invalid of [-1, 1.5, "9", Number.NaN, Number.POSITIVE_INFINITY,
    Number.MAX_SAFE_INTEGER + 1]) {
    assert.throws(
      () => advance(dir, "s1", invalid),
      /completed turns.*non-negative safe integer/i,
    );
    assert.equal(fs.readFileSync(file, "utf8"), before);
  }

  // Legacy transcript reset semantics remain an explicit non-monotonic patch.
  assert.equal(updateSessionState(dir, "s1", { completedTurns: 3 }).completedTurns, 3);
});

test("explicit Dream progress rebases discard old coordinates and invalidate the old owner", (t) => {
  const dir = tmp();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const rebase = stateModule.rebaseLegacySessionDreamProgress;
  assert.equal(typeof rebase, "function");

  updateSessionState(dir, "s1", {
    completedTurns: 21,
    lastDreamTurn: 10,
    dreamId: "old-dream",
  });
  assert.deepEqual(stateModule.claimSessionDream(dir, "s1", {
    taskType: "memory",
    ownerId: "old-owner",
    targetTurn: 20,
    now: 1000,
    leaseTtlMs: 100,
  }), { status: "claimed", targetTurn: 20 });
  assert.deepEqual(stateModule.claimSessionDream(dir, "s1", {
    taskType: "memory",
    ownerId: "blocked-owner",
    targetTurn: 21,
    now: 1010,
    leaseTtlMs: 100,
  }), { status: "blocked", targetTurn: 20, pendingTarget: 21 });

  const snapshot = stateModule.getLegacyWritebackSnapshot(dir, "s1");
  const rebased = rebase(dir, "s1", {
    taskType: "memory",
    completedTurns: 2,
    expectedLegacyTranscriptEpoch: snapshot.legacyTranscriptEpoch,
    expectedCursor: snapshot.cursor,
    resetCursor: 4,
  });
  assert.equal(rebased.status, "rebased");
  assert.match(rebased.legacyTranscriptEpoch, UUID_V4);
  assert.deepEqual(stateModule.finalizeLegacySessionReset(dir, "s1", {
    legacyTranscriptEpoch: rebased.legacyTranscriptEpoch,
  }), { status: "finalized", cursor: 4 });
  assert.deepEqual(getSessionState(dir, "s1"), {
    completedTurns: 2,
    lastDreamTurn: 0,
  });
  assert.deepEqual(stateModule.claimLegacySessionDream(dir, "s1", {
    taskType: "memory",
    ownerId: "stale-legacy-owner",
    targetTurn: 2,
    now: 1015,
    leaseTtlMs: 100,
    legacyTranscriptEpoch: null,
  }), { status: "stale" });
  assert.deepEqual(stateModule.completeSessionDream(dir, "s1", {
    taskType: "memory",
    ownerId: "old-owner",
    targetTurn: 20,
    dreamId: "late-old-dream",
    now: 1020,
  }), { status: "lost" });
  assert.deepEqual(getSessionState(dir, "s1"), {
    completedTurns: 2,
    lastDreamTurn: 0,
  });
});

test("Dream progress rebases preserve special session keys and reject invalid counts atomically", (t) => {
  const dir = tmp();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const rebase = stateModule.rebaseLegacySessionDreamProgress;
  assert.equal(typeof rebase, "function");

  for (const sessionId of ["__proto__", "constructor", "toString"]) {
    updateSessionState(dir, sessionId, {
      completedTurns: 3,
      lastDreamTurn: 2,
      dreamId: `old-${sessionId}`,
    });
    const snapshot = stateModule.getLegacyWritebackSnapshot(dir, sessionId);
    const rebased = rebase(dir, sessionId, {
      taskType: "memory",
      completedTurns: 1,
      expectedLegacyTranscriptEpoch: snapshot.legacyTranscriptEpoch,
      expectedCursor: snapshot.cursor,
      resetCursor: 1,
    });
    assert.equal(rebased.status, "rebased");
    assert.match(rebased.legacyTranscriptEpoch, UUID_V4);
    assert.deepEqual(getSessionState(dir, sessionId), {
      completedTurns: 1,
      lastDreamTurn: 0,
    });
    assert.deepEqual(stateModule.checkpointLegacyWritebackCursor(dir, sessionId, {
      legacyTranscriptEpoch: null,
      cursor: 9,
    }), { status: "stale" });
    assert.deepEqual(stateModule.commitLegacySessionCompletedTurns(dir, sessionId, {
      legacyTranscriptEpoch: null,
      completedTurns: 9,
    }), { status: "stale" });
    assert.deepEqual(stateModule.finalizeLegacySessionReset(dir, sessionId, {
      legacyTranscriptEpoch: rebased.legacyTranscriptEpoch,
    }), { status: "finalized", cursor: 1 });
    assert.equal(getCursor(dir, sessionId), 1);
    assert.deepEqual(rebase(dir, sessionId, {
      taskType: "memory",
      completedTurns: 0,
      expectedLegacyTranscriptEpoch: snapshot.legacyTranscriptEpoch,
      expectedCursor: snapshot.cursor,
      resetCursor: 0,
    }), { status: "stale" });
    assert.equal(getCursor(dir, sessionId), 1);
    assert.deepEqual(getSessionState(dir, sessionId), {
      completedTurns: 1,
      lastDreamTurn: 0,
    });
  }

  const file = path.join(dir, "session-state.json");
  const before = fs.readFileSync(file, "utf8");
  const current = stateModule.getLegacyWritebackSnapshot(dir, "__proto__");
  for (const completedTurns of [
    -1,
    1.5,
    "2",
    Number.NaN,
    Number.POSITIVE_INFINITY,
    Number.MAX_SAFE_INTEGER + 1,
  ]) {
    assert.throws(
      () => rebase(dir, "__proto__", {
        taskType: "memory",
        completedTurns,
        expectedLegacyTranscriptEpoch: current.legacyTranscriptEpoch,
        expectedCursor: current.cursor,
        resetCursor: current.cursor,
      }),
      /completed turns.*non-negative safe integer/i,
    );
    assert.equal(fs.readFileSync(file, "utf8"), before);
  }
  assert.throws(
    () => rebase(dir, "__proto__", {
      taskType: "unknown",
      completedTurns: 1,
      expectedLegacyTranscriptEpoch: current.legacyTranscriptEpoch,
      expectedCursor: current.cursor,
      resetCursor: current.cursor,
    }),
    /Dream task type/i,
  );
  assert.equal(fs.readFileSync(file, "utf8"), before);

  for (const expectedLegacyTranscriptEpoch of ["not-a-uuid", 42]) {
    assert.throws(
      () => rebase(dir, "__proto__", {
        taskType: "memory",
        completedTurns: 1,
        expectedLegacyTranscriptEpoch,
        expectedCursor: current.cursor,
        resetCursor: current.cursor,
      }),
      /legacy transcript epoch.*UUID or null/i,
    );
    assert.equal(fs.readFileSync(file, "utf8"), before);
    assert.equal(getCursor(dir, "__proto__"), current.cursor);
  }
  for (const expectedCursor of [-1, 1.5, "1", Number.MAX_SAFE_INTEGER + 1]) {
    assert.throws(
      () => rebase(dir, "__proto__", {
        taskType: "memory",
        completedTurns: 1,
        expectedLegacyTranscriptEpoch: current.legacyTranscriptEpoch,
        expectedCursor,
        resetCursor: current.cursor,
      }),
      /cursor.*non-negative safe integer/i,
    );
    assert.equal(fs.readFileSync(file, "utf8"), before);
    assert.equal(getCursor(dir, "__proto__"), current.cursor);
  }
  for (const resetCursor of [-1, 1.5, "1", Number.MAX_SAFE_INTEGER + 1]) {
    assert.throws(
      () => rebase(dir, "__proto__", {
        taskType: "memory",
        completedTurns: 1,
        expectedLegacyTranscriptEpoch: current.legacyTranscriptEpoch,
        expectedCursor: current.cursor,
        resetCursor,
      }),
      /reset cursor.*non-negative safe integer/i,
    );
    assert.equal(fs.readFileSync(file, "utf8"), before);
    assert.equal(getCursor(dir, "__proto__"), current.cursor);
  }

  const persisted = JSON.parse(before);
  for (const sessionId of ["__proto__", "constructor", "toString"]) {
    assert.equal(Object.hasOwn(persisted, sessionId), true);
  }
});

test("legacy reset recovery replays a cursor written before marker cleanup", (t) => {
  const dir = tmp();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  setCursor(dir, "s1", 40);
  updateSessionState(dir, "s1", { completedTurns: 20, lastDreamTurn: 20, dreamId: "old" });
  const snapshot = stateModule.getLegacyWritebackSnapshot(dir, "s1");
  const reset = stateModule.rebaseLegacySessionDreamProgress(dir, "s1", {
    taskType: "memory",
    completedTurns: 2,
    expectedLegacyTranscriptEpoch: snapshot.legacyTranscriptEpoch,
    expectedCursor: snapshot.cursor,
    resetCursor: 4,
  });
  const sessionFile = path.join(dir, "session-state.json");
  const originalRenameSync = fs.renameSync;
  let cleanupFailed = false;
  try {
    fs.renameSync = function failMarkerCleanup(source, target) {
      if (!cleanupFailed && path.basename(String(target)) === path.basename(sessionFile)) {
        cleanupFailed = true;
        throw new Error("simulated marker cleanup crash");
      }
      return originalRenameSync.call(this, source, target);
    };
    assert.throws(
      () => stateModule.finalizeLegacySessionReset(dir, "s1", {
        legacyTranscriptEpoch: reset.legacyTranscriptEpoch,
      }),
      /simulated marker cleanup crash/,
    );
  } finally {
    fs.renameSync = originalRenameSync;
  }

  assert.equal(cleanupFailed, true);
  assert.equal(getCursor(dir, "s1"), 4);
  assert.deepEqual(JSON.parse(fs.readFileSync(sessionFile, "utf8")).s1.pendingLegacyReset, {
    legacyTranscriptEpoch: reset.legacyTranscriptEpoch,
    cursor: 4,
  });
  assert.deepEqual(stateModule.recoverLegacySessionReset(dir, "s1"), {
    status: "recovered",
    cursor: 4,
    legacyTranscriptEpoch: reset.legacyTranscriptEpoch,
  });
  assert.equal(Object.hasOwn(
    JSON.parse(fs.readFileSync(sessionFile, "utf8")).s1,
    "pendingLegacyReset",
  ), false);
  assert.deepEqual(stateModule.recoverLegacySessionReset(dir, "s1"), {
    status: "ready",
    cursor: 4,
    legacyTranscriptEpoch: reset.legacyTranscriptEpoch,
  });
});

test("legacy reset recovery retains its marker when the cursor write fails", (t) => {
  const dir = tmp();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  setCursor(dir, "s1", 40);
  updateSessionState(dir, "s1", { completedTurns: 20 });
  const snapshot = stateModule.getLegacyWritebackSnapshot(dir, "s1");
  const reset = stateModule.rebaseLegacySessionDreamProgress(dir, "s1", {
    taskType: "memory",
    completedTurns: 2,
    expectedLegacyTranscriptEpoch: snapshot.legacyTranscriptEpoch,
    expectedCursor: snapshot.cursor,
    resetCursor: 4,
  });
  const cursorFile = path.join(dir, "writeback-state.json");
  const sessionFile = path.join(dir, "session-state.json");
  const originalRenameSync = fs.renameSync;
  let cursorFailed = false;
  try {
    fs.renameSync = function failCursorWrite(source, target) {
      if (!cursorFailed && path.basename(String(target)) === path.basename(cursorFile)) {
        cursorFailed = true;
        throw new Error("simulated cursor write crash");
      }
      return originalRenameSync.call(this, source, target);
    };
    assert.throws(
      () => stateModule.finalizeLegacySessionReset(dir, "s1", {
        legacyTranscriptEpoch: reset.legacyTranscriptEpoch,
      }),
      /simulated cursor write crash/,
    );
  } finally {
    fs.renameSync = originalRenameSync;
  }

  assert.equal(cursorFailed, true);
  assert.equal(getCursor(dir, "s1"), 40);
  assert.deepEqual(JSON.parse(fs.readFileSync(sessionFile, "utf8")).s1.pendingLegacyReset, {
    legacyTranscriptEpoch: reset.legacyTranscriptEpoch,
    cursor: 4,
  });
  assert.equal(stateModule.recoverLegacySessionReset(dir, "s1").status, "recovered");
  assert.equal(getCursor(dir, "s1"), 4);
});

test("legacy reset finalizers cannot overwrite a newer marker for a special session key", (t) => {
  const dir = tmp();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const sessionId = "__proto__";
  setCursor(dir, sessionId, 40);
  updateSessionState(dir, sessionId, { completedTurns: 20 });
  const firstSnapshot = stateModule.getLegacyWritebackSnapshot(dir, sessionId);
  const first = stateModule.rebaseLegacySessionDreamProgress(dir, sessionId, {
    taskType: "memory",
    completedTurns: 2,
    expectedLegacyTranscriptEpoch: firstSnapshot.legacyTranscriptEpoch,
    expectedCursor: firstSnapshot.cursor,
    resetCursor: 4,
  });
  assert.equal(stateModule.finalizeLegacySessionReset(dir, sessionId, {
    legacyTranscriptEpoch: first.legacyTranscriptEpoch,
  }).status, "finalized");

  const secondSnapshot = stateModule.getLegacyWritebackSnapshot(dir, sessionId);
  const second = stateModule.rebaseLegacySessionDreamProgress(dir, sessionId, {
    taskType: "memory",
    completedTurns: 1,
    expectedLegacyTranscriptEpoch: secondSnapshot.legacyTranscriptEpoch,
    expectedCursor: secondSnapshot.cursor,
    resetCursor: 2,
  });
  assert.deepEqual(stateModule.finalizeLegacySessionReset(dir, sessionId, {
    legacyTranscriptEpoch: first.legacyTranscriptEpoch,
  }), { status: "stale" });
  assert.equal(getCursor(dir, sessionId), 4);
  assert.deepEqual(
    JSON.parse(fs.readFileSync(path.join(dir, "session-state.json"), "utf8"))[sessionId]
      .pendingLegacyReset,
    { legacyTranscriptEpoch: second.legacyTranscriptEpoch, cursor: 2 },
  );
  assert.deepEqual(stateModule.finalizeLegacySessionReset(dir, sessionId, {
    legacyTranscriptEpoch: second.legacyTranscriptEpoch,
  }), { status: "finalized", cursor: 2 });
  assert.equal(getCursor(dir, sessionId), 2);
});

test("persisted pending legacy reset markers are strict, bounded, and epoch-owned", (t) => {
  const dir = tmp();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "session-state.json");
  const epoch = "00000000-0000-4000-8000-000000000001";
  const otherEpoch = "00000000-0000-4000-8000-000000000002";
  for (const pendingLegacyReset of [
    { legacyTranscriptEpoch: epoch, cursor: -1 },
    { legacyTranscriptEpoch: epoch, cursor: Number.MAX_SAFE_INTEGER + 1 },
    { legacyTranscriptEpoch: "invalid", cursor: 4 },
    { legacyTranscriptEpoch: otherEpoch, cursor: 4 },
    { legacyTranscriptEpoch: epoch, cursor: 4, extra: true },
  ]) {
    writePrivateStateFixture(file, JSON.stringify({
      s1: {
        completedTurns: 2,
        lastDreamTurn: 0,
        legacyTranscriptEpoch: epoch,
        pendingLegacyReset,
      },
    }));
    assert.throws(
      () => getSessionState(dir, "s1"),
      /pending legacy reset|legacy transcript epoch|cursor/i,
    );
  }
});

test("session Dream leases are atomic, expirable, retryable, and owner-committed", (t) => {
  const dir = tmp();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const claim = stateModule.claimSessionDream;
  const release = stateModule.releaseSessionDream;
  const complete = stateModule.completeSessionDream;
  assert.equal(typeof claim, "function");
  assert.equal(typeof release, "function");
  assert.equal(typeof complete, "function");

  updateSessionState(dir, "s1", { completedTurns: 20 });
  assert.deepEqual(claim(dir, "s1", {
    taskType: "memory",
    ownerId: "owner-1",
    targetTurn: 20,
    now: 1000,
    leaseTtlMs: 100,
  }), { status: "claimed", targetTurn: 20 });
  assert.deepEqual(getSessionState(dir, "s1").dreamLease, {
    taskType: "memory",
    ownerId: "owner-1",
    targetTurn: 20,
    claimedAt: 1000,
  });
  assert.deepEqual(claim(dir, "s1", {
    taskType: "memory",
    ownerId: "owner-2",
    targetTurn: 20,
    now: 1099,
    leaseTtlMs: 100,
  }), { status: "blocked", targetTurn: 20 });
  assert.deepEqual(claim(dir, "s1", {
    taskType: "memory",
    ownerId: "owner-2",
    targetTurn: 20,
    now: 1100,
    leaseTtlMs: 100,
  }), { status: "claimed", targetTurn: 20 });

  assert.deepEqual(complete(dir, "s1", {
    taskType: "memory",
    ownerId: "owner-1",
    targetTurn: 20,
    dreamId: "stale-dream",
    now: 1160,
  }), { status: "lost" });
  assert.deepEqual(complete(dir, "s1", {
    taskType: "memory",
    ownerId: "owner-2",
    targetTurn: 20,
    dreamId: "d20",
    now: 1160,
  }), { status: "committed", lastDreamTurn: 20 });
  assert.deepEqual(getSessionState(dir, "s1"), {
    completedTurns: 20,
    lastDreamTurn: 20,
    dreamId: "d20",
  });
  assert.deepEqual(claim(dir, "s1", {
    taskType: "memory",
    ownerId: "owner-3",
    targetTurn: 20,
    now: 1200,
    leaseTtlMs: 100,
  }), { status: "complete", targetTurn: 20 });

  updateSessionState(dir, "s1", { completedTurns: 40 });
  assert.deepEqual(claim(dir, "s1", {
    taskType: "memory",
    ownerId: "owner-3",
    targetTurn: 40,
    now: 1300,
    leaseTtlMs: 100,
  }), { status: "claimed", targetTurn: 40 });
  assert.deepEqual(release(dir, "s1", {
    taskType: "memory",
    ownerId: "wrong-owner",
    targetTurn: 40,
  }), { status: "lost" });
  assert.deepEqual(release(dir, "s1", {
    taskType: "memory",
    ownerId: "owner-3",
    targetTurn: 40,
  }), { status: "released", pendingTarget: 40 });
  assert.equal(getSessionState(dir, "s1").lastDreamTurn, 20);
  assert.equal(Object.hasOwn(getSessionState(dir, "s1"), "dreamLease"), false);
  assert.deepEqual(getSessionState(dir, "s1").dreamPendingTargets, { memory: 40 });
});

test("higher Dream targets coalesce, transfer to the owner, and survive release", (t) => {
  const dir = tmp();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  updateSessionState(dir, "s1", { completedTurns: 41, lastDreamTurn: 20 });

  assert.deepEqual(stateModule.claimSessionDream(dir, "s1", {
    taskType: "memory",
    ownerId: "owner-39",
    targetTurn: 39,
    now: 1000,
    leaseTtlMs: 100,
  }), { status: "claimed", targetTurn: 39 });
  assert.deepEqual(stateModule.claimSessionDream(dir, "s1", {
    taskType: "memory",
    ownerId: "blocked-40",
    targetTurn: 40,
    now: 1010,
    leaseTtlMs: 100,
  }), { status: "blocked", targetTurn: 39, pendingTarget: 40 });
  assert.deepEqual(stateModule.claimSessionDream(dir, "s1", {
    taskType: "memory",
    ownerId: "blocked-41",
    targetTurn: 41,
    now: 1020,
    leaseTtlMs: 100,
  }), { status: "blocked", targetTurn: 39, pendingTarget: 41 });
  assert.deepEqual(stateModule.claimSessionDream(dir, "s1", {
    taskType: "memory",
    ownerId: "blocked-lower",
    targetTurn: 40,
    now: 1030,
    leaseTtlMs: 100,
  }), { status: "blocked", targetTurn: 39, pendingTarget: 41 });
  assert.deepEqual(getSessionState(dir, "s1").dreamPendingTargets, { memory: 41 });

  assert.deepEqual(stateModule.completeSessionDream(dir, "s1", {
    taskType: "memory",
    ownerId: "owner-39",
    targetTurn: 39,
    dreamId: "d39",
    now: 1040,
  }), { status: "continued", lastDreamTurn: 39, targetTurn: 41 });
  assert.deepEqual(getSessionState(dir, "s1").dreamLease, {
    taskType: "memory",
    ownerId: "owner-39",
    targetTurn: 41,
    claimedAt: 1040,
  });
  assert.equal(Object.hasOwn(getSessionState(dir, "s1"), "dreamPendingTargets"), false);

  assert.deepEqual(stateModule.renewSessionDream(dir, "s1", {
    taskType: "memory",
    ownerId: "stale-owner",
    targetTurn: 41,
    now: 1050,
  }), { status: "lost" });
  assert.deepEqual(stateModule.renewSessionDream(dir, "s1", {
    taskType: "memory",
    ownerId: "owner-39",
    targetTurn: 41,
    now: 1050,
  }), { status: "renewed" });
  assert.equal(getSessionState(dir, "s1").dreamLease.claimedAt, 1050);

  assert.deepEqual(stateModule.releaseSessionDream(dir, "s1", {
    taskType: "memory",
    ownerId: "owner-39",
    targetTurn: 41,
  }), { status: "released", pendingTarget: 41 });
  assert.deepEqual(getSessionState(dir, "s1").dreamPendingTargets, { memory: 41 });
  assert.deepEqual(stateModule.claimSessionDream(dir, "s1", {
    taskType: "memory",
    ownerId: "owner-41",
    targetTurn: 40,
    now: 1060,
    leaseTtlMs: 100,
  }), { status: "claimed", targetTurn: 41 });
  assert.deepEqual(stateModule.completeSessionDream(dir, "s1", {
    taskType: "memory",
    ownerId: "owner-39",
    targetTurn: 41,
    dreamId: "stale",
    now: 1070,
  }), { status: "lost" });
  assert.deepEqual(stateModule.completeSessionDream(dir, "s1", {
    taskType: "memory",
    ownerId: "owner-41",
    targetTurn: 41,
    dreamId: "d41",
    now: 1070,
  }), { status: "committed", lastDreamTurn: 41 });
  assert.deepEqual(getSessionState(dir, "s1"), {
    completedTurns: 41,
    lastDreamTurn: 41,
    dreamId: "d41",
  });
});

test("session Dream lease arguments and persisted schema are strict and atomic", (t) => {
  const dir = tmp();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  updateSessionState(dir, "s1", { completedTurns: 20 });
  const file = path.join(dir, "session-state.json");
  const before = fs.readFileSync(file, "utf8");
  for (const options of [
    { taskType: "unknown", ownerId: "owner", targetTurn: 20, now: 1, leaseTtlMs: 10 },
    { taskType: "memory", ownerId: "", targetTurn: 20, now: 1, leaseTtlMs: 10 },
    { taskType: "memory", ownerId: "owner", targetTurn: 21, now: 1, leaseTtlMs: 10 },
    { taskType: "memory", ownerId: "owner", targetTurn: 20.5, now: 1, leaseTtlMs: 10 },
    { taskType: "memory", ownerId: "owner", targetTurn: 20, now: -1, leaseTtlMs: 10 },
    { taskType: "memory", ownerId: "owner", targetTurn: 20, now: 1, leaseTtlMs: 0 },
  ]) {
    assert.throws(() => stateModule.claimSessionDream(dir, "s1", options), /Dream|lease|target/i);
    assert.equal(fs.readFileSync(file, "utf8"), before);
  }

  const persisted = JSON.parse(before);
  persisted.s1.dreams.memory = {
    lastDreamTurn: 0,
    dreamLease: {
      taskType: "memory",
      ownerId: "owner",
      targetTurn: 20,
      claimedAt: 1,
      extra: true,
    },
  };
  writePrivateStateFixture(file, JSON.stringify(persisted));
  assert.throws(() => getSessionState(dir, "s1"), /Dream lease/i);
});

test("persisted Dream pending targets reject unsafe, future, and unknown task keys", (t) => {
  const dir = tmp();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  updateSessionState(dir, "s1", { completedTurns: 20 });
  const file = path.join(dir, "session-state.json");
  const before = fs.readFileSync(file, "utf8");
  const invalidTargets = [
    { memory: Number.MAX_SAFE_INTEGER + 1 },
    { memory: 21 },
    { memory: 20, profile: 20 },
    JSON.parse('{"__proto__":20}'),
    { constructor: 20 },
    { toString: 20 },
  ];

  for (const dreamPendingTargets of invalidTargets) {
    assert.throws(
      () => updateSessionState(dir, "s1", { dreamPendingTargets }),
      /Dream pending|Dream target|completed turns/i,
    );
    assert.equal(fs.readFileSync(file, "utf8"), before);
  }
});

test("separate keys do not collide", () => {
  const dir = tmp();
  setCursor(dir, "s1", 1);
  setCursor(dir, "s2", 2);
  assert.equal(getCursor(dir, "s1"), 1);
  assert.equal(getCursor(dir, "s2"), 2);
});

test("cursor, Dream, and session maps preserve prototype-named own keys", (t) => {
  const dir = tmp();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const keys = ["__proto__", "constructor", "toString"];

  for (let index = 0; index < keys.length; index += 1) {
    const key = keys[index];
    const turn = index + 1;
    assert.equal(getDreamWatermark(dir, key), null);
    setCursor(dir, key, turn);
    setDreamWatermark(dir, key, { lastRunAt: turn, dreamId: `legacy-${turn}` });
    updateSessionState(dir, key, { completedTurns: turn });
    stateModule.advanceSessionCompletedTurns(dir, key, turn + 1);
    assert.deepEqual(stateModule.claimSessionDream(dir, key, {
      taskType: "memory",
      ownerId: `owner-${turn}`,
      targetTurn: turn + 1,
      now: 1000 + turn,
      leaseTtlMs: 100,
    }), { status: "claimed", targetTurn: turn + 1 });
    assert.deepEqual(stateModule.completeSessionDream(dir, key, {
      taskType: "memory",
      ownerId: `owner-${turn}`,
      targetTurn: turn + 1,
      dreamId: `dream-${turn}`,
      now: 1100 + turn,
    }), { status: "committed", lastDreamTurn: turn + 1 });

    assert.equal(getCursor(dir, key), turn);
    assert.deepEqual(getDreamWatermark(dir, key), {
      lastRunAt: turn,
      dreamId: `legacy-${turn}`,
    });
    assert.deepEqual(getSessionState(dir, key), {
      completedTurns: turn + 1,
      lastDreamTurn: turn + 1,
      dreamId: `dream-${turn}`,
    });
  }

  for (const filename of ["writeback-state.json", "dream-state.json", "session-state.json"]) {
    const persisted = JSON.parse(fs.readFileSync(path.join(dir, filename), "utf8"));
    for (const key of keys) assert.equal(Object.hasOwn(persisted, key), true);
  }
  assert.equal(Object.prototype.completedTurns, undefined);
  assert.equal(Object.prototype.lastRunAt, undefined);
});

test("recovers a stale state lock left by a terminated process", () => {
  const dir = tmp();
  const lock = path.join(dir, ".state.lock");
  fs.mkdirSync(lock, { mode: 0o700 });
  if (process.platform !== "win32") fs.chmodSync(lock, 0o700);
  const stale = new Date(Date.now() - 60000);
  fs.utimesSync(lock, stale, stale);

  setCursor(dir, "s1", 1);

  assert.equal(getCursor(dir, "s1"), 1);
  assert.equal(fs.existsSync(lock), false);
});

test("recovers a same-owner empty stale 0755 legacy state lock", {
  skip: process.platform === "win32",
}, (t) => {
  const dir = tmp();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const lock = path.join(dir, ".state.lock");
  fs.mkdirSync(lock, { mode: 0o755 });
  fs.chmodSync(lock, 0o755);
  const stale = new Date(Date.now() - 60000);
  fs.utimesSync(lock, stale, stale);
  let entered = false;

  withStateLock(dir, () => { entered = true; }, { waitMs: 100, staleMs: 30000 });

  assert.equal(entered, true);
  assert.equal(fs.existsSync(lock), false);
});

test("a live empty 0755 legacy lock waits while a nonempty one is invalid", {
  skip: process.platform === "win32",
}, (t) => {
  const liveDir = tmp();
  const nonemptyDir = tmp();
  t.after(() => {
    fs.rmSync(liveDir, { recursive: true, force: true });
    fs.rmSync(nonemptyDir, { recursive: true, force: true });
  });
  const liveLock = path.join(liveDir, ".state.lock");
  fs.mkdirSync(liveLock, { mode: 0o755 });
  fs.chmodSync(liveLock, 0o755);
  assert.throws(
    () => withStateLock(liveDir, () => assert.fail("must not enter"), {
      waitMs: 0,
      staleMs: 60000,
    }),
    /timed out acquiring state lock/i,
  );
  assert.equal(fs.statSync(liveLock).mode & 0o777, 0o755);

  const nonemptyLock = path.join(nonemptyDir, ".state.lock");
  fs.mkdirSync(nonemptyLock, { mode: 0o755 });
  fs.chmodSync(nonemptyLock, 0o755);
  fs.writeFileSync(path.join(nonemptyLock, "unexpected"), "canary", { mode: 0o600 });
  const stale = new Date(Date.now() - 60000);
  fs.utimesSync(nonemptyLock, stale, stale);
  assert.throws(
    () => withStateLock(nonemptyDir, () => assert.fail("must not enter"), {
      waitMs: 0,
      staleMs: 0,
    }),
    /invalid state lock/i,
  );
  assert.equal(fs.statSync(nonemptyLock).mode & 0o777, 0o755);
});

test("lock owner creation cannot follow a swapped lock-directory path", {
  skip: process.platform !== "linux",
}, (t) => {
  const root = tmp();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dir = path.join(root, "state");
  const outside = path.join(root, "outside-secret-canary");
  const lock = path.join(dir, ".state.lock");
  const displaced = path.join(dir, ".state.lock-original");
  const owner = path.join(lock, "owner.json");
  fs.mkdirSync(dir, { mode: 0o700 });
  fs.mkdirSync(outside, { mode: 0o700 });
  const originalOpenSync = fs.openSync;
  let swapped = false;
  fs.openSync = function swapBeforeOwnerOpen(target, flags, ...args) {
    if (!swapped && typeof target === "string" && path.basename(target) === "owner.json"
      && (flags & fs.constants.O_CREAT) !== 0
      && (flags & fs.constants.O_EXCL) !== 0) {
      swapped = true;
      fs.renameSync(lock, displaced);
      fs.symlinkSync(outside, lock);
    }
    return Reflect.apply(originalOpenSync, this, [target, flags, ...args]);
  };
  t.after(() => { fs.openSync = originalOpenSync; });
  let entered = false;

  assert.throws(
    () => withStateLock(dir, () => { entered = true; }, { waitMs: 0, staleMs: 0 }),
    /invalid state lock/i,
  );
  assert.equal(swapped, true);
  assert.equal(entered, false);
  assert.equal(fs.existsSync(path.join(outside, "owner.json")), false);
});

test("quarantine cleanup cannot follow a swapped quarantine path", {
  skip: process.platform !== "linux",
}, (t) => {
  const root = tmp();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dir = path.join(root, "state");
  const outside = path.join(root, "outside-secret-canary");
  fs.mkdirSync(dir, { mode: 0o700 });
  fs.mkdirSync(outside, { mode: 0o700 });
  const outsideOwner = path.join(outside, "owner.json");
  const canary = "outside-owner-secret-canary";
  fs.writeFileSync(outsideOwner, canary, { mode: 0o600 });
  const originalReaddirSync = fs.readdirSync;
  let entered = false;
  let swapped = false;
  fs.readdirSync = function swapBeforeQuarantineRead(target, ...args) {
    if (entered && !swapped) {
      const name = Reflect.apply(originalReaddirSync, fs, [dir])
        .find((entry) => entry.startsWith(".state.lock.released."));
      if (name) {
        swapped = true;
        const quarantine = path.join(dir, name);
        fs.renameSync(quarantine, `${quarantine}.original`);
        fs.symlinkSync(outside, quarantine);
      }
    }
    return Reflect.apply(originalReaddirSync, this, [target, ...args]);
  };
  t.after(() => { fs.readdirSync = originalReaddirSync; });

  let cleanupError;
  try {
    withStateLock(dir, () => { entered = true; });
  } catch (error) {
    cleanupError = error;
  }
  assert.equal(swapped, true);
  assert.equal(fs.readFileSync(outsideOwner, "utf8"), canary);
  assert.equal(cleanupError?.message, "invalid state lock");
});

test("withStateLock rejects thenable callbacks before releasing its held directory", (t) => {
  const dir = tmp();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  assert.throws(
    () => withStateLock(dir, () => Promise.resolve("escaped")),
    (error) => error.message === "state lock callback must be synchronous",
  );
  assert.equal(fs.existsSync(path.join(dir, ".state.lock")), false);

  let thenGetterTouched = false;
  const inheritedThenable = Object.create(Object.defineProperty({}, "then", {
    get() {
      thenGetterTouched = true;
      return () => {};
    },
  }));
  assert.throws(
    () => withStateLock(dir, (anchoredDir) => {
      assert.equal(Object.isFrozen(anchoredDir), true);
      assert.deepEqual(Reflect.ownKeys(anchoredDir), []);
      return inheritedThenable;
    }),
    (error) => error.message === "state lock callback must be synchronous",
  );
  assert.equal(thenGetterTouched, false);
  assert.equal(fs.existsSync(path.join(dir, ".state.lock")), false);
});

test("held directory handles expire when their lock callback returns", (t) => {
  const dir = tmp();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  let escapedHandle;

  withStateLock(dir, (anchoredDir) => { escapedHandle = anchoredDir; });

  assert.throws(
    () => stateModule.readPrivateBytesAt(escapedHandle, "session-state.json", 1024),
    (error) => error.message === "invalid local state directory",
  );
});

test("withStateLock rejects deeply inherited thenables without invoking their getter", (t) => {
  const dir = tmp();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  let thenGetterTouched = false;
  let deeplyInherited = Object.defineProperty({}, "then", {
    get() {
      thenGetterTouched = true;
      return () => {};
    },
  });
  for (let depth = 0; depth < 12; depth += 1) {
    deeplyInherited = Object.create(deeplyInherited);
  }

  assert.throws(
    () => withStateLock(dir, () => deeplyInherited),
    (error) => error.message === "state lock callback must be synchronous",
  );
  assert.equal(thenGetterTouched, false);
  assert.equal(fs.existsSync(path.join(dir, ".state.lock")), false);
});

test("withStateLock rejects dynamic Proxy thenables without invoking their get trap", (t) => {
  const dir = tmp();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  let thenGetTouched = false;
  const dynamicThenable = new Proxy({}, {
    get(target, property, receiver) {
      if (property === "then") {
        thenGetTouched = true;
        return () => {};
      }
      return Reflect.get(target, property, receiver);
    },
  });

  assert.throws(
    () => withStateLock(dir, () => dynamicThenable),
    (error) => error.message === "state lock callback must be synchronous",
  );
  assert.equal(thenGetTouched, false);
  assert.equal(fs.existsSync(path.join(dir, ".state.lock")), false);
});

test("state directory identity is verified after a throwing lock callback", {
  skip: process.platform !== "linux",
}, (t) => {
  const root = tmp();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dir = path.join(root, "state");
  const moved = path.join(root, "state-original");
  const outside = path.join(root, "outside-secret-canary");
  fs.mkdirSync(dir, { mode: 0o700 });
  fs.mkdirSync(outside, { mode: 0o700 });

  assert.throws(
    () => withStateLock(dir, () => {
      fs.renameSync(dir, moved);
      fs.symlinkSync(outside, dir);
      throw new Error("callback-secret-canary");
    }),
    (error) => error.message === "invalid local state directory"
      && !error.stack.includes("callback-secret-canary"),
  );
  assert.deepEqual(fs.readdirSync(outside), []);
});

test("a stale lock symlink is rejected without writing outside or entering", {
  skip: process.platform === "win32",
}, (t) => {
  const root = tmp();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dir = path.join(root, "state");
  const outside = path.join(root, "outside-secret-canary");
  fs.mkdirSync(dir, { mode: 0o700 });
  fs.mkdirSync(outside, { mode: 0o700 });
  fs.writeFileSync(path.join(outside, "canary"), "unchanged", { mode: 0o600 });
  const stale = new Date(Date.now() - 60000);
  fs.utimesSync(outside, stale, stale);
  fs.symlinkSync(outside, path.join(dir, ".state.lock"));
  let entered = false;

  assert.throws(
    () => withStateLock(dir, () => { entered = true; }, { waitMs: 0, staleMs: 0 }),
    /invalid state lock/i,
  );
  assert.equal(entered, false);
  assert.equal(fs.readFileSync(path.join(outside, "canary"), "utf8"), "unchanged");
  assert.equal(fs.existsSync(path.join(outside, "reclaim.json")), false);
  assert.equal(fs.lstatSync(path.join(dir, ".state.lock")).isSymbolicLink(), true);
});

test("unsafe lock owner files never enter or escape the lock directory", {
  skip: process.platform === "win32",
}, (t) => {
  for (const [name, prepare] of [
    ["symlink", (owner, canary) => fs.symlinkSync(canary, owner)],
    ["oversize", (owner) => fs.writeFileSync(owner, "x".repeat(5000), { mode: 0o600 })],
  ]) {
    const root = tmp();
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const dir = path.join(root, name);
    const lock = path.join(dir, ".state.lock");
    const canary = path.join(root, `${name}-owner-secret-canary`);
    fs.mkdirSync(dir, { mode: 0o700 });
    fs.mkdirSync(lock, { mode: 0o700 });
    fs.writeFileSync(canary, "unchanged", { mode: 0o600 });
    prepare(path.join(lock, "owner.json"), canary);
    const stale = new Date(Date.now() - 60000);
    fs.utimesSync(lock, stale, stale);
    let entered = false;

    assert.throws(
      () => withStateLock(dir, () => { entered = true; }, { waitMs: 0, staleMs: 0 }),
      /invalid state lock/i,
      name,
    );
    assert.equal(entered, false, name);
    assert.equal(fs.readFileSync(canary, "utf8"), "unchanged", name);
    assert.equal(fs.existsSync(path.join(lock, "reclaim.json")), false, name);
  }
});

test("a FIFO lock owner is rejected without blocking or entering", {
  skip: process.platform === "win32",
}, (t) => {
  const dir = tmp();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const lock = path.join(dir, ".state.lock");
  fs.mkdirSync(lock, { mode: 0o700 });
  fs.chmodSync(lock, 0o700);
  const owner = path.join(lock, "owner.json");
  const made = spawnSync("mkfifo", [owner]);
  assert.equal(made.status, 0, made.stderr?.toString());
  const moduleUrl = new URL("../src/core/state.mjs", import.meta.url).href;
  const child = spawnSync(process.execPath, ["--input-type=module", "-e", `
    import { withStateLock } from ${JSON.stringify(moduleUrl)};
    try {
      withStateLock(process.argv[1], () => process.exit(3), { waitMs: 0, staleMs: 0 });
    } catch (error) {
      if (error?.message === "invalid state lock") process.exit(0);
    }
    process.exit(2);
  `, dir], { encoding: "utf8", timeout: 1000 });
  assert.equal(child.status, 0, `signal=${child.signal} stderr=${child.stderr}`);
  assert.equal(fs.existsSync(path.join(lock, "reclaim.json")), false);
});

test("an existing non-private nonempty lock directory is rejected without mutation", {
  skip: process.platform === "win32",
}, (t) => {
  const dir = tmp();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const lock = path.join(dir, ".state.lock");
  fs.mkdirSync(lock, { mode: 0o755 });
  fs.chmodSync(lock, 0o755);
  fs.writeFileSync(path.join(lock, "unexpected"), "canary", { mode: 0o600 });
  assert.throws(
    () => withStateLock(dir, () => assert.fail("must not enter"), { waitMs: 0, staleMs: 0 }),
    /invalid state lock/i,
  );
  assert.equal(fs.statSync(lock).mode & 0o777, 0o755);
  assert.equal(fs.existsSync(path.join(lock, "reclaim.json")), false);
});

test("legacy released state permissions are hardened and preserved", {
  skip: process.platform === "win32",
}, (t) => {
  const dir = tmp();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.chmodSync(dir, 0o755);
  const fixtures = [
    ["writeback-state.json", { s1: 7 }, () => getCursor(dir, "s1")],
    ["dream-state.json", { s1: { lastRunAt: 3, dreamId: "d1" } }, () => getDreamWatermark(dir, "s1")],
    ["session-state.json", { s1: { completedTurns: 4, dreams: {} } }, () => getSessionState(dir, "s1")],
  ];
  for (const [filename, value] of fixtures) {
    fs.writeFileSync(path.join(dir, filename), JSON.stringify(value), { mode: 0o644 });
    fs.chmodSync(path.join(dir, filename), 0o644);
  }

  assert.equal(fixtures[0][2](), 7);
  assert.deepEqual(fixtures[1][2](), { lastRunAt: 3, dreamId: "d1" });
  assert.deepEqual(fixtures[2][2](), { completedTurns: 4, lastDreamTurn: 0 });
  assert.equal(fs.statSync(dir).mode & 0o777, 0o700);
  for (const [filename, value] of fixtures) {
    assert.equal(fs.statSync(path.join(dir, filename)).mode & 0o777, 0o600);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, filename), "utf8")), value);
  }
});

test("legacy file migration rejects a path swap without chmodding the replacement target", {
  skip: process.platform === "win32",
}, (t) => {
  const dir = tmp();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "session-state.json");
  const moved = path.join(dir, "session-state-original.json");
  const target = path.join(dir, "migration-target-secret-canary.json");
  fs.writeFileSync(file, JSON.stringify({ s1: { completedTurns: 4 } }), { mode: 0o644 });
  fs.chmodSync(file, 0o644);
  fs.writeFileSync(target, "unchanged", { mode: 0o644 });
  fs.chmodSync(target, 0o644);
  const originalFchmodSync = fs.fchmodSync;
  let swapped = false;
  fs.fchmodSync = function swapBeforeHardening(descriptor, mode) {
    if (!swapped && mode === 0o600) {
      swapped = true;
      fs.renameSync(file, moved);
      fs.symlinkSync(target, file);
    }
    return Reflect.apply(originalFchmodSync, this, [descriptor, mode]);
  };
  t.after(() => { fs.fchmodSync = originalFchmodSync; });

  assertFixedLocalStateReadError(() => getSessionState(dir, "s1"));
  assert.equal(swapped, true);
  assert.equal(fs.lstatSync(file).isSymbolicLink(), true);
  assert.equal(fs.readFileSync(target, "utf8"), "unchanged");
  assert.equal(fs.statSync(target).mode & 0o777, 0o644);
  assert.equal(fs.statSync(moved).mode & 0o777, 0o600);
});

test("legacy directory migration rejects a path swap without chmodding a symlink target", {
  skip: process.platform === "win32",
}, (t) => {
  const root = tmp();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dir = path.join(root, "state");
  const moved = path.join(root, "state-original");
  const target = path.join(root, "migration-target-secret-canary");
  fs.mkdirSync(dir, { mode: 0o755 });
  fs.chmodSync(dir, 0o755);
  fs.mkdirSync(target, { mode: 0o755 });
  fs.chmodSync(target, 0o755);
  fs.writeFileSync(path.join(dir, "session-state.json"), "{}", { mode: 0o644 });
  const originalFchmodSync = fs.fchmodSync;
  let swapped = false;
  fs.fchmodSync = function swapDirectoryBeforeHardening(descriptor, mode) {
    if (!swapped && mode === 0o700) {
      swapped = true;
      fs.renameSync(dir, moved);
      fs.symlinkSync(target, dir);
    }
    return Reflect.apply(originalFchmodSync, this, [descriptor, mode]);
  };
  t.after(() => { fs.fchmodSync = originalFchmodSync; });

  assert.throws(() => getSessionState(dir, "s1"), /invalid local state directory/i);
  assert.equal(swapped, true);
  assert.equal(fs.lstatSync(dir).isSymbolicLink(), true);
  assert.equal(fs.statSync(target).mode & 0o777, 0o755);
  assert.equal(fs.statSync(moved).mode & 0o777, 0o700);
});

test("state locks persist private owner identity", (t) => {
  const dir = tmp();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  let owner;
  withStateLock(dir, () => {
    const lock = path.join(dir, ".state.lock");
    const ownerFile = path.join(lock, "owner.json");
    owner = JSON.parse(fs.readFileSync(ownerFile, "utf8"));
    if (process.platform !== "win32") {
      assert.equal(fs.statSync(lock).mode & 0o777, 0o700);
      assert.equal(fs.statSync(ownerFile).mode & 0o777, 0o600);
    }
  });
  assert.equal(owner.pid, process.pid);
  assert.match(owner.nonce, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);
  assert.ok(Number.isSafeInteger(owner.createdAt));
  assert.ok(owner.createdAt >= 0);
  if (process.platform === "linux") {
    assert.match(owner.processStartIdentity, /^linux:[0-9a-f-]{16,}:[0-9]+$/i);
  } else if (["darwin", "freebsd", "openbsd", "netbsd", "dragonfly"].includes(process.platform)) {
    assert.match(owner.processStartIdentity, /^(ps:[a-z]+:[0-9a-f]{64}|fallback:[a-z0-9._-]+)$/i);
  } else if (process.platform === "win32") {
    assert.match(owner.processStartIdentity, /^(windows:[0-9a-f]{64}|fallback:win32)$/i);
  } else {
    assert.match(owner.processStartIdentity, /^fallback:/);
  }
});

test("process-start liveness detects PID reuse and bounds provider failure", () => {
  const evaluate = stateModule.evaluateLockOwnerLiveness;
  assert.equal(typeof evaluate, "function");
  const owner = {
    pid: 42,
    nonce: "00000000-0000-4000-8000-000000000042",
    processStartIdentity: `ps:darwin:${"a".repeat(64)}`,
    createdAt: 1000,
  };
  const exists = () => true;

  assert.equal(evaluate(owner, {
    now: 2000,
    processExists: exists,
    resolveProcessStartIdentity: () => owner.processStartIdentity,
  }), true);
  assert.equal(evaluate(owner, {
    now: 2000,
    processExists: exists,
    resolveProcessStartIdentity: () => `ps:darwin:${"b".repeat(64)}`,
  }), false);
  assert.equal(evaluate(owner, {
    now: owner.createdAt + 4 * 60 * 1000,
    processExists: exists,
    resolveProcessStartIdentity: () => null,
  }), true);
  assert.equal(evaluate(owner, {
    now: owner.createdAt + 6 * 60 * 1000,
    processExists: exists,
    resolveProcessStartIdentity: () => null,
  }), false);
  assert.equal(evaluate({
    ...owner,
    processStartIdentity: "fallback:darwin",
  }, {
    now: owner.createdAt + 4 * 60 * 1000,
    processExists: exists,
    resolveProcessStartIdentity: () => owner.processStartIdentity,
  }), true);
  assert.equal(evaluate({
    ...owner,
    processStartIdentity: "fallback:darwin",
  }, {
    now: owner.createdAt + 6 * 60 * 1000,
    processExists: exists,
    resolveProcessStartIdentity: () => owner.processStartIdentity,
  }), false);
  assert.equal(evaluate(owner, {
    now: 2000,
    processExists: () => false,
    resolveProcessStartIdentity: () => owner.processStartIdentity,
  }), false);
});

test("BSD process-start identities are stable across contender timezones", {
  skip: !["linux", "darwin", "freebsd", "openbsd", "netbsd", "dragonfly"]
    .includes(process.platform),
}, (t) => {
  const identity = stateModule.psProcessStartIdentity;
  assert.equal(typeof identity, "function");
  const hadTimezone = Object.hasOwn(process.env, "TZ");
  const originalTimezone = process.env.TZ;
  t.after(() => {
    if (hadTimezone) process.env.TZ = originalTimezone;
    else delete process.env.TZ;
  });

  process.env.TZ = "UTC";
  const utc = identity(process.pid, "darwin");
  process.env.TZ = "Asia/Shanghai";
  const shanghai = identity(process.pid, "darwin");

  assert.equal(shanghai, utc);
  assert.match(utc, /^ps:darwin:[0-9a-f]{64}$/);
});

test("a reused live PID with a different Linux start identity is reclaimed", {
  skip: process.platform !== "linux",
}, (t) => {
  const dir = tmp();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const probe = path.join(dir, "probe");
  let currentOwner;
  withStateLock(probe, () => {
    currentOwner = JSON.parse(fs.readFileSync(
      path.join(probe, ".state.lock", "owner.json"),
      "utf8",
    ));
  });
  assert.equal(typeof currentOwner.processStartIdentity, "string");
  const match = /^(linux:[0-9a-f-]+:)([0-9]+)$/i.exec(currentOwner.processStartIdentity);
  assert.ok(match);

  const lock = path.join(dir, ".state.lock");
  fs.mkdirSync(lock, { mode: 0o700 });
  fs.chmodSync(lock, 0o700);
  fs.writeFileSync(path.join(lock, "owner.json"), JSON.stringify({
    ...currentOwner,
    processStartIdentity: `${match[1]}${BigInt(match[2]) + 1n}`,
  }), { mode: 0o600 });
  fs.chmodSync(path.join(lock, "owner.json"), 0o600);
  const old = new Date(Date.now() - 60000);
  fs.utimesSync(lock, old, old);

  let entered = false;
  withStateLock(dir, () => { entered = true; }, { waitMs: 100, staleMs: 30000 });

  assert.equal(entered, true);
  assert.equal(fs.existsSync(lock), false);
});

test("a live owner cannot be displaced by an artificially stale mtime", async (t) => {
  const dir = tmp();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const holder = spawnLockHolder(t, dir);
  const lock = path.join(dir, ".state.lock");
  const old = new Date(Date.now() - 60000);
  fs.utimesSync(lock, old, old);

  let contenderEntered = false;
  let contenderError;
  try {
    withStateLock(dir, () => { contenderEntered = true; }, { waitMs: 50, staleMs: 1 });
  } catch (error) {
    contenderError = error;
  } finally {
    fs.writeFileSync(holder.release, "go");
    await holder.exited;
  }

  assert.equal(contenderEntered, false);
  assert.match(contenderError?.message ?? "", /timed out acquiring state lock/i);
});

test("a dead owner lock is recovered without waiting for stale age", async (t) => {
  const dir = tmp();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const holder = spawnLockHolder(t, dir, { crash: true });
  await holder.exited;

  let entered = false;
  withStateLock(dir, () => { entered = true; }, { waitMs: 100, staleMs: 30000 });

  assert.equal(entered, true);
  assert.equal(fs.existsSync(path.join(dir, ".state.lock")), false);
});

test("lock release leaves a replacement owner untouched", (t) => {
  const dir = tmp();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const probe = path.join(dir, "probe");
  let replacement;
  withStateLock(probe, () => {
    replacement = JSON.parse(fs.readFileSync(
      path.join(probe, ".state.lock", "owner.json"),
      "utf8",
    ));
  });
  replacement.nonce = "00000000-0000-4000-8000-000000000001";
  const lock = path.join(dir, ".state.lock");
  const ownerFile = path.join(lock, "owner.json");

  withStateLock(dir, () => {
    fs.writeFileSync(ownerFile, JSON.stringify(replacement), { mode: 0o600 });
  });

  assert.equal(fs.existsSync(lock), true);
  assert.deepEqual(JSON.parse(fs.readFileSync(ownerFile, "utf8")), replacement);
});

test("owner creation failure cannot delete or enter over a successor lock", (t) => {
  const dir = tmp();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const probe = path.join(dir, "probe");
  let replacement;
  withStateLock(probe, () => {
    replacement = JSON.parse(fs.readFileSync(
      path.join(probe, ".state.lock", "owner.json"),
      "utf8",
    ));
  });
  replacement.nonce = "00000000-0000-4000-8000-000000000002";

  const lock = path.join(dir, ".state.lock");
  const displaced = path.join(dir, ".state.lock.displaced");
  const ownerFile = path.join(lock, "owner.json");
  const originalOpenSync = fs.openSync;
  let injected = false;
  fs.openSync = function injectSuccessor(target, flags, ...args) {
    if (!injected && typeof target === "string" && path.basename(target) === "owner.json"
      && (flags & fs.constants.O_CREAT) !== 0
      && (flags & fs.constants.O_EXCL) !== 0) {
      injected = true;
      fs.renameSync(lock, displaced);
      fs.mkdirSync(lock, { mode: 0o700 });
      const descriptor = Reflect.apply(originalOpenSync, fs, [ownerFile, "wx", 0o600]);
      try {
        fs.writeFileSync(descriptor, JSON.stringify(replacement), { encoding: "utf8" });
      } finally {
        fs.closeSync(descriptor);
      }
    }
    return Reflect.apply(originalOpenSync, this, [target, flags, ...args]);
  };

  let entered = false;
  let acquisitionError;
  try {
    withStateLock(dir, () => { entered = true; }, { waitMs: 20, staleMs: 0 });
  } catch (error) {
    acquisitionError = error;
  } finally {
    fs.openSync = originalOpenSync;
  }

  assert.equal(injected, true);
  assert.equal(entered, false);
  assert.match(acquisitionError?.message ?? "", /invalid state lock/i);
  assert.deepEqual(JSON.parse(fs.readFileSync(ownerFile, "utf8")), replacement);
});

test("concurrent processes preserve every session cursor", async () => {
  const dir = tmp();
  const go = path.join(dir, "go");
  const workerCount = 16;
  const baseline = Object.fromEntries(
    Array.from({ length: 10000 }, (_, i) => [`seed-${i}`, i]),
  );
  writePrivateStateFixture(path.join(dir, "writeback-state.json"), JSON.stringify(baseline));
  const moduleUrl = new URL("../src/core/state.mjs", import.meta.url).href;
  const code = `
    import fs from "node:fs";
    import { setCursor } from ${JSON.stringify(moduleUrl)};
    const [dir, key, ready, go] = process.argv.slice(1);
    fs.writeFileSync(ready, "ready");
    const waiter = new Int32Array(new SharedArrayBuffer(4));
    while (!fs.existsSync(go)) Atomics.wait(waiter, 0, 0, 5);
    setCursor(dir, key, 1);
  `;
  const children = Array.from({ length: workerCount }, (_, i) => {
    const ready = path.join(dir, `ready-${i}`);
    const child = spawn(process.execPath, ["--input-type=module", "-e", code, dir, `s${i}`, ready, go]);
    const exited = new Promise((resolve, reject) => {
      child.once("error", reject);
      child.once("exit", (code) => code === 0 ? resolve() : reject(new Error(`worker exited ${code}`)));
    });
    return { exited, ready };
  });
  const readyDeadline = Date.now() + 5000;
  while (children.some(({ ready }) => !fs.existsSync(ready))) {
    if (Date.now() >= readyDeadline) throw new Error("workers did not reach the start barrier");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  fs.writeFileSync(go, "go");
  await Promise.all(children.map(({ exited }) => exited));
  for (let i = 0; i < workerCount; i++) assert.equal(getCursor(dir, `s${i}`), 1);
});
