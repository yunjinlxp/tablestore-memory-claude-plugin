import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import {
  acknowledgeMessages,
  claimRecords,
  enqueueRecord,
  getCaptureSession,
  registerPrompt,
  releaseClaim,
  requiredMetadataReady,
  setMetadataByToken,
  summarizeCaptureState,
} from "../src/core/capture-state.mjs";

function tmp(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tsm-cap-state-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const schema = {
  cluster: { description: "cluster", required: true },
  kind: { description: "kind", required: false },
  max: { description: "maximum-sized value", required: false },
};
const limits = { pendingMaxRecords: 10, pendingMaxBytes: 1000 };

function record(id, content = "answer", capturedAt = 100) {
  const sequence = Number(id.split(":").at(-1));
  return {
    id,
    sequence,
    mode: "assistant_output",
    capturedAt,
    messages: [{ role: "assistant", content, messageId: `${id}:m` }],
  };
}

function runWorker(code, args) {
  const child = spawn(process.execPath, ["--input-type=module", "-e", code, ...args], {
    stdio: ["ignore", "ignore", "pipe"],
  });
  let stderr = "";
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk) => { stderr += chunk; });
  return new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("exit", (code) => {
      if (code === 0) resolve();
      else reject(new Error(`worker exited ${code}: ${stderr}`));
    });
  });
}

test("tokens stay isolated while each session reuses its token and prompt sequence", async (t) => {
  const dir = tmp(t);
  const before = Date.now();
  const first = registerPrompt(dir, "s1", "first", { tokenFactory: () => "t1" });
  const second = registerPrompt(dir, "s1", "  second\n", {
    tokenFactory: () => { throw new Error("must not replace an existing token"); },
  });
  const other = registerPrompt(dir, "s2", "other", { tokenFactory: () => "t2" });

  assert.deepEqual([first.token, second.token, other.token], ["t1", "t1", "t2"]);
  assert.deepEqual([first.sequence, second.sequence, other.sequence], [1, 2, 1]);
  assert.deepEqual(getCaptureSession(dir, "s1").prompt, {
    sequence: 2,
    content: "  second\n",
    capturedAt: getCaptureSession(dir, "s1").prompt.capturedAt,
  });
  assert.ok(getCaptureSession(dir, "s1").prompt.capturedAt >= before);
  assert.ok(getCaptureSession(dir, "s1").prompt.capturedAt <= Date.now());

  const moduleUrl = new URL("../src/core/capture-state.mjs", import.meta.url).href;
  const worker = `
    import { registerPrompt } from ${JSON.stringify(moduleUrl)};
    const [dir, sessionId, token] = process.argv.slice(1);
    registerPrompt(dir, sessionId, sessionId, { tokenFactory: () => token });
  `;
  await Promise.all(Array.from({ length: 8 }, (_, index) => runWorker(worker, [
    dir,
    `concurrent-${index}`,
    `token-${index}`,
  ])));
  for (let index = 0; index < 8; index += 1) {
    const session = getCaptureSession(dir, `concurrent-${index}`);
    assert.equal(session.token, `token-${index}`);
    assert.equal(session.nextSequence, 1);
  }
});

test("a token factory collision cannot cross-wire two sessions", (t) => {
  const dir = tmp(t);
  registerPrompt(dir, "s1", "one", { tokenFactory: () => "shared" });

  assert.throws(
    () => registerPrompt(dir, "s2", "two", { tokenFactory: () => "shared" }),
    /token.*collision/i,
  );
  assert.equal(getCaptureSession(dir, "s1").token, "shared");
  assert.equal(getCaptureSession(dir, "s2").token, "");
  assert.equal(getCaptureSession(dir, "s2").nextSequence, 0);
  assert.throws(
    () => setMetadataByToken(dir, "missing", { cluster: "x" }, schema),
    /unknown or expired session token/i,
  );
});

test("metadata validation is configured-only, fixed, byte-bounded, and atomic", (t) => {
  const dir = tmp(t);
  registerPrompt(dir, "s1", "prompt", { tokenFactory: () => "t1" });

  assert.deepEqual(
    setMetadataByToken(dir, "t1", { cluster: "  cluster-a \n" }, schema).metadata,
    { cluster: "cluster-a" },
  );
  assert.deepEqual(
    setMetadataByToken(dir, "t1", { cluster: "cluster-a", kind: " diagnosis " }, schema).metadata,
    { cluster: "cluster-a", kind: "diagnosis" },
  );
  assert.throws(
    () => setMetadataByToken(dir, "t1", { cluster: "cluster-b" }, schema),
    /already fixed/i,
  );
  assert.throws(
    () => setMetadataByToken(dir, "t1", { kind: 123 }, schema),
    /must be a string/i,
  );
  assert.throws(
    () => setMetadataByToken(dir, "t1", { max: " \n " }, schema),
    /non-empty string/i,
  );
  assert.throws(
    () => setMetadataByToken(dir, "t1", { unknown: "x" }, schema),
    /unknown metadata key/i,
  );
  assert.throws(
    () => setMetadataByToken(dir, "t1", { max: "中".repeat(342) }, schema),
    /1024 UTF-8 bytes/i,
  );
  assert.deepEqual(
    setMetadataByToken(dir, "t1", { max: "a".repeat(1024) }, schema).metadata,
    { cluster: "cluster-a", kind: "diagnosis", max: "a".repeat(1024) },
  );

  const inheritedSchema = Object.create({ inherited: { description: "not configured" } });
  inheritedSchema.valid = { description: "valid" };
  assert.throws(
    () => setMetadataByToken(dir, "t1", { valid: "would-be-valid", inherited: "bad" }, inheritedSchema),
    /unknown metadata key: inherited/i,
  );
  assert.equal(Object.hasOwn(getCaptureSession(dir, "s1").metadata, "valid"), false);

  assert.throws(
    () => setMetadataByToken(dir, "t1", { valid: "would-be-valid", bad: "bad" }, inheritedSchema),
    /unknown metadata key: bad/i,
  );
  assert.equal(Object.hasOwn(getCaptureSession(dir, "s1").metadata, "valid"), false);

  const inheritedPatch = Object.create({ cluster: "must be ignored" });
  inheritedPatch.valid = "own-value";
  setMetadataByToken(dir, "t1", inheritedPatch, inheritedSchema);
  assert.equal(getCaptureSession(dir, "s1").metadata.valid, "own-value");
});

test("special session, token, schema, and metadata keys are prototype-safe", (t) => {
  const dir = tmp(t);
  const specialSchema = JSON.parse(
    '{"__proto__":{"description":"prototype","required":true},"constructor":{"description":"ctor"}}',
  );
  const specialPatch = JSON.parse('{"__proto__":"safe-value","constructor":"safe-constructor"}');

  registerPrompt(dir, "__proto__", "exact prompt", { tokenFactory: () => "__proto__" });
  const result = setMetadataByToken(dir, "__proto__", specialPatch, specialSchema);

  assert.equal(result.sessionId, "__proto__");
  assert.equal(Object.hasOwn(result.metadata, "__proto__"), true);
  assert.equal(result.metadata.__proto__, "safe-value");
  assert.equal(result.metadata.constructor, "safe-constructor");
  assert.equal(getCaptureSession(dir, "__proto__").prompt.content, "exact prompt");
  assert.equal(requiredMetadataReady(getCaptureSession(dir, "__proto__"), specialSchema), true);
  assert.equal(Object.prototype.safeValue, undefined);
  assert.throws(
    () => setMetadataByToken(dir, "toString", { constructor: "x" }, specialSchema),
    /unknown or expired session token/i,
  );

  const stored = JSON.parse(fs.readFileSync(path.join(dir, "capture-state.json"), "utf8"));
  assert.equal(Object.hasOwn(stored.sessions, "__proto__"), true);
  assert.equal(Object.hasOwn(stored.tokens, "__proto__"), true);
  assert.equal(Object.hasOwn(stored.sessions.__proto__.metadata, "__proto__"), true);
});

test("enqueue, claim, release, acknowledge, and duplicate handling form a durable lifecycle", (t) => {
  const dir = tmp(t);
  registerPrompt(dir, "s1", "prompt", { tokenFactory: () => "t1" });
  setMetadataByToken(dir, "t1", { cluster: "cluster-a" }, schema);
  assert.deepEqual(enqueueRecord(dir, "s1", record("s1:1"), limits), {
    accepted: true,
    duplicate: false,
  });

  const firstClaim = claimRecords(dir, "s1", {
    claimId: "claim-1",
    now: 1000,
    claimTtlMs: 300000,
  });
  assert.deepEqual(firstClaim.records.map(({ id }) => id), ["s1:1"]);
  firstClaim.records[0].messages[0].content = "tampered clone";
  firstClaim.metadata.cluster = "tampered snapshot";
  assert.equal(getCaptureSession(dir, "s1").queue[0].messages[0].content, "answer");
  assert.equal(getCaptureSession(dir, "s1").metadata.cluster, "cluster-a");

  assert.deepEqual(releaseClaim(dir, "s1", "claim-1", "network failed"), { released: true });
  assert.equal(getCaptureSession(dir, "s1").queue[0].claimId, undefined);
  assert.equal(getCaptureSession(dir, "s1").lastError, "network failed");

  claimRecords(dir, "s1", { claimId: "claim-2", now: 2000, claimTtlMs: 300000 });
  assert.deepEqual(acknowledgeMessages(dir, "s1", "claim-2", ["s1:1:m"]), {
    completedRecords: 1,
    uploadedRecords: 1,
  });
  const uploaded = getCaptureSession(dir, "s1");
  assert.equal(uploaded.queue.length, 0);
  assert.equal(uploaded.uploadedRecords, 1);
  assert.equal(uploaded.uploadedBatches, 1);
  assert.equal(uploaded.lastError, "");

  assert.deepEqual(enqueueRecord(dir, "s1", record("s1:1"), limits), {
    accepted: true,
    duplicate: true,
  });
  assert.deepEqual(enqueueRecord(dir, "s1", { ...record("different:1"), id: "different-id" }, limits), {
    accepted: true,
    duplicate: true,
  });
  assert.equal(getCaptureSession(dir, "s1").queue.length, 0);
});

test("a live foreign head claim blocks later records and a stale claim is reclaimed", (t) => {
  const dir = tmp(t);
  enqueueRecord(dir, "s1", record("s1:1"), limits);
  claimRecords(dir, "s1", { claimId: "claim-1", now: 1000, claimTtlMs: 100 });
  enqueueRecord(dir, "s1", record("s1:2"), limits);

  const blocked = claimRecords(dir, "s1", {
    claimId: "claim-2",
    now: 1099,
    claimTtlMs: 100,
  });
  assert.deepEqual(blocked.records, []);
  assert.equal(getCaptureSession(dir, "s1").queue[1].claimId, undefined);

  const reclaimed = claimRecords(dir, "s1", {
    claimId: "claim-2",
    now: 1100,
    claimTtlMs: 100,
  });
  assert.deepEqual(reclaimed.records.map(({ id }) => id), ["s1:1", "s1:2"]);
  assert.ok(reclaimed.records.every((item) => item.claimId === "claim-2"));
});

test("a split record completes only after all of its claimed messages are acknowledged", (t) => {
  const dir = tmp(t);
  const split = record("s1:1");
  split.messages = [
    { role: "assistant", content: "part one", messageId: "m1" },
    { role: "assistant", content: "part two", messageId: "m2" },
  ];
  enqueueRecord(dir, "s1", split, limits);
  claimRecords(dir, "s1", { claimId: "claim-1", now: 1000, claimTtlMs: 100 });

  assert.deepEqual(acknowledgeMessages(dir, "s1", "claim-1", ["m1"]), {
    completedRecords: 0,
    uploadedRecords: 0,
  });
  const partial = getCaptureSession(dir, "s1");
  assert.deepEqual(partial.queue[0].messages.map(({ messageId }) => messageId), ["m2"]);
  assert.equal(partial.queue[0].claimId, "claim-1");
  assert.equal(partial.uploadedBatches, 1);

  assert.deepEqual(acknowledgeMessages(dir, "s1", "claim-1", ["m2"]), {
    completedRecords: 1,
    uploadedRecords: 1,
  });
  const complete = getCaptureSession(dir, "s1");
  assert.equal(complete.queue.length, 0);
  assert.equal(complete.uploadedBatches, 2);
});

test("unknown acknowledgement IDs do not count a batch or clear another error or claim", (t) => {
  const dir = tmp(t);
  enqueueRecord(dir, "s1", record("s1:1"), limits);
  claimRecords(dir, "s1", { claimId: "claim-1", now: 1000, claimTtlMs: 100 });
  releaseClaim(dir, "s1", "claim-1", "upload failed");
  claimRecords(dir, "s1", { claimId: "claim-2", now: 1100, claimTtlMs: 100 });

  assert.deepEqual(acknowledgeMessages(dir, "s1", "claim-2", ["unknown"]), {
    completedRecords: 0,
    uploadedRecords: 0,
  });
  assert.deepEqual(acknowledgeMessages(dir, "s1", "wrong-claim", ["s1:1:m"]), {
    completedRecords: 0,
    uploadedRecords: 0,
  });
  const unchanged = getCaptureSession(dir, "s1");
  assert.equal(unchanged.uploadedBatches, 0);
  assert.equal(unchanged.lastError, "upload failed");
  assert.equal(unchanged.queue[0].claimId, "claim-2");
  assert.equal(unchanged.queue[0].claimedAt, 1100);
});

test("record and UTF-8 byte limits pause capture without eviction", (t) => {
  const dir = tmp(t);
  const twoRecords = { pendingMaxRecords: 2, pendingMaxBytes: 1000 };
  enqueueRecord(dir, "records", record("records:1", "one"), twoRecords);
  enqueueRecord(dir, "records", record("records:2", "two"), twoRecords);
  assert.deepEqual(enqueueRecord(dir, "records", record("records:3", "three"), twoRecords), {
    accepted: false,
    reason: "pending record limit reached",
  });
  const recordLimited = getCaptureSession(dir, "records");
  assert.deepEqual(recordLimited.queue.map(({ id }) => id), ["records:1", "records:2"]);
  assert.equal(recordLimited.capturePaused, true);
  assert.equal(recordLimited.lastCapturedSequence, 2);

  const fourBytes = { pendingMaxRecords: 10, pendingMaxBytes: 4 };
  assert.equal(enqueueRecord(dir, "bytes", record("bytes:1", "中"), fourBytes).accepted, true);
  assert.deepEqual(enqueueRecord(dir, "bytes", record("bytes:2", "ab"), fourBytes), {
    accepted: false,
    reason: "pending byte limit reached",
  });
  const byteLimited = getCaptureSession(dir, "bytes");
  assert.equal(byteLimited.queue.length, 1);
  assert.equal(byteLimited.queue[0].messages[0].content, "中");
  assert.equal(byteLimited.capturePaused, true);
  assert.equal(byteLimited.lastCapturedSequence, 1);
  assert.equal(byteLimited.nextSequence, 1);
});

test("required metadata and diagnostics reveal names, counts, and errors but no values or content", (t) => {
  const dir = tmp(t);
  const diagnosticSchema = {
    zeta: { description: "missing", required: true },
    cluster: { description: "cluster", required: true },
    optional: { description: "optional", required: false },
  };
  registerPrompt(dir, "s1", "secret prompt", { tokenFactory: () => "secret-token" });
  setMetadataByToken(
    dir,
    "secret-token",
    { optional: "secret-optional", cluster: "secret-cluster" },
    diagnosticSchema,
  );
  assert.equal(requiredMetadataReady(getCaptureSession(dir, "s1"), diagnosticSchema), false);

  const now = 10 * 24 * 60 * 60 * 1000;
  const retentionHours = 24;
  enqueueRecord(
    dir,
    "s1",
    record("s1:1", "expired secret conversation", now - (25 * 60 * 60 * 1000)),
    limits,
  );
  enqueueRecord(dir, "s1", record("s1:2", "中", now - 1000), limits);
  claimRecords(dir, "s1", { claimId: "claim-1", now, claimTtlMs: 100 });
  releaseClaim(dir, "s1", "claim-1", "network failed");

  const summary = summarizeCaptureState(dir, diagnosticSchema, { now, retentionHours });
  assert.deepEqual(summary, {
    sessions: [{
      sessionId: "s1",
      resolvedKeys: ["cluster", "optional"],
      unresolvedRequiredKeys: ["zeta"],
      pendingRecords: 2,
      pendingBytes: Buffer.byteLength("expired secret conversation中", "utf8"),
      expiredPendingRecords: 1,
      uploadedRecords: 0,
      uploadedBatches: 0,
      capturePaused: false,
      lastError: "network failed",
    }],
  });
  const serialized = JSON.stringify(summary);
  for (const secret of [
    "secret prompt",
    "secret-token",
    "secret-optional",
    "secret-cluster",
    "expired secret conversation",
  ]) {
    assert.doesNotMatch(serialized, new RegExp(secret));
  }
  assert.equal(getCaptureSession(dir, "s1").queue.length, 2);
});
