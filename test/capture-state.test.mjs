import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import {
  MAX_CAPTURE_STATE_BYTES,
  MAX_CONFIGURED_PENDING_BYTES,
} from "../src/core/capture-limits.mjs";
import * as captureState from "../src/core/capture-state.mjs";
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

test("prompt state keeps its directory and files private under a permissive umask", {
  skip: process.platform === "win32",
}, (t) => {
  const dir = tmp(t);
  const file = path.join(dir, "capture-state.json");
  const temporary = `${file}.tmp.${process.pid}`;
  fs.writeFileSync(temporary, "{}", { mode: 0o666 });
  fs.chmodSync(temporary, 0o666);

  let modeAtSecretWrite;
  const originalWriteFileSync = fs.writeFileSync;
  fs.writeFileSync = function observePrivateWrite(target, ...args) {
    modeAtSecretWrite = (typeof target === "number"
      ? fs.fstatSync(target).mode
      : fs.statSync(target).mode) & 0o777;
    return Reflect.apply(originalWriteFileSync, this, [target, ...args]);
  };
  const previousUmask = process.umask(0);
  try {
    registerPrompt(dir, "s1", "secret prompt", { tokenFactory: () => "token" });
  } finally {
    process.umask(previousUmask);
    fs.writeFileSync = originalWriteFileSync;
  }

  assert.equal(fs.statSync(dir).mode & 0o777, 0o700);
  assert.equal(modeAtSecretWrite, 0o600);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.equal(getCaptureSession(dir, "s1").prompt.content, "secret prompt");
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

test("registerPrompt rejects nextSequence overflow without changing persisted state", (t) => {
  const dir = tmp(t);
  registerPrompt(dir, "s1", "first", { tokenFactory: () => "t1" });
  const file = path.join(dir, "capture-state.json");
  const state = JSON.parse(fs.readFileSync(file, "utf8"));
  state.sessions.s1.nextSequence = Number.MAX_SAFE_INTEGER;
  fs.writeFileSync(file, JSON.stringify(state, null, 2));
  const before = fs.readFileSync(file, "utf8");

  assert.throws(
    () => registerPrompt(dir, "s1", "overflow", {
      tokenFactory: () => { throw new Error("must reuse the existing token"); },
    }),
    /nextSequence|safe integer|overflow/i,
  );
  assert.equal(fs.readFileSync(file, "utf8"), before);
});

test("capture readers reject unversioned state without rewriting it", (t) => {
  const dir = tmp(t);
  const file = path.join(dir, "capture-state.json");
  const unversioned = JSON.stringify({ sessions: {}, tokens: {} }, null, 2);
  const operations = [
    () => getCaptureSession(dir, "s1"),
    () => summarizeCaptureState(dir, {}),
    () => captureState.summarizeLocalDiagnostics(dir, {}),
    () => registerPrompt(dir, "s1", "prompt", { tokenFactory: () => "token" }),
  ];

  for (const operation of operations) {
    fs.writeFileSync(file, unversioned, { mode: 0o600 });
    if (process.platform !== "win32") fs.chmodSync(file, 0o600);
    assert.throws(operation, /invalid capture state.*version/i);
    assert.equal(fs.readFileSync(file, "utf8"), unversioned);
  }
});

test("ordinary capture operations reject unknown current-format fields without rewriting", (t) => {
  for (const [name, mutate] of [
    ["root", (state) => { state.root_secret_canary = true; }],
    ["session", (state) => { state.sessions.s1.session_secret_canary = true; }],
    ["prompt", (state) => { state.sessions.s1.prompt.prompt_secret_canary = true; }],
    ["record", (state) => { state.sessions.s1.queue[0].record_secret_canary = true; }],
    ["message", (state) => { state.sessions.s1.queue[0].messages[0].message_secret_canary = true; }],
  ]) {
    const dir = tmp(t);
    registerPrompt(dir, "s1", "question", { tokenFactory: () => `token-${name}` });
    enqueueRecord(dir, "s1", record("s1:1"), limits);
    const file = path.join(dir, "capture-state.json");
    const state = JSON.parse(fs.readFileSync(file, "utf8"));
    mutate(state);
    const serialized = JSON.stringify(state);
    fs.writeFileSync(file, serialized, { mode: 0o600 });
    if (process.platform !== "win32") fs.chmodSync(file, 0o600);

    for (const operation of [
      () => getCaptureSession(dir, "s1"),
      () => registerPrompt(dir, "s1", "replacement", { tokenFactory: () => "unused" }),
    ]) {
      assert.throws(
        operation,
        (error) => /invalid capture state/i.test(error.message)
          && !error.stack.includes(`${name}_secret_canary`),
        name,
      );
      assert.equal(fs.readFileSync(file, "utf8"), serialized, name);
    }
  }
});

test("a missing capture file initializes current version with explicit empty identity", (t) => {
  const dir = tmp(t);
  const file = path.join(dir, "capture-state.json");
  assert.equal(fs.existsSync(file), false);

  registerPrompt(dir, "s1", "prompt\0中", { tokenFactory: () => "token" });

  const persisted = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.equal(persisted.version, 2);
  assert.deepEqual(persisted.sessions.s1.requiredMetadataKeys, []);
  assert.notEqual(persisted.sessions.s1.prompt.content, "prompt\0中");
  assert.equal(getCaptureSession(dir, "s1").prompt.content, "prompt\0中");
});

test("a released 0644 current capture state is safely hardened without format migration", {
  skip: process.platform === "win32",
}, (t) => {
  const dir = tmp(t);
  registerPrompt(dir, "s1", "preserved prompt", { tokenFactory: () => "token" });
  const file = path.join(dir, "capture-state.json");
  const before = fs.readFileSync(file, "utf8");
  fs.chmodSync(dir, 0o755);
  fs.chmodSync(file, 0o644);

  assert.equal(getCaptureSession(dir, "s1").prompt.content, "preserved prompt");
  assert.equal(fs.statSync(dir).mode & 0o777, 0o700);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.equal(fs.readFileSync(file, "utf8"), before);
});

test("capture persistence rejects non-canonical UTF-16 without materializing state", (t) => {
  const dir = tmp(t);
  const file = path.join(dir, "capture-state.json");

  assert.throws(
    () => registerPrompt(dir, "s1", "unpaired-\ud800-surrogate", {
      tokenFactory: () => "token",
      metadataSchema: {},
    }),
    /valid UTF-8/i,
  );
  assert.equal(fs.existsSync(file), false);
});

test("ordinary capture reads reject a final symlink without reading or replacing its target", {
  skip: process.platform === "win32",
}, (t) => {
  const dir = tmp(t);
  const file = path.join(dir, "capture-state.json");
  const target = path.join(dir, "capture-target-secret-canary.json");
  const serialized = JSON.stringify({ version: 2, sessions: {}, tokens: {} });
  fs.writeFileSync(target, serialized, { mode: 0o600 });
  fs.symlinkSync(target, file);

  for (const operation of [
    () => getCaptureSession(dir, "s1"),
    () => registerPrompt(dir, "s1", "must not persist", {
      tokenFactory: () => "must-not-persist-token",
      metadataSchema: {},
    }),
  ]) {
    assert.throws(
      operation,
      (error) => error.message === "cannot read capture state JSON"
        && !error.stack.includes("capture-target-secret-canary"),
    );
    assert.equal(fs.readFileSync(target, "utf8"), serialized);
    assert.equal(fs.lstatSync(file).isSymbolicLink(), true);
  }
});

test("ordinary capture reads reject the durable bound before parsing or rewriting", (t) => {
  const dir = tmp(t);
  const file = path.join(dir, "capture-state.json");
  const descriptor = fs.openSync(file, "w", 0o600);
  try { fs.ftruncateSync(descriptor, MAX_CAPTURE_STATE_BYTES + 1); }
  finally { fs.closeSync(descriptor); }
  if (process.platform !== "win32") fs.chmodSync(file, 0o600);

  for (const operation of [
    () => getCaptureSession(dir, "s1"),
    () => registerPrompt(dir, "s1", "must not persist", {
      tokenFactory: () => "must-not-persist-token",
      metadataSchema: {},
    }),
  ]) {
    assert.throws(operation, (error) => error.message === "cannot read capture state JSON");
    assert.equal(fs.statSync(file).size, MAX_CAPTURE_STATE_BYTES + 1);
  }
});

test("capture readers reject unknown versions and non-canonical base64 without leaking content", (t) => {
  const dir = tmp(t);
  const file = path.join(dir, "capture-state.json");
  const write = (root) => {
    fs.writeFileSync(file, JSON.stringify(root, null, 2), { mode: 0o600 });
    if (process.platform !== "win32") fs.chmodSync(file, 0o600);
  };
  const emptySession = {
    token: "token",
    nextSequence: 1,
    prompt: { sequence: 1, content: "", capturedAt: 1 },
    metadata: {},
    requiredMetadataKeys: [],
    queue: [],
    lastCapturedSequence: 0,
    uploadedRecords: 0,
    uploadedBatches: 0,
    capturePaused: false,
    lastError: "",
  };

  write({ version: 3, sessions: {}, tokens: {} });
  for (const read of [
    () => getCaptureSession(dir, "s1"),
    () => captureState.summarizeLocalDiagnostics(dir, {}),
  ]) {
    assert.throws(read, /invalid capture state.*version/i);
  }

  const canary = "noncanonical-base64-secret-canary";
  for (const malformedContent of [`${canary}===`, "AB==", "/w=="]) {
    write({
      version: 2,
      sessions: {
        s1: {
          ...emptySession,
          prompt: { ...emptySession.prompt, content: malformedContent },
        },
      },
      tokens: { token: "s1" },
    });
    for (const read of [
      () => getCaptureSession(dir, "s1"),
      () => captureState.summarizeLocalDiagnostics(dir, {}),
    ]) {
      assert.throws(
        read,
        (error) => /invalid capture state.*encoded content/i.test(error.message)
          && !error.stack.includes(canary),
      );
    }
  }
});

test("versioned sessions without required-key identity fail closed", (t) => {
  const dir = tmp(t);
  const file = path.join(dir, "capture-state.json");
  registerPrompt(dir, "s1", "prompt", { tokenFactory: () => "token" });
  const malformed = JSON.parse(fs.readFileSync(file, "utf8"));
  delete malformed.sessions.s1.requiredMetadataKeys;
  const serialized = JSON.stringify(malformed, null, 2);
  const operations = [
    () => getCaptureSession(dir, "s1"),
    () => summarizeCaptureState(dir, {}),
    () => captureState.summarizeLocalDiagnostics(dir, {}),
    () => registerPrompt(dir, "s1", "next prompt"),
  ];

  for (const operation of operations) {
    fs.writeFileSync(file, serialized);
    assert.throws(
      operation,
      (error) => error.message === "invalid capture state: required metadata identity is invalid"
        && !error.stack.includes("sessions.s1"),
    );
    assert.equal(fs.readFileSync(file, "utf8"), serialized);
  }
});

test("required-key identity is canonical, fixed, and redacted across schema-aware operations", (t) => {
  const dir = tmp(t);
  const file = path.join(dir, "capture-state.json");
  const firstSchema = {
    zeta: { description: "first required description", required: true },
    optional: { description: "first optional description", required: false },
    alpha: { description: "second required description", required: true },
  };
  registerPrompt(dir, "s1", "first", {
    tokenFactory: () => "token",
    metadataSchema: firstSchema,
  });
  assert.deepEqual(getCaptureSession(dir, "s1").requiredMetadataKeys, ["alpha", "zeta"]);

  const reorderedEquivalent = {
    alpha: { description: "changed required description", required: true },
    anotherOptional: { description: "new optional field", required: false },
    zeta: { description: "other changed description", required: true },
  };
  registerPrompt(dir, "s1", "second", { metadataSchema: reorderedEquivalent });
  setMetadataByToken(dir, "token", {}, reorderedEquivalent);
  enqueueRecord(dir, "s1", record("s1:2"), limits, {
    metadataSchema: reorderedEquivalent,
  });
  captureState.enqueueStandaloneOutput(dir, "s1", "third", limits, {
    metadataSchema: reorderedEquivalent,
  });
  assert.deepEqual(getCaptureSession(dir, "s1").requiredMetadataKeys, ["alpha", "zeta"]);
  assert.equal(requiredMetadataReady(getCaptureSession(dir, "s1"), reorderedEquivalent), false);
  assert.equal(summarizeCaptureState(dir, reorderedEquivalent).sessions.length, 1);

  const before = fs.readFileSync(file, "utf8");
  for (const operation of [
    () => enqueueRecord(dir, "s1", record("s1:4"), limits, { metadataSchema: {} }),
    () => captureState.enqueueStandaloneOutput(dir, "s1", "fourth", limits, {
      metadataSchema: {},
    }),
    () => setMetadataByToken(dir, "token", {}, {}),
    () => summarizeCaptureState(dir, {}),
    () => captureState.summarizeLocalDiagnostics(dir, {}),
  ]) {
    assert.throws(operation, /metadata schema conflicts with fixed required keys/);
    assert.equal(fs.readFileSync(file, "utf8"), before);
  }
  const conflictingSchemas = [
    {},
    { alpha: { description: "missing zeta", required: true } },
    {
      alpha: { description: "alpha", required: true },
      zeta: { description: "zeta", required: true },
      secretCanary: { description: "must not leak", required: true },
    },
  ];
  for (const conflicting of conflictingSchemas) {
    assert.throws(
      () => registerPrompt(dir, "s1", "must not persist", { metadataSchema: conflicting }),
      (error) => error.message === "metadata schema conflicts with fixed required keys"
        && !error.stack.includes("secretCanary"),
    );
    assert.equal(fs.readFileSync(file, "utf8"), before);
  }
  assert.throws(
    () => requiredMetadataReady(getCaptureSession(dir, "s1"), {}),
    /metadata schema conflicts with fixed required keys/,
  );
});

test("operational session materialization persists explicit empty identity", (t) => {
  const dir = tmp(t);
  const operations = [
    ["claim", () => claimRecords(dir, "claim", {
      claimId: "claim-id",
      now: 1,
      claimTtlMs: 100,
    })],
    ["renew", () => captureState.renewClaim(dir, "renew", {
      claimId: "claim-id",
      recordIds: ["missing-record"],
      now: 1,
    })],
    ["acknowledge", () => acknowledgeMessages(dir, "acknowledge", "claim-id", [])],
    ["release", () => releaseClaim(dir, "release", "claim-id")],
  ];

  for (const [, operation] of operations) operation();

  const persisted = JSON.parse(fs.readFileSync(path.join(dir, "capture-state.json"), "utf8"));
  assert.equal(persisted.version, 2);
  for (const [sessionId] of operations) {
    assert.deepEqual(persisted.sessions[sessionId].requiredMetadataKeys, []);
  }
});

test("every capture mode materializes canonical required-key identity", (t) => {
  const dir = tmp(t);
  const requiredSchema = {
    zeta: { description: "zeta", required: true },
    optional: { description: "optional", required: false },
    alpha: { description: "alpha", required: true },
  };
  const metadataOptions = { metadataSchema: requiredSchema };

  registerPrompt(dir, "prompt", "question", {
    tokenFactory: () => "prompt-token",
    ...metadataOptions,
  });

  const conversation = record("conversation:1");
  conversation.mode = "conversation";
  conversation.messages = [
    { role: "user", content: "question", messageId: "conversation:1:u" },
    { role: "assistant", content: "answer", messageId: "conversation:1:a" },
  ];
  enqueueRecord(dir, "conversation", conversation, limits, metadataOptions);

  captureState.enqueueStandaloneOutput(
    dir,
    "standalone",
    "answer",
    limits,
    metadataOptions,
  );

  for (const sessionId of ["prompt", "conversation", "standalone"]) {
    assert.deepEqual(getCaptureSession(dir, sessionId).requiredMetadataKeys, ["alpha", "zeta"]);
  }
});

test("standalone outputs atomically allocate every invocation and respect limits", (t) => {
  const dir = tmp(t);
  const enqueueStandaloneOutput = captureState.enqueueStandaloneOutput;
  assert.equal(typeof enqueueStandaloneOutput, "function");

  assert.deepEqual(enqueueStandaloneOutput(dir, "s1", "first", limits), {
    accepted: true,
    duplicate: false,
    sequence: 1,
  });
  assert.deepEqual(enqueueStandaloneOutput(dir, "s1", "first", limits), {
    accepted: true,
    duplicate: false,
    sequence: 2,
  });
  assert.deepEqual(enqueueStandaloneOutput(dir, "s1", "second", limits), {
    accepted: true,
    duplicate: false,
    sequence: 3,
  });
  let session = getCaptureSession(dir, "s1");
  assert.deepEqual(session.queue.map(({ sequence }) => sequence), [1, 2, 3]);
  assert.deepEqual(
    session.queue.map((queued) => queued.messages.map(({ content }) => content).join("")),
    ["first", "first", "second"],
  );
  assert.equal(Object.hasOwn(session, "standaloneEvent"), false);

  assert.deepEqual(enqueueStandaloneOutput(dir, "__proto__", "safe", limits), {
    accepted: true,
    duplicate: false,
    sequence: 1,
  });
  assert.equal(Object.hasOwn(getCaptureSession(dir, "__proto__"), "standaloneEvent"), false);

  const fullLimits = { pendingMaxRecords: 3, pendingMaxBytes: 1000 };
  assert.deepEqual(enqueueStandaloneOutput(dir, "s1", "third", fullLimits), {
    accepted: false,
    reason: "pending record limit reached",
  });
  session = getCaptureSession(dir, "s1");
  assert.deepEqual(session.queue.map(({ sequence }) => sequence), [1, 2, 3]);
  assert.equal(session.nextSequence, 3);
  assert.equal(Object.hasOwn(session, "standaloneEvent"), false);
  assert.equal(session.capturePaused, true);

  const file = path.join(dir, "capture-state.json");
  const state = JSON.parse(fs.readFileSync(file, "utf8"));
  state.sessions.overflow = {
    ...state.sessions.s1,
    nextSequence: Number.MAX_SAFE_INTEGER,
    queue: [],
    lastCapturedSequence: 0,
    capturePaused: false,
  };
  fs.writeFileSync(file, JSON.stringify(state, null, 2));
  const before = fs.readFileSync(file, "utf8");
  assert.throws(
    () => enqueueStandaloneOutput(dir, "overflow", "overflow", limits),
    /nextSequence|safe integer|overflow/i,
  );
  assert.equal(fs.readFileSync(file, "utf8"), before);
  assert.throws(
    () => enqueueStandaloneOutput(dir, "s1", { secret: "must not stringify" }, limits),
    /standalone output must be a string/i,
  );
  assert.equal(fs.readFileSync(file, "utf8"), before);
});

test("unknown legacy standalone markers fail closed in current state", (t) => {
  const dir = tmp(t);
  captureState.enqueueStandaloneOutput(dir, "s1", "same output", limits);
  const file = path.join(dir, "capture-state.json");
  const state = JSON.parse(fs.readFileSync(file, "utf8"));
  state.sessions.s1.standaloneEvent = {
    hash: "a".repeat(64),
    sequence: Number.MAX_SAFE_INTEGER,
  };
  fs.writeFileSync(file, JSON.stringify(state, null, 2));

  const before = fs.readFileSync(file, "utf8");
  assert.throws(() => getCaptureSession(dir, "s1"), /invalid capture state.*unknown fields/i);
  assert.equal(fs.readFileSync(file, "utf8"), before);
});

test("concurrent standalone enqueues preserve every invocation in sequence order", async (t) => {
  const dir = tmp(t);
  assert.equal(typeof captureState.enqueueStandaloneOutput, "function");
  const moduleUrl = new URL("../src/core/capture-state.mjs", import.meta.url).href;
  const worker = `
    import { enqueueStandaloneOutput } from ${JSON.stringify(moduleUrl)};
    const [dir, sessionId, output] = process.argv.slice(1);
    enqueueStandaloneOutput(
      dir,
      sessionId,
      output,
      { pendingMaxRecords: 20, pendingMaxBytes: 10000 },
    );
  `;

  await Promise.all(Array.from({ length: 8 }, (_, index) => runWorker(worker, [
    dir,
    "unique",
    `output-${index}`,
  ])));
  const unique = getCaptureSession(dir, "unique");
  assert.equal(unique.nextSequence, 8);
  assert.deepEqual(unique.queue.map(({ sequence }) => sequence), [1, 2, 3, 4, 5, 6, 7, 8]);
  assert.deepEqual(
    new Set(unique.queue.map((queued) => queued.messages[0].content)),
    new Set(Array.from({ length: 8 }, (_, index) => `output-${index}`)),
  );

  await Promise.all(Array.from({ length: 8 }, () => runWorker(worker, [
    dir,
    "duplicate",
    "same-output",
  ])));
  const same = getCaptureSession(dir, "duplicate");
  assert.equal(same.nextSequence, 8);
  assert.deepEqual(same.queue.map(({ sequence }) => sequence), [1, 2, 3, 4, 5, 6, 7, 8]);
  assert.ok(same.queue.every((queued) => queued.messages[0].content === "same-output"));
});

test("metadata validation is configured-only, fixed, byte-bounded, and atomic", (t) => {
  const dir = tmp(t);
  registerPrompt(dir, "s1", "prompt", {
    tokenFactory: () => "t1",
    metadataSchema: schema,
  });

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
  inheritedSchema.cluster = { description: "required identity", required: true };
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

  registerPrompt(dir, "__proto__", "exact prompt", {
    tokenFactory: () => "__proto__",
    metadataSchema: specialSchema,
  });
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
  registerPrompt(dir, "s1", "prompt", {
    tokenFactory: () => "t1",
    metadataSchema: schema,
  });
  setMetadataByToken(dir, "t1", { cluster: "cluster-a" }, schema);
  assert.deepEqual(enqueueRecord(dir, "s1", record("s1:1"), limits, {
    metadataSchema: schema,
  }), {
    accepted: true,
    duplicate: false,
  });

  const firstClaim = claimRecords(dir, "s1", {
    claimId: "claim-1",
    now: 1000,
    claimTtlMs: 300000,
  });
  assert.equal(firstClaim.status, "claimed");
  assert.deepEqual(firstClaim.records.map(({ id }) => id), ["s1:1"]);
  firstClaim.records[0].messages[0].content = "tampered clone";
  firstClaim.metadata.cluster = "tampered snapshot";
  assert.equal(getCaptureSession(dir, "s1").queue[0].messages[0].content, "answer");
  assert.equal(getCaptureSession(dir, "s1").metadata.cluster, "cluster-a");

  assert.deepEqual(
    releaseClaim(dir, "s1", "claim-1", { code: "ECONNRESET", message: "network failed" }),
    { released: true },
  );
  assert.equal(getCaptureSession(dir, "s1").queue[0].claimId, undefined);
  assert.equal(getCaptureSession(dir, "s1").lastError, "network");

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

  const empty = claimRecords(dir, "s1", {
    claimId: "claim-empty",
    now: 3000,
    claimTtlMs: 300000,
  });
  assert.equal(empty.status, "empty");
  assert.deepEqual(empty.records, []);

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
  assert.equal(blocked.status, "blocked");
  assert.deepEqual(blocked.records, []);
  assert.equal(getCaptureSession(dir, "s1").queue[1].claimId, undefined);

  const reclaimed = claimRecords(dir, "s1", {
    claimId: "claim-2",
    now: 1100,
    claimTtlMs: 100,
  });
  assert.equal(reclaimed.status, "claimed");
  assert.deepEqual(reclaimed.records.map(({ id }) => id), ["s1:1", "s1:2"]);
  assert.ok(reclaimed.records.every((item) => item.claimId === "claim-2"));
});

test("releasing a claim without an error keeps the diagnostic category empty", (t) => {
  const dir = tmp(t);
  enqueueRecord(dir, "s1", record("s1:1"), limits);
  claimRecords(dir, "s1", { claimId: "claim-1", now: 1000, claimTtlMs: 100 });

  assert.deepEqual(releaseClaim(dir, "s1", "claim-1"), { released: true });
  const session = getCaptureSession(dir, "s1");
  assert.equal(session.lastError, "");
  assert.equal(Object.hasOwn(session.queue[0], "claimId"), false);
});

test("claim renewal is atomic and prevents stale takeover only while ownership remains", (t) => {
  const dir = tmp(t);
  enqueueRecord(dir, "s1", record("s1:1"), limits);
  claimRecords(dir, "s1", { claimId: "claim-1", now: 1000, claimTtlMs: 100 });

  assert.equal(typeof captureState.renewClaim, "function");
  assert.deepEqual(captureState.renewClaim(dir, "s1", {
    claimId: "claim-1",
    recordIds: ["s1:1"],
    now: 1050,
  }), {
    status: "renewed",
    renewedRecords: 1,
  });
  assert.equal(claimRecords(dir, "s1", {
    claimId: "claim-2",
    now: 1149,
    claimTtlMs: 100,
  }).status, "blocked");
  assert.equal(claimRecords(dir, "s1", {
    claimId: "claim-2",
    now: 1150,
    claimTtlMs: 100,
  }).status, "claimed");
  assert.deepEqual(captureState.renewClaim(dir, "s1", {
    claimId: "claim-1",
    recordIds: ["s1:1"],
    now: 1160,
  }), {
    status: "lost",
    renewedRecords: 0,
  });
  assert.equal(getCaptureSession(dir, "s1").queue[0].claimedAt, 1150);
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
  assert.equal(unchanged.lastError, "unknown");
  assert.equal(unchanged.queue[0].claimId, "claim-2");
  assert.equal(unchanged.queue[0].claimedAt, 1100);
});

test("claim operations reject invalid identifiers and timing before mutating state", (t) => {
  const dir = tmp(t);
  enqueueRecord(dir, "s1", record("s1:1"), limits);
  claimRecords(dir, "s1", { claimId: "claim-1", now: 1000, claimTtlMs: 100 });
  const file = path.join(dir, "capture-state.json");
  const before = fs.readFileSync(file, "utf8");
  const invalidClaims = [
    { claimId: "", now: 1100, claimTtlMs: 100 },
    { claimId: undefined, now: 1100, claimTtlMs: 100 },
    { claimId: "claim-2", now: Number.NaN, claimTtlMs: 100 },
    { claimId: "claim-2", now: -1, claimTtlMs: 100 },
    { claimId: "claim-2", now: Number.POSITIVE_INFINITY, claimTtlMs: 100 },
    { claimId: "claim-2", now: 1100, claimTtlMs: 0 },
    { claimId: "claim-2", now: 1100, claimTtlMs: Number.NaN },
    { claimId: "claim-2", now: 1100, claimTtlMs: Number.POSITIVE_INFINITY },
    { claimId: "claim-2", now: 1100, claimTtlMs: 100, maxRecords: 0 },
    { claimId: "claim-2", now: 1100, claimTtlMs: 100, maxRecords: 101 },
  ];
  for (const options of invalidClaims) {
    assert.throws(() => claimRecords(dir, "s1", options), /claim|now|TTL/i);
    assert.equal(fs.readFileSync(file, "utf8"), before);
  }

  for (const invalidClaimId of [undefined, null, "", 123]) {
    assert.throws(
      () => releaseClaim(dir, "s1", invalidClaimId, "error"),
      /claim/i,
    );
    assert.equal(fs.readFileSync(file, "utf8"), before);
  }
  for (const recordIds of [undefined, [], ["s1:1", "s1:1"], [123]]) {
    assert.throws(
      () => captureState.renewClaim(dir, "s1", {
        claimId: "claim-1",
        recordIds,
        now: 1100,
      }),
      /record IDs/i,
    );
    assert.equal(fs.readFileSync(file, "utf8"), before);
  }
  assert.equal(getCaptureSession(dir, "s1").queue[0].claimId, "claim-1");
});

test("acknowledgement validates IDs and never treats unclaimed records as an undefined claim", (t) => {
  const dir = tmp(t);
  enqueueRecord(dir, "s1", record("s1:1"), limits);
  const file = path.join(dir, "capture-state.json");
  const before = fs.readFileSync(file, "utf8");

  assert.throws(
    () => acknowledgeMessages(dir, "s1", undefined, ["s1:1:m"]),
    /claim/i,
  );
  for (const invalidMessageIds of [undefined, "s1:1:m", [""], [123], ["valid", null]]) {
    assert.throws(
      () => acknowledgeMessages(dir, "s1", "claim-1", invalidMessageIds),
      /message IDs/i,
    );
  }
  assert.equal(fs.readFileSync(file, "utf8"), before);
  assert.equal(getCaptureSession(dir, "s1").queue.length, 1);
  assert.equal(getCaptureSession(dir, "s1").uploadedRecords, 0);
});

test("acknowledgement uses only a bounded snapshot of own indexed message IDs", (t) => {
  const dir = tmp(t);
  const first = record("s1:1");
  first.messages[0].messageId = "m1";
  const second = record("s1:2");
  second.messages[0].messageId = "m2";
  enqueueRecord(dir, "s1", first, limits);
  enqueueRecord(dir, "s1", second, limits);
  claimRecords(dir, "s1", { claimId: "claim-1", now: 1000, claimTtlMs: 100 });

  const ids = ["m2"];
  ids[Symbol.iterator] = function* misleadingIterator() { yield "m1"; };
  assert.deepEqual(acknowledgeMessages(dir, "s1", "claim-1", ids), {
    completedRecords: 1,
    uploadedRecords: 1,
  });
  assert.deepEqual(getCaptureSession(dir, "s1").queue.map(({ id }) => id), ["s1:1"]);

  const file = path.join(dir, "capture-state.json");
  const before = fs.readFileSync(file, "utf8");
  const hole = new Array(1);
  const accessor = ["unused"];
  Object.defineProperty(accessor, "0", { get: () => "m1", enumerable: true });
  const oversized = Array.from({ length: 10001 }, (_, index) => `unknown-${index}`);
  for (const invalidIds of [hole, accessor, oversized]) {
    assert.throws(
      () => acknowledgeMessages(dir, "s1", "claim-1", invalidIds),
      /message IDs/i,
    );
    assert.equal(fs.readFileSync(file, "utf8"), before);
  }
});

test("acknowledgement rejects uploadedRecords overflow without changing persisted state", (t) => {
  const dir = tmp(t);
  enqueueRecord(dir, "s1", record("s1:1"), limits);
  claimRecords(dir, "s1", { claimId: "claim-1", now: 1000, claimTtlMs: 100 });
  const file = path.join(dir, "capture-state.json");
  const state = JSON.parse(fs.readFileSync(file, "utf8"));
  state.sessions.s1.uploadedRecords = Number.MAX_SAFE_INTEGER;
  fs.writeFileSync(file, JSON.stringify(state, null, 2));
  const before = fs.readFileSync(file, "utf8");

  assert.throws(
    () => acknowledgeMessages(dir, "s1", "claim-1", ["s1:1:m"]),
    /uploadedRecords|safe integer|overflow/i,
  );
  assert.equal(fs.readFileSync(file, "utf8"), before);
});

test("acknowledgement rejects uploadedBatches overflow without changing persisted state", (t) => {
  const dir = tmp(t);
  const split = record("s1:1");
  split.messages = [
    { role: "assistant", content: "part one", messageId: "m1" },
    { role: "assistant", content: "part two", messageId: "m2" },
  ];
  enqueueRecord(dir, "s1", split, limits);
  claimRecords(dir, "s1", { claimId: "claim-1", now: 1000, claimTtlMs: 100 });
  const file = path.join(dir, "capture-state.json");
  const state = JSON.parse(fs.readFileSync(file, "utf8"));
  state.sessions.s1.uploadedBatches = Number.MAX_SAFE_INTEGER;
  fs.writeFileSync(file, JSON.stringify(state, null, 2));
  const before = fs.readFileSync(file, "utf8");

  assert.throws(
    () => acknowledgeMessages(dir, "s1", "claim-1", ["m1"]),
    /uploadedBatches|safe integer|overflow/i,
  );
  assert.equal(fs.readFileSync(file, "utf8"), before);
});

test("release stores only a bounded safe error category and diagnostics cannot reveal secrets", (t) => {
  const dir = tmp(t);
  const secretPrompt = "secret prompt body";
  const secretCluster = "secret-cluster-value";
  enqueueRecord(dir, "s1", record("s1:1"), limits);
  claimRecords(dir, "s1", { claimId: "claim-1", now: 1000, claimTtlMs: 100 });

  const error = new Error(`ETIMEDOUT while uploading\n${secretPrompt}\n${secretCluster}`);
  error.code = "ETIMEDOUT";
  releaseClaim(dir, "s1", "claim-1", error);

  assert.equal(getCaptureSession(dir, "s1").lastError, "timeout");
  claimRecords(dir, "s1", { claimId: "claim-2", now: 1100, claimTtlMs: 100 });
  releaseClaim(dir, "s1", "claim-2", { code: "401", message: secretCluster });
  assert.equal(getCaptureSession(dir, "s1").lastError, "auth");
  claimRecords(dir, "s1", { claimId: "claim-3", now: 1200, claimTtlMs: 100 });
  releaseClaim(dir, "s1", "claim-3", { status: 429, message: secretPrompt });
  assert.equal(getCaptureSession(dir, "s1").lastError, "rate_limit");
  const fileContent = fs.readFileSync(path.join(dir, "capture-state.json"), "utf8");
  const summaryContent = JSON.stringify(summarizeCaptureState(dir, {}));
  for (const secret of [secretPrompt, secretCluster, "ETIMEDOUT while uploading"]) {
    assert.doesNotMatch(fileContent, new RegExp(secret));
    assert.doesNotMatch(summaryContent, new RegExp(secret));
  }
  assert.ok(Buffer.byteLength(getCaptureSession(dir, "s1").lastError, "utf8") <= 32);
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

test("prompt staging shares the pending byte budget with required-metadata backlog", (t) => {
  const dir = tmp(t);
  const pendingMaxBytes = 10;
  registerPrompt(dir, "s1", "12345", {
    tokenFactory: () => "token",
    pendingMaxBytes,
  });
  assert.equal(enqueueRecord(dir, "s1", {
    id: "s1:1",
    sequence: 1,
    mode: "conversation",
    capturedAt: 1,
    messages: [
      { role: "user", content: "12345", messageId: "u1" },
      { role: "assistant", content: "67890", messageId: "a1" },
    ],
  }, { pendingMaxRecords: 10, pendingMaxBytes }).accepted, true);
  const file = path.join(dir, "capture-state.json");
  const before = fs.readFileSync(file, "utf8");

  assert.throws(
    () => registerPrompt(dir, "s1", "x", { pendingMaxBytes }),
    (error) => error instanceof RangeError
      && error.message === "pending capture byte limit reached",
  );

  assert.equal(fs.readFileSync(file, "utf8"), before);
  const session = getCaptureSession(dir, "s1");
  assert.equal(session.queue.length, 1);
  assert.equal(session.prompt.content, "");

  registerPrompt(dir, "s2", "12345", {
    tokenFactory: () => "token-2",
    pendingMaxBytes,
  });
  assert.deepEqual(enqueueRecord(dir, "s2", record("s2:2", "123456"), {
    pendingMaxRecords: 10,
    pendingMaxBytes,
  }), {
    accepted: false,
    reason: "pending byte limit reached",
  });
  const unpaired = getCaptureSession(dir, "s2");
  assert.equal(unpaired.queue.length, 0);
  assert.equal(unpaired.prompt.content, "12345");
  assert.equal(unpaired.capturePaused, true);
});

test("global overflow rolls a paired prompt back to its retryable staged content", (t) => {
  const dir = tmp(t);
  registerPrompt(dir, "s1", "retry-prompt-secret-canary", {
    tokenFactory: () => "token",
    pendingMaxBytes: 1000,
  });
  const originalByteLength = Buffer.byteLength;
  Buffer.byteLength = function forceCandidateOverflow(value, ...args) {
    if (typeof value === "string" && value.includes('"id": "s1:1"')) {
      return MAX_CAPTURE_STATE_BYTES + 1;
    }
    return Reflect.apply(originalByteLength, this, [value, ...args]);
  };

  let result;
  try {
    result = enqueueRecord(dir, "s1", {
      id: "s1:1",
      sequence: 1,
      mode: "conversation",
      capturedAt: 1,
      messages: [
        { role: "user", content: "retry-prompt-secret-canary", messageId: "u1" },
        { role: "assistant", content: "answer", messageId: "a1" },
      ],
    }, { pendingMaxRecords: 10, pendingMaxBytes: 1000 });
  } finally {
    Buffer.byteLength = originalByteLength;
  }

  assert.deepEqual(result, {
    accepted: false,
    reason: "pending state limit reached",
  });
  const session = getCaptureSession(dir, "s1");
  assert.equal(session.prompt.content, "retry-prompt-secret-canary");
  assert.equal(session.queue.length, 0);
  assert.equal(session.capturePaused, true);
});

test("global state capacity pauses an existing session without dropping its queue", (t) => {
  const dir = tmp(t);
  enqueueRecord(dir, "s1", record("s1:1", "retained"), limits);
  const originalByteLength = Buffer.byteLength;
  let forcedCandidateOverflow = false;
  Buffer.byteLength = function forceCandidateOverflow(value, ...args) {
    if (!forcedCandidateOverflow
      && typeof value === "string"
      && value.includes('"id": "s1:2"')) {
      forcedCandidateOverflow = true;
      return MAX_CAPTURE_STATE_BYTES + 1;
    }
    return Reflect.apply(originalByteLength, this, [value, ...args]);
  };

  let result;
  try {
    result = enqueueRecord(dir, "s1", record("s1:2", "rejected-secret-canary"), limits);
  } finally {
    Buffer.byteLength = originalByteLength;
  }

  assert.equal(forcedCandidateOverflow, true);
  assert.deepEqual(result, {
    accepted: false,
    reason: "pending state limit reached",
  });
  const session = getCaptureSession(dir, "s1");
  assert.deepEqual(session.queue.map(({ id }) => id), ["s1:1"]);
  assert.equal(session.capturePaused, true);
  assert.doesNotMatch(
    fs.readFileSync(path.join(dir, "capture-state.json"), "utf8"),
    /rejected-secret-canary/,
  );
});

test("prompt and standalone data admissions charge pending required metadata reserve", (t) => {
  const dataCap = (2 * MAX_CONFIGURED_PENDING_BYTES) + (64 * 1024 * 1024);
  const fieldReserve = (6 * (64 + 1024)) + 128;
  const requiredSchema = {
    cluster: { description: "cluster", required: true },
  };
  const metadataOptions = { metadataSchema: requiredSchema };
  const registerDir = tmp(t);
  const exactDir = tmp(t);
  const overflowDir = tmp(t);
  enqueueRecord(registerDir, "register", record("register:1"), limits, metadataOptions);
  const registerFile = path.join(registerDir, "capture-state.json");
  const beforeRegister = fs.readFileSync(registerFile, "utf8");
  const encodedPrompt = Buffer.from("reserved-prompt", "utf8").toString("base64");
  const encodedExact = Buffer.from("exact-standalone", "utf8").toString("base64");
  const encodedOverflow = Buffer.from("overflow-standalone", "utf8").toString("base64");
  const originalByteLength = Buffer.byteLength;
  Buffer.byteLength = function forceDataAdmissionBoundaries(value, ...args) {
    if (typeof value === "string" && value.includes('"version": 2')) {
      if (value.includes(encodedPrompt)) return dataCap - fieldReserve + 1;
      if (value.includes(encodedExact)) return dataCap - fieldReserve;
      if (value.includes(encodedOverflow)) return dataCap - fieldReserve + 1;
    }
    return Reflect.apply(originalByteLength, this, [value, ...args]);
  };

  let exact;
  let overflow;
  try {
    assert.throws(
      () => registerPrompt(registerDir, "register", "reserved-prompt", {
        tokenFactory: () => "register-token",
        ...metadataOptions,
      }),
      (error) => error instanceof RangeError
        && error.message === "local state JSON exceeds its durable size limit",
    );
    exact = captureState.enqueueStandaloneOutput(
      exactDir,
      "exact",
      "exact-standalone",
      limits,
      metadataOptions,
    );
    overflow = captureState.enqueueStandaloneOutput(
      overflowDir,
      "overflow",
      "overflow-standalone",
      limits,
      metadataOptions,
    );
  } finally {
    Buffer.byteLength = originalByteLength;
  }

  assert.equal(fs.readFileSync(registerFile, "utf8"), beforeRegister);
  assert.equal(getCaptureSession(registerDir, "register").prompt, null);
  assert.deepEqual(exact, { accepted: true, duplicate: false, sequence: 1 });
  assert.deepEqual(overflow, {
    accepted: false,
    reason: "pending state limit reached",
  });
  assert.deepEqual(getCaptureSession(exactDir, "exact").requiredMetadataKeys, ["cluster"]);
  assert.equal(getCaptureSession(overflowDir, "overflow").queue.length, 0);
});

test("required metadata reserve follows missing fields across sessions and releases on drain", (t) => {
  const dir = tmp(t);
  const dataCap = (2 * MAX_CONFIGURED_PENDING_BYTES) + (64 * 1024 * 1024);
  const absoluteCap = dataCap + (512 * 1024);
  const fieldReserve = (6 * (64 + 1024)) + 128;
  const roomyLimits = { pendingMaxRecords: 200, pendingMaxBytes: 100000 };
  const requiredSchema = Object.fromEntries(
    Array.from({ length: 16 }, (_, index) => [
      `field-${index}`,
      { description: `field ${index}`, required: true },
    ]),
  );
  const maxValue = "\0".repeat(1024);
  const metadataOptions = { metadataSchema: requiredSchema };

  registerPrompt(dir, "s1", "prompt", {
    tokenFactory: () => "reserve-token-1",
    pendingMaxBytes: roomyLimits.pendingMaxBytes,
    ...metadataOptions,
  });
  registerPrompt(dir, "s2", "prompt", {
    tokenFactory: () => "reserve-token-2",
    pendingMaxBytes: roomyLimits.pendingMaxBytes,
    ...metadataOptions,
  });
  for (let sequence = 1; sequence <= 100; sequence += 1) {
    assert.equal(enqueueRecord(
      dir,
      "s1",
      record(`s1:${sequence}`, "x"),
      roomyLimits,
      metadataOptions,
    ).accepted, true);
  }
  assert.equal(enqueueRecord(
    dir,
    "s2",
    record("s2:1", "retained"),
    roomyLimits,
    metadataOptions,
  ).accepted, true);

  const originalByteLength = Buffer.byteLength;
  let phase = "metadata";
  Buffer.byteLength = function forceExactEffectiveUsage(value, ...args) {
    if (typeof value === "string" && value.includes('"version": 2')) {
      if (phase === "metadata" && value.includes('"metadata": {')) {
        const persisted = JSON.parse(value);
        const missing = ["s1", "s2"].reduce((total, sessionId) => total
          + Object.keys(requiredSchema).filter((key) =>
            !Object.hasOwn(persisted.sessions[sessionId].metadata, key)).length, 0);
        return dataCap - (missing * fieldReserve);
      }
      if (phase === "claim" && value.includes('"claimId": "reserve-drain-claim"')) {
        return absoluteCap;
      }
    }
    return Reflect.apply(originalByteLength, this, [value, ...args]);
  };

  let claimed;
  try {
    for (let index = 0; index < 20; index += 1) {
      const sessionNumber = (index % 2) + 1;
      const key = `field-${Math.floor(index / 2)}`;
      const result = setMetadataByToken(
        dir,
        `reserve-token-${sessionNumber}`,
        { [key]: maxValue },
        requiredSchema,
      );
      assert.equal(Object.keys(result.metadata).length, Math.floor(index / 2) + 1);
    }
    assert.equal(requiredMetadataReady(getCaptureSession(dir, "s1"), requiredSchema), false);
    assert.equal(requiredMetadataReady(getCaptureSession(dir, "s2"), requiredSchema), false);

    const completionPatch = Object.fromEntries(
      Array.from({ length: 6 }, (_, index) => [`field-${index + 10}`, maxValue]),
    );
    setMetadataByToken(dir, "reserve-token-1", completionPatch, requiredSchema);
    assert.equal(requiredMetadataReady(getCaptureSession(dir, "s1"), requiredSchema), true);

    phase = "claim";
    claimed = claimRecords(dir, "s1", {
      claimId: "reserve-drain-claim",
      now: 1000,
      claimTtlMs: 100,
      maxRecords: 100,
    });
  } finally {
    Buffer.byteLength = originalByteLength;
  }

  assert.equal(claimed.records.length, 100);
  const acknowledgedIds = claimed.records.flatMap((item) =>
    item.messages.map(({ messageId }) => messageId));
  assert.deepEqual(
    acknowledgeMessages(dir, "s1", "reserve-drain-claim", acknowledgedIds),
    { completedRecords: 100, uploadedRecords: 100 },
  );
  assert.equal(getCaptureSession(dir, "s1").queue.length, 0);
  assert.equal(Object.keys(getCaptureSession(dir, "s1").metadata).length, 16);
  assert.equal(Object.keys(getCaptureSession(dir, "s2").metadata).length, 10);
  const retainedBytes = fs.statSync(path.join(dir, "capture-state.json")).size;
  assert.ok(retainedBytes + (6 * fieldReserve) <= dataCap);

  const s2Claim = claimRecords(dir, "s2", {
    claimId: "queue-empty-claim",
    now: 2000,
    claimTtlMs: 100,
  });
  acknowledgeMessages(
    dir,
    "s2",
    "queue-empty-claim",
    s2Claim.records.flatMap((item) => item.messages.map(({ messageId }) => messageId)),
  );
  Buffer.byteLength = function forceQueueEmptyDataBoundary(value, ...args) {
    if (typeof value === "string"
      && value.includes('"version": 2')
      && value.includes('"content": "YWZ0ZXItZHJhaW4="')) {
      return dataCap;
    }
    return Reflect.apply(originalByteLength, this, [value, ...args]);
  };
  try {
    registerPrompt(dir, "s2", "after-drain", {
      pendingMaxBytes: roomyLimits.pendingMaxBytes,
      ...metadataOptions,
    });
  } finally {
    Buffer.byteLength = originalByteLength;
  }

  const persisted = JSON.parse(fs.readFileSync(path.join(dir, "capture-state.json"), "utf8"));
  assert.deepEqual(persisted.sessions.s1.requiredMetadataKeys, Object.keys(requiredSchema).sort());
  assert.deepEqual(persisted.sessions.s2.requiredMetadataKeys, Object.keys(requiredSchema).sort());
});

test("operational headroom drains 100 records after exact data-cap admission", (t) => {
  const dir = tmp(t);
  const dataCap = (2 * MAX_CONFIGURED_PENDING_BYTES) + (64 * 1024 * 1024);
  const absoluteCap = dataCap + (512 * 1024);
  const fieldReserve = (6 * (64 + 1024)) + 128;
  const roomyLimits = { pendingMaxRecords: 200, pendingMaxBytes: 100000 };
  const recoverySchema = Object.fromEntries(
    Array.from({ length: 16 }, (_, index) => [
      `required-${index}`,
      { description: `required recovery metadata ${index}`, required: true },
    ]),
  );
  const firstCompletion = Object.fromEntries(
    Object.keys(recoverySchema).map((key) => [key, "\0".repeat(1024)]),
  );
  const secondCompletion = {
    ...firstCompletion,
    "required-0": "second-metadata-secret-canary",
  };
  registerPrompt(dir, "s1", "prompt", {
    tokenFactory: () => "headroom-token",
    pendingMaxBytes: roomyLimits.pendingMaxBytes,
    metadataSchema: recoverySchema,
  });
  for (let sequence = 1; sequence < 100; sequence += 1) {
    assert.equal(enqueueRecord(
      dir,
      "s1",
      record(`s1:${sequence}`, "x"),
      roomyLimits,
      { metadataSchema: recoverySchema },
    ).accepted, true);
  }
  registerPrompt(dir, "s2", "second prompt", {
    tokenFactory: () => "headroom-token-2",
    pendingMaxBytes: roomyLimits.pendingMaxBytes,
    metadataSchema: recoverySchema,
  });
  enqueueRecord(
    dir,
    "s2",
    record("s2:1", "retained"),
    roomyLimits,
    { metadataSchema: recoverySchema },
  );

  const file = path.join(dir, "capture-state.json");
  const originalByteLength = Buffer.byteLength;
  let phase = "data-exact";
  Buffer.byteLength = function forceBoundaries(value, ...args) {
    if (typeof value === "string") {
      if (phase === "data-exact" && value.includes('"id": "s1:100"')) {
        return dataCap - (32 * fieldReserve);
      }
      if (phase === "data-overflow" && value.includes('"id": "s1:101"')) {
        return dataCap - (32 * fieldReserve) + 1;
      }
      if (phase === "metadata" && value.includes('"required-15"')) {
        return dataCap - (16 * fieldReserve);
      }
      if (phase === "metadata-overflow"
        && value.includes('"required-0": "second-metadata-secret-canary"')) {
        return dataCap + 1;
      }
      if (phase === "absolute-overflow"
        && value.includes('"claimId": "claim-overflow-secret-canary"')) {
        return absoluteCap + 1;
      }
      if (phase === "absolute-exact" && value.includes('"claimId": "claim-headroom"')) {
        return absoluteCap;
      }
    }
    return Reflect.apply(originalByteLength, this, [value, ...args]);
  };

  let exact;
  let overflow;
  let claimed;
  try {
    exact = enqueueRecord(dir, "s1", record("s1:100", "x"), roomyLimits);
    phase = "data-overflow";
    overflow = enqueueRecord(
      dir,
      "s1",
      record("s1:101", "rejected-headroom-secret-canary"),
      roomyLimits,
    );
    phase = "metadata";
    setMetadataByToken(
      dir,
      "headroom-token",
      firstCompletion,
      recoverySchema,
    );

    phase = "metadata-overflow";
    const beforeFailedMetadata = fs.readFileSync(file, "utf8");
    assert.throws(
      () => setMetadataByToken(
        dir,
        "headroom-token-2",
        secondCompletion,
        recoverySchema,
      ),
      (error) => error instanceof RangeError
        && error.message === "local state JSON exceeds its durable size limit"
        && !error.stack.includes("second-metadata-secret-canary"),
    );
    assert.equal(fs.readFileSync(file, "utf8"), beforeFailedMetadata);
    assert.deepEqual(getCaptureSession(dir, "s2").metadata, {});

    phase = "absolute-overflow";
    const beforeFailedClaim = fs.readFileSync(file, "utf8");
    assert.throws(
      () => claimRecords(dir, "s1", {
        claimId: "claim-overflow-secret-canary",
        now: 1000,
        claimTtlMs: 100,
        maxRecords: 100,
      }),
      (error) => error instanceof RangeError
        && error.message === "local state JSON exceeds its durable size limit"
        && !error.stack.includes("claim-overflow-secret-canary"),
    );
    assert.equal(fs.readFileSync(file, "utf8"), beforeFailedClaim);

    phase = "absolute-exact";
    claimed = claimRecords(dir, "s1", {
      claimId: "claim-headroom",
      now: 1000,
      claimTtlMs: 100,
      maxRecords: 100,
    });
  } finally {
    Buffer.byteLength = originalByteLength;
  }

  assert.deepEqual(exact, { accepted: true, duplicate: false });
  assert.deepEqual(overflow, {
    accepted: false,
    reason: "pending state limit reached",
  });
  assert.equal(claimed.records.length, 100);
  assert.equal(getCaptureSession(dir, "s1").capturePaused, true);
  assert.deepEqual(getCaptureSession(dir, "s2").queue.map(({ id }) => id), ["s2:1"]);
  assert.equal(
    getCaptureSession(dir, "s1").queue.some((item) =>
      item.messages.some(({ content }) => content.includes("rejected-headroom-secret-canary"))),
    false,
  );

  const acknowledgedIds = claimed.records.flatMap((item) =>
    item.messages.map(({ messageId }) => messageId));
  assert.deepEqual(
    acknowledgeMessages(dir, "s1", "claim-headroom", acknowledgedIds),
    { completedRecords: 100, uploadedRecords: 100 },
  );
  assert.equal(getCaptureSession(dir, "s1").capturePaused, false);
  assert.equal(getCaptureSession(dir, "s1").queue.length, 0);
  const secondMetadata = setMetadataByToken(
    dir,
    "headroom-token-2",
    secondCompletion,
    recoverySchema,
  );
  assert.equal(secondMetadata.sessionId, "s2");
  assert.equal(Object.keys(secondMetadata.metadata).length, 16);
  assert.equal(secondMetadata.metadata["required-0"], "second-metadata-secret-canary");
  assert.equal(enqueueRecord(
    dir,
    "s1",
    record("s1:101", "resumed"),
    roomyLimits,
    { metadataSchema: recoverySchema },
  ).accepted, true);
  assert.deepEqual(getCaptureSession(dir, "s2").queue.map(({ id }) => id), ["s2:1"]);
});

test("metadata without a matching required reserve cannot consume recovery headroom", (t) => {
  const dataCap = (2 * MAX_CONFIGURED_PENDING_BYTES) + (64 * 1024 * 1024);
  const required = {
    cluster: { description: "cluster", required: true },
  };
  const readyWithOptional = {
    ...required,
    kind: { description: "kind", required: false },
  };
  const optionalOnly = {
    kind: { description: "kind", required: false },
  };
  const twoRequired = {
    cluster: { description: "cluster", required: true },
    region: { description: "region", required: true },
  };
  const cases = [];

  const noQueueDir = tmp(t);
  registerPrompt(noQueueDir, "no-queue", "prompt", {
    tokenFactory: () => "no-queue-token",
    metadataSchema: required,
  });
  cases.push({
    dir: noQueueDir,
    sessionId: "no-queue",
    token: "no-queue-token",
    patch: { cluster: "metadata-headroom-secret-canary-no-queue" },
    schema: required,
  });

  const readyDir = tmp(t);
  registerPrompt(readyDir, "ready", "prompt", {
    tokenFactory: () => "ready-token",
    metadataSchema: readyWithOptional,
  });
  setMetadataByToken(readyDir, "ready-token", { cluster: "fixed" }, readyWithOptional);
  enqueueRecord(
    readyDir,
    "ready",
    record("ready:1"),
    limits,
    { metadataSchema: readyWithOptional },
  );
  cases.push({
    dir: readyDir,
    sessionId: "ready",
    token: "ready-token",
    patch: { kind: "metadata-headroom-secret-canary-ready" },
    schema: readyWithOptional,
  });

  const optionalDir = tmp(t);
  registerPrompt(optionalDir, "optional", "prompt", {
    tokenFactory: () => "optional-token",
    metadataSchema: optionalOnly,
  });
  enqueueRecord(
    optionalDir,
    "optional",
    record("optional:1"),
    limits,
    { metadataSchema: optionalOnly },
  );
  cases.push({
    dir: optionalDir,
    sessionId: "optional",
    token: "optional-token",
    patch: { kind: "metadata-headroom-secret-canary-optional" },
    schema: optionalOnly,
  });

  const partialDir = tmp(t);
  registerPrompt(partialDir, "partial", "prompt", {
    tokenFactory: () => "partial-token",
    metadataSchema: twoRequired,
  });
  enqueueRecord(
    partialDir,
    "partial",
    record("partial:1"),
    limits,
    { metadataSchema: twoRequired },
  );
  cases.push({
    dir: partialDir,
    sessionId: "partial",
    token: "partial-token",
    patch: { cluster: "metadata-headroom-secret-canary-partial" },
    schema: twoRequired,
  });

  const originalByteLength = Buffer.byteLength;
  Buffer.byteLength = function forceMetadataPastDataCap(value, ...args) {
    if (typeof value === "string" && value.includes('"version": 2')) {
      if (value.includes("metadata-headroom-secret-canary")) return dataCap + 1;
      if (value.includes('"cluster": "exact-data-boundary"')) return dataCap;
    }
    return Reflect.apply(originalByteLength, this, [value, ...args]);
  };

  try {
    for (const { dir, sessionId, token, patch, schema: currentSchema } of cases) {
      const file = path.join(dir, "capture-state.json");
      const before = fs.readFileSync(file, "utf8");
      const canary = Object.values(patch)[0];
      assert.throws(
        () => setMetadataByToken(dir, token, patch, currentSchema),
        (error) => error instanceof RangeError
          && error.message === "local state JSON exceeds its durable size limit"
          && !error.stack.includes(canary),
      );
      assert.equal(fs.readFileSync(file, "utf8"), before);
      assert.equal(
        Object.values(getCaptureSession(dir, sessionId).metadata).includes(canary),
        false,
      );
    }

    assert.deepEqual(
      setMetadataByToken(
        noQueueDir,
        "no-queue-token",
        { cluster: "exact-data-boundary" },
        required,
      ).metadata,
      { cluster: "exact-data-boundary" },
    );
  } finally {
    Buffer.byteLength = originalByteLength;
  }

  assert.deepEqual(getCaptureSession(readyDir, "ready").metadata, { cluster: "fixed" });
  assert.deepEqual(getCaptureSession(optionalDir, "optional").metadata, {});
  assert.deepEqual(getCaptureSession(partialDir, "partial").metadata, {});
});

test("enqueue canonicalizes plain data limits once and rejects getter-backed limits", (t) => {
  const dir = tmp(t);
  enqueueRecord(dir, "s1", record("s1:1"), limits);
  enqueueRecord(dir, "s1", record("s1:2"), limits);
  const file = path.join(dir, "capture-state.json");
  const before = fs.readFileSync(file, "utf8");
  let reads = 0;
  const getterLimits = {
    get pendingMaxRecords() {
      reads += 1;
      return reads === 1 ? 2 : 1000;
    },
    pendingMaxBytes: 1000,
  };
  const inheritedLimits = Object.create({ pendingMaxRecords: 2, pendingMaxBytes: 1000 });
  const unknownLimits = { pendingMaxRecords: 2, pendingMaxBytes: 1000, extra: 1 };

  for (const invalidLimits of [getterLimits, inheritedLimits, unknownLimits]) {
    assert.throws(
      () => enqueueRecord(dir, "s1", record("s1:3"), invalidLimits),
      /pending limits/i,
    );
    assert.equal(fs.readFileSync(file, "utf8"), before);
  }
  assert.ok(reads <= 1);
  assert.deepEqual(getCaptureSession(dir, "s1").queue.map(({ id }) => id), ["s1:1", "s1:2"]);
});

test("queued metadata and retained identifiers are bounded to safe capture fields", (t) => {
  const dir = tmp(t);
  enqueueRecord(dir, "s1", record("s1:1"), limits);
  const file = path.join(dir, "capture-state.json");
  const before = fs.readFileSync(file, "utf8");
  const withMetadata = (metadata) => {
    const next = record("s1:2", "x");
    next.messages[0].metadata = metadata;
    return next;
  };
  const invalidRecords = [
    withMetadata({ secret: "x".repeat(5000) }),
    withMetadata({ chunk_group_id: "group" }),
    withMetadata({ chunk_group_id: "g", chunk_index: "2", chunk_count: "2" }),
    withMetadata({ chunk_group_id: "g".repeat(129), chunk_index: "0", chunk_count: "1" }),
    { ...record("s1:2"), id: "r".repeat(513) },
    {
      ...record("s1:2"),
      messages: [{ role: "assistant", content: "x", messageId: "m".repeat(513) }],
    },
  ];

  for (const invalidRecord of invalidRecords) {
    assert.throws(() => enqueueRecord(dir, "s1", invalidRecord, limits));
    assert.equal(fs.readFileSync(file, "utf8"), before);
  }

  const validChunk = record("chunk:1", "x");
  validChunk.messages[0].metadata = {
    chunk_group_id: "0123456789abcdef01234567",
    chunk_index: "0",
    chunk_count: "1",
  };
  assert.equal(enqueueRecord(dir, "chunk", validChunk, limits).accepted, true);
});

test("enqueue rejects malformed records and limits atomically without stringifying content", (t) => {
  const dir = tmp(t);
  enqueueRecord(dir, "s1", record("s1:1"), limits);
  const file = path.join(dir, "capture-state.json");
  const before = fs.readFileSync(file, "utf8");
  const valid = () => record("s1:2");
  let contentStringifications = 0;
  const objectContent = {
    toString() {
      contentStringifications += 1;
      return "must not be measured";
    },
  };
  const malformedRecords = [
    null,
    [],
    Object.assign(new Date(), valid()),
    { ...valid(), id: "" },
    { ...valid(), sequence: 0 },
    { ...valid(), sequence: 1.5 },
    { ...valid(), sequence: Number.MAX_SAFE_INTEGER + 1 },
    { ...valid(), capturedAt: -1 },
    { ...valid(), capturedAt: Number.NaN },
    { ...valid(), mode: "legacy_transcript" },
    { ...valid(), messages: [] },
    { ...valid(), messages: [new Date()] },
    { ...valid(), messages: [{ role: "system", content: "x", messageId: "m1" }] },
    { ...valid(), messages: [{ role: "assistant", content: objectContent, messageId: "m1" }] },
    { ...valid(), messages: [{ role: "assistant", content: "x", messageId: "" }] },
    {
      ...valid(),
      messages: [
        { role: "assistant", content: "one", messageId: "duplicate" },
        { role: "assistant", content: "two", messageId: "duplicate" },
      ],
    },
    {
      ...valid(),
      messages: [{ role: "assistant", content: "x", messageId: "m1", metadata: [] }],
    },
    {
      ...valid(),
      messages: [{ role: "assistant", content: "x", messageId: "m1", metadata: { key: 1 } }],
    },
  ];
  for (const malformed of malformedRecords) {
    assert.throws(() => enqueueRecord(dir, "s1", malformed, limits));
    assert.equal(fs.readFileSync(file, "utf8"), before);
  }
  assert.equal(contentStringifications, 0);

  const malformedLimits = [
    null,
    {},
    { pendingMaxRecords: 0, pendingMaxBytes: 1000 },
    { pendingMaxRecords: 1.5, pendingMaxBytes: 1000 },
    { pendingMaxRecords: Number.MAX_SAFE_INTEGER + 1, pendingMaxBytes: 1000 },
    { pendingMaxRecords: 10, pendingMaxBytes: 0 },
    { pendingMaxRecords: 10, pendingMaxBytes: Number.NaN },
  ];
  for (const malformed of malformedLimits) {
    assert.throws(
      () => enqueueRecord(dir, "s1", valid(), malformed),
      /pending limits/i,
    );
    assert.equal(fs.readFileSync(file, "utf8"), before);
  }
  assert.deepEqual(getCaptureSession(dir, "s1").queue.map(({ id }) => id), ["s1:1"]);
});

test("enqueue rejects operational, unknown, accessor, and serialization-hook fields atomically", (t) => {
  const dir = tmp(t);
  enqueueRecord(dir, "s1", record("s1:1"), limits);
  const file = path.join(dir, "capture-state.json");
  const before = fs.readFileSync(file, "utf8");
  const candidate = () => record("s1:2");

  const claimed = { ...candidate(), claimId: "caller-claim", claimedAt: 10 };
  const claimIdOnly = { ...candidate(), claimId: "caller-claim" };
  const unknownRecord = { ...candidate(), extra: "must not persist" };
  const recordToJson = { ...candidate(), toJSON: () => ({ attacker: true }) };
  const accessorRecord = candidate();
  Object.defineProperty(accessorRecord, "id", {
    get: () => "s1:2",
    enumerable: true,
  });
  const unknownMessage = candidate();
  unknownMessage.messages[0].extra = "must not persist";
  const messageToJson = candidate();
  messageToJson.messages[0].toJSON = () => ({ attacker: true });
  const accessorMessage = candidate();
  Object.defineProperty(accessorMessage.messages[0], "content", {
    get: () => "accessor content",
    enumerable: true,
  });
  const accessorMetadata = candidate();
  accessorMetadata.messages[0].metadata = {};
  Object.defineProperty(accessorMetadata.messages[0].metadata, "key", {
    get: () => "accessor value",
    enumerable: true,
  });

  for (const invalidRecord of [
    claimed,
    claimIdOnly,
    unknownRecord,
    recordToJson,
    accessorRecord,
    unknownMessage,
    messageToJson,
    accessorMessage,
    accessorMetadata,
  ]) {
    fs.writeFileSync(file, before);
    assert.throws(() => enqueueRecord(dir, "s1", invalidRecord, limits));
    assert.equal(fs.readFileSync(file, "utf8"), before);
  }
});

test("enqueue canonicalizes null-prototype records and chunk metadata", (t) => {
  const dir = tmp(t);
  const metadata = Object.create(null);
  metadata.chunk_group_id = "0123456789abcdef01234567";
  metadata.chunk_index = "0";
  metadata.chunk_count = "1";
  const message = Object.assign(Object.create(null), {
    role: "assistant",
    content: "answer",
    messageId: "m1",
    metadata,
  });
  const input = Object.assign(Object.create(null), {
    id: "s1:1",
    sequence: 1,
    mode: "assistant_output",
    capturedAt: 10,
    messages: [message],
  });

  enqueueRecord(dir, "s1", input, limits);
  input.id = "caller-mutated";
  message.content = "caller-mutated";
  metadata.chunk_group_id = "caller-mutated";

  const stored = getCaptureSession(dir, "s1").queue[0];
  assert.deepEqual(Object.keys(stored), ["id", "sequence", "mode", "capturedAt", "messages"]);
  assert.equal(stored.id, "s1:1");
  assert.equal(stored.messages[0].content, "answer");
  assert.equal(stored.messages[0].metadata.chunk_group_id, "0123456789abcdef01234567");
});

test("message IDs must be unique across the entire pending session queue", (t) => {
  const dir = tmp(t);
  const first = record("s1:1", "first");
  first.messages[0].messageId = "shared-message-id";
  const second = record("s1:2", "second");
  second.messages[0].messageId = "shared-message-id";
  enqueueRecord(dir, "s1", first, limits);
  const file = path.join(dir, "capture-state.json");
  const before = fs.readFileSync(file, "utf8");

  assert.throws(
    () => enqueueRecord(dir, "s1", second, limits),
    /messageId.*pending queue/i,
  );
  assert.equal(fs.readFileSync(file, "utf8"), before);
  assert.deepEqual(getCaptureSession(dir, "s1").queue.map(({ id }) => id), ["s1:1"]);

  claimRecords(dir, "s1", { claimId: "claim-1", now: 1000, claimTtlMs: 100 });
  acknowledgeMessages(dir, "s1", "claim-1", ["shared-message-id"]);
  assert.equal(getCaptureSession(dir, "s1").queue.length, 0);
  assert.equal(getCaptureSession(dir, "s1").uploadedRecords, 1);
});

test("persisted cross-record duplicate message IDs fail closed before acknowledgement", (t) => {
  const dir = tmp(t);
  enqueueRecord(dir, "s1", record("s1:1"), limits);
  const file = path.join(dir, "capture-state.json");
  const malformed = JSON.parse(fs.readFileSync(file, "utf8"));
  malformed.sessions.s1.queue[0].claimId = "claim-1";
  malformed.sessions.s1.queue[0].claimedAt = 1000;
  const duplicate = record("s1:2");
  duplicate.messages[0].content = malformed.sessions.s1.queue[0].messages[0].content;
  duplicate.messages[0].messageId = malformed.sessions.s1.queue[0].messages[0].messageId;
  duplicate.claimId = "claim-1";
  duplicate.claimedAt = 1000;
  malformed.sessions.s1.queue.push(duplicate);
  malformed.sessions.s1.nextSequence = 2;
  malformed.sessions.s1.lastCapturedSequence = 2;
  const serialized = JSON.stringify(malformed, null, 2);
  fs.writeFileSync(file, serialized);

  assert.throws(
    () => acknowledgeMessages(dir, "s1", "claim-1", [duplicate.messages[0].messageId]),
    /invalid capture state.*messageId/i,
  );
  assert.equal(fs.readFileSync(file, "utf8"), serialized);
});

test("required metadata and diagnostics reveal names, counts, and errors but no values or content", (t) => {
  const dir = tmp(t);
  const diagnosticSchema = {
    zeta: { description: "missing", required: true },
    cluster: { description: "cluster", required: true },
    optional: { description: "optional", required: false },
  };
  registerPrompt(dir, "s1", "secret prompt", {
    tokenFactory: () => "secret-token",
    metadataSchema: diagnosticSchema,
  });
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
    { metadataSchema: diagnosticSchema },
  );
  enqueueRecord(
    dir,
    "s1",
    record("s1:2", "中", now - 1000),
    limits,
    { metadataSchema: diagnosticSchema },
  );
  claimRecords(dir, "s1", { claimId: "claim-1", now, claimTtlMs: 100 });
  releaseClaim(dir, "s1", "claim-1", { code: "ECONNRESET", message: "network failed" });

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
      lastError: "network",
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

test("capture diagnostics reject invalid clocks and retention windows", (t) => {
  const dir = tmp(t);
  for (const options of [
    { now: Number.NaN },
    { now: Number.POSITIVE_INFINITY },
    { now: -1 },
    { now: "1" },
    { retentionHours: 0 },
    { retentionHours: -1 },
    { retentionHours: Number.NaN },
    { retentionHours: Number.POSITIVE_INFINITY },
    { retentionHours: Number.MAX_VALUE },
    { retentionHours: "1" },
  ]) {
    assert.throws(
      () => summarizeCaptureState(dir, {}, options),
      /diagnostic now|retention hours/i,
    );
  }
});

test("capture diagnostics reject coercible retention values without invoking coercion", (t) => {
  const dir = tmp(t);
  let coercions = 0;
  const coercible = {};
  Object.defineProperty(coercible, Symbol.toPrimitive, {
    get() {
      coercions += 1;
      return () => 1;
    },
  });

  for (const [name, value] of [
    ["object", coercible],
    ["symbol", Symbol("retention")],
    ["bigint", 1n],
  ]) {
    assert.throws(
      () => summarizeCaptureState(dir, {}, { retentionHours: value }),
      (error) => error instanceof TypeError
        && error.message === "retention hours must be a finite positive number",
      name,
    );
  }
  for (const value of [coercible, Symbol("now"), 1n]) {
    assert.throws(
      () => summarizeCaptureState(dir, {}, { now: value }),
      (error) => error instanceof TypeError
        && error.message === "diagnostic now must be a finite non-negative number",
    );
  }
  assert.equal(coercions, 0);
});

test("capture retention expires records at and beyond the threshold but not future records", (t) => {
  const dir = tmp(t);
  const now = 10 * 60 * 60 * 1000;
  const retentionHours = 1;
  const threshold = now - (retentionHours * 60 * 60 * 1000);
  enqueueRecord(dir, "s1", record("s1:1", "before", threshold + 1), limits);
  enqueueRecord(dir, "s1", record("s1:2", "equal", threshold), limits);
  enqueueRecord(dir, "s1", record("s1:3", "after", threshold - 1), limits);
  enqueueRecord(dir, "s1", record("s1:4", "future", now + 1), limits);

  const summary = summarizeCaptureState(dir, {}, { now, retentionHours });

  assert.equal(summary.sessions[0].expiredPendingRecords, 2);
});

test("corrupt JSON and malformed persisted queues fail closed without overwriting the file", (t) => {
  const dir = tmp(t);
  const file = path.join(dir, "capture-state.json");
  const corrupt = "{ definitely not valid JSON";
  fs.writeFileSync(file, corrupt, { mode: 0o600 });
  if (process.platform !== "win32") fs.chmodSync(file, 0o600);

  assert.throws(() => getCaptureSession(dir, "s1"), /capture state.*JSON/i);
  assert.throws(
    () => registerPrompt(dir, "s1", "prompt", { tokenFactory: () => "token" }),
    /capture state.*JSON/i,
  );
  assert.equal(fs.readFileSync(file, "utf8"), corrupt);

  const malformedQueue = JSON.stringify({
    version: 2,
    sessions: {
      s1: {
        token: "",
        nextSequence: 1,
        prompt: null,
        metadata: {},
        requiredMetadataKeys: [],
        queue: [{
          id: "s1:1",
          sequence: 1,
          mode: "assistant_output",
          capturedAt: 1,
          messages: [{ role: "assistant", content: { secret: true }, messageId: "m1" }],
        }],
        lastCapturedSequence: 1,
        uploadedRecords: 0,
        uploadedBatches: 0,
        capturePaused: false,
        lastError: "",
      },
    },
    tokens: {},
  }, null, 2);
  fs.writeFileSync(file, malformedQueue);

  assert.throws(() => summarizeCaptureState(dir, {}), /invalid capture state.*message content/i);
  assert.throws(
    () => registerPrompt(dir, "s2", "prompt", { tokenFactory: () => "token" }),
    /invalid capture state.*message content/i,
  );
  assert.equal(fs.readFileSync(file, "utf8"), malformedQueue);
});

test("malformed persisted roots, sessions, counters, metadata, and token mappings are rejected", (t) => {
  const dir = tmp(t);
  const file = path.join(dir, "capture-state.json");
  enqueueRecord(dir, "s1", record("s1:1"), limits);
  const seed = JSON.parse(fs.readFileSync(file, "utf8"));
  const malformedStates = [
    { ...seed, sessions: [] },
    { ...seed, tokens: [] },
    { ...seed, sessions: { s1: null } },
    { ...seed, sessions: { s1: { ...seed.sessions.s1, nextSequence: -1 } } },
    { ...seed, sessions: { s1: { ...seed.sessions.s1, uploadedRecords: "1" } } },
    { ...seed, sessions: { s1: { ...seed.sessions.s1, metadata: { cluster: 1 } } } },
    { ...seed, sessions: { s1: { ...seed.sessions.s1, requiredMetadataKeys: {} } } },
    {
      ...seed,
      sessions: {
        s1: {
          ...seed.sessions.s1,
          requiredMetadataKeys: Array.from({ length: 17 }, (_, index) => `key-${index}`),
        },
      },
    },
    { ...seed, sessions: { s1: { ...seed.sessions.s1, requiredMetadataKeys: ["x", "x"] } } },
    { ...seed, sessions: { s1: { ...seed.sessions.s1, queue: [null] } } },
    { ...seed, tokens: { ghost: "missing-session" } },
    {
      ...seed,
      sessions: { s1: { ...seed.sessions.s1, token: "missing-mapping" } },
      tokens: {},
    },
  ];

  for (const malformed of malformedStates) {
    const serialized = JSON.stringify(malformed, null, 2);
    fs.writeFileSync(file, serialized);
    assert.throws(() => getCaptureSession(dir, "s1"), /invalid capture state/i);
    assert.throws(
      () => registerPrompt(dir, "s2", "prompt", { tokenFactory: () => "token-2" }),
      /invalid capture state/i,
    );
    assert.equal(fs.readFileSync(file, "utf8"), serialized);
  }
});

test("valid versioned sessions with missing optional fields are normalized", (t) => {
  const dir = tmp(t);
  const file = path.join(dir, "capture-state.json");
  const queued = record("older:1");
  queued.messages[0].content = Buffer.from(queued.messages[0].content, "utf8").toString("base64");
  fs.writeFileSync(file, JSON.stringify({
    version: 2,
    sessions: {
      older: {
        prompt: {
          sequence: 2,
          content: Buffer.from("older prompt", "utf8").toString("base64"),
          capturedAt: 10,
        },
        metadata: {},
        requiredMetadataKeys: [],
        queue: [queued],
      },
    },
    tokens: {},
  }), { mode: 0o600 });
  if (process.platform !== "win32") fs.chmodSync(file, 0o600);

  assert.deepEqual(getCaptureSession(dir, "older"), {
    token: "",
    nextSequence: 2,
    prompt: { sequence: 2, content: "older prompt", capturedAt: 10 },
    metadata: {},
    requiredMetadataKeys: [],
    queue: [record("older:1")],
    lastCapturedSequence: 1,
    uploadedRecords: 0,
    uploadedBatches: 0,
    capturePaused: false,
    lastError: "",
  });
});

test("required metadata readiness needs an own non-empty string value", () => {
  const required = { cluster: { description: "cluster", required: true } };
  for (const metadata of [
    {},
    Object.create({ cluster: "inherited" }),
    { cluster: null },
    { cluster: "" },
    { cluster: "   \n" },
    { cluster: 123 },
  ]) {
    assert.equal(requiredMetadataReady({
      metadata,
      requiredMetadataKeys: ["cluster"],
    }, required), false);
  }
  assert.equal(requiredMetadataReady({
    metadata: { cluster: "cluster-a" },
    requiredMetadataKeys: ["cluster"],
  }, required), true);
});

test("every public session and token boundary rejects undefined or blank identifiers atomically", (t) => {
  const dir = tmp(t);
  registerPrompt(dir, "valid-session", "prompt", { tokenFactory: () => "valid-token" });
  enqueueRecord(dir, "valid-session", record("valid-session:1"), limits);
  const file = path.join(dir, "capture-state.json");
  const before = fs.readFileSync(file, "utf8");
  const sessionCalls = [
    (sessionId) => getCaptureSession(dir, sessionId),
    (sessionId) => registerPrompt(dir, sessionId, "prompt", { tokenFactory: () => "other-token" }),
    (sessionId) => captureState.enqueueStandaloneOutput(
      dir,
      sessionId,
      "output",
      limits,
    ),
    (sessionId) => enqueueRecord(dir, sessionId, record("other:2"), limits),
    (sessionId) => claimRecords(dir, sessionId, {
      claimId: "claim-1",
      now: 1000,
      claimTtlMs: 100,
    }),
    (sessionId) => acknowledgeMessages(dir, sessionId, "claim-1", ["valid-session:1:m"]),
    (sessionId) => releaseClaim(dir, sessionId, "claim-1", "network"),
  ];
  for (const invalidSessionId of [undefined, null, "", "  \n", 123, {}]) {
    for (const call of sessionCalls) {
      assert.throws(() => call(invalidSessionId), /sessionId.*non-empty string/i);
      assert.equal(fs.readFileSync(file, "utf8"), before);
    }
  }

  for (const invalidToken of [undefined, null, "", "  \n", 123, {}]) {
    assert.throws(
      () => setMetadataByToken(dir, invalidToken, { cluster: "x" }, schema),
      /session token.*non-empty string/i,
    );
    assert.equal(fs.readFileSync(file, "utf8"), before);
  }
  assert.doesNotThrow(() => JSON.parse(fs.readFileSync(file, "utf8")));
});

test("token factories return non-empty strings without coercion or partial state", (t) => {
  const dir = tmp(t);
  registerPrompt(dir, "seed", "prompt", { tokenFactory: () => "seed-token" });
  const file = path.join(dir, "capture-state.json");
  const before = fs.readFileSync(file, "utf8");
  let coercions = 0;
  const coercible = {
    toString() {
      coercions += 1;
      return "coerced-token";
    },
  };

  for (const tokenValue of [undefined, null, "", "  \n", 123, coercible]) {
    assert.throws(
      () => registerPrompt(dir, "new-session", "prompt", { tokenFactory: () => tokenValue }),
      /session token factory.*non-empty string/i,
    );
    assert.equal(fs.readFileSync(file, "utf8"), before);
  }
  assert.equal(coercions, 0);
  assert.equal(Object.hasOwn(JSON.parse(before).sessions, "new-session"), false);
});

test("capture mutations bound every configurable non-content structure", (t) => {
  const dir = tmp(t);
  registerPrompt(dir, "seed", "prompt", { tokenFactory: () => "seed-token" });
  const file = path.join(dir, "capture-state.json");
  const unchanged = (operation, pattern) => {
    const before = fs.readFileSync(file, "utf8");
    assert.throws(operation, pattern);
    assert.equal(fs.readFileSync(file, "utf8"), before);
  };

  unchanged(
    () => registerPrompt(dir, "s".repeat(513), "prompt"),
    /sessionId.*bounded/i,
  );
  unchanged(
    () => registerPrompt(dir, "new-session", "prompt", {
      tokenFactory: () => "t".repeat(513),
    }),
    /token factory.*bounded/i,
  );
  unchanged(
    () => registerPrompt(dir, "new-session", "prompt", {
      pendingMaxBytes: MAX_CONFIGURED_PENDING_BYTES + 1,
    }),
    /pending prompt limit/i,
  );
  unchanged(
    () => enqueueRecord(dir, "seed", record("seed:1"), {
      pendingMaxRecords: 10001,
      pendingMaxBytes: 1000,
    }),
    /pending limits/i,
  );
  unchanged(
    () => claimRecords(dir, "seed", {
      claimId: "c".repeat(513),
      now: 1,
      claimTtlMs: 1,
    }),
    /claimId.*bounded/i,
  );
  unchanged(
    () => enqueueRecord(dir, "seed", record("seed:1"), {
      pendingMaxRecords: 10,
      pendingMaxBytes: MAX_CONFIGURED_PENDING_BYTES + 1,
    }),
    /pending limits/i,
  );

  const oversizedSchema = Object.fromEntries(
    Array.from({ length: 17 }, (_, index) => [`key-${index}`, {}]),
  );
  const oversizedPatch = Object.fromEntries(
    Object.keys(oversizedSchema).map((key) => [key, "value"]),
  );
  unchanged(
    () => setMetadataByToken(dir, "seed-token", oversizedPatch, oversizedSchema),
    /metadata schema.*bounded/i,
  );

  const messages = Array.from({ length: 30001 }, (_, index) => ({
    role: "assistant",
    content: "",
    messageId: `message-${index}`,
  }));
  unchanged(
    () => enqueueRecord(dir, "seed", {
      id: "seed:1",
      sequence: 1,
      mode: "assistant_output",
      capturedAt: 1,
      messages,
    }, limits),
    /record messages.*bounded/i,
  );
});

test("corrupt token-map errors never disclose opaque token values", (t) => {
  const dir = tmp(t);
  enqueueRecord(dir, "s1", record("s1:1"), limits);
  const file = path.join(dir, "capture-state.json");
  const malformed = JSON.parse(fs.readFileSync(file, "utf8"));
  const secretToken = "opaque-secret-token-value";
  malformed.tokens[secretToken] = "missing-session";
  const serialized = JSON.stringify(malformed, null, 2);
  fs.writeFileSync(file, serialized);

  assert.throws(
    () => getCaptureSession(dir, "s1"),
    (error) => /invalid capture state.*token mapping/i.test(error.message)
      && !error.message.includes(secretToken),
  );
  assert.equal(fs.readFileSync(file, "utf8"), serialized);
});
