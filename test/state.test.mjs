// test/state.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import {
  getCursor,
  setCursor,
  getDreamWatermark,
  setDreamWatermark,
  getSessionState,
  updateSessionState,
} from "../src/core/state.mjs";

function tmp() { return fs.mkdtempSync(path.join(os.tmpdir(), "tsm-")); }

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
