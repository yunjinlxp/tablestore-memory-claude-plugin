// test/state.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import {
  withStateLock,
  getCursor,
  setCursor,
  getDreamWatermark,
  setDreamWatermark,
  getSessionState,
  updateSessionState,
} from "../src/core/state.mjs";

function tmp() { return fs.mkdtempSync(path.join(os.tmpdir(), "tsm-")); }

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

test("separate keys do not collide", () => {
  const dir = tmp();
  setCursor(dir, "s1", 1);
  setCursor(dir, "s2", 2);
  assert.equal(getCursor(dir, "s1"), 1);
  assert.equal(getCursor(dir, "s2"), 2);
});

test("recovers a stale state lock left by a terminated process", () => {
  const dir = tmp();
  const lock = path.join(dir, ".state.lock");
  fs.mkdirSync(lock);
  const stale = new Date(Date.now() - 60000);
  fs.utimesSync(lock, stale, stale);

  setCursor(dir, "s1", 1);

  assert.equal(getCursor(dir, "s1"), 1);
  assert.equal(fs.existsSync(lock), false);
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
  assert.match(owner.nonce, /^[0-9a-f-]{16,}$/i);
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
  const replacement = { pid: process.pid, nonce: "replacement-owner-nonce" };
  const lock = path.join(dir, ".state.lock");
  const ownerFile = path.join(lock, "owner.json");

  withStateLock(dir, () => {
    fs.writeFileSync(ownerFile, JSON.stringify(replacement), { mode: 0o600 });
  });

  assert.equal(fs.existsSync(lock), true);
  assert.deepEqual(JSON.parse(fs.readFileSync(ownerFile, "utf8")), replacement);
});

test("concurrent processes preserve every session cursor", async () => {
  const dir = tmp();
  const go = path.join(dir, "go");
  const workerCount = 16;
  const baseline = Object.fromEntries(
    Array.from({ length: 10000 }, (_, i) => [`seed-${i}`, i]),
  );
  fs.writeFileSync(path.join(dir, "writeback-state.json"), JSON.stringify(baseline));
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
