// test/consolidate.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { runConsolidate } from "../src/hooks/consolidate.mjs";
import { makeFakeClient } from "./helpers/fake-client.mjs";
import { getSessionState, updateSessionState } from "../src/core/state.mjs";

function tmp() { return fs.mkdtempSync(path.join(os.tmpdir(), "tsm-dr-")); }
const config = { storeName: "s", appId: "a", tenantId: "t", agentId: "g",
  dream: { enabled: true, applyMode: "safe_auto", confidence: 0.9, minIntervalHours: 24 } };

function deferred() {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
}

test("SessionEnd consolidates only the current session tail", async () => {
  const dir = tmp();
  updateSessionState(dir, "s1", { completedTurns: 25, lastDreamTurn: 20 });
  const client = makeFakeClient({
    getMemoryStore: {},
    createMemoryDreamTask: { dreamId: "d1", status: "queued" },
  });
  await runConsolidate({ session_id: "s1" }, { client, config, stateDir: dir });
  const body = client.calls.find((c) => c.name === "createMemoryDreamTask").body;
  assert.deepEqual(body.scopes, [{ appId: "a", tenantId: "t", agentId: "g", runId: "s1" }]);
  assert.equal(getSessionState(dir, "s1").lastDreamTurn, 25);
  assert.equal(getSessionState(dir, "s1").dreamId, "d1");
});

test("SessionEnd consolidates the configured skill tail without memory-only request fields", async () => {
  const dir = tmp();
  updateSessionState(dir, "s1", { completedTurns: 25, lastDreamTurn: 20 }, "skill");
  const skillConfig = {
    ...config,
    dream: {
      ...config.dream,
      taskType: "skill",
      instructions: "提取诊断步骤",
    },
  };
  const client = makeFakeClient({
    getMemoryStore: {},
    createMemoryDreamTask: { dreamId: "skill-25", status: "queued" },
  });

  await runConsolidate(
    { session_id: "s1" },
    { client, config: skillConfig, stateDir: dir },
  );

  assert.deepEqual(
    client.calls.find((call) => call.name === "createMemoryDreamTask").body,
    {
      memoryStoreName: "s",
      scopes: [{ appId: "a", tenantId: "t", agentId: "g", runId: "s1" }],
      taskType: "skill",
      instructions: "提取诊断步骤",
      incremental: true,
    },
  );
  assert.deepEqual(getSessionState(dir, "s1", "skill"), {
    completedTurns: 25,
    lastDreamTurn: 25,
    dreamId: "skill-25",
    dreamStatus: "queued",
    dreamLastError: "",
  });
  assert.equal(getSessionState(dir, "s1", "memory").lastDreamTurn, 0);
});

test("SessionEnd skips a session with no unprocessed tail", async () => {
  const dir = tmp();
  updateSessionState(dir, "s1", { completedTurns: 20, lastDreamTurn: 20 });
  const client = makeFakeClient({});
  await runConsolidate({ session_id: "s1" }, { client, config, stateDir: dir });
  assert.equal(client.calls.length, 0);
});

test("SessionEnd Dream disabled is a no-op", async () => {
  const dir = tmp();
  updateSessionState(dir, "s1", { completedTurns: 5, lastDreamTurn: 0 });
  const client = makeFakeClient({});
  await runConsolidate(
    { session_id: "s1" },
    { client, config: { ...config, dream: { ...config.dream, enabled: false } }, stateDir: dir },
  );
  assert.equal(client.calls.length, 0);
  assert.equal(getSessionState(dir, "s1").lastDreamTurn, 0);
});

test("concurrent SessionEnd hooks reserve one tail Dream", async (t) => {
  const dir = tmp();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  updateSessionState(dir, "s1", { completedTurns: 25, lastDreamTurn: 20 });
  const firstStarted = deferred();
  const releaseFirst = deferred();
  let attempt = 0;
  const client = makeFakeClient({
    getMemoryStore: {},
    createMemoryDreamTask: async () => {
      attempt += 1;
      if (attempt === 1) {
        firstStarted.resolve();
        await releaseFirst.promise;
      }
      return { dreamId: `d${attempt}`, status: "queued" };
    },
  });

  const firstRun = runConsolidate(
    { session_id: "s1" },
    { client, config, stateDir: dir },
  );
  t.after(async () => {
    releaseFirst.resolve();
    await firstRun.catch(() => {});
  });
  await firstStarted.promise;
  await runConsolidate(
    { session_id: "s1" },
    { client, config, stateDir: dir },
  );

  assert.equal(
    client.calls.filter((call) => call.name === "createMemoryDreamTask").length,
    1,
  );
  releaseFirst.resolve();
  await firstRun;
  assert.equal(getSessionState(dir, "s1").lastDreamTurn, 25);
});
