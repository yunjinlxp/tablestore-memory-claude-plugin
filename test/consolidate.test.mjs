// test/consolidate.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { runConsolidate } from "../src/hooks/consolidate.mjs";
import { makeFakeClient } from "./helpers/fake-client.mjs";
import { getSessionState, updateSessionState } from "../src/core/state.mjs";

function tmp(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tsm-dr-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}
const config = { storeName: "s", appId: "a", tenantId: "t", agentId: "g",
  dream: { enabled: true, applyMode: "safe_auto", confidence: 0.9, minIntervalHours: 24 } };

function deferred() {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
}

function runConsolidateMain(t, home, stdin, {
  scenario = "dream",
  rawFailure = "network failure",
} = {}) {
  const script = fileURLToPath(new URL("../src/hooks/consolidate.mjs", import.meta.url));
  const clientModuleUrl = new URL("../src/core/client.mjs", import.meta.url).href;
  const configModuleUrl = new URL("../src/core/config.mjs", import.meta.url).href;
  const loaderPath = path.join(home, ".test-dream-client-loader.mjs");
  fs.writeFileSync(loaderPath, `
    export async function load(url, context, nextLoad) {
      if (url === process.env.TEST_CONFIG_MODULE_URL
        && process.env.TEST_CONSOLIDATE_SCENARIO === "config") {
        return {
          format: "module",
          shortCircuit: true,
          source: \`
            export function loadFileConfig() { return {}; }
            export function resolveConfig() {
              return { ok: false, error: process.env.TEST_CONSOLIDATE_FAILURE };
            }
          \`,
        };
      }
      if (url !== process.env.TEST_CLIENT_MODULE_URL) return nextLoad(url, context);
      return {
        format: "module",
        shortCircuit: true,
        source: \`
          export async function createClient() {
            const scenario = process.env.TEST_CONSOLIDATE_SCENARIO;
            const failure = () => {
              const error = new Error(process.env.TEST_CONSOLIDATE_FAILURE);
              error.code = scenario === "store" ? "401" : "ECONNRESET";
              return error;
            };
            if (scenario === "client") throw failure();
            return {
              async getMemoryStore() {
                if (scenario === "store") throw failure();
                return {};
              },
              async createMemoryDreamTask() {
                throw failure();
              },
            };
          }
        \`,
      };
    }
  `);
  const child = spawn(process.execPath, [
    "--no-warnings",
    "--experimental-loader",
    pathToFileURL(loaderPath).href,
    script,
  ], {
    env: {
      ...process.env,
      HOME: home,
      TABLESTORE_MEMORY_ENDPOINT: "https://example.invalid",
      TABLESTORE_MEMORY_INSTANCE: "test-instance",
      TABLESTORE_MEMORY_API_KEY: "api-key-canary",
      TABLESTORE_MEMORY_TENANT_ID: "test-tenant",
      TABLESTORE_MEMORY_DREAM_TASK_TYPE: "skill",
      TABLESTORE_MEMORY_DREAM_INSTRUCTIONS: "instruction-canary",
      TABLESTORE_MEMORY_DEBUG: scenario === "config" ? "1" : "",
      TEST_CLIENT_MODULE_URL: clientModuleUrl,
      TEST_CONFIG_MODULE_URL: configModuleUrl,
      TEST_CONSOLIDATE_SCENARIO: scenario,
      TEST_CONSOLIDATE_FAILURE: rawFailure,
    },
    stdio: ["pipe", "pipe", "pipe"],
  });
  const closed = new Promise((resolve) => child.once("close", resolve));
  t.after(async () => {
    if (child.exitCode == null && child.signalCode == null) child.kill("SIGKILL");
    await closed;
  });
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (chunk) => { stdout += chunk; });
  child.stderr.on("data", (chunk) => { stderr += chunk; });
  child.stdin.end(stdin);
  return new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (code) => resolve({ code, stdout, stderr }));
  });
}

test("SessionEnd consolidates only the current session tail", async (t) => {
  const dir = tmp(t);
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

test("SessionEnd consolidates the configured skill tail without memory-only request fields", async (t) => {
  const dir = tmp(t);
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

test("SessionEnd skips a session with no unprocessed tail", async (t) => {
  const dir = tmp(t);
  updateSessionState(dir, "s1", { completedTurns: 20, lastDreamTurn: 20 });
  const client = makeFakeClient({});
  await runConsolidate({ session_id: "s1" }, { client, config, stateDir: dir });
  assert.equal(client.calls.length, 0);
});

test("SessionEnd Dream disabled is a no-op", async (t) => {
  const dir = tmp(t);
  updateSessionState(dir, "s1", { completedTurns: 5, lastDreamTurn: 0 });
  const client = makeFakeClient({});
  await runConsolidate(
    { session_id: "s1" },
    { client, config: { ...config, dream: { ...config.dream, enabled: false } }, stateDir: dir },
  );
  assert.equal(client.calls.length, 0);
  assert.equal(getSessionState(dir, "s1").lastDreamTurn, 0);
});

test("production SessionEnd logs and persists only a safe Dream failure category", async (t) => {
  const home = tmp(t);
  const stateDir = path.join(home, ".tablestore-memory");
  updateSessionState(
    stateDir,
    "s1",
    { completedTurns: 20, lastDreamTurn: 0 },
    "skill",
  );
  const canaries = ["instruction-canary", "api-key-canary", "token-canary"];
  const result = await runConsolidateMain(
    t,
    home,
    JSON.stringify({ session_id: "s1" }),
    { rawFailure: canaries.join(" ") },
  );

  assert.equal(result.code, 0);
  assert.equal(result.stdout, "");
  assert.equal(
    result.stderr,
    "tablestore-memory: consolidate failed: network\n",
  );
  assert.deepEqual(getSessionState(stateDir, "s1", "skill"), {
    completedTurns: 20,
    lastDreamTurn: 0,
    dreamStatus: "failed",
    dreamLastError: "network",
    dreamPendingTargets: { skill: 20 },
  });
  const exposed = JSON.stringify({ stderr: result.stderr, state: getSessionState(
    stateDir,
    "s1",
    "skill",
  ) });
  for (const canary of canaries) assert.doesNotMatch(exposed, new RegExp(canary));
});

test("production SessionEnd sanitizes malformed JSON before logging", async (t) => {
  const home = tmp(t);
  const canary = "MALFORMED_JSON_CANARY";
  const result = await runConsolidateMain(t, home, canary, { scenario: "malformed" });

  assert.equal(result.code, 0);
  assert.equal(result.stdout, "");
  assert.equal(result.stderr, "tablestore-memory: consolidate failed: unknown\n");
  assert.doesNotMatch(result.stderr, /MALFORMED|Unexpected|JSON/i);
});

for (const [scenario, category] of [["client", "network"], ["store", "auth"]]) {
  test(`production SessionEnd sanitizes ${scenario} failures before logging`, async (t) => {
    const home = tmp(t);
    const stateDir = path.join(home, ".tablestore-memory");
    updateSessionState(
      stateDir,
      "s1",
      { completedTurns: 20, lastDreamTurn: 0 },
      "skill",
    );
    const canaries = ["instruction-canary", "api-key-canary", "token-canary"];
    const result = await runConsolidateMain(
      t,
      home,
      JSON.stringify({ session_id: "s1" }),
      { scenario, rawFailure: canaries.join(" ") },
    );

    assert.equal(result.code, 0);
    assert.equal(result.stdout, "");
    assert.equal(result.stderr, `tablestore-memory: consolidate failed: ${category}\n`);
    const exposed = JSON.stringify({
      stderr: result.stderr,
      state: getSessionState(stateDir, "s1", "skill"),
    });
    for (const canary of canaries) assert.doesNotMatch(exposed, new RegExp(canary));
  });
}

test("production SessionEnd uses a fixed debug message for invalid configuration", async (t) => {
  const home = tmp(t);
  const canary = "config-error-canary";
  const result = await runConsolidateMain(t, home, "{}", {
    scenario: "config",
    rawFailure: canary,
  });

  assert.equal(result.code, 0);
  assert.equal(result.stdout, "");
  assert.equal(result.stderr, "tablestore-memory: disabled: config error\n");
  assert.doesNotMatch(result.stderr, new RegExp(canary));
});

test("concurrent SessionEnd hooks reserve one tail Dream", async (t) => {
  const dir = tmp(t);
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
