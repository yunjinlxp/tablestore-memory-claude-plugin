// test/retrieve.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { runRetrieve } from "../src/hooks/retrieve.mjs";
import { getCaptureSession } from "../src/core/capture-state.mjs";
import { MAX_CAPTURE_STATE_BYTES } from "../src/core/capture-limits.mjs";
import { makeFakeClient } from "./helpers/fake-client.mjs";

const config = { storeName: "s", appId: "a", tenantId: "t", agentId: "g",
  searchTopK: 5, enableRerank: true, includeScores: true, minQueryLength: 6,
  autoCreateStore: true, writebackEnabled: false };

const dynamicMetadata = {
  cluster: { description: "current cluster", required: true },
};

function safeConfig(overrides = {}) {
  return {
    ...config,
    writebackEnabled: true,
    writeback: { mode: "conversation", dynamicMetadata },
    ...overrides,
  };
}

function tmp(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tsm-ret-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function loggerFor(warnings) {
  return {
    debug() {},
    warn(message) { warnings.push(message); },
    error() {},
  };
}

test("returns additionalContext on hits", async () => {
  const client = makeFakeClient({
    getMemoryStore: { memoryStoreName: "s" },
    searchMemories: { results: [{ unit: { text: "likes tea" }, score: 0.9 }] },
  });
  const out = await runRetrieve({ prompt: "what do I like to drink" }, { client, config });
  assert.equal(out.hookSpecificOutput.hookEventName, "UserPromptSubmit");
  assert.match(out.hookSpecificOutput.additionalContext, /likes tea/);
  const body = client.calls.find(c => c.name === "searchMemories").body;
  assert.equal(body.scope.agentId, "*");
  assert.equal(body.scope.runId, "*");
});

test("returns null for short prompt", async () => {
  const client = makeFakeClient({});
  const out = await runRetrieve({ prompt: "hi" }, { client, config });
  assert.equal(out, null);
});

test("disabled automatic retrieval performs no SDK calls or injection", async () => {
  const client = makeFakeClient({
    getMemoryStore: {},
    searchMemories: { results: [{ unit: { text: "must not be injected" }, score: 1 }] },
  });
  const out = await runRetrieve(
    { prompt: "what do I like to drink" },
    { client, config: { ...config, retrievalEnabled: false, mcpRetrievalEnabled: true } },
  );
  assert.equal(out, null);
  assert.equal(client.calls.length, 0);
});

test("returns null when no results", async () => {
  const client = makeFakeClient({ getMemoryStore: { memoryStoreName: "s" }, searchMemories: { results: [] } });
  const out = await runRetrieve({ prompt: "longer query here" }, { client, config });
  assert.equal(out, null);
});

test("reads user_prompt fallback field", async () => {
  const client = makeFakeClient({ getMemoryStore: {}, searchMemories: { results: [{ unit: { text: "x" }, score: 1 }] } });
  const out = await runRetrieve({ user_prompt: "longer query here" }, { client, config });
  assert.ok(out.hookSpecificOutput.additionalContext);
});

test("safe mode records the exact trusted prompt and names unresolved metadata", async (t) => {
  const dir = tmp(t);
  const client = makeFakeClient({
    getMemoryStore: {},
    searchMemories: { results: [] },
  });
  const prompt = "  diagnose cluster alpha\n";

  const out = await runRetrieve(
    { session_id: "s1", prompt },
    {
      client,
      stateDir: dir,
      config: safeConfig({
        writeback: { mode: "assistant_output", dynamicMetadata },
      }),
    },
  );

  const session = getCaptureSession(dir, "s1");
  assert.equal(session.prompt.content, prompt);
  assert.deepEqual(session.requiredMetadataKeys, ["cluster"]);
  assert.match(out.hookSpecificOutput.additionalContext, /set_memory_metadata/);
  assert.match(out.hookSpecificOutput.additionalContext, /cluster.*required.*current cluster/);
});

test("safe prompt capture enforces the configured pending byte budget", async (t) => {
  const dir = tmp(t);
  const warnings = [];
  const client = makeFakeClient({});

  const out = await runRetrieve(
    { session_id: "s1", prompt: "too-large" },
    {
      client,
      logger: loggerFor(warnings),
      stateDir: dir,
      config: safeConfig({
        retrievalEnabled: false,
        writeback: {
          mode: "conversation",
          dynamicMetadata,
          pendingMaxBytes: 4,
        },
      }),
    },
  );

  assert.equal(out, null);
  assert.deepEqual(warnings, ["safe writeback prompt capture failed"]);
  assert.equal(getCaptureSession(dir, "s1").prompt, null);
  assert.equal(client.calls.length, 0);
});

test("eligible retrieval still searches without dynamic metadata in its request", async (t) => {
  const dir = tmp(t);
  const client = makeFakeClient({
    getMemoryStore: {},
    searchMemories: { results: [{ unit: { text: "stored memory" }, score: 1 }] },
  });

  const out = await runRetrieve(
    { session_id: "s1", prompt: "diagnose cluster alpha" },
    { client, stateDir: dir, config: safeConfig() },
  );

  assert.match(out.hookSpecificOutput.additionalContext, /stored memory/);
  const search = client.calls.find((call) => call.name === "searchMemories");
  assert.ok(search);
  assert.equal(Object.hasOwn(search.body, "metadata"), false);
});

test("short trusted prompts are captured and instructed without retrieval", async (t) => {
  const dir = tmp(t);
  const client = makeFakeClient({});

  const out = await runRetrieve(
    { session_id: "s1", prompt: "hi" },
    { client, stateDir: dir, config: safeConfig() },
  );

  assert.equal(getCaptureSession(dir, "s1").prompt.content, "hi");
  assert.match(out.hookSpecificOutput.additionalContext, /set_memory_metadata/);
  assert.equal(client.calls.length, 0);
});

test("transcript fallback is used for retrieval but never safe capture", async (t) => {
  const dir = tmp(t);
  const transcript = path.join(dir, "transcript.jsonl");
  fs.writeFileSync(transcript, JSON.stringify({
    type: "user",
    message: { role: "user", content: "expanded Skill source from the transcript" },
  }));
  const client = makeFakeClient({
    getMemoryStore: {},
    searchMemories: { results: [{ unit: { text: "retrieved only" }, score: 1 }] },
  });

  const out = await runRetrieve(
    { session_id: "s1", transcript_path: transcript },
    { client, stateDir: dir, config: safeConfig(), logger: loggerFor([]) },
  );

  assert.match(out.hookSpecificOutput.additionalContext, /retrieved only/);
  assert.equal(getCaptureSession(dir, "s1").prompt, null);
  const search = client.calls.find((call) => call.name === "searchMemories");
  assert.equal(search.body.query, "expanded Skill source from the transcript");
});

test("disabled retrieval keeps metadata instructions without reading the transcript", async (t) => {
  const dir = tmp(t);
  const client = makeFakeClient({});
  const input = { session_id: "s1", prompt: "diagnose cluster alpha" };
  Object.defineProperty(input, "transcript_path", {
    get() { throw new Error("transcript_path must not be read"); },
  });

  const out = await runRetrieve(input, {
    client,
    stateDir: dir,
    config: safeConfig({ retrievalEnabled: false }),
  });

  assert.match(out.hookSpecificOutput.additionalContext, /set_memory_metadata/);
  assert.equal(getCaptureSession(dir, "s1").prompt.content, "diagnose cluster alpha");
  assert.equal(client.calls.length, 0);
});

test("user_prompt is a trusted capture source", async (t) => {
  const dir = tmp(t);

  await runRetrieve(
    { session_id: "s1", user_prompt: "trusted fallback prompt" },
    {
      client: makeFakeClient({}),
      stateDir: dir,
      config: safeConfig({ retrievalEnabled: false }),
    },
  );

  assert.equal(getCaptureSession(dir, "s1").prompt.content, "trusted fallback prompt");
});

test("non-string prompt objects are not captured", async (t) => {
  const dir = tmp(t);
  const prompt = { toString() { throw new Error("prompt must not be coerced"); } };

  const out = await runRetrieve(
    { session_id: "s1", prompt },
    {
      client: makeFakeClient({}),
      stateDir: dir,
      config: safeConfig({ retrievalEnabled: false }),
      logger: loggerFor([]),
    },
  );

  assert.equal(out, null);
  assert.equal(getCaptureSession(dir, "s1").prompt, null);
});

test("missing session_id warns and skips capture without blocking retrieval", async (t) => {
  const dir = tmp(t);
  const warnings = [];
  const logger = {
    debug() {},
    warn(message) { warnings.push(message); },
    error() {},
  };
  const client = makeFakeClient({
    getMemoryStore: {},
    searchMemories: { results: [{ unit: { text: "retrieved despite missing session" }, score: 1 }] },
  });

  const out = await runRetrieve(
    { prompt: "diagnose cluster alpha" },
    { client, config: safeConfig(), logger, stateDir: dir },
  );

  assert.match(out.hookSpecificOutput.additionalContext, /retrieved despite missing session/);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /missing session_id/);
  assert.equal(fs.existsSync(path.join(dir, "capture-state.json")), false);
});

test("empty dynamic metadata still records prompts and returns null without hits", async (t) => {
  const dir = tmp(t);
  const client = makeFakeClient({
    getMemoryStore: {},
    searchMemories: { results: [] },
  });

  const out = await runRetrieve(
    { session_id: "s1", prompt: "diagnose cluster alpha" },
    {
      client,
      stateDir: dir,
      config: safeConfig({
        writeback: { mode: "conversation", dynamicMetadata: {} },
      }),
    },
  );

  assert.equal(getCaptureSession(dir, "s1").prompt.content, "diagnose cluster alpha");
  assert.equal(out, null);
});

test("metadata instructions precede retrieved memories with a blank line", async (t) => {
  const dir = tmp(t);
  const client = makeFakeClient({
    getMemoryStore: {},
    searchMemories: { results: [{ unit: { text: "likes tea" }, score: 0.9 }] },
  });

  const out = await runRetrieve(
    { session_id: "s1", prompt: "what do I like to drink" },
    { client, stateDir: dir, config: safeConfig() },
  );
  const context = out.hookSpecificOutput.additionalContext;

  assert.match(context, /^Memory metadata coordination/);
  assert.match(context, /Unresolved configured fields:[\s\S]*\n\nRelevant long-term memories/);
  assert.ok(context.indexOf("set_memory_metadata") < context.indexOf("likes tea"));
});

test("capture state failure logs safely and does not block retrieval", async (t) => {
  const dir = tmp(t);
  fs.writeFileSync(path.join(dir, "capture-state.json"), "secret-capture-content");
  const warnings = [];
  const client = makeFakeClient({
    getMemoryStore: {},
    searchMemories: { results: [{ unit: { text: "retrieval survives" }, score: 1 }] },
  });

  const out = await runRetrieve(
    { session_id: "s1", prompt: "diagnose cluster alpha" },
    { client, config: safeConfig(), logger: loggerFor(warnings), stateDir: dir },
  );

  assert.match(out.hookSpecificOutput.additionalContext, /retrieval survives/);
  assert.deepEqual(warnings, ["safe writeback prompt capture failed"]);
  assert.doesNotMatch(warnings.join("\n"), /secret|diagnose|cluster alpha/);
});

test("safe retrieve leaves a symlinked capture target untouched without SDK calls", {
  skip: process.platform === "win32",
}, async (t) => {
  const dir = tmp(t);
  const file = path.join(dir, "capture-state.json");
  const target = path.join(dir, "retrieve-target-secret-canary.json");
  const serialized = JSON.stringify({ version: 2, sessions: {}, tokens: {} });
  fs.writeFileSync(target, serialized, { mode: 0o600 });
  fs.symlinkSync(target, file);
  const warnings = [];
  const client = makeFakeClient({});

  const out = await runRetrieve(
    { session_id: "s1", prompt: "trusted prompt" },
    {
      client,
      config: safeConfig({ retrievalEnabled: false }),
      logger: loggerFor(warnings),
      stateDir: dir,
    },
  );

  assert.equal(out, null);
  assert.deepEqual(client.calls, []);
  assert.deepEqual(warnings, ["safe writeback prompt capture failed"]);
  assert.equal(fs.readFileSync(target, "utf8"), serialized);
  assert.equal(fs.lstatSync(file).isSymbolicLink(), true);
});

test("safe retrieve rejects oversized capture state without SDK calls or state writes", async (t) => {
  const dir = tmp(t);
  const file = path.join(dir, "capture-state.json");
  const descriptor = fs.openSync(file, "w", 0o600);
  try { fs.ftruncateSync(descriptor, MAX_CAPTURE_STATE_BYTES + 1); }
  finally { fs.closeSync(descriptor); }
  if (process.platform !== "win32") fs.chmodSync(file, 0o600);
  const warnings = [];
  const client = makeFakeClient({});

  const out = await runRetrieve(
    { session_id: "s1", prompt: "trusted prompt" },
    {
      client,
      config: safeConfig({ retrievalEnabled: false }),
      logger: loggerFor(warnings),
      stateDir: dir,
    },
  );

  assert.equal(out, null);
  assert.deepEqual(client.calls, []);
  assert.deepEqual(warnings, ["safe writeback prompt capture failed"]);
  assert.equal(fs.statSync(file).size, MAX_CAPTURE_STATE_BYTES + 1);
});

test("retrieval failure logs safely and preserves metadata instructions", async (t) => {
  const dir = tmp(t);
  const warnings = [];
  const client = makeFakeClient({
    getMemoryStore: {},
    searchMemories: new Error("secret-retrieval-detail"),
  });

  const out = await runRetrieve(
    { session_id: "s1", prompt: "diagnose cluster alpha" },
    { client, config: safeConfig(), logger: loggerFor(warnings), stateDir: dir },
  );

  assert.match(out.hookSpecificOutput.additionalContext, /set_memory_metadata/);
  assert.deepEqual(warnings, ["automatic memory retrieval failed"]);
  assert.doesNotMatch(warnings.join("\n"), /secret|diagnose|cluster alpha/);
});

test("safe mode warns without content when no trusted prompt is available", async (t) => {
  const dir = tmp(t);
  const warnings = [];

  const out = await runRetrieve(
    { session_id: "s1", transcript_path: "/content-must-not-appear" },
    {
      client: makeFakeClient({}),
      config: safeConfig({ retrievalEnabled: false }),
      logger: loggerFor(warnings),
      stateDir: dir,
    },
  );

  assert.equal(out, null);
  assert.deepEqual(warnings, ["safe writeback skipped prompt capture: missing trusted prompt"]);
  assert.doesNotMatch(warnings[0], /content-must-not-appear/);
});

test("oversized metadata instructions fail closed without blocking retrieval", async (t) => {
  const dir = tmp(t);
  const warnings = [];
  const client = makeFakeClient({
    getMemoryStore: {},
    searchMemories: { results: [{ unit: { text: "retrieval survives limit" }, score: 1 }] },
  });

  const out = await runRetrieve(
    { session_id: "s1", prompt: "diagnose cluster alpha" },
    {
      client,
      logger: loggerFor(warnings),
      stateDir: dir,
      config: safeConfig({
        writeback: {
          mode: "conversation",
          dynamicMetadata: {
            cluster: { description: "secret-description".repeat(1000), required: true },
          },
        },
      }),
    },
  );

  assert.match(out.hookSpecificOutput.additionalContext, /retrieval survives limit/);
  assert.doesNotMatch(out.hookSpecificOutput.additionalContext, /Memory metadata coordination/);
  assert.deepEqual(warnings, ["safe writeback prompt capture failed"]);
  assert.doesNotMatch(warnings[0], /secret-description/);
});
