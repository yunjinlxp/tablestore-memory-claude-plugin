// test/cli.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { cmdSearch, cmdAdd, cmdDoctor, cmdDream, main } from "../bin/cli.mjs";
import { makeFakeClient } from "./helpers/fake-client.mjs";
import { MAX_CAPTURE_STATE_BYTES } from "../src/core/capture-limits.mjs";
import {
  claimRecords,
  enqueueRecord,
  registerPrompt,
  releaseClaim,
  setMetadataByToken,
} from "../src/core/capture-state.mjs";
import {
  getSessionState,
  MAX_SESSION_STATE_BYTES,
  updateSessionState,
} from "../src/core/state.mjs";

const config = { storeName: "s", appId: "a", tenantId: "t", agentId: "g",
  searchTopK: 5, enableRerank: true, includeScores: true, autoCreateStore: true,
  dream: { applyMode: "safe_auto", confidence: 0.9 } };

function tmp(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tsm-cli-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function writePrivateStateFixture(file, content) {
  fs.writeFileSync(file, content, { mode: 0o600 });
  if (process.platform !== "win32") fs.chmodSync(file, 0o600);
}

async function waitForFile(file, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  while (!fs.existsSync(file)) {
    if (Date.now() >= deadline) throw new Error(`timed out waiting for ${path.basename(file)}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

function runCli(t, args, { scenario = "ok", command = "dream" } = {}) {
  const home = tmp(t);
  const callsFile = path.join(home, "calls.jsonl");
  const loaderPath = path.join(home, "client-loader.mjs");
  const clientModuleUrl = new URL("../src/core/client.mjs", import.meta.url).href;
  fs.writeFileSync(loaderPath, `
    export async function load(url, context, nextLoad) {
      if (url !== process.env.TEST_CLIENT_MODULE_URL) return nextLoad(url, context);
      return {
        format: "module",
        shortCircuit: true,
        source: \`
          import fs from "node:fs";
          const record = (name, body) => fs.appendFileSync(
            process.env.TEST_CLI_CALLS_FILE,
            JSON.stringify({ name, body }) + "\\\\n",
          );
          const failure = () => {
            const error = new Error(
              "cli-sdk-canary cli-secret-canary cli-instructions-canary",
            );
            error.code = process.env.TEST_CLI_SCENARIO === "store" ? "401" : "ECONNRESET";
            return error;
          };
          export async function createClient() {
            record("createClient");
            return {
              async getMemoryStore(body) {
                record("getMemoryStore", body);
                if (process.env.TEST_CLI_SCENARIO === "store") throw failure();
                return {};
              },
              async createMemoryStore(body) { record("createMemoryStore", body); return {}; },
              async listMemories(body) {
                record("listMemories", body);
                if (process.env.TEST_CLI_SCENARIO === "list") throw failure();
                return { memories: [] };
              },
              async createMemoryDreamTask(body) {
                record("createMemoryDreamTask", body);
                if (process.env.TEST_CLI_SCENARIO === "dream") throw failure();
                return { dreamId: "dream-1", status: "queued" };
              },
            };
          }
        \`,
      };
    }
  `);
  const result = spawnSync(process.execPath, [
    "--no-warnings",
    "--experimental-loader",
    pathToFileURL(loaderPath).href,
    fileURLToPath(new URL("../bin/cli.mjs", import.meta.url)),
    command,
    ...args,
  ], {
    cwd: fileURLToPath(new URL("..", import.meta.url)),
    encoding: "utf8",
    env: {
      ...process.env,
      HOME: home,
      TABLESTORE_MEMORY_ENDPOINT: "https://cli-endpoint-canary.invalid",
      TABLESTORE_MEMORY_INSTANCE: "cli-instance-canary",
      TABLESTORE_MEMORY_API_KEY: "cli-secret-canary",
      TEST_CLIENT_MODULE_URL: clientModuleUrl,
      TEST_CLI_CALLS_FILE: callsFile,
      TEST_CLI_SCENARIO: scenario,
    },
  });
  const calls = fs.existsSync(callsFile)
    ? fs.readFileSync(callsFile, "utf8").trim().split("\n").filter(Boolean).map(JSON.parse)
    : [];
  return { ...result, calls };
}

test("cmdSearch returns results with read scope", async () => {
  const client = makeFakeClient({ getMemoryStore: {}, searchMemories: { results: [{ unit: { text: "x" }, score: 1 }] } });
  const out = await cmdSearch({ _: ["hello world"], "top-k": 3 }, { client, config });
  assert.equal(out.results.length, 1);
  const b = client.calls.find(c => c.name === "searchMemories").body;
  assert.equal(b.topK, 3);
  assert.equal(b.scope.agentId, "*");
});

test("cmdAdd writes text with concrete scope and uid override", async () => {
  const client = makeFakeClient({ getMemoryStore: {}, addMemories: {} });
  await cmdAdd({ _: ["alice likes tea"], uid: "alice", sync: true }, { client, config });
  const b = client.calls.find(c => c.name === "addMemories").body;
  assert.equal(b.text, "alice likes tea");
  assert.equal(b.sync, true);
  assert.equal(b.scope.tenantId, "alice");
  assert.ok(b.scope.runId && b.scope.runId !== "*");
});

test("cmdDoctor reports endpoint and store with empty local diagnostics", async (t) => {
  const dir = tmp(t);
  const client = makeFakeClient({ getMemoryStore: { memoryStoreName: "s" }, listMemories: { memories: [] } });
  const out = await cmdDoctor({}, {
    client,
    config: { ...config, endpoint: "https://i", instanceName: "i" },
    stateDir: dir,
  });
  assert.equal(out.ok, true);
  assert.equal(out.store.memoryStoreName, "s");
  assert.equal(out.writebackMode, "legacy_transcript");
  assert.equal(out.dreamTaskType, "memory");
  assert.equal(out.dreamConfigError, "");
  assert.deepEqual(out.capture, { sessions: [] });
  assert.deepEqual(out.sample, []);
  assert.equal(out.sampleCount, 0);
});

test("cmdDoctor reports only a count for remote memory samples", async (t) => {
  const dir = tmp(t);
  const canaries = ["conversation-secret-canary", "metadata-secret-canary", "nested-secret-canary"];
  const client = makeFakeClient({
    getMemoryStore: {
      memoryStoreName: "s",
      metadata: { nested: "store-secret-canary" },
      content: "store-content-secret-canary",
    },
    listMemories: {
      memories: [{
        content: canaries[0],
        metadata: { private: canaries[1], nested: [{ value: canaries[2] }] },
      }, { content: "second-secret-canary" }],
    },
  });

  const out = await cmdDoctor({}, { client, config, stateDir: dir });

  assert.deepEqual(out.sample, []);
  assert.equal(out.sampleCount, 2);
  assert.doesNotMatch(JSON.stringify(out), /secret-canary/);
  const call = client.calls.find(({ name }) => name === "listMemories");
  assert.equal(call.body.limit, 3);
});

test("cmdDoctor preserves a deep remote error category without retaining raw details", async (t) => {
  const dir = tmp(t);
  const transport = new Error("transport-message-secret-canary");
  transport.code = "ECONNRESET";
  transport.stack = "transport-stack-secret-canary";
  const remote = new Error("remote-message-secret-canary", { cause: transport });
  remote.stack = "remote-stack-secret-canary";
  const client = makeFakeClient({ getMemoryStore: remote });

  await assert.rejects(
    cmdDoctor({}, { client, config, stateDir: dir }),
    (error) => error.message === "remote diagnostics failed: network"
      && error.category === "network"
      && error.cause === undefined
      && !error.stack.includes("secret-canary"),
  );
});

test("cmdDoctor reports invalid automatic Dream mode without Dream SDK calls", async (t) => {
  const dir = tmp(t);
  const client = makeFakeClient({
    getMemoryStore: { memoryStoreName: "s" },
    listMemories: { memories: [] },
  });
  const out = await cmdDoctor({}, {
    client,
    stateDir: dir,
    config: {
      ...config,
      dream: {
        enabled: false,
        applyMode: "safe_auto",
        taskType: "memory",
        configError: "Dream apply mode must be proposal or safe_auto",
      },
    },
  });
  assert.equal(out.dreamConfigError, "Dream apply mode must be proposal or safe_auto");
  assert.deepEqual(client.calls.map(({ name }) => name), ["getMemoryStore", "listMemories"]);
});

test("cmdDoctor reports pending metadata and configured Dream state without values", async (t) => {
  const dir = tmp(t);
  const schema = { cluster: { description: "cluster", required: true } };
  registerPrompt(dir, "s1", "question", {
    tokenFactory: () => "token",
    metadataSchema: schema,
  });
  setMetadataByToken(dir, "token", { cluster: "secret-cluster" }, schema);
  enqueueRecord(dir, "s1", {
    id: "s1:1",
    sequence: 1,
    mode: "assistant_output",
    capturedAt: Date.now(),
    messages: [{ role: "assistant", content: "secret-answer", messageId: "m1" }],
  }, { pendingMaxRecords: 1000, pendingMaxBytes: 10485760 }, {
    metadataSchema: schema,
  });
  updateSessionState(dir, "s1", {
    completedTurns: 10,
    lastDreamTurn: 9,
    dreamId: "d-memory-hidden",
    dreamStatus: "completed",
    dreamLastError: "",
  }, "memory");
  updateSessionState(dir, "s1", {
    completedTurns: 10,
    lastDreamTurn: 5,
    dreamId: "d-skill",
    dreamStatus: "queued",
    dreamLastError: "",
  }, "skill");
  const client = makeFakeClient({
    getMemoryStore: { memoryStoreName: "s" },
    listMemories: { memories: [] },
  });

  const out = await cmdDoctor({}, {
    client,
    stateDir: dir,
    config: {
      ...config,
      endpoint: "https://i",
      instanceName: "i",
      writeback: {
        mode: "assistant_output",
        dynamicMetadata: schema,
        pendingRetentionHours: 168,
      },
      dream: { ...config.dream, taskType: "skill", configError: "" },
    },
  });

  assert.equal(out.writebackMode, "assistant_output");
  assert.equal(out.dreamTaskType, "skill");
  assert.equal(out.dreamConfigError, "");
  assert.deepEqual(out.capture.sessions, [{
    sessionId: "s1",
    resolvedKeys: ["cluster"],
    unresolvedRequiredKeys: [],
    pendingRecords: 1,
    pendingBytes: Buffer.byteLength("secret-answer", "utf8"),
    expiredPendingRecords: 0,
    uploadedRecords: 0,
    uploadedBatches: 0,
    capturePaused: false,
    lastError: "",
    dream: {
      lastDreamRecord: 5,
      dreamId: "d-skill",
      status: "queued",
      lastError: "",
    },
  }]);
  const serialized = JSON.stringify(out);
  for (const secret of [
    "secret-cluster",
    "token",
    "question",
    "secret-answer",
    "m1",
    "d-memory-hidden",
  ]) {
    assert.doesNotMatch(serialized, new RegExp(secret));
  }
});

test("cmdDoctor releases its snapshot lock before parsing and summarizing", async (t) => {
  const dir = tmp(t);
  registerPrompt(dir, "s1", "question", { tokenFactory: () => "token" });
  enqueueRecord(dir, "s1", {
    id: "s1:1",
    sequence: 1,
    mode: "assistant_output",
    capturedAt: Date.now(),
    messages: [{ role: "assistant", content: "answer", messageId: "m1" }],
  }, { pendingMaxRecords: 10, pendingMaxBytes: 1000 });
  updateSessionState(dir, "s1", {
    completedTurns: 1,
    lastDreamTurn: 1,
    dreamId: "dream-before-snapshot",
  });
  const ready = path.join(dir, "contender-ready");
  const signal = path.join(dir, "contender-signal");
  const attempted = path.join(dir, "contender-attempted");
  const done = path.join(dir, "contender-done");
  const stateModule = new URL("../src/core/state.mjs", import.meta.url).href;
  const child = spawn(process.execPath, ["--input-type=module", "--eval", `
    import fs from "node:fs";
    import { updateSessionState } from ${JSON.stringify(stateModule)};
    const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
    fs.writeFileSync(${JSON.stringify(ready)}, "");
    while (!fs.existsSync(${JSON.stringify(signal)})) await sleep(10);
    fs.writeFileSync(${JSON.stringify(attempted)}, "");
    updateSessionState(${JSON.stringify(dir)}, "s1", {
      completedTurns: 2,
      dreamId: "dream-after-snapshot",
    });
    fs.writeFileSync(${JSON.stringify(done)}, "");
  `], { stdio: ["ignore", "ignore", "pipe"] });
  t.after(() => child.kill());
  let childStderr = "";
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk) => { childStderr += chunk; });
  const childFinished = new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (code) => {
      if (code === 0) resolve();
      else reject(new Error(`state contender exited ${code}: ${childStderr}`));
    });
  });
  await waitForFile(ready);
  const waitArray = new Int32Array(new SharedArrayBuffer(4));
  const schema = {};
  const lockProbe = {};
  Object.defineProperty(lockProbe, "required", {
    enumerable: true,
    get() {
      fs.writeFileSync(signal, "");
      const attemptedDeadline = Date.now() + 3000;
      while (!fs.existsSync(attempted) && Date.now() < attemptedDeadline) {
        Atomics.wait(waitArray, 0, 0, 10);
      }
      assert.equal(fs.existsSync(attempted), true, "state contender did not attempt mutation");
      const completionDeadline = Date.now() + 3000;
      while (!fs.existsSync(done) && Date.now() < completionDeadline) {
        Atomics.wait(waitArray, 0, 0, 10);
      }
      assert.equal(fs.existsSync(done), true, "state mutation stayed blocked during summarization");
      return false;
    },
  });
  schema.lockProbe = lockProbe;
  const client = makeFakeClient({ getMemoryStore: {}, listMemories: { memories: [] } });

  let out;
  try {
    out = await cmdDoctor({}, {
      client,
      config: { ...config, writeback: { dynamicMetadata: schema } },
      stateDir: dir,
    });
  } finally {
    await childFinished;
  }

  assert.equal(fs.existsSync(done), true);
  assert.equal(out.capture.sessions[0].dream.dreamId, "dream-before-snapshot");
});

test("cmdDoctor reports unresolved expired paused uploads and only the configured Dream type", async (t) => {
  const dir = tmp(t);
  const schema = { cluster: { description: "cluster", required: true } };
  registerPrompt(dir, "s1", "missing-metadata-prompt", {
    tokenFactory: () => "missing-metadata-token",
    metadataSchema: schema,
  });
  const limits = { pendingMaxRecords: 1, pendingMaxBytes: 10485760 };
  enqueueRecord(dir, "s1", {
    id: "s1:1",
    sequence: 1,
    mode: "assistant_output",
    capturedAt: 0,
    messages: [{
      role: "assistant",
      content: "expired-output-canary",
      messageId: "expired-message-canary",
    }],
  }, limits, { metadataSchema: schema });
  enqueueRecord(dir, "s1", {
    id: "s1:2",
    sequence: 2,
    mode: "assistant_output",
    capturedAt: Date.now(),
    messages: [{ role: "assistant", content: "rejected-output", messageId: "rejected-id" }],
  }, limits, { metadataSchema: schema });
  claimRecords(dir, "s1", { claimId: "upload-claim", now: 1000, claimTtlMs: 100 });
  releaseClaim(dir, "s1", "upload-claim", {
    code: "ECONNRESET",
    message: "raw-upload-error-canary",
  });
  for (const [taskType, lastDreamTurn, dreamId] of [
    ["memory", 8, "d-memory-hidden"],
    ["skill", 7, "d-skill-hidden"],
    ["profile", 6, "d-profile"],
  ]) {
    updateSessionState(dir, "s1", {
      completedTurns: 10,
      lastDreamTurn,
      dreamId,
      dreamStatus: "queued",
      dreamLastError: "network",
    }, taskType);
  }
  const client = makeFakeClient({ getMemoryStore: {}, listMemories: { memories: [] } });

  const out = await cmdDoctor({}, {
    client,
    stateDir: dir,
    config: {
      ...config,
      writeback: { mode: "assistant_output", dynamicMetadata: schema, pendingRetentionHours: 1 },
      dream: { ...config.dream, taskType: "profile", configError: "" },
    },
  });

  const [session] = out.capture.sessions;
  assert.deepEqual(session.unresolvedRequiredKeys, ["cluster"]);
  assert.equal(session.pendingRecords, 1);
  assert.ok(session.pendingBytes > 0);
  assert.equal(session.expiredPendingRecords, 1);
  assert.equal(session.uploadedBatches, 0);
  assert.equal(session.capturePaused, true);
  assert.equal(session.lastError, "network");
  assert.deepEqual(session.dream, {
    lastDreamRecord: 6,
    dreamId: "d-profile",
    status: "queued",
    lastError: "network",
  });
  const serialized = JSON.stringify(out);
  for (const secret of [
    "missing-metadata-prompt",
    "missing-metadata-token",
    "expired-output-canary",
    "expired-message-canary",
    "raw-upload-error-canary",
    "rejected-output",
    "rejected-id",
    "d-memory-hidden",
    "d-skill-hidden",
  ]) {
    assert.doesNotMatch(serialized, new RegExp(secret));
  }
});

test("cmdDoctor fails closed on corrupt local state without exposing its content", async (t) => {
  const dir = tmp(t);
  const corrupt = "local-state-secret-canary is not JSON";
  writePrivateStateFixture(path.join(dir, "capture-state.json"), corrupt);
  const client = makeFakeClient({ getMemoryStore: {}, listMemories: { memories: [] } });

  await assert.rejects(
    () => cmdDoctor({}, { client, config, stateDir: dir }),
    (error) => error.message === "local diagnostics failed: unknown"
      && !error.stack.includes("local-state-secret-canary"),
  );
  assert.deepEqual(client.calls, []);
  assert.equal(fs.readFileSync(path.join(dir, "capture-state.json"), "utf8"), corrupt);
});

test("cmdDoctor validates corrupt Dream state even when capture is empty", async (t) => {
  const dir = tmp(t);
  const corrupt = "dream-state-secret-canary is not JSON";
  writePrivateStateFixture(path.join(dir, "session-state.json"), corrupt);
  const client = makeFakeClient({ getMemoryStore: {}, listMemories: { memories: [] } });

  await assert.rejects(
    () => cmdDoctor({}, { client, config, stateDir: dir }),
    (error) => error.message === "local diagnostics failed: unknown"
      && !error.stack.includes("dream-state-secret-canary"),
  );
  assert.deepEqual(client.calls, []);
  assert.equal(fs.readFileSync(path.join(dir, "session-state.json"), "utf8"), corrupt);
});

test("cmdDoctor rejects an invalid orphan Dream session before remote calls", async (t) => {
  const dir = tmp(t);
  enqueueRecord(dir, "s1", {
    id: "s1:1",
    sequence: 1,
    mode: "assistant_output",
    capturedAt: Date.now(),
    messages: [{ role: "assistant", content: "pending-output", messageId: "pending-id" }],
  }, { pendingMaxRecords: 10, pendingMaxBytes: 1000 });
  updateSessionState(dir, "s1", {
    completedTurns: 1,
    lastDreamTurn: 1,
    dreamId: "valid-dream",
    dreamStatus: "completed",
  });
  const file = path.join(dir, "session-state.json");
  const stored = JSON.parse(fs.readFileSync(file, "utf8"));
  Object.defineProperty(stored, "orphan-session-secret-canary", {
    value: {
      completedTurns: 1,
      dreams: {
        skill: {
          lastDreamTurn: 0,
          dreamLease: {
            taskType: "skill",
            ownerId: "orphan-owner-secret-canary",
            targetTurn: 2,
            claimedAt: 1,
          },
        },
      },
    },
    enumerable: true,
  });
  const malformed = JSON.stringify(stored);
  fs.writeFileSync(file, malformed);
  const client = makeFakeClient({ getMemoryStore: {}, listMemories: { memories: [] } });

  await assert.rejects(
    () => cmdDoctor({}, { client, config, stateDir: dir }),
    (error) => error.message === "local diagnostics failed: unknown"
      && !/orphan-(?:session|owner)-secret-canary/.test(error.stack),
  );
  assert.deepEqual(client.calls, []);
  assert.equal(fs.readFileSync(file, "utf8"), malformed);
});

test("cmdDoctor preserves prototype-named sessions in its strict Dream snapshot", async (t) => {
  const dir = tmp(t);
  for (const [sessionId, lastDreamTurn] of [
    ["__proto__", 1],
    ["constructor", 2],
    ["toString", 3],
  ]) {
    enqueueRecord(dir, sessionId, {
      id: `${sessionId}:1`,
      sequence: 1,
      mode: "assistant_output",
      capturedAt: Date.now(),
      messages: [{
        role: "assistant",
        content: `output-${sessionId}`,
        messageId: `message-${sessionId}`,
      }],
    }, { pendingMaxRecords: 10, pendingMaxBytes: 1000 });
    updateSessionState(dir, sessionId, {
      completedTurns: 3,
      lastDreamTurn,
      dreamId: `dream-${sessionId}`,
      dreamStatus: "queued",
      dreamLastError: "",
    }, "skill");
  }
  const client = makeFakeClient({ getMemoryStore: {}, listMemories: { memories: [] } });

  const out = await cmdDoctor({}, {
    client,
    config: { ...config, dream: { ...config.dream, taskType: "skill" } },
    stateDir: dir,
  });

  for (const [sessionId, lastDreamRecord] of [
    ["__proto__", 1],
    ["constructor", 2],
    ["toString", 3],
  ]) {
    assert.deepEqual(out.capture.sessions.find((session) => session.sessionId === sessionId).dream, {
      lastDreamRecord,
      dreamId: `dream-${sessionId}`,
      status: "queued",
      lastError: "",
    });
  }
});

test("cmdDoctor rejects unreadable Dream state before remote calls", async (t) => {
  const dir = tmp(t);
  const file = path.join(dir, "session-state.json");
  fs.mkdirSync(file);
  fs.writeFileSync(path.join(file, "file-content-secret-canary"), "secret");
  const client = makeFakeClient({ getMemoryStore: {}, listMemories: { memories: [] } });

  await assert.rejects(
    () => cmdDoctor({}, { client, config, stateDir: dir }),
    (error) => error.message === "local diagnostics failed: unknown"
      && !error.stack.includes("file-content-secret-canary"),
  );
  assert.deepEqual(client.calls, []);
});

test("cmdDoctor rejects non-final capture formats before SDK calls", async (t) => {
  const fixtures = [
    { sessions: {}, tokens: {} },
    { version: 3, sessions: {}, tokens: {} },
    { version: 2, sessions: { s1: {} }, tokens: {} },
  ];

  for (const fixture of fixtures) {
    const dir = tmp(t);
    writePrivateStateFixture(path.join(dir, "session-state.json"), "{}");
    const file = path.join(dir, "capture-state.json");
    const serialized = JSON.stringify(fixture);
    writePrivateStateFixture(file, serialized);
    const client = makeFakeClient({ getMemoryStore: {}, listMemories: { memories: [] } });

    await assert.rejects(
      () => cmdDoctor({}, { client, config, stateDir: dir }),
      (error) => error.message === "local diagnostics failed: unknown",
    );
    assert.deepEqual(client.calls, []);
    assert.equal(fs.readFileSync(file, "utf8"), serialized);
  }
});

test("cmdDoctor creates a missing private state directory", async (t) => {
  const parent = tmp(t);
  const dir = path.join(parent, "new-state");
  const client = makeFakeClient({ getMemoryStore: {}, listMemories: { memories: [] } });

  const out = await cmdDoctor({}, { client, config, stateDir: dir });

  assert.equal(out.ok, true);
  assert.equal(fs.statSync(dir).isDirectory(), true);
  if (process.platform !== "win32") assert.equal(fs.statSync(dir).mode & 0o777, 0o700);
});

test("cmdDoctor rejects a state directory symlink without touching its target", async (t) => {
  const root = tmp(t);
  const target = path.join(root, "state-dir-target-secret-canary");
  const link = path.join(root, "state-dir-link");
  fs.mkdirSync(target, { mode: 0o755 });
  if (process.platform !== "win32") fs.chmodSync(target, 0o755);
  fs.symlinkSync(target, link, process.platform === "win32" ? "junction" : "dir");
  const beforeMode = fs.statSync(target).mode & 0o777;
  const client = makeFakeClient({ getMemoryStore: {}, listMemories: { memories: [] } });

  await assert.rejects(
    () => cmdDoctor({}, { client, config, stateDir: link }),
    (error) => error.message === "local diagnostics failed: unknown"
      && !error.stack.includes("state-dir-target-secret-canary"),
  );

  assert.deepEqual(client.calls, []);
  assert.equal(fs.statSync(target).mode & 0o777, beforeMode);
  assert.equal(fs.existsSync(path.join(target, ".state.lock")), false);
});

test("cmdDoctor safely hardens an existing same-owner legacy state directory", {
  skip: process.platform === "win32",
}, async (t) => {
  const dir = tmp(t);
  fs.chmodSync(dir, 0o755);
  const client = makeFakeClient({ getMemoryStore: {}, listMemories: { memories: [] } });

  const out = await cmdDoctor({}, { client, config, stateDir: dir });
  assert.equal(out.ok, true);
  assert.equal(fs.statSync(dir).mode & 0o777, 0o700);
});

test("cmdDoctor rejects symlinked diagnostic state without leaking its target", {
  skip: process.platform === "win32",
}, async (t) => {
  const dir = tmp(t);
  const target = path.join(dir, "symlink-target-secret-canary.json");
  writePrivateStateFixture(target, "{}");
  fs.symlinkSync(target, path.join(dir, "session-state.json"));
  const client = makeFakeClient({ getMemoryStore: {}, listMemories: { memories: [] } });

  await assert.rejects(
    () => cmdDoctor({}, { client, config, stateDir: dir }),
    (error) => error.message === "local diagnostics failed: unknown"
      && !error.stack.includes("symlink-target-secret-canary"),
  );
  assert.deepEqual(client.calls, []);
});

test("cmdDoctor safely hardens group-readable released diagnostic state", {
  skip: process.platform === "win32",
}, async (t) => {
  const dir = tmp(t);
  const file = path.join(dir, "session-state.json");
  writePrivateStateFixture(file, "{}");
  fs.chmodSync(file, 0o644);
  const client = makeFakeClient({ getMemoryStore: {}, listMemories: { memories: [] } });

  const out = await cmdDoctor({}, { client, config, stateDir: dir });
  assert.equal(out.ok, true);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
});

test("cmdDoctor rejects oversized diagnostic state before remote calls", async (t) => {
  const dir = tmp(t);
  const file = path.join(dir, "session-state.json");
  const canary = "oversized-session-state-secret-canary";
  const oversizedValidJson = JSON.stringify({
    [canary + "x".repeat(MAX_SESSION_STATE_BYTES)]: {
      completedTurns: 0,
      dreams: {},
    },
  });
  writePrivateStateFixture(file, oversizedValidJson);
  const client = makeFakeClient({ getMemoryStore: {}, listMemories: { memories: [] } });

  await assert.rejects(
    () => cmdDoctor({}, { client, config, stateDir: dir }),
    (error) => error.message === "local diagnostics failed: unknown"
      && !error.stack.includes(canary),
  );
  assert.deepEqual(client.calls, []);
});

test("cmdDoctor accepts multi-session state produced below the writer ceiling", async (t) => {
  const dir = tmp(t);
  const sessionIds = Array.from({ length: 4 }, (_, index) =>
    `session-${index}-` + "x".repeat((7 * 1024 * 1024) / 4));
  for (const [index, sessionId] of sessionIds.entries()) {
    updateSessionState(dir, sessionId, {
      completedTurns: index + 1,
      lastDreamTurn: index,
    });
    assert.equal(getSessionState(dir, sessionId).completedTurns, index + 1);
  }
  const file = path.join(dir, "session-state.json");
  assert.ok(fs.statSync(file).size > 7 * 1024 * 1024);
  assert.ok(fs.statSync(file).size <= MAX_SESSION_STATE_BYTES);
  const client = makeFakeClient({ getMemoryStore: {}, listMemories: { memories: [] } });

  const out = await cmdDoctor({}, { client, config, stateDir: dir });

  assert.equal(out.ok, true);
  assert.deepEqual(
    client.calls.map(({ name }) => name),
    ["getMemoryStore", "listMemories"],
  );
});

test("cmdDoctor diagnoses a normally persisted 22 MiB escaped capture", async (t) => {
  const dir = tmp(t);
  const contentBytes = 22 * 1024 * 1024;
  enqueueRecord(dir, "large-session", {
    id: "large-session:1",
    sequence: 1,
    mode: "assistant_output",
    capturedAt: Date.now(),
    messages: [{
      role: "assistant",
      content: "\0".repeat(contentBytes),
      messageId: "large-message",
    }],
  }, { pendingMaxRecords: 10, pendingMaxBytes: 100 * 1024 * 1024 });
  const persistedBytes = fs.statSync(path.join(dir, "capture-state.json")).size;
  assert.ok(persistedBytes > contentBytes);
  assert.ok(persistedBytes < 2 * contentBytes);
  const client = makeFakeClient({ getMemoryStore: {}, listMemories: { memories: [] } });

  const out = await cmdDoctor({}, { client, config, stateDir: dir });

  assert.equal(out.capture.sessions[0].pendingBytes, contentBytes);
  assert.equal(out.capture.sessions[0].pendingRecords, 1);
});

test("cmdDoctor diagnoses escaped capture bytes distributed across sessions", async (t) => {
  const dir = tmp(t);
  const perSessionBytes = 11 * 1024 * 1024;
  for (const sessionId of ["large-a", "large-b"]) {
    enqueueRecord(dir, sessionId, {
      id: `${sessionId}:1`,
      sequence: 1,
      mode: "assistant_output",
      capturedAt: Date.now(),
      messages: [{
        role: "assistant",
        content: "\0".repeat(perSessionBytes),
        messageId: `${sessionId}-message`,
      }],
    }, { pendingMaxRecords: 10, pendingMaxBytes: 100 * 1024 * 1024 });
  }
  const persistedBytes = fs.statSync(path.join(dir, "capture-state.json")).size;
  assert.ok(persistedBytes > 2 * perSessionBytes);
  assert.ok(persistedBytes < 4 * perSessionBytes);
  const client = makeFakeClient({ getMemoryStore: {}, listMemories: { memories: [] } });

  const out = await cmdDoctor({}, { client, config, stateDir: dir });

  assert.deepEqual(
    out.capture.sessions.map(({ sessionId, pendingBytes }) => ({ sessionId, pendingBytes })),
    [
      { sessionId: "large-a", pendingBytes: perSessionBytes },
      { sessionId: "large-b", pendingBytes: perSessionBytes },
    ],
  );
});

test("cmdDoctor rejects capture state beyond the durable global bound before SDK calls", async (t) => {
  const dir = tmp(t);
  const file = path.join(dir, "capture-state.json");
  const descriptor = fs.openSync(file, "w", 0o600);
  try { fs.ftruncateSync(descriptor, MAX_CAPTURE_STATE_BYTES + 1); }
  finally { fs.closeSync(descriptor); }
  if (process.platform !== "win32") fs.chmodSync(file, 0o600);
  const client = makeFakeClient({ getMemoryStore: {}, listMemories: { memories: [] } });

  await assert.rejects(
    () => cmdDoctor({}, { client, config, stateDir: dir }),
    (error) => error.message === "local diagnostics failed: unknown",
  );

  assert.deepEqual(client.calls, []);
});

test("cmdDoctor rejects unknown capture root, session, and prompt fields", async (t) => {
  for (const [name, mutate] of [
    ["root", (state) => { state.root_secret_canary = true; }],
    ["session", (state) => { state.sessions.s1.session_secret_canary = true; }],
    ["prompt", (state) => { state.sessions.s1.prompt.prompt_secret_canary = true; }],
  ]) {
    const dir = tmp(t);
    registerPrompt(dir, "s1", "question", { tokenFactory: () => `token-${name}` });
    const file = path.join(dir, "capture-state.json");
    const state = JSON.parse(fs.readFileSync(file, "utf8"));
    mutate(state);
    const serialized = JSON.stringify(state);
    writePrivateStateFixture(file, serialized);
    const client = makeFakeClient({ getMemoryStore: {}, listMemories: { memories: [] } });

    await assert.rejects(
      () => cmdDoctor({}, { client, config, stateDir: dir }),
      (error) => error.message === "local diagnostics failed: unknown"
        && !error.stack.includes(`${name}_secret_canary`),
    );
    assert.deepEqual(client.calls, []);
    assert.equal(fs.readFileSync(file, "utf8"), serialized);
  }
});

test("cmdDoctor rejects non-object Dream state roots before remote calls", async (t) => {
  const dir = tmp(t);
  const file = path.join(dir, "session-state.json");
  for (const root of [[], null, "invalid-root-secret-canary"]) {
    const serialized = JSON.stringify(root);
    writePrivateStateFixture(file, serialized);
    const client = makeFakeClient({ getMemoryStore: {}, listMemories: { memories: [] } });

    await assert.rejects(
      () => cmdDoctor({}, { client, config, stateDir: dir }),
      (error) => error.message === "local diagnostics failed: unknown"
        && !error.stack.includes("invalid-root-secret-canary"),
    );
    assert.deepEqual(client.calls, []);
    assert.equal(fs.readFileSync(file, "utf8"), serialized);
  }
});

test("cmdDoctor rejects argument accessors before local or remote work", async (t) => {
  const dir = tmp(t);
  let getterCalls = 0;
  const args = {};
  Object.defineProperty(args, "uid", {
    enumerable: true,
    get() {
      getterCalls += 1;
      return "alice";
    },
  });
  const client = makeFakeClient({ getMemoryStore: {}, listMemories: { memories: [] } });

  await assert.rejects(
    () => cmdDoctor(args, { client, config, stateDir: dir }),
    /data property/i,
  );
  assert.equal(getterCalls, 0);
  assert.deepEqual(client.calls, []);
});

test("cmdDoctor rejects present non-string uid before diagnostics and SDK calls", async (t) => {
  let index = 0;
  for (const uid of [undefined, null, 0, false, {}]) {
    const dir = tmp(t);
    writePrivateStateFixture(
      path.join(dir, "session-state.json"),
      "uid-diagnostics-secret-canary is not JSON",
    );
    const client = makeFakeClient({ getMemoryStore: {}, listMemories: { memories: [] } });

    await assert.rejects(
      () => cmdDoctor({ uid }, {
        client,
        config: { ...config, storeName: `doctor-invalid-uid-${index++}` },
        stateDir: dir,
      }),
      /doctor uid must be a string/i,
    );
    assert.deepEqual(client.calls, []);
  }
});

test("cmdDream creates one-call profile task for tenant scope", async () => {
  const client = makeFakeClient({ getMemoryStore: {}, createMemoryDreamTask: { dreamId: "d1", status: "queued" } });
  const before = structuredClone(config);
  const out = await cmdDream({
    uid: "alice",
    "task-type": "profile",
    instructions: "聚合稳定画像",
  }, { client, config });
  assert.equal(out.dreamId, "d1");
  assert.deepEqual(client.calls.find(c => c.name === "createMemoryDreamTask").body, {
    memoryStoreName: "s",
    scopes: [{ appId: "a", tenantId: "alice", agentId: "*", runId: "*" }],
    taskType: "profile",
    instructions: "聚合稳定画像",
  });
  assert.deepEqual(config, before);
});

test("cmdDream validates explicit controls before store calls and preserves wait type", async () => {
  let index = 0;
  for (const [args, pattern] of [
    [{ "task-type": "other" }, /task type/i],
    [{ instructions: "中".repeat(1334) }, /4000 UTF-8 bytes/i],
    [{ "apply-mode": "auto" }, /apply mode/i],
    [{ wait: 0 }, /wait.*boolean/i],
  ]) {
    const client = makeFakeClient({
      getMemoryStore: {},
      createMemoryDreamTask: { dreamId: "unexpected" },
    });
    const invalidConfig = { ...config, storeName: `cli-invalid-control-${index++}` };
    await assert.rejects(() => cmdDream(args, { client, config: invalidConfig }), pattern);
    assert.equal(client.calls.length, 0);
  }
});

test("cmdDream rejects argument accessors without invoking them or the store", async () => {
  const values = new Map([
    ["task-type", "skill"],
    ["instructions", "extract a skill"],
    ["apply-mode", "proposal"],
    ["wait", false],
    ["uid", "alice"],
  ]);
  let index = 0;
  for (const [key, value] of values) {
    let getterCalls = 0;
    const args = {};
    Object.defineProperty(args, key, {
      enumerable: true,
      get() {
        getterCalls += 1;
        return value;
      },
    });
    const client = makeFakeClient({
      getMemoryStore: {},
      createMemoryDreamTask: { dreamId: "unexpected" },
    });

    await assert.rejects(
      () => cmdDream(args, {
        client,
        config: { ...config, storeName: `cli-accessor-${index++}` },
      }),
      /data property/i,
    );
    assert.equal(getterCalls, 0);
    assert.equal(client.calls.length, 0);
  }
});

test("cmdDream preserves explicit undefined controls for strict validation", async () => {
  let index = 0;
  for (const key of ["task-type", "instructions", "apply-mode", "wait"]) {
    const args = { [key]: undefined };
    const client = makeFakeClient({
      getMemoryStore: {},
      createMemoryDreamTask: { dreamId: "unexpected" },
    });

    await assert.rejects(() => cmdDream(args, {
      client,
      config: { ...config, storeName: `cli-undefined-${index++}` },
    }));
    assert.equal(client.calls.length, 0);
  }
});

test("cmdDream rejects inherited, symbol, non-enumerable, and non-plain arguments", async () => {
  const inherited = Object.create({ "task-type": "skill" });
  const symbol = { "task-type": "skill", [Symbol("canary")]: true };
  const nonEnumerable = {};
  Object.defineProperty(nonEnumerable, "task-type", {
    value: "skill",
    enumerable: false,
  });
  let index = 0;
  for (const args of [inherited, symbol, nonEnumerable, new (class DreamArgs {})()]) {
    const client = makeFakeClient({
      getMemoryStore: {},
      createMemoryDreamTask: { dreamId: "unexpected" },
    });

    await assert.rejects(() => cmdDream(args, {
      client,
      config: { ...config, storeName: `cli-shape-${index++}` },
    }));
    assert.equal(client.calls.length, 0);
  }
});

test("cmdDream accepts null-prototype arguments", async () => {
  const args = Object.assign(Object.create(null), {
    uid: "alice",
    "task-type": "skill",
    instructions: "extract a skill",
  });
  const client = makeFakeClient({
    getMemoryStore: {},
    createMemoryDreamTask: { dreamId: "null-prototype", status: "queued" },
  });

  await cmdDream(args, {
    client,
    config: { ...config, storeName: "cli-null-prototype" },
  });
  assert.equal(
    client.calls.find(({ name }) => name === "createMemoryDreamTask").body.taskType,
    "skill",
  );
});

test("main returns immediately when a stubbed process.exit handles an invalid command", async () => {
  const originalExit = process.exit;
  const originalWrite = process.stderr.write;
  const exits = [];
  let stderr = "";
  process.exit = (code) => { exits.push(code); };
  process.stderr.write = (chunk) => {
    stderr += chunk;
    return true;
  };
  try {
    await main(["invalid-command"]);
  } finally {
    process.exit = originalExit;
    process.stderr.write = originalWrite;
  }

  assert.deepEqual(exits, [1]);
  assert.equal(stderr, "usage: tablestore-memory <search|add|doctor|dream> [args]\n");
});

test("CLI executes through an npm-style symlink", (t) => {
  const dir = tmp(t);
  const binDir = path.join(dir, "node_modules", ".bin");
  fs.mkdirSync(binDir, { recursive: true });
  const link = path.join(binDir, "tablestore-memory");
  const sourceCli = fileURLToPath(new URL("../bin/cli.mjs", import.meta.url));
  try {
    fs.symlinkSync(sourceCli, link, "file");
  } catch (error) {
    if (["EACCES", "ENOSYS", "EPERM"].includes(error?.code)) {
      t.skip(`symlinks unavailable: ${error.code}`);
      return;
    }
    throw error;
  }

  const result = spawnSync(process.execPath, [link], { encoding: "utf8" });
  assert.equal(result.status, 0);
  assert.equal(result.stdout, "");
  assert.equal(
    result.stderr,
    "usage: tablestore-memory <search|add|doctor|dream> [args]\n",
  );
});

for (const [name, args, expected] of [
  ["task type", ["--task-type", "other"], "dream --task-type must be memory, profile, or skill\n"],
  ["UTF-8 instructions", ["--instructions", "中".repeat(1334)], "dream --instructions exceeds 4000 bytes\n"],
  ["apply mode", ["--apply-mode", "auto"], "dream --apply-mode must be proposal or safe_auto\n"],
]) {
  test(`CLI rejects invalid ${name} before client creation without leaking secrets`, (t) => {
    const result = runCli(t, args);
    assert.equal(result.status, 1);
    assert.equal(result.stdout, "");
    assert.equal(result.stderr, expected);
    assert.deepEqual(result.calls, []);
    assert.doesNotMatch(
      `${result.stdout}${result.stderr}`,
      /cli-(?:endpoint|instance|secret)-canary|中中中/,
    );
  });
}

test("CLI accepts exactly 4000 UTF-8 instruction bytes", (t) => {
  const instructions = `${"中".repeat(1333)}a`;
  assert.equal(Buffer.byteLength(instructions, "utf8"), 4000);

  const result = runCli(t, [
    "--uid", "alice",
    "--task-type", "skill",
    "--instructions", instructions,
  ]);

  assert.equal(result.status, 0, result.stderr);
  const body = result.calls.find(({ name }) => name === "createMemoryDreamTask")?.body;
  assert.deepEqual(body, {
    memoryStoreName: "claude_code_mem",
    scopes: [{ appId: "claude-code", tenantId: "alice", agentId: "*", runId: "*" }],
    taskType: "skill",
    instructions,
  });
});

for (const [scenario, category] of [["store", "auth"], ["dream", "network"]]) {
  test(`CLI sanitizes ${scenario} failures to a safe Dream category`, (t) => {
    const result = runCli(t, [
      "--task-type", "skill",
      "--instructions", "cli-instructions-canary",
    ], { scenario });

    assert.equal(result.status, 1);
    assert.equal(result.stdout, "");
    assert.equal(result.stderr, `tablestore-memory-cli: dream failed: ${category}\n`);
    assert.doesNotMatch(
      `${result.stdout}${result.stderr}`,
      /cli-(?:sdk|secret|instructions|endpoint|instance)-canary/,
    );
  });
}

for (const [scenario, category] of [["store", "auth"], ["list", "network"]]) {
  test(`CLI sanitizes doctor ${scenario} failures to a safe category`, (t) => {
    const result = runCli(t, [], { scenario, command: "doctor" });

    assert.equal(result.status, 1);
    assert.equal(result.stdout, "");
    assert.equal(result.stderr, `tablestore-memory-cli: doctor failed: ${category}\n`);
    assert.doesNotMatch(
      `${result.stdout}${result.stderr}`,
      /cli-(?:sdk|secret|instructions|endpoint|instance)-canary/,
    );
  });
}

test("dream command documents task overrides and memory-only apply mode", () => {
  const document = fs.readFileSync(
    fileURLToPath(new URL("../commands/dream.md", import.meta.url)),
    "utf8",
  );
  assert.match(
    document,
    /^---\ndescription: Run a Dream memory, profile, or skill task now\nargument-hint: "\[--uid <id>\] \[--task-type memory\|profile\|skill\] \[--instructions <text>\] \[--apply-mode proposal\|safe_auto\] \[--wait\]"\n---\n/,
  );
  assert.match(document, /--apply-mode.*only applies to memory tasks/i);
  assert.match(
    document,
    /!`node "\$\{CLAUDE_PLUGIN_ROOT\}\/dist\/cli\.mjs" dream \$ARGUMENTS`/,
  );
});

test("doctor command documents safe capture and configured Dream diagnostics", () => {
  const document = fs.readFileSync(
    fileURLToPath(new URL("../commands/doctor.md", import.meta.url)),
    "utf8",
  );
  for (const pattern of [
    /writeback mode/i,
    /Dream task type/i,
    /Dream configuration error/i,
    /Dream ID, status, and error/i,
    /pending record and byte counts/i,
    /uploaded batch count/i,
    /unresolved required metadata key names/i,
    /expired pending record count/i,
    /capturePaused/i,
    /last upload error/i,
    /The `capture` diagnostics never show dynamic metadata values.*prompt.*output content/is,
  ]) {
    assert.match(document, pattern);
  }
  assert.match(
    document,
    /!`node "\$\{CLAUDE_PLUGIN_ROOT\}\/dist\/cli\.mjs" doctor`/,
  );
});
