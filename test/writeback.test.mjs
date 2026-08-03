// test/writeback.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { runWriteback } from "../src/hooks/writeback.mjs";
import { makeFakeClient } from "./helpers/fake-client.mjs";
import { getCursor, getSessionState } from "../src/core/state.mjs";
import {
  getCaptureSession,
  registerPrompt,
  setMetadataByToken,
} from "../src/core/capture-state.mjs";

function tmp() { return fs.mkdtempSync(path.join(os.tmpdir(), "tsm-wb-")); }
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

test("writes new messages and advances cursor", async () => {
  const dir = tmp();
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

test("second run with no new messages does not write", async () => {
  const dir = tmp();
  const tp = path.join(dir, "t.jsonl");
  fs.writeFileSync(tp, [L("user", "hello"), L("assistant", "hi")].join("\n"));
  const client = makeFakeClient({ getMemoryStore: {}, addMemories: {} });
  await runWriteback({ session_id: "s1", transcript_path: tp }, { client, config, stateDir: dir });
  client.calls.length = 0;
  await runWriteback({ session_id: "s1", transcript_path: tp }, { client, config, stateDir: dir });
  assert.ok(!client.calls.some(c => c.name === "addMemories"));
});

test("waits for a complete user-assistant turn before advancing the cursor", async () => {
  const dir = tmp();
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

test("uses the Stop hook final assistant message without delaying or duplicating the turn", async () => {
  const dir = tmp();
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

test("merges visible assistant fragments from one completed turn", async () => {
  const dir = tmp();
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

test("keeps an oversized completed turn in one bounded request", async () => {
  const dir = tmp();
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

test("checkpoints each successful batch and retries only the failed suffix", async () => {
  const dir = tmp();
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

test("disabled writeback is a no-op", async () => {
  const dir = tmp();
  const client = makeFakeClient({});
  await runWriteback({ session_id: "s1", transcript_path: "/nope" },
    { client, config: { ...config, writebackEnabled: false }, stateDir: dir });
  assert.equal(client.calls.length, 0);
});

test("queues exact-session Dream at 20 and 40 completed turns", async () => {
  const dir = tmp();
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

test("does not queue periodic Dream when automatic Dream is disabled", async () => {
  const dir = tmp();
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

test("failed periodic Dream keeps its watermark retryable", async () => {
  const dir = tmp();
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
  ), /dream unavailable/);
  assert.equal(getSessionState(dir, "claude-s1").completedTurns, 20);
  assert.equal(getSessionState(dir, "claude-s1").lastDreamTurn, 0);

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

test("assistant_output writes only the exact trusted final response without reading transcript", async () => {
  const dir = tmp();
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

test("conversation writes only the captured trusted prompt and exact final response", async () => {
  const dir = tmp();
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

test("conversation skips without a captured trusted prompt and makes no SDK calls", async () => {
  const dir = tmp();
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

test("safe modes skip a missing session id and make no SDK calls", async () => {
  for (const mode of ["conversation", "assistant_output"]) {
    const dir = tmp();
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

test("required metadata delays consecutive outputs then flushes all records in order", async () => {
  const dir = tmp();
  const schema = { cluster: { description: "cluster", required: true } };
  const cfg = safeConfig("assistant_output", schema);
  const first = registerPrompt(dir, "s1", "u1", { tokenFactory: () => "t1" });
  const client = makeFakeClient({ getMemoryStore: {}, addMemories: {} });

  await runWriteback(
    { session_id: "s1", last_assistant_message: "a1" },
    { client, config: cfg, stateDir: dir },
  );
  registerPrompt(dir, "s1", "u2");
  await runWriteback(
    { session_id: "s1", last_assistant_message: "a2" },
    { client, config: cfg, stateDir: dir },
  );

  assert.equal(client.calls.filter((call) => call.name === "addMemories").length, 0);
  assert.equal(client.calls.length, 0);
  assert.equal(getCaptureSession(dir, "s1").queue.length, 2);

  setMetadataByToken(dir, first.token, { cluster: "cluster-a" }, schema);
  registerPrompt(dir, "s1", "u3");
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

test("missing optional metadata uploads immediately without a metadata request field", async () => {
  const dir = tmp();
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

test("a resolved full queue flushes before retrying the current record", async () => {
  const dir = tmp();
  const schema = { cluster: { description: "cluster", required: true } };
  const base = safeConfig("assistant_output", schema);
  const cfg = {
    ...base,
    writeback: { ...base.writeback, pendingMaxRecords: 2 },
  };
  const first = registerPrompt(dir, "s1", "u1", { tokenFactory: () => "t1" });
  const client = makeFakeClient({ getMemoryStore: {}, addMemories: {} });

  await runWriteback(
    { session_id: "s1", last_assistant_message: "a1" },
    { client, config: cfg, stateDir: dir },
  );
  registerPrompt(dir, "s1", "u2");
  await runWriteback(
    { session_id: "s1", last_assistant_message: "a2" },
    { client, config: cfg, stateDir: dir },
  );
  setMetadataByToken(dir, first.token, { cluster: "c1" }, schema);
  registerPrompt(dir, "s1", "u3");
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

test("a duplicate standalone Stop after upload does not enqueue or upload again", async () => {
  const dir = tmp();
  const client = makeFakeClient({ getMemoryStore: {}, addMemories: {} });
  const input = { session_id: "s1", last_assistant_message: "a1" };

  await runWriteback(input, {
    client, config: safeConfig("assistant_output"), stateDir: dir,
  });
  await runWriteback(input, {
    client, config: safeConfig("assistant_output"), stateDir: dir,
  });

  assert.equal(client.calls.filter((call) => call.name === "addMemories").length, 1);
  assert.equal(getCaptureSession(dir, "s1").queue.length, 0);
  assert.equal(getCaptureSession(dir, "s1").uploadedRecords, 1);
});

test("partial AddMemories success retries only unacknowledged records with a new output", async () => {
  const dir = tmp();
  const schema = { cluster: { description: "cluster", required: true } };
  const blockedConfig = safeConfig("assistant_output", schema);
  const blocked = makeFakeClient({});

  for (let index = 1; index <= 25; index += 1) {
    registerPrompt(dir, "s1", `u${index}`, { tokenFactory: () => "t1" });
    await runWriteback(
      { session_id: "s1", last_assistant_message: `a${index}` },
      { client: blocked, config: blockedConfig, stateDir: dir },
    );
  }
  assert.equal(blocked.calls.length, 0);
  assert.equal(getCaptureSession(dir, "s1").queue.length, 25);

  setMetadataByToken(dir, "t1", { cluster: "c1" }, schema);
  registerPrompt(dir, "s1", "trigger");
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
  ), /second batch failed/);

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
