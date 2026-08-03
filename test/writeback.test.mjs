// test/writeback.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { runWriteback } from "../src/hooks/writeback.mjs";
import { runConsolidate } from "../src/hooks/consolidate.mjs";
import { runSessionDreams } from "../src/core/session-dream.mjs";
import { makeFakeClient } from "./helpers/fake-client.mjs";
import {
  MAX_CAPTURE_STATE_BYTES,
  MAX_CONFIGURED_PENDING_BYTES,
} from "../src/core/capture-limits.mjs";
import {
  advanceSessionCompletedTurns,
  claimSessionDream,
  getCursor,
  getLegacyWritebackSnapshot,
  getSessionState,
  rebaseLegacySessionDreamProgress,
  setCursor,
  updateSessionState,
} from "../src/core/state.mjs";
import {
  claimRecords,
  getCaptureSession,
  enqueueRecord,
  registerPrompt,
  setMetadataByToken,
  summarizeLocalDiagnostics,
} from "../src/core/capture-state.mjs";

function tmp(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tsm-wb-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}
const L = (role, content) => JSON.stringify({ type: role, message: { role, content } });
const pairs = (count) => Array.from({ length: count }, (_, i) => [
  L("user", `u${i + 1}`),
  L("assistant", `a${i + 1}`),
]).flat().join("\n");
const config = {
  storeName: "s", appId: "a", tenantId: "t", agentId: "g",
  writebackEnabled: true, autoCreateStore: true,
  writeback: {
    mode: "legacy_transcript",
    dynamicMetadata: {},
    pendingMaxRecords: 1000,
    pendingMaxBytes: 10 * 1024 * 1024,
    claimTtlMs: 300000,
  },
};
const safeConfig = (mode, dynamicMetadata = {}) => ({
  ...config,
  writeback: { ...config.writeback, mode, dynamicMetadata },
  dream: { enabled: false },
});

function assertBoundedAdds(adds) {
  for (const { body } of adds) {
    assert.ok(body.messages.length <= 20);
    assert.ok(body.messages.reduce(
      (total, message) => total + Buffer.byteLength(message.content, "utf8"),
      0,
    ) <= 32000);
  }
}

function queuedOutput(sequence, content) {
  return {
    id: `s1:${sequence}`,
    sequence,
    mode: "assistant_output",
    capturedAt: sequence,
    messages: [{
      role: "assistant",
      content,
      messageId: `s1:${sequence}:m`,
    }],
  };
}

test("safe writeback rejects unknown current capture fields before SDK work", async (t) => {
  const dir = tmp(t);
  registerPrompt(dir, "s1", "prompt", { tokenFactory: () => "token" });
  const file = path.join(dir, "capture-state.json");
  const state = JSON.parse(fs.readFileSync(file, "utf8"));
  state.hook_unknown_secret_canary = true;
  const serialized = JSON.stringify(state);
  fs.writeFileSync(file, serialized, { mode: 0o600 });
  if (process.platform !== "win32") fs.chmodSync(file, 0o600);
  const client = makeFakeClient();

  await assert.rejects(
    runWriteback({ session_id: "s1", last_assistant_message: "answer" }, {
      client,
      config: safeConfig("conversation"),
      stateDir: dir,
      logger: recordingLogger(),
    }),
    (error) => error.message === "invalid capture state: current schema has unknown fields"
      && !error.stack.includes("hook_unknown_secret_canary"),
  );
  assert.deepEqual(client.calls, []);
  assert.equal(fs.readFileSync(file, "utf8"), serialized);
});

function recordingLogger() {
  const warnings = [];
  return {
    warnings,
    warn(message) { warnings.push(String(message)); },
    debug() {},
  };
}

function deferred() {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
}

async function waitUntil(predicate, message, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error(message);
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
}

function trackChild(t, child) {
  const closed = new Promise((resolve) => {
    child.once("close", resolve);
    child.once("error", resolve);
  });
  t.after(async () => {
    if (child.exitCode == null && child.signalCode == null) child.kill("SIGKILL");
    await closed;
  });
}

function runWritebackMain(t, stdin) {
  const script = fileURLToPath(new URL("../src/hooks/writeback.mjs", import.meta.url));
  const child = spawn(process.execPath, [script], {
    env: { ...process.env, TABLESTORE_MEMORY_DEBUG: "" },
    stdio: ["pipe", "pipe", "pipe"],
  });
  trackChild(t, child);
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (chunk) => { stdout += chunk; });
  child.stderr.on("data", (chunk) => { stderr += chunk; });
  child.stdin.end(stdin);
  return new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("exit", (code) => resolve({ code, stdout, stderr }));
  });
}

function spawnStandaloneWriteback(t, dir, output, { pauseBeforeBuild = false } = {}) {
  const moduleUrl = new URL("../src/hooks/writeback.mjs", import.meta.url).href;
  const captureModuleUrl = new URL("../src/core/capture.mjs", import.meta.url).href;
  let loaderArgs = [];
  let env = process.env;
  if (pauseBeforeBuild) {
    const loaderPath = path.join(dir, ".test-pause-capture-loader.mjs");
    fs.writeFileSync(loaderPath, `
      export async function load(url, context, nextLoad) {
        const target = process.env.TEST_CAPTURE_MODULE_URL;
        if (url !== target) return nextLoad(url, context);
        const originalUrl = \`\${url}?test-original\`;
        const pauseDir = process.env.TEST_CAPTURE_PAUSE_DIR;
        return {
          format: "module",
          shortCircuit: true,
          source: [
            'import fs from "node:fs";',
            'import path from "node:path";',
            \`import * as original from \${JSON.stringify(originalUrl)};\`,
            \`export * from \${JSON.stringify(originalUrl)};\`,
            \`const pauseDir = \${JSON.stringify(pauseDir)};\`,
            'const waiter = new Int32Array(new SharedArrayBuffer(4));',
            'export function buildCapturedRecord(options) {',
            '  fs.writeFileSync(path.join(pauseDir, ".test-build-paused"), "ready");',
            '  while (!fs.existsSync(path.join(pauseDir, ".test-build-release"))) {',
            '    Atomics.wait(waiter, 0, 0, 10);',
            '  }',
            '  return original.buildCapturedRecord(options);',
            '}',
          ].join("\\n"),
        };
      }
    `);
    loaderArgs = ["--experimental-loader", pathToFileURL(loaderPath).href];
    env = {
      ...process.env,
      TEST_CAPTURE_MODULE_URL: captureModuleUrl,
      TEST_CAPTURE_PAUSE_DIR: dir,
    };
  }
  const code = `
    const [dir, output] = process.argv.slice(1);
    const { runWriteback } = await import(${JSON.stringify(moduleUrl)});
    const config = {
      storeName: "race-store",
      appId: "a",
      tenantId: "t",
      agentId: "g",
      writebackEnabled: true,
      autoCreateStore: true,
      writeback: {
        mode: "assistant_output",
        dynamicMetadata: { cluster: { description: "cluster", required: true } },
        pendingMaxRecords: 10,
        pendingMaxBytes: 32 * 1024 * 1024,
        claimTtlMs: 300000,
      },
      dream: { enabled: false },
    };
    await runWriteback(
      { session_id: "race", last_assistant_message: output },
      { client: {}, config, stateDir: dir },
    );
  `;
  return runChild(t, process.execPath, [
    ...loaderArgs,
    "--input-type=module",
    "-e",
    code,
    dir,
    output,
  ], { env });
}

function runChild(t, command, args, { env = process.env } = {}) {
  const child = spawn(command, args, { env, stdio: ["ignore", "ignore", "pipe"] });
  trackChild(t, child);
  let stderr = "";
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk) => { stderr += chunk; });
  const done = new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("exit", (code) => {
      if (code === 0) resolve();
      else reject(new Error(`child exited ${code}: ${stderr}`));
    });
  });
  done.catch(() => {});
  return { child, done };
}

test("writes new messages and advances cursor", async (t) => {
  const dir = tmp(t);
  const tp = path.join(dir, "t.jsonl");
  fs.writeFileSync(tp, [L("user", "hello"), L("assistant", "hi there")].join("\n"));
  const client = makeFakeClient({ getMemoryStore: {}, addMemories: {} });
  await runWriteback({ session_id: "s1", transcript_path: tp }, { client, config, stateDir: dir });
  const add = client.calls.find(c => c.name === "addMemories");
  assert.equal(add.body.messages.length, 2);
  assert.equal(add.body.scope.runId, "s1");
  assert.equal(add.body.scope.agentId, "g");
  assert.equal(getCursor(dir, "s1"), 2);
});

test("second run with no new messages does not write", async (t) => {
  const dir = tmp(t);
  const tp = path.join(dir, "t.jsonl");
  fs.writeFileSync(tp, [L("user", "hello"), L("assistant", "hi")].join("\n"));
  const client = makeFakeClient({ getMemoryStore: {}, addMemories: {} });
  await runWriteback({ session_id: "s1", transcript_path: tp }, { client, config, stateDir: dir });
  client.calls.length = 0;
  await runWriteback({ session_id: "s1", transcript_path: tp }, { client, config, stateDir: dir });
  assert.ok(!client.calls.some(c => c.name === "addMemories"));
});

test("waits for a complete user-assistant turn before advancing the cursor", async (t) => {
  const dir = tmp(t);
  const tp = path.join(dir, "t.jsonl");
  const client = makeFakeClient({ getMemoryStore: {}, addMemories: {} });

  fs.writeFileSync(tp, L("user", "a"));
  await runWriteback({ session_id: "s1", transcript_path: tp }, { client, config, stateDir: dir });
  assert.equal(client.calls.filter((c) => c.name === "addMemories").length, 0);
  assert.equal(getCursor(dir, "s1"), 0);

  fs.writeFileSync(tp, [L("user", "a"), L("assistant", "b"), L("user", "c")].join("\n"));
  await runWriteback({ session_id: "s1", transcript_path: tp }, { client, config, stateDir: dir });
  let adds = client.calls.filter((c) => c.name === "addMemories");
  assert.deepEqual(adds[0].body.messages.map(({ role, content }) => ({ role, content })), [
    { role: "user", content: "a" },
    { role: "assistant", content: "b" },
  ]);
  assert.equal(getCursor(dir, "s1"), 2);

  fs.writeFileSync(tp, [L("user", "a"), L("assistant", "b"), L("user", "c"), L("assistant", "d")].join("\n"));
  await runWriteback({ session_id: "s1", transcript_path: tp }, { client, config, stateDir: dir });
  adds = client.calls.filter((c) => c.name === "addMemories");
  assert.deepEqual(adds[1].body.messages.map(({ role, content }) => ({ role, content })), [
    { role: "user", content: "c" },
    { role: "assistant", content: "d" },
  ]);
  assert.equal(getCursor(dir, "s1"), 4);
});

test("uses the Stop hook final assistant message without delaying or duplicating the turn", async (t) => {
  const dir = tmp(t);
  const tp = path.join(dir, "t.jsonl");
  const client = makeFakeClient({ getMemoryStore: {}, addMemories: {} });

  fs.writeFileSync(tp, L("user", "a"));
  await runWriteback(
    { session_id: "s1", transcript_path: tp, last_assistant_message: "b" },
    { client, config, stateDir: dir },
  );
  let adds = client.calls.filter((c) => c.name === "addMemories");
  assert.deepEqual(adds[0].body.messages.map(({ role, content }) => ({ role, content })), [
    { role: "user", content: "a" },
    { role: "assistant", content: "b" },
  ]);
  assert.equal(getCursor(dir, "s1"), 2);

  fs.writeFileSync(tp, [L("user", "a"), L("assistant", "b"), L("user", "c")].join("\n"));
  await runWriteback(
    { session_id: "s1", transcript_path: tp, last_assistant_message: "d" },
    { client, config, stateDir: dir },
  );
  adds = client.calls.filter((c) => c.name === "addMemories");
  assert.deepEqual(adds[1].body.messages.map(({ role, content }) => ({ role, content })), [
    { role: "user", content: "c" },
    { role: "assistant", content: "d" },
  ]);
  assert.equal(getCursor(dir, "s1"), 4);

  fs.writeFileSync(tp, [L("user", "a"), L("assistant", "b"), L("user", "c"), L("assistant", "d")].join("\n"));
  await runWriteback(
    { session_id: "s1", transcript_path: tp, last_assistant_message: "d" },
    { client, config, stateDir: dir },
  );
  assert.equal(client.calls.filter((c) => c.name === "addMemories").length, 2);
  assert.equal(getCursor(dir, "s1"), 4);
});

test("merges visible assistant fragments from one completed turn", async (t) => {
  const dir = tmp(t);
  const tp = path.join(dir, "t.jsonl");
  fs.writeFileSync(tp, [
    L("user", "question"),
    L("assistant", "first visible fragment"),
    L("assistant", [{ type: "tool_use", name: "Read", input: {} }]),
    L("user", [{ type: "tool_result", content: "ignored" }]),
  ].join("\n"));
  const client = makeFakeClient({ getMemoryStore: {}, addMemories: {} });

  await runWriteback(
    { session_id: "s1", transcript_path: tp, last_assistant_message: "final visible fragment" },
    { client, config, stateDir: dir },
  );

  const add = client.calls.find((c) => c.name === "addMemories");
  assert.deepEqual(add.body.messages.map(({ role, content }) => ({ role, content })), [
    { role: "user", content: "question" },
    { role: "assistant", content: "first visible fragment\nfinal visible fragment" },
  ]);
  assert.equal(getCursor(dir, "s1"), 5);

  fs.appendFileSync(tp, `\n${L("assistant", "final visible fragment")}`);
  await runWriteback(
    { session_id: "s1", transcript_path: tp, last_assistant_message: "final visible fragment" },
    { client, config, stateDir: dir },
  );
  assert.equal(client.calls.filter((c) => c.name === "addMemories").length, 1);
});

test("keeps an oversized completed turn in one bounded request", async (t) => {
  const dir = tmp(t);
  const tp = path.join(dir, "t.jsonl");
  fs.writeFileSync(tp, [L("user", "用".repeat(6000)), L("assistant", "答".repeat(6000))].join("\n"));
  const client = makeFakeClient({ getMemoryStore: {}, addMemories: {} });

  await runWriteback({ session_id: "s1", transcript_path: tp }, { client, config, stateDir: dir });

  const adds = client.calls.filter((c) => c.name === "addMemories");
  assert.equal(adds.length, 1);
  assert.deepEqual(adds[0].body.messages.map((message) => message.role), ["user", "assistant"]);
  assert.ok(adds[0].body.messages.every((message) => message.content.length > 0));
  assert.ok(adds[0].body.messages.reduce(
    (total, message) => total + Buffer.byteLength(message.content, "utf8"),
    0,
  ) <= 32000);
  assert.equal(getCursor(dir, "s1"), 2);
});

test("checkpoints each successful batch and retries only the failed suffix", async (t) => {
  const dir = tmp(t);
  const tp = path.join(dir, "t.jsonl");
  fs.writeFileSync(tp, pairs(13));
  let attempt = 0;
  const first = makeFakeClient({
    getMemoryStore: {},
    addMemories: () => {
      attempt++;
      if (attempt === 2) throw new Error("transient second-batch failure");
      return {};
    },
  });

  await assert.rejects(() => runWriteback(
    { session_id: "s1", transcript_path: tp },
    { client: first, config, stateDir: dir },
  ), /second-batch/);
  assert.equal(getCursor(dir, "s1"), 20);

  const retry = makeFakeClient({ getMemoryStore: {}, addMemories: {} });
  await runWriteback(
    { session_id: "s1", transcript_path: tp },
    { client: retry, config, stateDir: dir },
  );
  assert.deepEqual(
    retry.calls.filter((c) => c.name === "addMemories").map((c) => c.body.messages.length),
    [6],
  );
  assert.equal(getCursor(dir, "s1"), 26);
});

test("disabled writeback is a no-op", async (t) => {
  const dir = tmp(t);
  const client = makeFakeClient({});
  await runWriteback({ session_id: "s1", transcript_path: "/nope" },
    { client, config: { ...config, writebackEnabled: false }, stateDir: dir });
  assert.equal(client.calls.length, 0);
});

test("queues exact-session Dream at 20 and 40 completed turns", async (t) => {
  const dir = tmp(t);
  const tp = path.join(dir, "t.jsonl");
  const dreamConfig = {
    ...config,
    dream: { enabled: true, applyMode: "safe_auto", confidence: 0.9 },
  };
  const client = makeFakeClient({
    getMemoryStore: {},
    addMemories: {},
    createMemoryDreamTask: (body) => ({
      dreamId: `d${body.scopes[0].runId}-${client.calls.filter((c) => c.name === "createMemoryDreamTask").length}`,
      status: "queued",
    }),
  });

  fs.writeFileSync(tp, pairs(20));
  await runWriteback({ session_id: "claude-s1", transcript_path: tp }, { client, config: dreamConfig, stateDir: dir });
  fs.writeFileSync(tp, pairs(40));
  await runWriteback({ session_id: "claude-s1", transcript_path: tp }, { client, config: dreamConfig, stateDir: dir });

  const dreams = client.calls.filter((c) => c.name === "createMemoryDreamTask");
  assert.equal(dreams.length, 2);
  assert.deepEqual(dreams[0].body.scopes, [{ appId: "a", tenantId: "t", agentId: "g", runId: "claude-s1" }]);
  assert.deepEqual(dreams[1].body.scopes, dreams[0].body.scopes);
  assert.equal(getSessionState(dir, "claude-s1").completedTurns, 40);
  assert.equal(getSessionState(dir, "claude-s1").lastDreamTurn, 40);
});

test("assistant_output queues the configured skill Dream at 20 uploaded records", async (t) => {
  const dir = tmp(t);
  const cfg = {
    ...safeConfig("assistant_output"),
    dream: {
      enabled: true,
      taskType: "skill",
      instructions: "提取诊断步骤",
      applyMode: "safe_auto",
      confidence: 0.9,
    },
  };
  const client = makeFakeClient({
    getMemoryStore: {},
    addMemories: {},
    createMemoryDreamTask: { dreamId: "skill-20", status: "queued" },
  });

  for (let turn = 1; turn <= 20; turn += 1) {
    registerPrompt(dir, "s1", `u${turn}`);
    await runWriteback(
      { session_id: "s1", last_assistant_message: `a${turn}` },
      { client, config: cfg, stateDir: dir },
    );
  }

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
    completedTurns: 20,
    lastDreamTurn: 20,
    dreamId: "skill-20",
    dreamStatus: "queued",
    dreamLastError: "",
  });
  assert.equal(getSessionState(dir, "s1", "memory").lastDreamTurn, 0);
});

test("switching configured Dream types uses independent periodic watermarks", async (t) => {
  const dir = tmp(t);
  const base = safeConfig("assistant_output");
  const client = makeFakeClient({
    getMemoryStore: {},
    addMemories: {},
    createMemoryDreamTask: (body) => ({
      dreamId: `${body.taskType}-${client.calls.filter(
        (call) => call.name === "createMemoryDreamTask",
      ).length}`,
      status: "queued",
    }),
  });
  const configured = (taskType) => ({
    ...base,
    dream: {
      enabled: true,
      taskType,
      instructions: "",
      applyMode: "safe_auto",
      confidence: 0.9,
    },
  });

  for (let turn = 1; turn <= 22; turn += 1) {
    const taskType = turn <= 20 ? "memory" : (turn === 21 ? "skill" : "profile");
    registerPrompt(dir, "s1", `u${turn}`);
    await runWriteback(
      { session_id: "s1", last_assistant_message: `a${turn}` },
      { client, config: configured(taskType), stateDir: dir },
    );
  }

  assert.deepEqual(
    client.calls.filter((call) => call.name === "createMemoryDreamTask")
      .map((call) => call.body.taskType),
    ["memory", "skill", "profile"],
  );
  assert.equal(getSessionState(dir, "s1", "memory").lastDreamTurn, 20);
  assert.equal(getSessionState(dir, "s1", "skill").lastDreamTurn, 21);
  assert.equal(getSessionState(dir, "s1", "profile").lastDreamTurn, 22);
});

test("does not queue periodic Dream when automatic Dream is disabled", async (t) => {
  const dir = tmp(t);
  const tp = path.join(dir, "t.jsonl");
  fs.writeFileSync(tp, pairs(20));
  const client = makeFakeClient({ getMemoryStore: {}, addMemories: {} });
  await runWriteback(
    { session_id: "claude-s1", transcript_path: tp },
    { client, config: { ...config, dream: { enabled: false } }, stateDir: dir },
  );
  assert.equal(client.calls.filter((c) => c.name === "createMemoryDreamTask").length, 0);
  assert.equal(getSessionState(dir, "claude-s1").completedTurns, 20);
  assert.equal(getSessionState(dir, "claude-s1").lastDreamTurn, 0);
});

test("failed periodic Dream keeps its watermark retryable", async (t) => {
  const dir = tmp(t);
  const tp = path.join(dir, "t.jsonl");
  const dreamConfig = {
    ...config,
    dream: { enabled: true, applyMode: "safe_auto", confidence: 0.9 },
  };
  fs.writeFileSync(tp, pairs(20));
  const failed = makeFakeClient({
    getMemoryStore: {},
    addMemories: {},
    createMemoryDreamTask: new Error("dream unavailable"),
  });
  await assert.rejects(() => runWriteback(
    { session_id: "claude-s1", transcript_path: tp },
    { client: failed, config: dreamConfig, stateDir: dir },
  ), (error) => error.message === "dream failed: unknown"
    && !error.stack.includes("dream unavailable"));
  assert.equal(getSessionState(dir, "claude-s1").completedTurns, 20);
  assert.equal(getSessionState(dir, "claude-s1").lastDreamTurn, 0);
  assert.equal(getSessionState(dir, "claude-s1").dreamStatus, "failed");
  assert.equal(getSessionState(dir, "claude-s1").dreamLastError, "unknown");

  fs.writeFileSync(tp, pairs(21));
  const retry = makeFakeClient({
    getMemoryStore: {},
    addMemories: {},
    createMemoryDreamTask: { dreamId: "d-retry", status: "queued" },
  });
  await runWriteback(
    { session_id: "claude-s1", transcript_path: tp },
    { client: retry, config: dreamConfig, stateDir: dir },
  );
  const dream = retry.calls.find((c) => c.name === "createMemoryDreamTask");
  assert.deepEqual(dream.body.scopes, [{ appId: "a", tenantId: "t", agentId: "g", runId: "claude-s1" }]);
  assert.equal(getSessionState(dir, "claude-s1").lastDreamTurn, 21);
});

test("all SDK Dream statuses owner-commit and missing status defaults to queued", async (t) => {
  const statuses = [
    "queued",
    "running",
    "planning",
    "applying",
    "completed",
    "completed_with_failures",
    "failed",
    "cancelled",
    undefined,
  ];
  const cfg = {
    ...safeConfig("assistant_output"),
    dream: {
      enabled: true,
      taskType: "skill",
      instructions: "",
      applyMode: "safe_auto",
      confidence: 0.9,
    },
  };
  for (const [index, status] of statuses.entries()) {
    const dir = tmp(t);
    advanceSessionCompletedTurns(dir, "s1", 20);
    const response = { dreamId: `skill-${index}` };
    if (status !== undefined) response.status = status;
    const client = makeFakeClient({ createMemoryDreamTask: response });
    assert.equal((await runSessionDreams({
      client,
      config: cfg,
      logger: recordingLogger(),
      dir,
      sessionId: "s1",
      scope: { appId: "a", tenantId: "t", agentId: "g", runId: "s1" },
      taskType: "skill",
      targetTurn: 20,
      leaseTtlMs: cfg.writeback.claimTtlMs,
    })).status, "committed");
    const state = getSessionState(dir, "s1", "skill");
    assert.equal(state.dreamStatus, status ?? "queued");
    assert.equal(state.lastDreamTurn, 20);
    assert.equal(Object.hasOwn(state, "dreamLease"), false);
  }
});

test("unknown or malformed SDK Dream status fails safely and releases its lease", async (t) => {
  const cfg = {
    ...safeConfig("assistant_output"),
    dream: {
      enabled: true,
      taskType: "skill",
      instructions: "",
      applyMode: "safe_auto",
      confidence: 0.9,
    },
  };
  for (const status of ["accepted", 42, null]) {
    const dir = tmp(t);
    advanceSessionCompletedTurns(dir, "s1", 20);
    const client = makeFakeClient({
      createMemoryDreamTask: { dreamId: "bad-status", status },
    });
    await assert.rejects(() => runSessionDreams({
      client,
      config: cfg,
      logger: recordingLogger(),
      dir,
      sessionId: "s1",
      scope: { appId: "a", tenantId: "t", agentId: "g", runId: "s1" },
      taskType: "skill",
      targetTurn: 20,
      leaseTtlMs: cfg.writeback.claimTtlMs,
    }), (error) => error.message === "dream failed: invalid_response");
    assert.deepEqual(getSessionState(dir, "s1", "skill"), {
      completedTurns: 20,
      lastDreamTurn: 0,
      dreamStatus: "failed",
      dreamLastError: "invalid_response",
      dreamPendingTargets: { skill: 20 },
    });
  }
});

test("accessor-backed SDK Dream responses fail safely without invoking getters", async (t) => {
  const dir = tmp(t);
  advanceSessionCompletedTurns(dir, "s1", 20);
  let getterInvoked = false;
  const response = { status: "queued" };
  Object.defineProperty(response, "dreamId", {
    enumerable: true,
    get() {
      getterInvoked = true;
      throw new Error("response-getter-canary");
    },
  });
  const cfg = {
    ...safeConfig("assistant_output"),
    dream: {
      enabled: true,
      taskType: "skill",
      instructions: "",
      applyMode: "safe_auto",
      confidence: 0.9,
    },
  };
  const client = makeFakeClient({ createMemoryDreamTask: response });

  await assert.rejects(() => runSessionDreams({
    client,
    config: cfg,
    logger: recordingLogger(),
    dir,
    sessionId: "s1",
    scope: { appId: "a", tenantId: "t", agentId: "g", runId: "s1" },
    taskType: "skill",
    targetTurn: 20,
    leaseTtlMs: cfg.writeback.claimTtlMs,
  }), (error) => error.message === "dream failed: invalid_response");
  assert.equal(getterInvoked, false);
  assert.deepEqual(getSessionState(dir, "s1", "skill"), {
    completedTurns: 20,
    lastDreamTurn: 0,
    dreamStatus: "failed",
    dreamLastError: "invalid_response",
    dreamPendingTargets: { skill: 20 },
  });
});

test("Dream failures persist, log, and propagate only a safe category", async (t) => {
  const dir = tmp(t);
  updateSessionState(dir, "s1", { completedTurns: 20 });
  registerPrompt(dir, "s1", "trusted prompt");
  const canaries = [
    "instruction-canary",
    "api-key-canary",
    "token-canary",
  ];
  const raw = Object.assign(new Error(`network ${canaries.join(" ")}`), {
    code: "ECONNRESET",
  });
  const client = makeFakeClient({
    getMemoryStore: {},
    addMemories: {},
    createMemoryDreamTask: raw,
  });
  const cfg = {
    ...safeConfig("assistant_output"),
    dream: {
      enabled: true,
      taskType: "skill",
      instructions: canaries[0],
      applyMode: "safe_auto",
      confidence: 0.9,
    },
  };
  const logger = recordingLogger();
  let propagated;
  await assert.rejects(
    () => runWriteback(
      { session_id: "s1", last_assistant_message: "safe answer" },
      { client, config: cfg, logger, stateDir: dir },
    ),
    (error) => {
      propagated = error;
      return error.message === "dream failed: network";
    },
  );

  const state = getSessionState(dir, "s1", "skill");
  assert.equal(state.lastDreamTurn, 0);
  assert.equal(state.dreamStatus, "failed");
  assert.equal(state.dreamLastError, "network");
  assert.deepEqual(logger.warnings, ["dream failed: network"]);
  const exposed = JSON.stringify({ state, warnings: logger.warnings, stack: propagated.stack });
  for (const canary of canaries) assert.doesNotMatch(exposed, new RegExp(canary));
});

test("hostile thrown objects fail closed without leaking or retaining the Dream lease", async (t) => {
  const dir = tmp(t);
  advanceSessionCompletedTurns(dir, "s1", 20);
  const canary = "proxy-trap-secret";
  const hostile = new Proxy(Object.create(null), {
    getOwnPropertyDescriptor() { throw new Error(canary); },
    getPrototypeOf() { throw new Error(canary); },
  });
  const cfg = {
    ...safeConfig("assistant_output"),
    dream: {
      enabled: true,
      taskType: "skill",
      instructions: "",
      applyMode: "safe_auto",
      confidence: 0.9,
    },
  };
  const client = makeFakeClient({
    createMemoryDreamTask() { throw hostile; },
  });
  let propagated;

  await assert.rejects(() => runSessionDreams({
    client,
    config: cfg,
    logger: recordingLogger(),
    dir,
    sessionId: "s1",
    scope: { appId: "a", tenantId: "t", agentId: "g", runId: "s1" },
    taskType: "skill",
    targetTurn: 20,
    leaseTtlMs: cfg.writeback.claimTtlMs,
  }), (error) => {
    propagated = error;
    return error.message === "dream failed: unknown";
  });
  assert.doesNotMatch(propagated.stack, new RegExp(canary));
  assert.deepEqual(getSessionState(dir, "s1", "skill"), {
    completedTurns: 20,
    lastDreamTurn: 0,
    dreamStatus: "failed",
    dreamLastError: "unknown",
    dreamPendingTargets: { skill: 20 },
  });
});

test("legacy transcript reset rebases failed Dream progress before accepting new turns", async (t) => {
  const dir = tmp(t);
  const tp = path.join(dir, "t.jsonl");
  const dreamConfig = {
    ...config,
    dream: { enabled: true, applyMode: "safe_auto", confidence: 0.9 },
  };
  fs.writeFileSync(tp, pairs(20));
  const failed = makeFakeClient({
    getMemoryStore: {},
    addMemories: {},
    createMemoryDreamTask: new Error("dream unavailable"),
  });
  await assert.rejects(() => runWriteback(
    { session_id: "s1", transcript_path: tp },
    { client: failed, config: dreamConfig, stateDir: dir },
  ), /dream failed: unknown/);
  assert.deepEqual(getSessionState(dir, "s1").dreamPendingTargets, { memory: 20 });
  assert.equal(getCursor(dir, "s1"), 40);

  fs.writeFileSync(tp, pairs(2));
  const resetClient = makeFakeClient({});
  await runWriteback(
    { session_id: "s1", transcript_path: tp },
    { client: resetClient, config: dreamConfig, stateDir: dir },
  );
  assert.equal(resetClient.calls.length, 0);
  assert.equal(getCursor(dir, "s1"), 4);
  assert.deepEqual(getSessionState(dir, "s1"), {
    completedTurns: 2,
    lastDreamTurn: 0,
  });

  const resumed = makeFakeClient({
    getMemoryStore: {},
    addMemories: {},
    createMemoryDreamTask: { dreamId: "rebased-dream", status: "queued" },
  });
  fs.writeFileSync(tp, pairs(3));
  await runWriteback(
    { session_id: "s1", transcript_path: tp },
    { client: resumed, config: dreamConfig, stateDir: dir },
  );
  assert.deepEqual(
    resumed.calls.filter((call) => call.name === "addMemories")
      .flatMap((call) => call.body.messages.map((message) => message.content)),
    ["u3", "a3"],
  );
  assert.deepEqual(getSessionState(dir, "s1"), {
    completedTurns: 3,
    lastDreamTurn: 0,
  });

  fs.writeFileSync(tp, pairs(20));
  await runWriteback(
    { session_id: "s1", transcript_path: tp },
    { client: resumed, config: dreamConfig, stateDir: dir },
  );
  assert.equal(
    resumed.calls.filter((call) => call.name === "createMemoryDreamTask").length,
    1,
  );
  assert.deepEqual(getSessionState(dir, "s1"), {
    completedTurns: 20,
    lastDreamTurn: 20,
    dreamId: "rebased-dream",
    dreamStatus: "queued",
    dreamLastError: "",
  });
});

test("legacy writeback recovers an interrupted reset before uploading later turns", async (t) => {
  const dir = tmp(t);
  const tp = path.join(dir, "t.jsonl");
  setCursor(dir, "s1", 40);
  updateSessionState(dir, "s1", { completedTurns: 20, lastDreamTurn: 20, dreamId: "old" });
  fs.writeFileSync(tp, pairs(2));
  const snapshot = getLegacyWritebackSnapshot(dir, "s1");
  const reset = rebaseLegacySessionDreamProgress(dir, "s1", {
    taskType: "memory",
    completedTurns: 2,
    expectedLegacyTranscriptEpoch: snapshot.legacyTranscriptEpoch,
    expectedCursor: snapshot.cursor,
    resetCursor: 4,
  });
  assert.equal(reset.status, "rebased");
  assert.equal(getCursor(dir, "s1"), 40);

  fs.writeFileSync(tp, pairs(21));
  const client = makeFakeClient({ getMemoryStore: {}, addMemories: {} });
  await runWriteback(
    { session_id: "s1", transcript_path: tp },
    { client, config, stateDir: dir },
  );

  assert.deepEqual(
    client.calls.filter((call) => call.name === "addMemories")
      .flatMap((call) => call.body.messages.map((message) => message.content)),
    Array.from({ length: 19 }, (_, index) => [`u${index + 3}`, `a${index + 3}`]).flat(),
  );
  assert.equal(getCursor(dir, "s1"), 42);
  assert.deepEqual(getSessionState(dir, "s1"), {
    completedTurns: 21,
    lastDreamTurn: 0,
  });
});

test("legacy reset prevents an in-flight old transcript from restoring its coordinates", async (t) => {
  const dir = tmp(t);
  const tp = path.join(dir, "t.jsonl");
  const secondBatchStarted = deferred();
  const releaseSecondBatch = deferred();
  let addAttempt = 0;
  const oldClient = makeFakeClient({
    getMemoryStore: {},
    addMemories: async () => {
      addAttempt += 1;
      if (addAttempt === 2) {
        secondBatchStarted.resolve();
        await releaseSecondBatch.promise;
      }
      return {};
    },
    createMemoryDreamTask: { dreamId: "obsolete-dream", status: "queued" },
  });
  const dreamConfig = {
    ...config,
    dream: { enabled: true, applyMode: "safe_auto", confidence: 0.9 },
  };
  fs.writeFileSync(tp, pairs(20));

  const oldRun = runWriteback(
    { session_id: "s1", transcript_path: tp },
    { client: oldClient, config: dreamConfig, stateDir: dir },
  );
  t.after(async () => {
    releaseSecondBatch.resolve();
    await oldRun.catch(() => {});
  });
  await secondBatchStarted.promise;
  assert.equal(getCursor(dir, "s1"), 20);

  fs.writeFileSync(tp, pairs(2));
  const resetClient = makeFakeClient({});
  await runWriteback(
    { session_id: "s1", transcript_path: tp },
    { client: resetClient, config: dreamConfig, stateDir: dir },
  );
  assert.equal(getCursor(dir, "s1"), 4);
  assert.equal(getSessionState(dir, "s1").completedTurns, 2);

  releaseSecondBatch.resolve();
  await oldRun;

  assert.equal(getCursor(dir, "s1"), 4);
  assert.deepEqual(getSessionState(dir, "s1"), {
    completedTurns: 2,
    lastDreamTurn: 0,
  });
  assert.equal(
    oldClient.calls.filter((call) => call.name === "createMemoryDreamTask").length,
    0,
  );
});

test("legacy writeback snapshots its epoch before reading transcript contents", async (t) => {
  const dir = tmp(t);
  const tp = path.join(dir, "t.jsonl");
  const staleTranscript = pairs(20);
  fs.writeFileSync(tp, staleTranscript);
  setCursor(dir, "s1", 40);
  updateSessionState(dir, "s1", { completedTurns: 20 });
  const dreamConfig = {
    ...config,
    dream: { enabled: true, applyMode: "safe_auto", confidence: 0.9 },
  };
  const resetClient = makeFakeClient({});
  let resetRun;
  let readCount = 0;
  const oldClient = makeFakeClient({
    getMemoryStore: {},
    addMemories: {},
    createMemoryDreamTask: { dreamId: "obsolete-read-dream", status: "queued" },
  });

  await runWriteback(
    { session_id: "s1", transcript_path: tp },
    {
      client: oldClient,
      config: dreamConfig,
      stateDir: dir,
      readTranscript(file) {
        readCount += 1;
        const contents = fs.readFileSync(file, "utf8");
        fs.writeFileSync(file, pairs(2));
        resetRun = runWriteback(
          { session_id: "s1", transcript_path: file },
          { client: resetClient, config: dreamConfig, stateDir: dir },
        );
        return contents;
      },
    },
  );
  await resetRun;

  assert.equal(readCount, 1);
  assert.equal(getCursor(dir, "s1"), 4);
  assert.deepEqual(getSessionState(dir, "s1"), {
    completedTurns: 2,
    lastDreamTurn: 0,
  });
  assert.equal(
    oldClient.calls.filter((call) => call.name === "createMemoryDreamTask").length,
    0,
  );
});

test("assistant_output writes only the exact trusted final response without reading transcript", async (t) => {
  const dir = tmp(t);
  const finalOutput = `  ${"中".repeat(22000)}\n`;
  const client = makeFakeClient({ getMemoryStore: {}, addMemories: {} });

  await runWriteback(
    {
      session_id: "s1",
      last_assistant_message: finalOutput,
      transcript_path: path.join(dir, "unreadable", "transcript.jsonl"),
    },
    { client, config: safeConfig("assistant_output"), stateDir: dir },
  );

  const adds = client.calls.filter((call) => call.name === "addMemories");
  assert.deepEqual(adds.flatMap((call) => call.body.messages.map((message) => message.role)), [
    "assistant", "assistant", "assistant",
  ]);
  assert.equal(
    adds.flatMap((call) => call.body.messages).map((message) => message.content).join(""),
    finalOutput,
  );
  assertBoundedAdds(adds);
  assert.equal(getCaptureSession(dir, "s1").queue.length, 0);
});

test("conversation writes only the captured trusted prompt and exact final response", async (t) => {
  const dir = tmp(t);
  registerPrompt(dir, "s1", "  real user prompt\n", { tokenFactory: () => "t1" });
  const client = makeFakeClient({ getMemoryStore: {}, addMemories: {} });

  await runWriteback(
    {
      session_id: "s1",
      last_assistant_message: "  final answer\n",
      transcript_path: path.join(dir, "must-not-be-read.jsonl"),
    },
    { client, config: safeConfig("conversation"), stateDir: dir },
  );

  const add = client.calls.find((call) => call.name === "addMemories");
  assert.deepEqual(add.body.messages.map(({ role, content }) => ({ role, content })), [
    { role: "user", content: "  real user prompt\n" },
    { role: "assistant", content: "  final answer\n" },
  ]);
  assertBoundedAdds([add]);
});

test("max-size session IDs write both safe modes and deduplicate replay", async (t) => {
  const asciiPrefix = "safe-mode-composite-secret-canary-";
  const cases = [
    {
      mode: "conversation",
      sessionId: asciiPrefix + "x".repeat(512 - Buffer.byteLength(asciiPrefix, "utf8")),
    },
    {
      mode: "assistant_output",
      sessionId: `秘密${"界".repeat(168)}ab`,
    },
  ];

  for (const { mode, sessionId } of cases) {
    const dir = tmp(t);
    const cfg = safeConfig(mode);
    registerPrompt(dir, sessionId, "trusted prompt", {
      tokenFactory: () => `${mode}-token`,
      pendingMaxBytes: cfg.writeback.pendingMaxBytes,
    });
    const client = makeFakeClient({ getMemoryStore: {}, addMemories: {} });
    const stop = { session_id: sessionId, last_assistant_message: "trusted answer" };

    await runWriteback(stop, { client, config: cfg, stateDir: dir });
    await runWriteback(stop, { client, config: cfg, stateDir: dir });

    assert.equal(
      client.calls.filter(({ name }) => name === "addMemories").length,
      1,
    );
    const session = getCaptureSession(dir, sessionId);
    assert.equal(session.queue.length, 0);
    assert.equal(session.uploadedRecords, 1);
    assert.equal(session.prompt.content, "");
  }
});

test("a 56 MiB escaped conversation pairs without duplicating prompt state", async (t) => {
  const dir = tmp(t);
  const prompt = "\0".repeat(56 * 1024 * 1024);
  const schema = { cluster: { description: "cluster", required: true } };
  const base = safeConfig("conversation", schema);
  const cfg = {
    ...base,
    writeback: {
      ...base.writeback,
      pendingMaxBytes: MAX_CONFIGURED_PENDING_BYTES,
    },
  };
  registerPrompt(dir, "large-conversation", prompt, {
    tokenFactory: () => "large-token",
    pendingMaxBytes: MAX_CONFIGURED_PENDING_BYTES,
    metadataSchema: schema,
  });

  await runWriteback(
    { session_id: "large-conversation", last_assistant_message: "a" },
    { client: {}, config: cfg, stateDir: dir },
  );

  const session = getCaptureSession(dir, "large-conversation");
  assert.equal(session.queue.length, 1);
  assert.equal(session.capturePaused, false);
  assert.equal(session.prompt.sequence, 1);
  assert.equal(session.prompt.content, "");
  assert.equal(
    session.queue[0].messages.reduce(
      (total, message) => total + Buffer.byteLength(message.content, "utf8"),
      0,
    ),
    (56 * 1024 * 1024) + 1,
  );
  assert.ok(fs.statSync(path.join(dir, "capture-state.json")).size <= MAX_CAPTURE_STATE_BYTES);
});

test("a full 100 MiB NUL conversation remains persistable and diagnosable", async (t) => {
  const dir = tmp(t);
  const prompt = "\0".repeat(MAX_CONFIGURED_PENDING_BYTES - 1);
  const schema = { cluster: { description: "cluster", required: true } };
  const base = safeConfig("conversation", schema);
  const cfg = {
    ...base,
    writeback: {
      ...base.writeback,
      pendingMaxBytes: MAX_CONFIGURED_PENDING_BYTES,
    },
  };
  registerPrompt(dir, "full-conversation", prompt, {
    tokenFactory: () => "full-token",
    pendingMaxBytes: MAX_CONFIGURED_PENDING_BYTES,
    metadataSchema: schema,
  });

  await runWriteback(
    { session_id: "full-conversation", last_assistant_message: "a" },
    { client: {}, config: cfg, stateDir: dir },
  );

  const session = getCaptureSession(dir, "full-conversation");
  assert.equal(session.queue.length, 1);
  assert.equal(session.prompt.content, "");
  assert.equal(
    session.queue[0].messages.reduce(
      (total, message) => total + Buffer.byteLength(message.content, "utf8"),
      0,
    ),
    MAX_CONFIGURED_PENDING_BYTES,
  );
  const diagnostics = summarizeLocalDiagnostics(dir, schema);
  assert.equal(diagnostics.sessions[0].pendingBytes, MAX_CONFIGURED_PENDING_BYTES);
  assert.ok(fs.statSync(path.join(dir, "capture-state.json")).size <= MAX_CAPTURE_STATE_BYTES);
});

test("paired conversation markers still drain retries and deduplicate replayed Stops", async (t) => {
  const dir = tmp(t);
  const schema = { cluster: { description: "cluster", required: true } };
  const cfg = safeConfig("conversation", schema);
  const registered = registerPrompt(dir, "s1", "trusted prompt", {
    tokenFactory: () => "paired-token",
    pendingMaxBytes: cfg.writeback.pendingMaxBytes,
    metadataSchema: schema,
  });
  const stop = { session_id: "s1", last_assistant_message: "trusted answer" };

  await runWriteback(stop, { client: {}, config: cfg, stateDir: dir });

  let session = getCaptureSession(dir, "s1");
  assert.equal(session.prompt.content, "");
  assert.equal(session.queue.length, 1);
  setMetadataByToken(dir, registered.token, { cluster: "c1" }, schema);
  const client = makeFakeClient({ getMemoryStore: {}, addMemories: {} });

  await runWriteback(stop, { client, config: cfg, stateDir: dir });
  await runWriteback(stop, { client, config: cfg, stateDir: dir });

  assert.deepEqual(
    client.calls.filter(({ name }) => name === "addMemories")
      .flatMap(({ body }) => body.messages.map(({ role, content }) => ({ role, content }))),
    [
      { role: "user", content: "trusted prompt" },
      { role: "assistant", content: "trusted answer" },
    ],
  );
  session = getCaptureSession(dir, "s1");
  assert.equal(session.queue.length, 0);
  assert.equal(session.uploadedRecords, 1);
  assert.equal(session.prompt.content, "");
});

test("conversation skips without a captured trusted prompt and makes no SDK calls", async (t) => {
  const dir = tmp(t);
  const transcriptPath = path.join(dir, "must-not-be-read.jsonl");
  fs.writeFileSync(transcriptPath, [L("user", "transcript prompt"), L("assistant", "transcript answer")].join("\n"));
  const client = makeFakeClient({});

  await runWriteback(
    {
      session_id: "s1",
      last_assistant_message: "final answer",
      transcript_path: transcriptPath,
    },
    { client, config: safeConfig("conversation"), stateDir: dir },
  );

  assert.equal(client.calls.length, 0);
});

test("safe modes skip a missing session id and make no SDK calls", async (t) => {
  for (const mode of ["conversation", "assistant_output"]) {
    const dir = tmp(t);
    const transcriptPath = path.join(dir, "must-not-be-read.jsonl");
    fs.writeFileSync(transcriptPath, [L("user", "transcript prompt"), L("assistant", "transcript answer")].join("\n"));
    const client = makeFakeClient({});
    await runWriteback(
      { last_assistant_message: "final answer", transcript_path: transcriptPath },
      { client, config: safeConfig(mode), stateDir: dir },
    );
    assert.equal(client.calls.length, 0);
  }
});

test("required metadata delays consecutive outputs then flushes all records in order", async (t) => {
  const dir = tmp(t);
  const schema = { cluster: { description: "cluster", required: true } };
  const cfg = safeConfig("assistant_output", schema);
  const first = registerPrompt(dir, "s1", "u1", {
    tokenFactory: () => "t1",
    metadataSchema: schema,
  });
  const client = makeFakeClient({ getMemoryStore: {}, addMemories: {} });

  await runWriteback(
    { session_id: "s1", last_assistant_message: "a1" },
    { client, config: cfg, stateDir: dir },
  );
  registerPrompt(dir, "s1", "u2", { metadataSchema: schema });
  await runWriteback(
    { session_id: "s1", last_assistant_message: "a2" },
    { client, config: cfg, stateDir: dir },
  );

  assert.equal(client.calls.filter((call) => call.name === "addMemories").length, 0);
  assert.equal(client.calls.length, 0);
  assert.equal(getCaptureSession(dir, "s1").queue.length, 2);
  assert.deepEqual(getCaptureSession(dir, "s1").requiredMetadataKeys, ["cluster"]);

  setMetadataByToken(dir, first.token, { cluster: "cluster-a" }, schema);
  registerPrompt(dir, "s1", "u3", { metadataSchema: schema });
  await runWriteback(
    { session_id: "s1", last_assistant_message: "a3" },
    { client, config: cfg, stateDir: dir },
  );

  const adds = client.calls.filter((call) => call.name === "addMemories");
  assert.deepEqual(
    adds.flatMap((call) => call.body.messages.map((message) => message.content)),
    ["a1", "a2", "a3"],
  );
  assert.ok(adds.every((call) => call.body.metadata.cluster === "cluster-a"));
  assertBoundedAdds(adds);
  assert.equal(getCaptureSession(dir, "s1").queue.length, 0);
});

test("missing optional metadata uploads immediately without a metadata request field", async (t) => {
  const dir = tmp(t);
  const client = makeFakeClient({ getMemoryStore: {}, addMemories: {} });

  await runWriteback(
    { session_id: "s1", last_assistant_message: "a" },
    {
      client,
      config: safeConfig("assistant_output", {
        kind: { description: "kind", required: false },
      }),
      stateDir: dir,
    },
  );

  const add = client.calls.find((call) => call.name === "addMemories");
  assert.equal(Object.hasOwn(add.body, "metadata"), false);
  assert.deepEqual(add.body.messages.map((message) => message.content), ["a"]);
});

test("a resolved full queue flushes before retrying the current record", async (t) => {
  const dir = tmp(t);
  const schema = { cluster: { description: "cluster", required: true } };
  const base = safeConfig("assistant_output", schema);
  const cfg = {
    ...base,
    writeback: { ...base.writeback, pendingMaxRecords: 2 },
  };
  const first = registerPrompt(dir, "s1", "u1", {
    tokenFactory: () => "t1",
    metadataSchema: schema,
  });
  const client = makeFakeClient({ getMemoryStore: {}, addMemories: {} });

  await runWriteback(
    { session_id: "s1", last_assistant_message: "a1" },
    { client, config: cfg, stateDir: dir },
  );
  registerPrompt(dir, "s1", "u2", { metadataSchema: schema });
  await runWriteback(
    { session_id: "s1", last_assistant_message: "a2" },
    { client, config: cfg, stateDir: dir },
  );
  setMetadataByToken(dir, first.token, { cluster: "c1" }, schema);
  registerPrompt(dir, "s1", "u3", { metadataSchema: schema });
  await runWriteback(
    { session_id: "s1", last_assistant_message: "a3" },
    { client, config: cfg, stateDir: dir },
  );

  const adds = client.calls.filter((call) => call.name === "addMemories");
  assert.deepEqual(
    adds.flatMap((call) => call.body.messages.map((message) => message.content)),
    ["a1", "a2", "a3"],
  );
  assertBoundedAdds(adds);
  assert.equal(getCaptureSession(dir, "s1").queue.length, 0);
});

test("standalone Stops without event IDs preserve same-content invocations", async (t) => {
  const dir = tmp(t);
  const client = makeFakeClient({ getMemoryStore: {}, addMemories: {} });
  const first = { session_id: "s1", last_assistant_message: "first output" };
  const second = { session_id: "s1", last_assistant_message: "second output" };

  await runWriteback(first, {
    client, config: safeConfig("assistant_output"), stateDir: dir,
  });
  await runWriteback(first, {
    client, config: safeConfig("assistant_output"), stateDir: dir,
  });
  await runWriteback(second, {
    client, config: safeConfig("assistant_output"), stateDir: dir,
  });
  await runWriteback(second, {
    client, config: safeConfig("assistant_output"), stateDir: dir,
  });

  assert.deepEqual(
    client.calls.filter((call) => call.name === "addMemories")
      .flatMap((call) => call.body.messages.map((message) => message.content)),
    ["first output", "first output", "second output", "second output"],
  );
  assert.equal(getCaptureSession(dir, "s1").queue.length, 0);
  assert.equal(getCaptureSession(dir, "s1").uploadedRecords, 4);
});

test("prompt-backed duplicate Stops remain idempotent by prompt sequence", async (t) => {
  const dir = tmp(t);
  const client = makeFakeClient({ getMemoryStore: {}, addMemories: {} });
  registerPrompt(dir, "s1", "trusted prompt", { tokenFactory: () => "t1" });
  const stop = { session_id: "s1", last_assistant_message: "same output" };

  await runWriteback(stop, {
    client, config: safeConfig("assistant_output"), stateDir: dir,
  });
  await runWriteback(stop, {
    client, config: safeConfig("assistant_output"), stateDir: dir,
  });

  assert.deepEqual(
    client.calls.filter((call) => call.name === "addMemories")
      .flatMap((call) => call.body.messages.map((message) => message.content)),
    ["same output"],
  );
  assert.equal(getCaptureSession(dir, "s1").uploadedRecords, 1);
  assert.equal(getCaptureSession(dir, "s1").prompt.content, "");
});

test("a stale safe-mode uploaded snapshot cannot regress completed turns", async (t) => {
  const dir = tmp(t);
  const client = makeFakeClient({ getMemoryStore: {}, addMemories: {} });
  const cfg = safeConfig("assistant_output");
  registerPrompt(dir, "s1", "trusted prompt");
  const stop = { session_id: "s1", last_assistant_message: "answer" };
  await runWriteback(stop, { client, config: cfg, stateDir: dir });
  assert.equal(getCaptureSession(dir, "s1").uploadedRecords, 1);

  updateSessionState(dir, "s1", { completedTurns: 2 });
  await runWriteback(stop, { client, config: cfg, stateDir: dir });

  assert.equal(getCaptureSession(dir, "s1").uploadedRecords, 1);
  assert.equal(getSessionState(dir, "s1").completedTurns, 2);
});

test("concurrent duplicate Stops reserve one Dream boundary before remote creation", async (t) => {
  const dir = tmp(t);
  const firstDreamStarted = deferred();
  const releaseFirstDream = deferred();
  let dreamAttempt = 0;
  const client = makeFakeClient({
    getMemoryStore: {},
    addMemories: {},
    createMemoryDreamTask: async () => {
      dreamAttempt += 1;
      if (dreamAttempt === 1) {
        firstDreamStarted.resolve();
        await releaseFirstDream.promise;
      }
      return { dreamId: `dream-${dreamAttempt}`, status: "queued" };
    },
  });
  const seedConfig = safeConfig("assistant_output");
  let lastStop;
  for (let turn = 1; turn <= 20; turn += 1) {
    registerPrompt(dir, "s1", `u${turn}`);
    lastStop = { session_id: "s1", last_assistant_message: `a${turn}` };
    await runWriteback(lastStop, { client, config: seedConfig, stateDir: dir });
  }
  assert.deepEqual(getSessionState(dir, "s1"), {
    completedTurns: 20,
    lastDreamTurn: 0,
  });

  const dreamConfig = {
    ...seedConfig,
    writeback: { ...seedConfig.writeback, claimTtlMs: 30 },
    dream: { enabled: true, applyMode: "safe_auto", confidence: 0.9 },
  };
  const firstRun = runWriteback(lastStop, {
    client, config: dreamConfig, stateDir: dir,
  });
  t.after(async () => {
    releaseFirstDream.resolve();
    await firstRun.catch(() => {});
  });
  await firstDreamStarted.promise;
  const firstClaimedAt = getSessionState(dir, "s1").dreamLease.claimedAt;
  await waitUntil(
    () => Date.now() - firstClaimedAt >= dreamConfig.writeback.claimTtlMs + 10,
    "Dream lease TTL did not elapse",
  );
  assert.ok(getSessionState(dir, "s1").dreamLease.claimedAt > firstClaimedAt);
  await runWriteback(lastStop, { client, config: dreamConfig, stateDir: dir });

  assert.equal(
    client.calls.filter((call) => call.name === "createMemoryDreamTask").length,
    1,
  );
  releaseFirstDream.resolve();
  await firstRun;
  assert.equal(getSessionState(dir, "s1").lastDreamTurn, 20);
});

test("a SessionEnd owner drains a higher Stop target without a future hook", async (t) => {
  const dir = tmp(t);
  const firstDreamStarted = deferred();
  const releaseFirstDream = deferred();
  let dreamAttempt = 0;
  const client = makeFakeClient({
    getMemoryStore: {},
    addMemories: {},
    createMemoryDreamTask: async () => {
      dreamAttempt += 1;
      if (dreamAttempt === 1) {
        firstDreamStarted.resolve();
        await releaseFirstDream.promise;
      }
      return { dreamId: `dream-${dreamAttempt}`, status: "queued" };
    },
  });
  const seedConfig = safeConfig("assistant_output");
  for (let turn = 1; turn <= 39; turn += 1) {
    registerPrompt(dir, "s1", `u${turn}`);
    await runWriteback(
      { session_id: "s1", last_assistant_message: `a${turn}` },
      { client, config: seedConfig, stateDir: dir },
    );
  }
  updateSessionState(dir, "s1", { lastDreamTurn: 20 });
  const dreamConfig = {
    ...seedConfig,
    dream: { enabled: true, applyMode: "safe_auto", confidence: 0.9 },
  };

  const sessionEnd = runConsolidate(
    { session_id: "s1" },
    { client, config: dreamConfig, stateDir: dir },
  );
  t.after(async () => {
    releaseFirstDream.resolve();
    await sessionEnd.catch(() => {});
  });
  await firstDreamStarted.promise;
  registerPrompt(dir, "s1", "u40");
  await runWriteback(
    { session_id: "s1", last_assistant_message: "a40" },
    { client, config: dreamConfig, stateDir: dir },
  );
  assert.deepEqual(getSessionState(dir, "s1").dreamPendingTargets, { memory: 40 });

  releaseFirstDream.resolve();
  await sessionEnd;

  assert.equal(
    client.calls.filter((call) => call.name === "createMemoryDreamTask").length,
    2,
  );
  assert.equal(getSessionState(dir, "s1").lastDreamTurn, 40);
  assert.equal(Object.hasOwn(getSessionState(dir, "s1"), "dreamLease"), false);
  assert.equal(Object.hasOwn(getSessionState(dir, "s1"), "dreamPendingTargets"), false);
});

test("the Dream continuation budget leaves a higher target durable and unclaimed", async (t) => {
  const dir = tmp(t);
  advanceSessionCompletedTurns(dir, "s1", 1);
  const cfg = {
    ...safeConfig("assistant_output"),
    dream: { enabled: true, applyMode: "safe_auto", confidence: 0.9 },
  };
  let dreamAttempt = 0;
  const client = makeFakeClient({
    createMemoryDreamTask: () => {
      dreamAttempt += 1;
      const higherTarget = dreamAttempt + 1;
      advanceSessionCompletedTurns(dir, "s1", higherTarget);
      assert.deepEqual(claimSessionDream(dir, "s1", {
        taskType: "memory",
        ownerId: `blocked-${higherTarget}`,
        targetTurn: higherTarget,
        now: Date.now(),
        leaseTtlMs: cfg.writeback.claimTtlMs,
      }), {
        status: "blocked",
        targetTurn: dreamAttempt,
        pendingTarget: higherTarget,
      });
      return { dreamId: `dream-${dreamAttempt}`, status: "queued" };
    },
  });

  const result = await runSessionDreams({
    client,
    config: cfg,
    logger: recordingLogger(),
    dir,
    sessionId: "s1",
    scope: { appId: "a", tenantId: "t", agentId: "g", runId: "s1" },
    targetTurn: 1,
    leaseTtlMs: cfg.writeback.claimTtlMs,
  });

  assert.deepEqual(result, { status: "budget", targetTurn: 5 });
  assert.equal(client.calls.filter((call) => call.name === "createMemoryDreamTask").length, 4);
  assert.deepEqual(getSessionState(dir, "s1"), {
    completedTurns: 5,
    lastDreamTurn: 4,
    dreamId: "dream-4",
    dreamStatus: "queued",
    dreamLastError: "",
    dreamPendingTargets: { memory: 5 },
  });
});

test("the active drain owner uploads records enqueued behind its live claim", async (t) => {
  const dir = tmp(t);
  const firstStarted = deferred();
  const releaseFirst = deferred();
  let addAttempt = 0;
  const client = makeFakeClient({
    getMemoryStore: {},
    addMemories: async () => {
      addAttempt += 1;
      if (addAttempt === 1) {
        firstStarted.resolve();
        await releaseFirst.promise;
      }
      return {};
    },
  });
  const cfg = safeConfig("assistant_output");

  const firstRun = runWriteback(
    { session_id: "s1", last_assistant_message: "a1" },
    { client, config: cfg, stateDir: dir },
  );
  t.after(async () => {
    releaseFirst.resolve();
    await firstRun.catch(() => {});
  });
  await firstStarted.promise;
  await runWriteback(
    { session_id: "s1", last_assistant_message: "a2" },
    { client, config: cfg, stateDir: dir },
  );
  const blocked = getCaptureSession(dir, "s1");
  assert.deepEqual(blocked.queue.map((item) => item.messages[0].content), ["a1", "a2"]);
  assert.equal(blocked.queue[0].claimId != null, true);
  assert.equal(Object.hasOwn(blocked.queue[1], "claimId"), false);

  releaseFirst.resolve();
  await firstRun;

  assert.deepEqual(
    client.calls.filter((call) => call.name === "addMemories")
      .flatMap((call) => call.body.messages.map((message) => message.content)),
    ["a1", "a2"],
  );
  assert.equal(getCaptureSession(dir, "s1").queue.length, 0);
  assert.equal(getCaptureSession(dir, "s1").uploadedRecords, 2);
});

test("claim heartbeats prevent short-TTL takeover during an async Add", async (t) => {
  const dir = tmp(t);
  const firstStarted = deferred();
  const releaseFirst = deferred();
  let addAttempt = 0;
  const client = makeFakeClient({
    getMemoryStore: {},
    addMemories: async () => {
      addAttempt += 1;
      if (addAttempt === 1) {
        firstStarted.resolve();
        await releaseFirst.promise;
      }
      return {};
    },
  });
  const base = safeConfig("assistant_output");
  const cfg = { ...base, writeback: { ...base.writeback, claimTtlMs: 30 } };

  const firstRun = runWriteback(
    { session_id: "s1", last_assistant_message: "a1" },
    { client, config: cfg, stateDir: dir },
  );
  t.after(async () => {
    releaseFirst.resolve();
    await firstRun.catch(() => {});
  });
  await firstStarted.promise;
  const firstClaimedAt = getCaptureSession(dir, "s1").queue[0].claimedAt;
  await waitUntil(
    () => Date.now() - firstClaimedAt >= cfg.writeback.claimTtlMs + 10,
    "claim TTL did not elapse",
  );

  await runWriteback(
    { session_id: "s1", last_assistant_message: "a2" },
    { client, config: cfg, stateDir: dir },
  );
  const renewedClaimedAt = getCaptureSession(dir, "s1").queue[0]?.claimedAt;
  releaseFirst.resolve();
  await firstRun;

  assert.ok(renewedClaimedAt > firstClaimedAt);
  assert.deepEqual(
    client.calls.filter((call) => call.name === "addMemories")
      .flatMap((call) => call.body.messages.map((message) => message.content)),
    ["a1", "a2"],
  );
  assert.equal(getCaptureSession(dir, "s1").queue.length, 0);
});

test("a drain that loses ownership stops its old snapshot without acking later batches", async (t) => {
  const dir = tmp(t);
  const limits = { pendingMaxRecords: 30, pendingMaxBytes: 10000 };
  for (let sequence = 1; sequence <= 21; sequence += 1) {
    enqueueRecord(dir, "s1", queuedOutput(sequence, `old-${sequence}`), limits);
  }
  const firstStarted = deferred();
  const releaseFirst = deferred();
  const client = makeFakeClient({
    getMemoryStore: {},
    addMemories: async () => {
      firstStarted.resolve();
      await releaseFirst.promise;
      return {};
    },
  });
  const base = safeConfig("assistant_output");
  const cfg = {
    ...base,
    writeback: { ...base.writeback, pendingMaxRecords: 30, claimTtlMs: 30 },
  };
  const logger = recordingLogger();

  const run = runWriteback(
    { session_id: "s1", last_assistant_message: "current" },
    { client, config: cfg, logger, stateDir: dir },
  );
  t.after(async () => {
    releaseFirst.resolve();
    await run.catch(() => {});
  });
  await firstStarted.promise;
  const stolen = claimRecords(dir, "s1", {
    claimId: "intruder",
    now: Date.now() + 1000000,
    claimTtlMs: 30,
  });
  assert.equal(stolen.status, "claimed");
  releaseFirst.resolve();
  await run;

  assert.equal(client.calls.filter((call) => call.name === "addMemories").length, 1);
  const pending = getCaptureSession(dir, "s1");
  assert.equal(pending.uploadedRecords, 0);
  assert.equal(pending.queue.length, 22);
  assert.ok(pending.queue.every((item) => item.claimId === "intruder"));
  assert.deepEqual(logger.warnings, [
    "safe writeback drain deferred: claim ownership lost",
  ]);
});

test("drain batch budget leaves durable unclaimed work and a fixed warning", async (t) => {
  const dir = tmp(t);
  const metadataSchema = { cluster: { description: "cluster", required: true } };
  const base = safeConfig("assistant_output", metadataSchema);
  const cfg = {
    ...base,
    writeback: { ...base.writeback, pendingMaxRecords: 500 },
  };
  let token;
  for (let index = 1; index <= 170; index += 1) {
    const prompt = registerPrompt(dir, "s1", `u${index}`, {
      tokenFactory: () => "budget-token",
      metadataSchema,
    });
    token = prompt.token;
    await runWriteback(
      { session_id: "s1", last_assistant_message: `a${index}` },
      { client: {}, config: cfg, stateDir: dir },
    );
  }
  setMetadataByToken(dir, token, { cluster: "c1" }, metadataSchema);
  registerPrompt(dir, "s1", "u171", { metadataSchema });
  const logger = recordingLogger();
  const client = makeFakeClient({ getMemoryStore: {}, addMemories: {} });

  await runWriteback(
    { session_id: "s1", last_assistant_message: "a171" },
    { client, config: cfg, logger, stateDir: dir },
  );

  const deferredQueue = getCaptureSession(dir, "s1");
  assert.equal(client.calls.filter((call) => call.name === "addMemories").length, 8);
  assert.equal(deferredQueue.queue.length, 11);
  assert.ok(deferredQueue.queue.every((item) => !Object.hasOwn(item, "claimId")));
  assert.deepEqual(logger.warnings, ["safe writeback drain deferred: budget reached"]);
  assert.doesNotMatch(JSON.stringify(logger.warnings), /a1|a171|c1|budget-token/);

  registerPrompt(dir, "s1", "u172", { metadataSchema });
  await runWriteback(
    { session_id: "s1", last_assistant_message: "a172" },
    { client, config: cfg, logger, stateDir: dir },
  );
  const complete = getCaptureSession(dir, "s1");
  assert.equal(complete.queue.length, 0);
  assert.equal(complete.uploadedRecords, 172);
});

test("cross-process standalone writeback holds one lock through record construction", async (t) => {
  const dir = tmp(t);
  const first = spawnStandaloneWriteback(t, dir, "first", { pauseBeforeBuild: true });
  const pausedFile = path.join(dir, ".test-build-paused");
  const deadline = Date.now() + 10000;
  while (!fs.existsSync(pausedFile) && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
  assert.equal(fs.existsSync(pausedFile), true);
  const heldLockDuringBuild = fs.existsSync(path.join(dir, ".state.lock"));

  const second = spawnStandaloneWriteback(t, dir, "second");
  fs.writeFileSync(path.join(dir, ".test-build-release"), "go");
  await Promise.all([first.done, second.done]);

  const session = getCaptureSession(dir, "race");
  assert.equal(heldLockDuringBuild, true);
  assert.deepEqual(session.queue.map(({ sequence }) => sequence), [1, 2]);
  assert.deepEqual(
    session.queue.map((queued) => queued.messages[0].content),
    ["first", "second"],
  );
});

test("safe SDK failures expose only a fixed category and never log sensitive values", async (t) => {
  const dir = tmp(t);
  const output = "secret-output-canary";
  const metadata = "secret-metadata-canary";
  const token = "secret-token-canary";
  const schema = { cluster: { description: "cluster", required: true } };
  registerPrompt(dir, "s1", "secret-prompt-canary", {
    tokenFactory: () => token,
    metadataSchema: schema,
  });
  setMetadataByToken(dir, token, { cluster: metadata }, schema);
  const sdkError = new Error(`network failure ${output} ${metadata} ${token}`);
  sdkError.code = "ECONNRESET";
  const client = makeFakeClient({
    getMemoryStore: {},
    addMemories: sdkError,
  });
  const logger = recordingLogger();

  await assert.rejects(
    () => runWriteback(
      { session_id: "s1", last_assistant_message: output },
      { client, config: safeConfig("assistant_output", schema), logger, stateDir: dir },
    ),
    (error) => error.message === "safe writeback failed: network"
      && !error.stack.includes(output)
      && !error.stack.includes(metadata)
      && !error.stack.includes(token),
  );

  assert.deepEqual(logger.warnings, ["safe writeback failed: network"]);
  const serializedWarnings = JSON.stringify(logger.warnings);
  for (const secret of [output, metadata, token, "secret-prompt-canary"]) {
    assert.doesNotMatch(serializedWarnings, new RegExp(secret));
  }
  const session = getCaptureSession(dir, "s1");
  assert.equal(session.lastError, "network");
  assert.equal(session.queue.length, 1);
  assert.equal(Object.hasOwn(session.queue[0], "claimId"), false);
});

test("production writeback main fails open without logging raw exception text", async (t) => {
  const result = await runWritebackMain(t, "LEAKME");

  assert.equal(result.code, 0);
  assert.equal(result.stdout, "");
  assert.equal(result.stderr, "tablestore-memory: writeback failed\n");
  assert.doesNotMatch(result.stderr, /LEAKME|Unexpected token|JSON/i);
});

test("a full queue survives first-batch failure and retries the same current output in order", async (t) => {
  const dir = tmp(t);
  const base = safeConfig("assistant_output");
  const cfg = {
    ...base,
    writeback: { ...base.writeback, pendingMaxRecords: 2 },
  };
  const limits = { pendingMaxRecords: 2, pendingMaxBytes: cfg.writeback.pendingMaxBytes };
  enqueueRecord(dir, "s1", queuedOutput(1, "old-1"), limits);
  enqueueRecord(dir, "s1", queuedOutput(2, "old-2"), limits);
  const current = { session_id: "s1", last_assistant_message: "current-output-canary" };
  const rawError = "network sdk-error-canary current-output-canary";
  const logger = recordingLogger();
  const sdkError = new Error(rawError);
  sdkError.code = "ECONNRESET";
  const failed = makeFakeClient({
    getMemoryStore: {},
    addMemories: sdkError,
  });

  await assert.rejects(
    () => runWriteback(current, { client: failed, config: cfg, logger, stateDir: dir }),
    (error) => error.message === "safe writeback failed: network"
      && !error.stack.includes("sdk-error-canary")
      && !error.stack.includes("current-output-canary"),
  );

  const paused = getCaptureSession(dir, "s1");
  assert.deepEqual(paused.queue.map((record) => record.messages[0].content), ["old-1", "old-2"]);
  assert.equal(paused.capturePaused, true);
  assert.equal(paused.lastError, "network");
  assert.equal(paused.nextSequence, 2);
  assert.equal(Object.hasOwn(paused, "standaloneEvent"), false);
  assert.ok(paused.queue.every((record) => !Object.hasOwn(record, "claimId")));
  assert.deepEqual(logger.warnings, [
    "safe writeback capture paused: writeback failed: network",
  ]);
  assert.doesNotMatch(JSON.stringify(logger.warnings), /sdk-error-canary|current-output-canary/);

  const recovered = makeFakeClient({ getMemoryStore: {}, addMemories: {} });
  await runWriteback(current, { client: recovered, config: cfg, stateDir: dir });
  assert.deepEqual(
    recovered.calls.filter((call) => call.name === "addMemories")
      .flatMap((call) => call.body.messages.map((message) => message.content)),
    ["old-1", "old-2", "current-output-canary"],
  );
  const complete = getCaptureSession(dir, "s1");
  assert.equal(complete.queue.length, 0);
  assert.equal(complete.capturePaused, false);
  assert.equal(complete.uploadedRecords, 3);
});

test("partial AddMemories success retries only unacknowledged records with a new output", async (t) => {
  const dir = tmp(t);
  const schema = { cluster: { description: "cluster", required: true } };
  const blockedConfig = safeConfig("assistant_output", schema);
  const blocked = makeFakeClient({});

  for (let index = 1; index <= 25; index += 1) {
    registerPrompt(dir, "s1", `u${index}`, {
      tokenFactory: () => "t1",
      metadataSchema: schema,
    });
    await runWriteback(
      { session_id: "s1", last_assistant_message: `a${index}` },
      { client: blocked, config: blockedConfig, stateDir: dir },
    );
  }
  assert.equal(blocked.calls.length, 0);
  assert.equal(getCaptureSession(dir, "s1").queue.length, 25);

  setMetadataByToken(dir, "t1", { cluster: "c1" }, schema);
  registerPrompt(dir, "s1", "trigger", { metadataSchema: schema });
  let addAttempt = 0;
  const failed = makeFakeClient({
    getMemoryStore: {},
    addMemories: () => {
      addAttempt += 1;
      if (addAttempt === 2) throw new Error("second batch failed");
      return {};
    },
  });

  await assert.rejects(() => runWriteback(
    { session_id: "s1", last_assistant_message: "a26" },
    { client: failed, config: blockedConfig, stateDir: dir },
  ), /safe writeback failed: unknown/);

  const failedAdds = failed.calls.filter((call) => call.name === "addMemories");
  assert.deepEqual(failedAdds.map((call) => call.body.messages.length), [20, 6]);
  assert.deepEqual(
    failedAdds[0].body.messages.map((message) => message.content),
    Array.from({ length: 20 }, (_, index) => `a${index + 1}`),
  );
  assertBoundedAdds(failedAdds);
  assert.equal(getCaptureSession(dir, "s1").queue.length, 6);

  registerPrompt(dir, "s1", "retry trigger");
  const retry = makeFakeClient({ getMemoryStore: {}, addMemories: {} });
  await runWriteback(
    { session_id: "s1", last_assistant_message: "a27" },
    { client: retry, config: blockedConfig, stateDir: dir },
  );

  const retryAdds = retry.calls.filter((call) => call.name === "addMemories");
  assert.deepEqual(
    retryAdds.flatMap((call) => call.body.messages.map((message) => message.content)),
    ["a21", "a22", "a23", "a24", "a25", "a26", "a27"],
  );
  assertBoundedAdds(retryAdds);
  assert.equal(getCaptureSession(dir, "s1").queue.length, 0);
});
