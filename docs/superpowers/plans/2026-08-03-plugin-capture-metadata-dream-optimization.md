# Claude Memory Plugin Capture, Metadata, and Dream Optimization Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add safe assistant-output writeback, Agent-derived write-only metadata with durable delayed upload, and configurable Dream task types and instructions to the Claude Code memory plugin.

**Architecture:** `UserPromptSubmit` records the trusted user prompt and gives the Agent an opaque session token plus configured metadata descriptions. `Stop` creates a trusted record from Hook fields, persists it in a per-session queue, and flushes claimed messages through bounded `AddMemories` requests once required metadata is available. Dream request construction remains independent and becomes task-type aware, while search requests remain unchanged.

**Tech Stack:** Node.js 18 ESM, Claude Code Hooks, MCP SDK with Zod, `@tablestore/agent-storage`, `node:test`, esbuild.

---

## File structure

Create these focused modules:

- `src/core/capture.mjs`: pure normalization, safe record construction, UTF-8 message splitting, bounded record batching, and hidden metadata instruction formatting.
- `src/core/capture-state.mjs`: persistent per-session prompt/token/metadata/pending-queue state, claim/ack/release operations, and diagnostics summaries.

Modify these existing modules:

- `src/core/config.mjs`: parse writeback mode, metadata schema, queue limits, Dream type, and Dream instructions.
- `src/core/state.mjs`: export the existing locked JSON primitives for reuse and make Dream progress task-type aware.
- `src/core/add.mjs`: pass top-level metadata to every `AddMemories` request and stop silently truncating messages.
- `src/hooks/retrieve.mjs`: record safe prompts and compose metadata instructions with retrieved memories.
- `src/hooks/writeback.mjs`: retain a legacy branch and add the safe durable-queue branch.
- `src/hooks/consolidate.mjs`: read and update the configured task type's Dream watermark.
- `src/core/dream.mjs`: build valid requests for `memory`, `profile`, and `skill`.
- `src/mcp/server.mjs`: expose `set_memory_metadata` and Dream overrides.
- `bin/cli.mjs`: expose Dream overrides and queue diagnostics.
- `README.md`, `commands/dream.md`, `CHANGELOG.md`: document configuration and operational behavior.
- `dist/**`: rebuild all published entry points after source tests pass.

## Configuration decisions locked by this plan

| Setting | Default | Constraint |
| --- | --- | --- |
| `writebackMode` | `conversation` | `conversation`, `assistant_output`, or `legacy_transcript` |
| `dynamicMetadata` | `{}` | at most 16 keys; key at most 64 UTF-8 bytes; value at most 1024 UTF-8 bytes |
| `pendingMaxRecords` | `1000` | `1..10000` |
| `pendingMaxBytes` | `10485760` | `32000..104857600` |
| `pendingRetentionHours` | `168` | positive; expired pending data is reported, never silently deleted |
| `pendingClaimTtlSeconds` | `300` | `30..3600` |
| `dreamTaskType` | `memory` | `memory`, `profile`, or `skill` |
| Dream instructions | empty | inline or file, never both; maximum 4000 UTF-8 bytes |

Required dynamic metadata is supported only by safe writeback modes. Configuration must reject `legacy_transcript` combined with any `required: true` key because that mode cannot guarantee durable delayed capture independently of the transcript file.

### Task 1: Parse and validate the new configuration

**Files:**
- Modify: `src/core/config.mjs:10-67`
- Modify: `test/config.test.mjs`

- [ ] **Step 1: Write failing configuration tests**

Add these imports and append the tests to `test/config.test.mjs`:

```js
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

test("defaults writeback to safe conversation mode", () => {
  const r = resolveConfig({ ...base, TABLESTORE_MEMORY_API_KEY: "k" });
  assert.equal(r.ok, true);
  assert.equal(r.config.writeback.mode, "conversation");
});

test("parses safe writeback and dynamic metadata configuration", () => {
  const r = resolveConfig({
    ...base,
    TABLESTORE_MEMORY_API_KEY: "k",
    TABLESTORE_MEMORY_WRITEBACK_MODE: "assistant_output",
    TABLESTORE_MEMORY_DYNAMIC_METADATA_JSON: JSON.stringify({
      cluster: { description: "current cluster", required: true },
      diagnosis_type: { description: "diagnosis category", required: false },
    }),
    TABLESTORE_MEMORY_PENDING_MAX_RECORDS: "50",
    TABLESTORE_MEMORY_PENDING_MAX_BYTES: "64000",
  });
  assert.equal(r.ok, true);
  assert.equal(r.config.writeback.mode, "assistant_output");
  assert.deepEqual(r.config.writeback.dynamicMetadata.cluster, {
    description: "current cluster",
    required: true,
  });
  assert.equal(r.config.writeback.pendingMaxRecords, 50);
  assert.equal(r.config.writeback.pendingMaxBytes, 64000);
});

test("rejects required metadata with legacy transcript mode", () => {
  const r = resolveConfig({
    ...base,
    TABLESTORE_MEMORY_API_KEY: "k",
    TABLESTORE_MEMORY_WRITEBACK_MODE: "legacy_transcript",
    TABLESTORE_MEMORY_DYNAMIC_METADATA_JSON: JSON.stringify({
      cluster: { description: "current cluster", required: true },
    }),
  });
  assert.equal(r.ok, false);
  assert.match(r.error, /required metadata.*legacy_transcript/i);
});

test("parses Dream type and inline instructions", () => {
  const r = resolveConfig({
    ...base,
    TABLESTORE_MEMORY_API_KEY: "k",
    TABLESTORE_MEMORY_DREAM_TASK_TYPE: "skill",
    TABLESTORE_MEMORY_DREAM_INSTRUCTIONS: "提取可复用诊断步骤",
  });
  assert.equal(r.ok, true);
  assert.equal(r.config.dream.taskType, "skill");
  assert.equal(r.config.dream.instructions, "提取可复用诊断步骤");
});

test("invalid Dream instructions disable Dream without disabling writeback", () => {
  const r = resolveConfig({
    ...base,
    TABLESTORE_MEMORY_API_KEY: "k",
    TABLESTORE_MEMORY_DREAM_INSTRUCTIONS: "中".repeat(1400),
  });
  assert.equal(r.ok, true);
  assert.equal(r.config.writebackEnabled, true);
  assert.equal(r.config.dream.enabled, false);
  assert.match(r.config.dream.configError, /instructions.*4000 bytes/i);
});

test("loads Dream instructions relative to the config directory", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tsm-config-"));
  fs.writeFileSync(path.join(dir, "dream.txt"), "提取可复用技能");
  const r = resolveConfig({
    ...base,
    TABLESTORE_MEMORY_API_KEY: "k",
  }, {
    __configDir: dir,
    dreamInstructionsFile: "dream.txt",
  });
  assert.equal(r.ok, true);
  assert.equal(r.config.dream.instructions, "提取可复用技能");
});

test("simultaneous inline and file Dream instructions disable only Dream", () => {
  const r = resolveConfig({
    ...base,
    TABLESTORE_MEMORY_API_KEY: "k",
    TABLESTORE_MEMORY_DREAM_INSTRUCTIONS: "inline",
    TABLESTORE_MEMORY_DREAM_INSTRUCTIONS_FILE: "dream.txt",
  });
  assert.equal(r.ok, true);
  assert.equal(r.config.writebackEnabled, true);
  assert.equal(r.config.dream.enabled, false);
  assert.match(r.config.dream.configError, /mutually exclusive/i);
});
```

- [ ] **Step 2: Run the focused test and verify RED**

Run: `node --test test/config.test.mjs`

Expected: FAIL because `writeback.mode`, `writeback.dynamicMetadata`, and `dream.taskType` are absent and invalid combinations are accepted.

- [ ] **Step 3: Implement strict parsing helpers**

Add below the existing `str` helper in `src/core/config.mjs`:

```js
const boundedInt = (v, d, min, max) => Math.max(min, Math.min(max, Math.trunc(num(v, d))));
const utf8Bytes = (v) => Buffer.byteLength(String(v ?? ""), "utf8");

function parseJsonObject(value, label) {
  if (value == null || value === "") return {};
  let parsed = value;
  if (typeof value === "string") {
    try { parsed = JSON.parse(value); }
    catch (e) { throw new Error(`${label} must be valid JSON: ${e.message}`); }
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`${label} must be a JSON object`);
  }
  return parsed;
}

function parseDynamicMetadata(value) {
  const raw = parseJsonObject(value, "dynamic metadata");
  const entries = Object.entries(raw);
  if (entries.length > 16) throw new Error("dynamic metadata supports at most 16 keys");
  const out = {};
  for (const [rawKey, rawSpec] of entries) {
    const key = String(rawKey).trim();
    if (!key || utf8Bytes(key) > 64) throw new Error(`invalid dynamic metadata key: ${rawKey}`);
    if (!rawSpec || typeof rawSpec !== "object" || Array.isArray(rawSpec)) {
      throw new Error(`dynamic metadata ${key} must be an object`);
    }
    const description = str(rawSpec.description);
    if (!description) throw new Error(`dynamic metadata ${key}.description is required`);
    out[key] = { description, required: bool(rawSpec.required, false) };
  }
  return out;
}

function resolveDreamInstructions(env, file) {
  const envInline = str(env.TABLESTORE_MEMORY_DREAM_INSTRUCTIONS);
  const envFile = str(env.TABLESTORE_MEMORY_DREAM_INSTRUCTIONS_FILE);
  const useEnv = envInline != null || envFile != null;
  const inline = useEnv ? envInline : str(file.dreamInstructions);
  const filename = useEnv ? envFile : str(file.dreamInstructionsFile);
  if (inline && filename) throw new Error("Dream instructions and instructions file are mutually exclusive");
  let instructions = inline ?? "";
  if (filename) {
    const baseDir = str(file.__configDir) ?? process.cwd();
    const resolved = path.isAbsolute(filename) ? filename : path.join(baseDir, filename);
    try { instructions = fs.readFileSync(resolved, "utf8").trim(); }
    catch (e) { throw new Error(`cannot read Dream instructions file: ${e.message}`); }
  }
  if (utf8Bytes(instructions) > 4000) throw new Error("Dream instructions exceed 4000 bytes");
  return instructions;
}
```

Change `loadFileConfig` so relative instruction paths have a stable base:

```js
export function loadFileConfig(home = os.homedir()) {
  try {
    const p = path.join(home, ".tablestore-memory", "config.json");
    return { ...JSON.parse(fs.readFileSync(p, "utf8")), __configDir: path.dirname(p) };
  } catch { return {}; }
}
```

Before constructing `config` in `resolveConfig`, parse writeback configuration strictly. Parse Dream configuration separately so an invalid Dream prompt or type disables automatic Dream but leaves retrieval and writeback operational:

```js
  let writebackMode;
  let dynamicMetadata;
  try {
    writebackMode = pick("TABLESTORE_MEMORY_WRITEBACK_MODE", "writebackMode") ?? "conversation";
    if (!["conversation", "assistant_output", "legacy_transcript"].includes(writebackMode)) {
      throw new Error("writeback mode must be conversation, assistant_output, or legacy_transcript");
    }
    dynamicMetadata = parseDynamicMetadata(
      env.TABLESTORE_MEMORY_DYNAMIC_METADATA_JSON ?? file.dynamicMetadata,
    );
    if (writebackMode === "legacy_transcript"
      && Object.values(dynamicMetadata).some((spec) => spec.required)) {
      throw new Error("required metadata is not supported with legacy_transcript mode");
    }
  } catch (e) {
    return { ok: false, error: e.message };
  }

  const requestedDreamTaskType = pick("TABLESTORE_MEMORY_DREAM_TASK_TYPE", "dreamTaskType")
    ?? "memory";
  let dreamTaskType = requestedDreamTaskType;
  let dreamInstructions = "";
  let dreamConfigError = "";
  if (!["memory", "profile", "skill"].includes(requestedDreamTaskType)) {
    dreamTaskType = "memory";
    dreamConfigError = "Dream task type must be memory, profile, or skill";
  } else {
    try { dreamInstructions = resolveDreamInstructions(env, file); }
    catch (e) { dreamConfigError = e.message; }
  }
```

Replace the single `writebackEnabled` field with this compatible structure while retaining the old boolean alias for callers during migration:

```js
    writebackEnabled: bool(env.TABLESTORE_MEMORY_WRITEBACK_ENABLED ?? file.writebackEnabled, true),
    writeback: {
      mode: writebackMode,
      dynamicMetadata,
      pendingMaxRecords: boundedInt(
        env.TABLESTORE_MEMORY_PENDING_MAX_RECORDS ?? file.pendingMaxRecords, 1000, 1, 10000,
      ),
      pendingMaxBytes: boundedInt(
        env.TABLESTORE_MEMORY_PENDING_MAX_BYTES ?? file.pendingMaxBytes,
        10 * 1024 * 1024, 32000, 100 * 1024 * 1024,
      ),
      pendingRetentionHours: Math.max(
        1, num(env.TABLESTORE_MEMORY_PENDING_RETENTION_HOURS ?? file.pendingRetentionHours, 168),
      ),
      claimTtlMs: boundedInt(
        env.TABLESTORE_MEMORY_PENDING_CLAIM_TTL_SECONDS ?? file.pendingClaimTtlSeconds,
        300, 30, 3600,
      ) * 1000,
    },
```

Set these fields inside `dream`, replacing its existing `enabled` field:

```js
      enabled: bool(env.TABLESTORE_MEMORY_DREAM_ENABLED ?? file.dreamEnabled, true)
        && !dreamConfigError,
      taskType: dreamTaskType,
      instructions: dreamInstructions,
      configError: dreamConfigError,
```

- [ ] **Step 4: Run the focused test and verify GREEN**

Run: `node --test test/config.test.mjs`

Expected: all configuration tests pass.

- [ ] **Step 5: Commit configuration support**

```bash
git add src/core/config.mjs test/config.test.mjs
git commit -m "feat: configure safe capture metadata and dream"
```

### Task 2: Build safe captured records and bounded message batches

**Files:**
- Create: `src/core/capture.mjs`
- Create: `test/capture.test.mjs`
- Modify: `src/core/add.mjs:1-83`
- Modify: `test/add.test.mjs`

- [ ] **Step 1: Write failing pure capture tests**

Create `test/capture.test.mjs`:

```js
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  buildCapturedRecord,
  batchCapturedRecords,
  metadataInstruction,
} from "../src/core/capture.mjs";

test("conversation uses only trusted prompt and final output", () => {
  const record = buildCapturedRecord({
    sessionId: "s1", sequence: 2, mode: "conversation",
    prompt: "real question", finalOutput: "final answer", capturedAt: 100,
  });
  assert.equal(record.id, "s1:2");
  assert.deepEqual(record.messages.map(({ role, content }) => ({ role, content })), [
    { role: "user", content: "real question" },
    { role: "assistant", content: "final answer" },
  ]);
});

test("assistant_output excludes the user prompt", () => {
  const record = buildCapturedRecord({
    sessionId: "s1", sequence: 3, mode: "assistant_output",
    prompt: "real question", finalOutput: "report", capturedAt: 100,
  });
  assert.deepEqual(record.messages.map(({ role, content }) => ({ role, content })), [
    { role: "assistant", content: "report" },
  ]);
});

test("capture preserves trusted field whitespace exactly", () => {
  const record = buildCapturedRecord({
    sessionId: "s1", sequence: 4, mode: "conversation",
    prompt: "  question\n", finalOutput: "answer\n\n", capturedAt: 100,
  });
  assert.deepEqual(record.messages.map((message) => message.content), [
    "  question\n", "answer\n\n",
  ]);
});

test("oversized UTF-8 output is split without loss", () => {
  const content = `标题\n\n${"诊".repeat(22000)}`;
  const record = buildCapturedRecord({
    sessionId: "s1", sequence: 1, mode: "assistant_output",
    finalOutput: content, capturedAt: 100,
  });
  assert.ok(record.messages.length > 1);
  assert.equal(record.messages.map((message) => message.content).join(""), content);
  assert.ok(record.messages.every((message) => Buffer.byteLength(message.content) <= 32000));
  assert.ok(record.messages.every((message) => !message.content.includes("�")));
  assert.deepEqual(
    record.messages.map((message) => message.metadata.chunk_index),
    record.messages.map((_, index) => String(index)),
  );
});

test("batching keeps a complete pair together when it fits", () => {
  const records = Array.from({ length: 11 }, (_, index) => buildCapturedRecord({
    sessionId: "s1", sequence: index + 1, mode: "conversation",
    prompt: `u${index}`, finalOutput: `a${index}`, capturedAt: 100 + index,
  }));
  const batches = batchCapturedRecords(records);
  assert.deepEqual(batches.map((batch) => batch.messages.length), [20, 2]);
  assert.deepEqual(batches[1].recordIds, ["s1:11"]);
});

test("batching obeys the aggregate UTF-8 byte limit", () => {
  const records = [1, 2, 3].map((sequence) => buildCapturedRecord({
    sessionId: "s1", sequence, mode: "assistant_output",
    finalOutput: "中".repeat(5000), capturedAt: 100 + sequence,
  }));
  const batches = batchCapturedRecords(records);
  assert.deepEqual(batches.map((batch) => batch.messages.length), [2, 1]);
  assert.ok(batches.every((batch) => batch.messages.reduce(
    (total, message) => total + Buffer.byteLength(message.content, "utf8"), 0,
  ) <= 32000));
});

test("metadata instruction names only unresolved configured fields", () => {
  const text = metadataInstruction({
    sessionToken: "opaque",
    schema: {
      cluster: { description: "current cluster", required: true },
      kind: { description: "diagnosis type", required: false },
    },
    resolved: { kind: "capacity" },
  });
  assert.match(text, /set_memory_metadata/);
  assert.match(text, /opaque/);
  assert.match(text, /cluster.*current cluster/);
  assert.doesNotMatch(text, /diagnosis type/);
});
```

- [ ] **Step 2: Run the focused test and verify RED**

Run: `node --test test/capture.test.mjs`

Expected: FAIL with `ERR_MODULE_NOT_FOUND` for `src/core/capture.mjs`.

- [ ] **Step 3: Implement the pure capture module**

Create `src/core/capture.mjs`:

```js
import { createHash } from "node:crypto";

export const MAX_ADD_MESSAGES = 20;
export const MAX_ADD_BYTES = 32000;

const bytes = (value) => Buffer.byteLength(String(value ?? ""), "utf8");

function utf8Prefix(value, maxBytes) {
  const buffer = Buffer.from(value, "utf8");
  if (buffer.length <= maxBytes) return value;
  let end = maxBytes;
  while (end > 0 && (buffer[end] & 0xc0) === 0x80) end--;
  return buffer.subarray(0, end).toString("utf8");
}

function splitContent(value, maxBytes = MAX_ADD_BYTES) {
  const parts = [];
  let remaining = String(value ?? "");
  while (bytes(remaining) > maxBytes) {
    const prefix = utf8Prefix(remaining, maxBytes);
    const paragraph = prefix.lastIndexOf("\n\n");
    const line = prefix.lastIndexOf("\n");
    const cut = paragraph > 0 ? paragraph + 2 : (line > 0 ? line + 1 : prefix.length);
    parts.push(remaining.slice(0, cut));
    remaining = remaining.slice(cut);
  }
  if (remaining) parts.push(remaining);
  return parts;
}

export function splitMessageForRecord(
  message, recordId, messageIndex, maxBytes = MAX_ADD_BYTES,
) {
  const content = String(message.content ?? "");
  const parts = splitContent(content, maxBytes);
  const group = createHash("sha256")
    .update(`${recordId}\0${messageIndex}\0${message.role}\0${content}`)
    .digest("hex").slice(0, 24);
  const baseMessageId = String(message.messageId ?? group);
  return parts.map((part, index) => ({
    ...message,
    content: part,
    messageId: parts.length > 1 ? `${baseMessageId}:${index}` : baseMessageId,
    ...(parts.length > 1 ? {
      metadata: {
        ...(message.metadata ?? {}),
        chunk_group_id: group,
        chunk_index: String(index),
        chunk_count: String(parts.length),
      },
    } : {}),
  }));
}

export function buildCapturedRecord({
  sessionId, sequence, mode, prompt = "", finalOutput = "", capturedAt = Date.now(),
}) {
  const output = String(finalOutput);
  const trustedPrompt = String(prompt);
  if (!sessionId || !Number.isInteger(sequence) || sequence < 1 || !output.trim()) return null;
  const raw = mode === "assistant_output"
    ? [{ role: "assistant", content: output }]
    : [
      { role: "user", content: trustedPrompt },
      { role: "assistant", content: output },
    ];
  if (raw.some((message) => !message.content.trim())) return null;
  const id = `${sessionId}:${sequence}`;
  return {
    id,
    sequence,
    mode,
    capturedAt,
    messages: raw.flatMap((message, index) => splitMessageForRecord(message, id, index)),
  };
}

const messageBytes = (message) => bytes(message.content);

export function batchCapturedRecords(records, maxCount = MAX_ADD_MESSAGES, maxBytes = MAX_ADD_BYTES) {
  const batches = [];
  let current = { messages: [], messageIds: [], recordIds: [] };
  let currentBytes = 0;
  const flush = () => {
    if (current.messages.length) batches.push(current);
    current = { messages: [], messageIds: [], recordIds: [] };
    currentBytes = 0;
  };
  for (const record of records) {
    const recordBytes = record.messages.reduce((total, message) => total + messageBytes(message), 0);
    const fitsWhole = record.messages.length <= maxCount && recordBytes <= maxBytes;
    if (fitsWhole && current.messages.length
      && (current.messages.length + record.messages.length > maxCount || currentBytes + recordBytes > maxBytes)) {
      flush();
    }
    for (const message of record.messages) {
      const size = messageBytes(message);
      if (current.messages.length
        && (current.messages.length >= maxCount || currentBytes + size > maxBytes)) flush();
      current.messages.push(message);
      current.messageIds.push(message.messageId);
      if (!current.recordIds.includes(record.id)) current.recordIds.push(record.id);
      currentBytes += size;
    }
  }
  flush();
  return batches;
}

export function metadataInstruction({ sessionToken, schema = {}, resolved = {} }) {
  const missing = Object.entries(schema).filter(([key]) => resolved[key] == null);
  if (!sessionToken || missing.length === 0) return "";
  const fields = missing.map(([key, spec]) =>
    `- ${key} (${spec.required ? "required" : "optional"}): ${spec.description}`
  ).join("\n");
  return [
    "Memory metadata coordination (hidden operational context):",
    "Infer only values that are already supported by this conversation.",
    `When a value is clear, call set_memory_metadata with sessionToken=${sessionToken}.`,
    "Do not ask the user merely to populate memory metadata and do not invent values.",
    fields,
  ].join("\n");
}
```

- [ ] **Step 4: Replace silent truncation with lossless splitting in generic add**

In `test/add.test.mjs`, replace the truncation test with:

```js
test("single oversized message is split without UTF-8 loss", () => {
  const content = "中".repeat(22000);
  const batches = chunkMessages([{ role: "assistant", content }]);
  const saved = batches.flat();
  assert.ok(saved.length > 1);
  assert.equal(saved.map((message) => message.content).join(""), content);
  assert.ok(saved.every((message) => Buffer.byteLength(message.content) <= 32000));
});

test("addMemories attaches write metadata to every batch", async () => {
  const c = makeFakeClient({ addMemories: {} });
  const messages = Array.from({ length: 25 }, (_, i) => ({ role: "user", content: `m${i}` }));
  await addMemories(c, { storeName: "s" }, {
    messages,
    scope: { appId: "a", tenantId: "t", agentId: "g", runId: "r" },
    metadata: { cluster: "c1" },
  });
  assert.equal(c.calls.length, 2);
  assert.ok(c.calls.every((call) => call.body.metadata.cluster === "c1"));
});

test("generic splitting preserves existing message metadata", () => {
  const content = "中".repeat(22000);
  const batches = chunkMessages([{
    role: "assistant", content, messageId: "original", metadata: { source: "cli" },
  }]);
  const saved = batches.flat();
  assert.equal(saved.map((message) => message.content).join(""), content);
  assert.ok(saved.every((message) => message.metadata.source === "cli"));
  assert.deepEqual(saved.map((message) => message.messageId), ["original:0", "original:1", "original:2"]);
});
```

Import `splitMessageForRecord` and `batchCapturedRecords` into `src/core/add.mjs`, implement `chunkMessages` through one-message records, and pass metadata:

```js
import { batchCapturedRecords, splitMessageForRecord } from "./capture.mjs";

export function chunkMessages(messages, maxCount = 20, maxBytes = 32000) {
  const records = messages.map((message, index) => ({
    id: `generic:${index}`,
    messages: splitMessageForRecord(message, `generic:${index}`, 0, maxBytes),
  }));
  return batchCapturedRecords(records, maxCount, maxBytes).map((batch) => batch.messages);
}

export async function addMemories(client, config, {
  messages, text, scope, metadata, sync = false,
}) {
  if (text != null) {
    await client.addMemories({ memoryStoreName: config.storeName, scope, text, metadata, sync });
    return;
  }
  for (const batch of chunkMessages(messages ?? [])) {
    await client.addMemories({
      memoryStoreName: config.storeName, scope, messages: batch, metadata, sync,
    });
  }
}
```

Retain `truncateUtf8`, `normalizeMessage`, `fitCompletedTurn`, and `chunkCompletedTurns` for the explicit `legacy_transcript` compatibility branch. Only generic `chunkMessages` and the new safe branch become lossless in this change.

- [ ] **Step 5: Run capture and add tests and verify GREEN**

Run: `node --test test/capture.test.mjs test/add.test.mjs`

Expected: all capture and add tests pass; oversized content round-trips exactly.

- [ ] **Step 6: Commit capture and batching primitives**

```bash
git add src/core/capture.mjs src/core/add.mjs test/capture.test.mjs test/add.test.mjs
git commit -m "feat: build safe lossless writeback records"
```

### Task 3: Persist session tokens, inferred metadata, and pending records

**Files:**
- Modify: `src/core/state.mjs:15-53`
- Create: `src/core/capture-state.mjs`
- Create: `test/capture-state.test.mjs`

- [ ] **Step 1: Write failing capture-state tests**

Create `test/capture-state.test.mjs`:

```js
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  registerPrompt,
  getCaptureSession,
  setMetadataByToken,
  enqueueRecord,
  claimRecords,
  acknowledgeMessages,
  releaseClaim,
  summarizeCaptureState,
} from "../src/core/capture-state.mjs";

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "tsm-cap-state-"));
const schema = {
  cluster: { description: "cluster", required: true },
  kind: { description: "kind", required: false },
};
const limits = { pendingMaxRecords: 2, pendingMaxBytes: 1000 };
const record = (id, content = "answer") => ({
  id, sequence: Number(id.split(":")[1]), mode: "assistant_output", capturedAt: 100,
  messages: [{ role: "assistant", content, messageId: `${id}:m` }],
});

test("registers isolated tokens and increasing prompt sequences", () => {
  const dir = tmp();
  const first = registerPrompt(dir, "s1", "u1", { tokenFactory: () => "t1" });
  const second = registerPrompt(dir, "s1", "u2", { tokenFactory: () => "unused" });
  const other = registerPrompt(dir, "s2", "x", { tokenFactory: () => "t2" });
  assert.deepEqual([first.token, second.token, other.token], ["t1", "t1", "t2"]);
  assert.deepEqual([first.sequence, second.sequence, other.sequence], [1, 2, 1]);
  assert.equal(getCaptureSession(dir, "s1").prompt.content, "u2");
});

test("sets configured metadata by opaque token and fixes values", () => {
  const dir = tmp();
  registerPrompt(dir, "s1", "u", { tokenFactory: () => "t1" });
  assert.deepEqual(setMetadataByToken(dir, "t1", { cluster: "c1" }, schema).metadata, { cluster: "c1" });
  assert.throws(() => setMetadataByToken(dir, "t1", { unknown: "x" }, schema), /unknown key/);
  assert.throws(() => setMetadataByToken(dir, "t1", { kind: 123 }, schema), /must be a string/);
  assert.throws(() => setMetadataByToken(dir, "t1", { cluster: "c2" }, schema), /already fixed/);
  assert.throws(() => setMetadataByToken(dir, "t1", { kind: "中".repeat(342) }, schema), /1024 UTF-8 bytes/);
});

test("queues, claims, acknowledges, and releases records", () => {
  const dir = tmp();
  registerPrompt(dir, "s1", "u", { tokenFactory: () => "t1" });
  assert.equal(enqueueRecord(dir, "s1", record("s1:1"), limits).accepted, true);
  const claim = claimRecords(dir, "s1", { claimId: "c1", now: 1000, claimTtlMs: 300000 });
  assert.equal(claim.records.length, 1);
  const ack = acknowledgeMessages(dir, "s1", "c1", ["s1:1:m"]);
  assert.equal(ack.completedRecords, 1);
  assert.equal(getCaptureSession(dir, "s1").uploadedRecords, 1);

  const duplicate = enqueueRecord(dir, "s1", record("s1:1"), limits);
  assert.deepEqual(duplicate, { accepted: true, duplicate: true });
  assert.equal(getCaptureSession(dir, "s1").queue.length, 0);

  enqueueRecord(dir, "s1", record("s1:2"), limits);
  claimRecords(dir, "s1", { claimId: "c2", now: 2000, claimTtlMs: 300000 });
  releaseClaim(dir, "s1", "c2", "network failed");
  assert.equal(getCaptureSession(dir, "s1").queue[0].claimId, undefined);
});

test("a live foreign claim blocks later records from being claimed out of order", () => {
  const dir = tmp();
  registerPrompt(dir, "s1", "u", { tokenFactory: () => "t1" });
  enqueueRecord(dir, "s1", record("s1:1"), limits);
  claimRecords(dir, "s1", { claimId: "c1", now: 1000, claimTtlMs: 300000 });
  enqueueRecord(dir, "s1", record("s1:2"), limits);
  const blocked = claimRecords(dir, "s1", { claimId: "c2", now: 2000, claimTtlMs: 300000 });
  assert.deepEqual(blocked.records, []);
  releaseClaim(dir, "s1", "c1");
  const next = claimRecords(dir, "s1", { claimId: "c2", now: 3000, claimTtlMs: 300000 });
  assert.deepEqual(next.records.map((item) => item.id), ["s1:1", "s1:2"]);
});

test("a split record completes only after every message is acknowledged", () => {
  const dir = tmp();
  registerPrompt(dir, "s1", "u", { tokenFactory: () => "t1" });
  const split = record("s1:1");
  split.messages = [
    { role: "assistant", content: "part-1", messageId: "m1" },
    { role: "assistant", content: "part-2", messageId: "m2" },
  ];
  enqueueRecord(dir, "s1", split, limits);
  claimRecords(dir, "s1", { claimId: "c1", now: 1000, claimTtlMs: 300000 });
  assert.equal(acknowledgeMessages(dir, "s1", "c1", ["m1"]).completedRecords, 0);
  assert.equal(getCaptureSession(dir, "s1").queue.length, 1);
  assert.equal(acknowledgeMessages(dir, "s1", "c1", ["m2"]).completedRecords, 1);
  assert.equal(getCaptureSession(dir, "s1").queue.length, 0);
});

test("queue limits pause capture without evicting records", () => {
  const dir = tmp();
  registerPrompt(dir, "s1", "u", { tokenFactory: () => "t1" });
  enqueueRecord(dir, "s1", record("s1:1", "a"), limits);
  enqueueRecord(dir, "s1", record("s1:2", "b"), limits);
  const result = enqueueRecord(dir, "s1", record("s1:3", "c"), limits);
  assert.deepEqual(result, { accepted: false, reason: "pending record limit reached" });
  assert.equal(getCaptureSession(dir, "s1").queue.length, 2);
  assert.equal(getCaptureSession(dir, "s1").capturePaused, true);
});

test("diagnostics report keys and counts without metadata values", () => {
  const dir = tmp();
  registerPrompt(dir, "s1", "u", { tokenFactory: () => "t1" });
  setMetadataByToken(dir, "t1", { cluster: "secret-cluster" }, schema);
  enqueueRecord(dir, "s1", record("s1:1"), limits);
  const summary = summarizeCaptureState(dir, schema, { now: 1000, retentionHours: 168 });
  assert.deepEqual(summary.sessions[0].resolvedKeys, ["cluster"]);
  assert.doesNotMatch(JSON.stringify(summary), /secret-cluster/);
  assert.equal(summary.sessions[0].pendingRecords, 1);
});
```

- [ ] **Step 2: Run the focused test and verify RED**

Run: `node --test test/capture-state.test.mjs`

Expected: FAIL with `ERR_MODULE_NOT_FOUND` for `src/core/capture-state.mjs`.

- [ ] **Step 3: Export the locked JSON state primitives**

In `src/core/state.mjs`, export the three existing functions without changing their behavior:

```js
export function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, "utf8")); } catch { return {}; }
}
export function writeJson(file, obj) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp.${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2));
  fs.renameSync(tmp, file);
}
export function withStateLock(dir, fn) {
  fs.mkdirSync(dir, { recursive: true });
  const lock = path.join(dir, ".state.lock");
  const deadline = Date.now() + LOCK_WAIT_MS;
  for (;;) {
    try {
      fs.mkdirSync(lock);
      break;
    } catch (e) {
      if (e?.code !== "EEXIST") throw e;
      try {
        if (Date.now() - fs.statSync(lock).mtimeMs > LOCK_STALE_MS) {
          fs.rmSync(lock, { recursive: true, force: true });
          continue;
        }
      } catch (statError) {
        if (statError?.code === "ENOENT") continue;
        throw statError;
      }
      if (Date.now() >= deadline) throw new Error(`timed out acquiring state lock: ${lock}`);
      Atomics.wait(WAITER, 0, 0, LOCK_RETRY_MS);
    }
  }
  try {
    return fn();
  } finally {
    fs.rmSync(lock, { recursive: true, force: true });
  }
}
```

- [ ] **Step 4: Implement durable capture state**

Create `src/core/capture-state.mjs` with these public operations and one locked mutator:

```js
import path from "node:path";
import { randomUUID } from "node:crypto";
import { readJson, writeJson, withStateLock } from "./state.mjs";

const fileOf = (dir) => path.join(dir, "capture-state.json");
const bytes = (value) => Buffer.byteLength(String(value ?? ""), "utf8");
const blank = () => ({ sessions: {}, tokens: {} });

function normalizeRoot(value) {
  return {
    sessions: value?.sessions && typeof value.sessions === "object" ? value.sessions : {},
    tokens: value?.tokens && typeof value.tokens === "object" ? value.tokens : {},
  };
}

function normalizeSession(value = {}) {
  return {
    token: typeof value.token === "string" ? value.token : "",
    nextSequence: Number.isInteger(value.nextSequence) ? value.nextSequence : 0,
    prompt: value.prompt && typeof value.prompt === "object" ? value.prompt : null,
    metadata: value.metadata && typeof value.metadata === "object" ? value.metadata : {},
    queue: Array.isArray(value.queue) ? value.queue : [],
    lastCapturedSequence: Number.isInteger(value.lastCapturedSequence) ? value.lastCapturedSequence : 0,
    uploadedRecords: Number.isInteger(value.uploadedRecords) ? value.uploadedRecords : 0,
    uploadedBatches: Number.isInteger(value.uploadedBatches) ? value.uploadedBatches : 0,
    capturePaused: value.capturePaused === true,
    lastError: typeof value.lastError === "string" ? value.lastError : "",
  };
}

function mutate(dir, fn) {
  return withStateLock(dir, () => {
    const root = normalizeRoot(readJson(fileOf(dir)));
    const result = fn(root);
    writeJson(fileOf(dir), root);
    return result;
  });
}

export function getCaptureSession(dir, sessionId) {
  const root = normalizeRoot(readJson(fileOf(dir)));
  return normalizeSession(root.sessions[sessionId]);
}

export function registerPrompt(dir, sessionId, prompt, { tokenFactory = randomUUID } = {}) {
  return mutate(dir, (root) => {
    const session = normalizeSession(root.sessions[sessionId]);
    if (!session.token) {
      session.token = tokenFactory();
      root.tokens[session.token] = sessionId;
    }
    session.nextSequence += 1;
    session.prompt = { sequence: session.nextSequence, content: String(prompt), capturedAt: Date.now() };
    root.sessions[sessionId] = session;
    return { token: session.token, sequence: session.nextSequence, metadata: { ...session.metadata } };
  });
}

export function setMetadataByToken(dir, token, patch, schema) {
  return mutate(dir, (root) => {
    const sessionId = root.tokens[token];
    if (!sessionId) throw new Error("unknown or expired session token");
    const session = normalizeSession(root.sessions[sessionId]);
    for (const [key, rawValue] of Object.entries(patch ?? {})) {
      if (!schema[key]) throw new Error(`unknown metadata key: ${key}`);
      if (typeof rawValue !== "string") throw new Error(`metadata ${key} must be a string`);
      const value = rawValue.trim();
      if (!value) throw new Error(`metadata ${key} must be a non-empty string`);
      if (bytes(value) > 1024) throw new Error(`metadata ${key} exceeds 1024 UTF-8 bytes`);
      if (session.metadata[key] != null && session.metadata[key] !== value) {
        throw new Error(`metadata ${key} is already fixed for this session`);
      }
      session.metadata[key] = value;
    }
    root.sessions[sessionId] = session;
    return { sessionId, metadata: { ...session.metadata } };
  });
}

function queueBytes(queue) {
  return queue.reduce((total, record) => total
    + record.messages.reduce((sum, message) => sum + bytes(message.content), 0), 0);
}

export function enqueueRecord(dir, sessionId, record, limits) {
  return mutate(dir, (root) => {
    const session = normalizeSession(root.sessions[sessionId]);
    if (record.sequence <= session.lastCapturedSequence
      || session.queue.some((item) => item.id === record.id)) {
      return { accepted: true, duplicate: true };
    }
    if (session.queue.length >= limits.pendingMaxRecords) {
      session.capturePaused = true;
      root.sessions[sessionId] = session;
      return { accepted: false, reason: "pending record limit reached" };
    }
    const nextBytes = queueBytes(session.queue) + queueBytes([record]);
    if (nextBytes > limits.pendingMaxBytes) {
      session.capturePaused = true;
      root.sessions[sessionId] = session;
      return { accepted: false, reason: "pending byte limit reached" };
    }
    session.queue.push(record);
    session.lastCapturedSequence = record.sequence;
    session.nextSequence = Math.max(session.nextSequence, record.sequence);
    session.capturePaused = false;
    root.sessions[sessionId] = session;
    return { accepted: true, duplicate: false };
  });
}

export function claimRecords(dir, sessionId, { claimId, now, claimTtlMs }) {
  return mutate(dir, (root) => {
    const session = normalizeSession(root.sessions[sessionId]);
    for (const record of session.queue) {
      const liveForeignClaim = record.claimId && record.claimId !== claimId
        && now - record.claimedAt < claimTtlMs;
      if (liveForeignClaim) break;
      record.claimId = claimId;
      record.claimedAt = now;
    }
    root.sessions[sessionId] = session;
    return {
      claimId,
      metadata: { ...session.metadata },
      records: session.queue.filter((record) => record.claimId === claimId)
        .map((record) => structuredClone(record)),
    };
  });
}

export function acknowledgeMessages(dir, sessionId, claimId, messageIds) {
  const acknowledged = new Set(messageIds);
  return mutate(dir, (root) => {
    const session = normalizeSession(root.sessions[sessionId]);
    let completedRecords = 0;
    for (const record of session.queue) {
      if (record.claimId !== claimId) continue;
      record.messages = record.messages.filter((message) => !acknowledged.has(message.messageId));
      if (record.messages.length === 0) completedRecords += 1;
    }
    session.queue = session.queue.filter((record) => record.messages.length > 0);
    session.uploadedRecords += completedRecords;
    if (acknowledged.size > 0) session.uploadedBatches += 1;
    session.capturePaused = false;
    session.lastError = "";
    root.sessions[sessionId] = session;
    return { completedRecords, uploadedRecords: session.uploadedRecords };
  });
}

export function releaseClaim(dir, sessionId, claimId, error = "") {
  return mutate(dir, (root) => {
    const session = normalizeSession(root.sessions[sessionId]);
    for (const record of session.queue) {
      if (record.claimId === claimId) {
        delete record.claimId;
        delete record.claimedAt;
      }
    }
    session.lastError = String(error);
    root.sessions[sessionId] = session;
    return { released: true };
  });
}

export function requiredMetadataReady(session, schema) {
  return Object.entries(schema).every(([key, spec]) => !spec.required || session.metadata[key] != null);
}

export function summarizeCaptureState(dir, schema, { now = Date.now(), retentionHours = 168 } = {}) {
  const root = normalizeRoot(readJson(fileOf(dir)) || blank());
  const retentionMs = retentionHours * 3600 * 1000;
  const sessions = Object.entries(root.sessions).map(([sessionId, raw]) => {
    const session = normalizeSession(raw);
    return {
      sessionId,
      resolvedKeys: Object.keys(session.metadata).sort(),
      unresolvedRequiredKeys: Object.entries(schema)
        .filter(([key, spec]) => spec.required && session.metadata[key] == null)
        .map(([key]) => key).sort(),
      pendingRecords: session.queue.length,
      pendingBytes: queueBytes(session.queue),
      expiredPendingRecords: session.queue.filter((record) => now - record.capturedAt > retentionMs).length,
      uploadedRecords: session.uploadedRecords,
      uploadedBatches: session.uploadedBatches,
      capturePaused: session.capturePaused,
      lastError: session.lastError,
    };
  });
  return { sessions };
}
```

- [ ] **Step 5: Run state tests and verify GREEN**

Run: `node --test test/state.test.mjs test/capture-state.test.mjs`

Expected: all old state tests and new capture-state tests pass.

- [ ] **Step 6: Commit persistent capture state**

```bash
git add src/core/state.mjs src/core/capture-state.mjs test/capture-state.test.mjs
git commit -m "feat: persist session metadata and writeback queue"
```

### Task 4: Capture trusted prompts and instruct the Agent

**Files:**
- Modify: `src/hooks/retrieve.mjs:1-60`
- Modify: `test/retrieve.test.mjs`

- [ ] **Step 1: Write failing UserPromptSubmit tests**

Add these imports and append the tests to `test/retrieve.test.mjs`:

```js
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { getCaptureSession } from "../src/core/capture-state.mjs";

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "tsm-ret-"));

test("safe writeback records the trusted prompt and injects metadata instructions", async () => {
  const dir = tmp();
  const client = makeFakeClient({ getMemoryStore: {}, searchMemories: { results: [] } });
  const out = await runRetrieve(
    { session_id: "s1", prompt: "diagnose cluster alpha" },
    {
      client,
      stateDir: dir,
      config: {
        ...config,
        writebackEnabled: true,
        writeback: {
          mode: "assistant_output",
          dynamicMetadata: { cluster: { description: "current cluster", required: true } },
        },
      },
    },
  );
  assert.equal(getCaptureSession(dir, "s1").prompt.content, "diagnose cluster alpha");
  assert.match(out.hookSpecificOutput.additionalContext, /set_memory_metadata/);
  assert.match(out.hookSpecificOutput.additionalContext, /cluster/);
  const search = client.calls.find((call) => call.name === "searchMemories");
  assert.equal("metadata" in search.body, false);
});

test("short trusted prompts are captured even when retrieval skips them", async () => {
  const dir = tmp();
  const client = makeFakeClient({});
  const out = await runRetrieve(
    { session_id: "s1", prompt: "hi" },
    {
      client,
      stateDir: dir,
      config: {
        ...config,
        writebackEnabled: true,
        writeback: {
          mode: "conversation",
          dynamicMetadata: { cluster: { description: "current cluster", required: true } },
        },
      },
    },
  );
  assert.equal(getCaptureSession(dir, "s1").prompt.content, "hi");
  assert.match(out.hookSpecificOutput.additionalContext, /set_memory_metadata/);
  assert.equal(client.calls.length, 0);
});

test("safe capture never falls back to transcript text", async () => {
  const dir = tmp();
  const transcript = path.join(dir, "transcript.jsonl");
  fs.writeFileSync(transcript, JSON.stringify({
    type: "user", message: { role: "user", content: "expanded Skill source" },
  }));
  const out = await runRetrieve(
    { session_id: "s1", transcript_path: transcript },
    {
      client: makeFakeClient({}),
      stateDir: dir,
      config: {
        ...config,
        retrievalEnabled: false,
        writebackEnabled: true,
        writeback: {
          mode: "conversation",
          dynamicMetadata: { cluster: { description: "current cluster", required: true } },
        },
      },
    },
  );
  assert.equal(out, null);
  assert.equal(getCaptureSession(dir, "s1").prompt, null);
});

test("metadata instructions remain available when automatic retrieval is disabled", async () => {
  const dir = tmp();
  const client = makeFakeClient({});
  const out = await runRetrieve(
    { session_id: "s1", prompt: "diagnose cluster alpha" },
    {
      client,
      stateDir: dir,
      config: {
        ...config,
        retrievalEnabled: false,
        writebackEnabled: true,
        writeback: {
          mode: "conversation",
          dynamicMetadata: { cluster: { description: "current cluster", required: true } },
        },
      },
    },
  );
  assert.match(out.hookSpecificOutput.additionalContext, /set_memory_metadata/);
  assert.equal(client.calls.length, 0);
});
```

- [ ] **Step 2: Run the focused test and verify RED**

Run: `node --test test/retrieve.test.mjs`

Expected: FAIL because no prompt state or metadata instruction is produced.

- [ ] **Step 3: Compose prompt capture, metadata instructions, and memories**

Import the new helpers into `src/hooks/retrieve.mjs`:

```js
import { metadataInstruction } from "../core/capture.mjs";
import { registerPrompt } from "../core/capture-state.mjs";
import { stateDir as defaultStateDir } from "../core/state.mjs";
```

Replace `runRetrieve` with:

```js
export async function runRetrieve(input, {
  client, config, logger = makeLogger(), stateDir,
}) {
  const query = queryOf(input);
  const trustedPrompt = String(input.prompt ?? input.user_prompt ?? "");
  const contexts = [];
  const mode = config.writeback?.mode ?? "legacy_transcript";
  if (config.writebackEnabled !== false && mode !== "legacy_transcript" && trustedPrompt.trim()) {
    const sessionId = String(input.session_id ?? "").trim();
    if (sessionId) {
      const registered = registerPrompt(stateDir ?? defaultStateDir(), sessionId, trustedPrompt);
      const instruction = metadataInstruction({
        sessionToken: registered.token,
        schema: config.writeback?.dynamicMetadata ?? {},
        resolved: registered.metadata,
      });
      if (instruction) contexts.push(instruction);
    } else {
      logger.warn("safe writeback skipped prompt capture: missing session_id");
    }
  }

  if (config.retrievalEnabled !== false && query && query.length >= config.minQueryLength) {
    await ensureMemoryStore(client, config);
    const scope = readScope(config, {});
    const { results } = await searchMemories(client, config, { query, scope });
    if (results.length) {
      logger.debug(`retrieved ${results.length} memories`);
      contexts.push(formatResults(results, { includeScores: config.includeScores }));
    }
  }
  if (!contexts.length) return null;
  return {
    hookSpecificOutput: {
      hookEventName: "UserPromptSubmit",
      additionalContext: contexts.join("\n\n"),
    },
  };
}
```

Keep `queryOf` unchanged for retrieval only; never pass its transcript-derived fallback into `registerPrompt`. Update existing retrieve tests to include `writebackEnabled: false` in the shared `config`, so retrieval-only tests do not write local state.

- [ ] **Step 4: Run the focused test and verify GREEN**

Run: `node --test test/retrieve.test.mjs`

Expected: all retrieve tests pass, including the disabled-retrieval metadata instruction case.

- [ ] **Step 5: Commit trusted prompt capture**

```bash
git add src/hooks/retrieve.mjs test/retrieve.test.mjs
git commit -m "feat: capture trusted prompts for metadata inference"
```

### Task 5: Expose Agent-driven session metadata through MCP

**Files:**
- Modify: `src/mcp/server.mjs:14-105`
- Modify: `test/mcp.test.mjs`

- [ ] **Step 1: Write failing MCP metadata tests**

Add these imports and append the tests to `test/mcp.test.mjs`:

```js
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  registerPrompt,
  getCaptureSession,
} from "../src/core/capture-state.mjs";

test("set_memory_metadata persists configured values by session token", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tsm-mcp-"));
  registerPrompt(dir, "s1", "question", { tokenFactory: () => "token-1" });
  const h = createToolHandlers({
    client: makeFakeClient({}),
    stateDir: dir,
    config: {
      ...config,
      writeback: {
        dynamicMetadata: { cluster: { description: "cluster", required: true } },
      },
    },
  });
  const result = await h.set_memory_metadata({
    sessionToken: "token-1",
    metadata: { cluster: "cluster-a" },
  });
  assert.match(result.content[0].text, /cluster/);
  assert.deepEqual(getCaptureSession(dir, "s1").metadata, { cluster: "cluster-a" });
});

test("set_memory_metadata rejects unconfigured keys", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tsm-mcp-"));
  registerPrompt(dir, "s1", "question", { tokenFactory: () => "token-1" });
  const h = createToolHandlers({
    client: makeFakeClient({}), stateDir: dir,
    config: { ...config, writeback: { dynamicMetadata: {} } },
  });
  await assert.rejects(
    () => h.set_memory_metadata({ sessionToken: "token-1", metadata: { cluster: "c" } }),
    /unknown metadata key/,
  );
});
```

- [ ] **Step 2: Run the focused test and verify RED**

Run: `node --test test/mcp.test.mjs`

Expected: FAIL because `set_memory_metadata` is not registered in the handler object.

- [ ] **Step 3: Implement and register the MCP tool**

Import state helpers in `src/mcp/server.mjs`:

```js
import { setMetadataByToken } from "../core/capture-state.mjs";
import { stateDir as defaultStateDir } from "../core/state.mjs";
```

Change the factory signature and add the handler:

```js
export function createToolHandlers({ client, config, stateDir = defaultStateDir() }) {
  return {
    async set_memory_metadata(args) {
      const schema = config.writeback?.dynamicMetadata ?? {};
      const result = setMetadataByToken(stateDir, args.sessionToken, args.metadata, schema);
      const keys = Object.keys(result.metadata).sort();
      return text(`ok: fixed session metadata keys: ${keys.join(", ")}`);
    },
```

Keep the existing three handlers after it. Register the tool before `search_memory`:

```js
  server.registerTool("set_memory_metadata", {
    description: "Set configured write-only memory metadata inferred from the current conversation.",
    inputSchema: {
      sessionToken: z.string().min(1).describe("opaque token supplied in hidden memory context"),
      metadata: z.record(z.string(), z.string()).describe("configured metadata key/value pairs"),
    },
  }, guard(handlers.set_memory_metadata));
```

- [ ] **Step 4: Run MCP tests and verify GREEN**

Run: `node --test test/mcp.test.mjs`

Expected: all MCP tests pass; no SDK call is made by `set_memory_metadata`.

- [ ] **Step 5: Commit the metadata tool**

```bash
git add src/mcp/server.mjs test/mcp.test.mjs
git commit -m "feat: let agents set session memory metadata"
```

### Task 6: Queue and flush safe writeback with required metadata gating

**Files:**
- Modify: `src/hooks/writeback.mjs:1-78`
- Modify: `src/core/add.mjs`
- Modify: `test/writeback.test.mjs`

- [ ] **Step 1: Preserve legacy coverage explicitly**

Change the shared legacy configuration in `test/writeback.test.mjs` to:

```js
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
```

This keeps the existing transcript/cursor tests focused on compatibility rather than accidentally testing the new default.

- [ ] **Step 2: Write failing safe writeback tests**

Append to `test/writeback.test.mjs` and import the capture-state helpers:

```js
const safeConfig = (mode, dynamicMetadata = {}) => ({
  ...config,
  writeback: { ...config.writeback, mode, dynamicMetadata },
  dream: { enabled: false },
});

test("assistant_output writes only the trusted final response", async () => {
  const dir = tmp();
  registerPrompt(dir, "s1", "user prompt", { tokenFactory: () => "t1" });
  const client = makeFakeClient({ getMemoryStore: {}, addMemories: {} });
  await runWriteback(
    { session_id: "s1", last_assistant_message: "final report", transcript_path: "/not-read" },
    { client, config: safeConfig("assistant_output"), stateDir: dir },
  );
  const add = client.calls.find((call) => call.name === "addMemories");
  assert.deepEqual(add.body.messages.map(({ role, content }) => ({ role, content })), [
    { role: "assistant", content: "final report" },
  ]);
});

test("assistant_output does not require a captured user prompt", async () => {
  const dir = tmp();
  const client = makeFakeClient({ getMemoryStore: {}, addMemories: {} });
  await runWriteback(
    { session_id: "s1", last_assistant_message: "standalone report" },
    { client, config: safeConfig("assistant_output"), stateDir: dir },
  );
  const add = client.calls.find((call) => call.name === "addMemories");
  assert.deepEqual(add.body.messages.map(({ role, content }) => ({ role, content })), [
    { role: "assistant", content: "standalone report" },
  ]);
});

test("conversation writes only the trusted prompt and final response", async () => {
  const dir = tmp();
  registerPrompt(dir, "s1", "real user prompt", { tokenFactory: () => "t1" });
  const client = makeFakeClient({ getMemoryStore: {}, addMemories: {} });
  await runWriteback(
    { session_id: "s1", last_assistant_message: "final answer", transcript_path: "/not-read" },
    { client, config: safeConfig("conversation"), stateDir: dir },
  );
  const add = client.calls.find((call) => call.name === "addMemories");
  assert.deepEqual(add.body.messages.map(({ role, content }) => ({ role, content })), [
    { role: "user", content: "real user prompt" },
    { role: "assistant", content: "final answer" },
  ]);
});

test("conversation skips instead of reading a transcript when trusted prompt is absent", async () => {
  const dir = tmp();
  const client = makeFakeClient({});
  await runWriteback(
    {
      session_id: "s1",
      last_assistant_message: "final answer",
      transcript_path: path.join(dir, "must-not-be-read.jsonl"),
    },
    { client, config: safeConfig("conversation"), stateDir: dir },
  );
  assert.equal(client.calls.length, 0);
});

test("safe modes reject a missing session id instead of sharing default state", async () => {
  const dir = tmp();
  const client = makeFakeClient({});
  await runWriteback(
    { last_assistant_message: "final answer" },
    { client, config: safeConfig("assistant_output"), stateDir: dir },
  );
  assert.equal(client.calls.length, 0);
});

test("required metadata delays then flushes every pending output", async () => {
  const dir = tmp();
  const dynamicMetadata = { cluster: { description: "cluster", required: true } };
  const cfg = safeConfig("assistant_output", dynamicMetadata);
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
  assert.equal(getCaptureSession(dir, "s1").queue.length, 2);

  setMetadataByToken(dir, first.token, { cluster: "cluster-a" }, dynamicMetadata);
  registerPrompt(dir, "s1", "u3");
  await runWriteback(
    { session_id: "s1", last_assistant_message: "a3" },
    { client, config: cfg, stateDir: dir },
  );
  const adds = client.calls.filter((call) => call.name === "addMemories");
  assert.deepEqual(adds.flatMap((call) => call.body.messages.map((message) => message.content)), ["a1", "a2", "a3"]);
  assert.ok(adds.every((call) => call.body.metadata.cluster === "cluster-a"));
  assert.equal(getCaptureSession(dir, "s1").queue.length, 0);
});

test("missing optional metadata does not delay writeback", async () => {
  const dir = tmp();
  registerPrompt(dir, "s1", "u", { tokenFactory: () => "t1" });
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
  assert.equal(add.body.metadata, undefined);
});

test("resolved metadata flushes a full queue before retrying the current record", async () => {
  const dir = tmp();
  const schema = { cluster: { description: "cluster", required: true } };
  const cfg = {
    ...safeConfig("assistant_output", schema),
    writeback: {
      ...safeConfig("assistant_output", schema).writeback,
      pendingMaxRecords: 2,
    },
  };
  const first = registerPrompt(dir, "s1", "u1", { tokenFactory: () => "t1" });
  const client = makeFakeClient({ getMemoryStore: {}, addMemories: {} });
  await runWriteback({ session_id: "s1", last_assistant_message: "a1" },
    { client, config: cfg, stateDir: dir });
  registerPrompt(dir, "s1", "u2");
  await runWriteback({ session_id: "s1", last_assistant_message: "a2" },
    { client, config: cfg, stateDir: dir });
  setMetadataByToken(dir, first.token, { cluster: "c1" }, schema);
  registerPrompt(dir, "s1", "u3");
  await runWriteback({ session_id: "s1", last_assistant_message: "a3" },
    { client, config: cfg, stateDir: dir });
  const contents = client.calls.filter((call) => call.name === "addMemories")
    .flatMap((call) => call.body.messages.map((message) => message.content));
  assert.deepEqual(contents, ["a1", "a2", "a3"]);
  assert.equal(getCaptureSession(dir, "s1").queue.length, 0);
});

test("a duplicate Stop after upload does not enqueue or upload the record again", async () => {
  const dir = tmp();
  registerPrompt(dir, "s1", "u1", { tokenFactory: () => "t1" });
  const client = makeFakeClient({ getMemoryStore: {}, addMemories: {} });
  const input = { session_id: "s1", last_assistant_message: "a1" };
  await runWriteback(input, { client, config: safeConfig("assistant_output"), stateDir: dir });
  await runWriteback(input, { client, config: safeConfig("assistant_output"), stateDir: dir });
  assert.equal(client.calls.filter((call) => call.name === "addMemories").length, 1);
});

test("partial AddMemories failure retries only unacknowledged messages", async () => {
  const dir = tmp();
  const cfg = safeConfig("assistant_output");
  for (let index = 1; index <= 25; index++) {
    registerPrompt(dir, "s1", `u${index}`, { tokenFactory: () => "t1" });
    await runWriteback(
      { session_id: "s1", last_assistant_message: `a${index}` },
      { client: makeFakeClient({}), config: { ...cfg, writeback: { ...cfg.writeback, dynamicMetadata: { cluster: { description: "cluster", required: true } } } }, stateDir: dir },
    );
  }
  const schema = { cluster: { description: "cluster", required: true } };
  setMetadataByToken(dir, "t1", { cluster: "c1" }, schema);
  registerPrompt(dir, "s1", "trigger");
  let call = 0;
  const failed = makeFakeClient({
    getMemoryStore: {},
    addMemories: () => {
      call += 1;
      if (call === 2) throw new Error("second batch failed");
      return {};
    },
  });
  await assert.rejects(() => runWriteback(
    { session_id: "s1", last_assistant_message: "a26" },
    { client: failed, config: { ...cfg, writeback: { ...cfg.writeback, dynamicMetadata: schema } }, stateDir: dir },
  ), /second batch failed/);
  assert.equal(getCaptureSession(dir, "s1").queue.length, 6);

  const retry = makeFakeClient({ getMemoryStore: {}, addMemories: {} });
  registerPrompt(dir, "s1", "retry trigger");
  await runWriteback(
    { session_id: "s1", last_assistant_message: "a27" },
    { client: retry, config: { ...cfg, writeback: { ...cfg.writeback, dynamicMetadata: schema } }, stateDir: dir },
  );
  const retried = retry.calls.find((entry) => entry.name === "addMemories").body.messages;
  assert.deepEqual(retried.map((message) => message.content), [
    "a21", "a22", "a23", "a24", "a25", "a26", "a27",
  ]);
});
```

- [ ] **Step 3: Run the focused test and verify RED**

Run: `node --test test/writeback.test.mjs`

Expected: legacy tests pass and new safe-mode tests fail because `runWriteback` still reads the transcript and has no pending queue.

- [ ] **Step 4: Add a one-request add primitive**

In `src/core/add.mjs`, add:

```js
export async function addMemoryBatch(client, config, {
  messages, scope, metadata, sync = false,
}) {
  return client.addMemories({
    memoryStoreName: config.storeName,
    scope,
    messages,
    ...(metadata && Object.keys(metadata).length ? { metadata } : {}),
    sync,
  });
}
```

Use this primitive from `addMemories` for message batches so request construction has one implementation.

- [ ] **Step 5: Implement the safe queue branch and retain the legacy branch**

Add imports to `src/hooks/writeback.mjs`:

```js
import { randomUUID } from "node:crypto";
import { buildCapturedRecord, batchCapturedRecords } from "../core/capture.mjs";
import {
  getCaptureSession,
  enqueueRecord,
  claimRecords,
  acknowledgeMessages,
  releaseClaim,
  requiredMetadataReady,
} from "../core/capture-state.mjs";
import { addMemoryBatch } from "../core/add.mjs";
```

Move the current implementation body into a named compatibility function without changing it:

```js
async function runLegacyWriteback(input, { client, config, logger, dir, sessionId }) {
  let jsonl = "";
  try { jsonl = fs.readFileSync(input.transcript_path, "utf8"); }
  catch (e) { logger.warn(`cannot read transcript: ${e?.message || e}`); return; }

  const cursor = getCursor(dir, sessionId);
  const turnOptions = { lastAssistantMessage: input.last_assistant_message };
  const { messages, messageCursors, newCursor, reset } = readNewCompletedTurns(
    jsonl, cursor, turnOptions,
  );
  if (reset) { setCursor(dir, sessionId, newCursor); return; }
  if (!messages.length) { setCursor(dir, sessionId, newCursor); return; }

  await ensureMemoryStore(client, config);
  const scope = writeScope(config, { sessionId });
  const batches = chunkCompletedTurns(messages);
  let completedMessages = 0;
  for (const batch of batches) {
    await addMemories(client, config, { messages: batch, scope, sync: false });
    completedMessages += batch.length;
    setCursor(dir, sessionId, messageCursors[completedMessages - 1]);
  }
  setCursor(dir, sessionId, newCursor);

  const completedTurns = countCompletedTurns(jsonl, turnOptions);
  const sessionState = updateSessionState(dir, sessionId, { completedTurns });
  if (!config.dream?.enabled
    || !shouldRunTurnDream(sessionState.lastDreamTurn, completedTurns)) return;
  const result = await runDream(client, config, { scopes: [scope], wait: false });
  updateSessionState(dir, sessionId, {
    completedTurns,
    lastDreamTurn: completedTurns,
    dreamId: result?.dreamId,
  });
  logger.debug(
    `session dream queued dreamId=${result?.dreamId} session=${sessionId} turns=${completedTurns}`,
  );
}
```

Add these safe-mode helpers:

```js
function pendingLimits(config) {
  return {
    pendingMaxRecords: config.writeback.pendingMaxRecords,
    pendingMaxBytes: config.writeback.pendingMaxBytes,
  };
}

async function flushSafeQueue({ client, config, dir, sessionId, scope }) {
  const session = getCaptureSession(dir, sessionId);
  const schema = config.writeback.dynamicMetadata ?? {};
  if (!requiredMetadataReady(session, schema)) return { uploadedRecords: session.uploadedRecords };
  const claimId = randomUUID();
  const claim = claimRecords(dir, sessionId, {
    claimId,
    now: Date.now(),
    claimTtlMs: config.writeback.claimTtlMs,
  });
  if (!claim.records.length) return { uploadedRecords: session.uploadedRecords };
  const writeMetadata = Object.fromEntries(Object.keys(schema)
    .filter((key) => claim.metadata[key] != null)
    .map((key) => [key, claim.metadata[key]]));
  try {
    let uploadedRecords = session.uploadedRecords;
    for (const batch of batchCapturedRecords(claim.records)) {
      await addMemoryBatch(client, config, {
        messages: batch.messages,
        scope,
        metadata: writeMetadata,
        sync: false,
      });
      const ack = acknowledgeMessages(dir, sessionId, claimId, batch.messageIds);
      uploadedRecords = ack.uploadedRecords;
    }
    return { uploadedRecords };
  } catch (e) {
    releaseClaim(dir, sessionId, claimId, e?.message || e);
    throw e;
  }
}

async function runSafeWriteback(input, { client, config, logger, dir, sessionId }) {
  const session = getCaptureSession(dir, sessionId);
  const finalOutput = String(input.last_assistant_message ?? "").trim();
  const needsPrompt = config.writeback.mode === "conversation";
  if (!finalOutput || (needsPrompt && !session.prompt)) {
    logger.warn(`safe writeback skipped: missing trusted ${!finalOutput ? "final assistant output" : "user prompt"}`);
    return;
  }
  const record = buildCapturedRecord({
    sessionId,
    sequence: session.prompt?.sequence ?? session.nextSequence + 1,
    mode: config.writeback.mode,
    prompt: session.prompt?.content ?? "",
    finalOutput: String(input.last_assistant_message),
  });
  if (!record) return;
  let queued = enqueueRecord(dir, sessionId, record, pendingLimits(config));
  if (!queued.accepted) {
    const current = getCaptureSession(dir, sessionId);
    const schema = config.writeback.dynamicMetadata ?? {};
    if (requiredMetadataReady(current, schema)) {
      await ensureMemoryStore(client, config);
      const recoveryScope = writeScope(config, { sessionId });
      await flushSafeQueue({ client, config, dir, sessionId, scope: recoveryScope });
      queued = enqueueRecord(dir, sessionId, record, pendingLimits(config));
    }
    if (!queued.accepted) {
      logger.warn(`safe writeback capture paused: ${queued.reason}`);
      return;
    }
  }
  await ensureMemoryStore(client, config);
  const scope = writeScope(config, { sessionId });
  const { uploadedRecords } = await flushSafeQueue({ client, config, dir, sessionId, scope });
  const taskType = config.dream?.taskType ?? "memory";
  const sessionState = updateSessionState(dir, sessionId, { completedTurns: uploadedRecords }, taskType);
  if (!config.dream?.enabled
    || !shouldRunTurnDream(sessionState.lastDreamTurn, uploadedRecords)) return;
  const result = await runDream(client, config, { scopes: [scope], wait: false });
  updateSessionState(dir, sessionId, {
    completedTurns: uploadedRecords,
    lastDreamTurn: uploadedRecords,
    dreamId: result?.dreamId,
  }, taskType);
}
```

Replace the exported dispatcher with:

```js
export async function runWriteback(input, { client, config, logger = makeLogger(), stateDir }) {
  if (!config.writebackEnabled) return;
  const dir = stateDir ?? defaultStateDir();
  const rawSessionId = String(input.session_id ?? "").trim();
  const mode = config.writeback?.mode ?? "legacy_transcript";
  if (mode === "legacy_transcript") {
    const sessionId = rawSessionId || "__default__";
    return runLegacyWriteback(input, { client, config, logger, dir, sessionId });
  }
  if (!rawSessionId) {
    logger.warn("safe writeback skipped: missing session_id");
    return;
  }
  const sessionId = rawSessionId;
  return runSafeWriteback(input, { client, config, logger, dir, sessionId });
}
```

- [ ] **Step 6: Run writeback tests and verify GREEN**

Run: `node --test test/writeback.test.mjs test/capture-state.test.mjs test/add.test.mjs`

Expected: all tests pass; required metadata backlogs flush in order and every request remains within service limits.

- [ ] **Step 7: Commit safe queued writeback**

```bash
git add src/hooks/writeback.mjs src/core/add.mjs test/writeback.test.mjs
git commit -m "feat: delay safe writeback until metadata is ready"
```

### Task 7: Make Dream requests type-aware and watermarks independent

**Files:**
- Modify: `src/core/dream.mjs:15-41`
- Modify: `src/core/state.mjs:59-102`
- Modify: `src/hooks/consolidate.mjs:14-31`
- Modify: `test/dream.test.mjs`
- Modify: `test/state.test.mjs`
- Modify: `test/consolidate.test.mjs`
- Modify: `test/writeback.test.mjs`

- [ ] **Step 1: Write failing Dream request tests**

Append to `test/dream.test.mjs`:

```js
test("runDream builds skill task without memory-only fields", async () => {
  const c = makeFakeClient({ createMemoryDreamTask: { dreamId: "d-skill", status: "queued" } });
  await runDream(c, {
    storeName: "s",
    dream: {
      taskType: "skill", instructions: "提取诊断步骤",
      applyMode: "safe_auto", confidence: 0.9,
    },
  }, { scopes: [{ appId: "a", tenantId: "t" }], incremental: true, wait: false });
  assert.deepEqual(c.calls[0].body, {
    memoryStoreName: "s",
    scopes: [{ appId: "a", tenantId: "t" }],
    taskType: "skill",
    instructions: "提取诊断步骤",
    incremental: true,
  });
});

test("runDream supports a one-call profile override", async () => {
  const c = makeFakeClient({ createMemoryDreamTask: { dreamId: "d-profile", status: "queued" } });
  await runDream(c, {
    storeName: "s",
    dream: { taskType: "memory", instructions: "", applyMode: "safe_auto", confidence: 0.9 },
  }, {
    scopes: [{ appId: "a", tenantId: "t" }],
    taskType: "profile", instructions: "生成稳定画像", wait: false,
  });
  const body = c.calls[0].body;
  assert.equal(body.taskType, "profile");
  assert.equal(body.instructions, "生成稳定画像");
  assert.equal("applyMode" in body, false);
  assert.equal("confidenceThresholds" in body, false);
  assert.equal("incremental" in body, false);
});

test("runDream rejects an oversized UTF-8 instruction override", async () => {
  const c = makeFakeClient({});
  await assert.rejects(() => runDream(c, {
    storeName: "s",
    dream: { taskType: "memory", instructions: "", applyMode: "safe_auto", confidence: 0.9 },
  }, {
    scopes: [{ appId: "a", tenantId: "t" }],
    instructions: "中".repeat(1400),
  }), /4000 UTF-8 bytes/);
  assert.equal(c.calls.length, 0);
});
```

In the existing `runDream builds memory task with safe_auto thresholds` test, replace its options object with:

```js
{
  scopes: [scope],
  incremental: true,
  wait: false,
}
```

This keeps its existing `incremental === true` assertion explicit to an automatic exact-session call.

- [ ] **Step 2: Write failing per-type state tests**

Append to `test/state.test.mjs`:

```js
test("session Dream watermarks are independent by task type", () => {
  const dir = tmp();
  updateSessionState(dir, "s1", {
    completedTurns: 20, lastDreamTurn: 20, dreamId: "m1",
    dreamStatus: "queued", dreamLastError: "",
  }, "memory");
  updateSessionState(dir, "s1", {
    completedTurns: 20, lastDreamTurn: 10, dreamId: "s1",
    dreamStatus: "failed", dreamLastError: "skill failed",
  }, "skill");
  assert.equal(getSessionState(dir, "s1", "memory").lastDreamTurn, 20);
  assert.equal(getSessionState(dir, "s1", "memory").dreamId, "m1");
  assert.equal(getSessionState(dir, "s1", "memory").dreamStatus, "queued");
  assert.equal(getSessionState(dir, "s1", "skill").lastDreamTurn, 10);
  assert.equal(getSessionState(dir, "s1", "skill").dreamId, "s1");
  assert.equal(getSessionState(dir, "s1", "skill").dreamLastError, "skill failed");
});
```

- [ ] **Step 3: Run focused tests and verify RED**

Run: `node --test test/dream.test.mjs test/state.test.mjs test/consolidate.test.mjs`

Expected: Dream requests still force `memory`, and skill updates overwrite the memory watermark.

- [ ] **Step 4: Build task-type-correct Dream requests**

Import the state updater and replace the request construction in `runDream`:

```js
import { updateSessionState } from "./state.mjs";

export async function runDream(client, config, {
  scopes,
  taskType = config.dream.taskType ?? "memory",
  instructions = config.dream.instructions ?? "",
  applyMode,
  incremental = false,
  wait = false,
  pollIntervalMs = 3000,
  pollTimeoutMs = 60000,
}) {
  if (!["memory", "profile", "skill"].includes(taskType)) {
    throw new Error("Dream task type must be memory, profile, or skill");
  }
  if (Buffer.byteLength(instructions, "utf8") > 4000) {
    throw new Error("Dream instructions exceed 4000 UTF-8 bytes");
  }
  const mode = applyMode ?? config.dream.applyMode;
  const conf = config.dream.confidence;
  const memoryFields = taskType === "memory" ? {
    applyMode: mode,
    ...(mode === "safe_auto" ? {
      confidenceThresholds: { add: conf, update: conf, merge: conf },
    } : {}),
  } : {};
  const created = await client.createMemoryDreamTask({
    memoryStoreName: config.storeName,
    scopes,
    taskType,
    ...(instructions ? { instructions } : {}),
    ...(incremental ? { incremental: true } : {}),
    ...memoryFields,
  });
  const dreamId = created?.dreamId;
  if (!wait || !dreamId) return created;
  const deadline = Date.now() + pollTimeoutMs;
  let last = created;
  while (Date.now() < deadline) {
    await sleep(pollIntervalMs);
    try {
      last = await client.getMemoryDreamTask({ memoryStoreName: config.storeName, dreamId });
      if (TERMINAL.has(last?.status)) break;
    } catch { /* retry transient task-index reads */ }
  }
  return last;
}

export async function runSessionDream(client, config, {
  scopes, dir, sessionId,
  taskType = config.dream.taskType ?? "memory",
  completedRecords,
}) {
  let result;
  try {
    result = await runDream(client, config, {
      scopes, taskType, incremental: true, wait: false,
    });
  } catch (e) {
    updateSessionState(dir, sessionId, {
      completedTurns: completedRecords,
      dreamStatus: "failed",
      dreamLastError: String(e?.message || e),
    }, taskType);
    throw e;
  }
  updateSessionState(dir, sessionId, {
    completedTurns: completedRecords,
    lastDreamTurn: completedRecords,
    dreamId: result?.dreamId,
    dreamStatus: result?.status ?? "queued",
    dreamLastError: "",
  }, taskType);
  return result;
}
```

- [ ] **Step 5: Store watermarks by task type with memory migration**

Replace `normalizeSessionState`, `getSessionState`, and `updateSessionState` in `src/core/state.mjs` with:

```js
function normalizeSessionRecord(value = {}) {
  const dreams = value.dreams && typeof value.dreams === "object" ? { ...value.dreams } : {};
  if (!dreams.memory && (Number.isInteger(value.lastDreamTurn) || value.dreamId)) {
    dreams.memory = {
      lastDreamTurn: Number.isInteger(value.lastDreamTurn) ? value.lastDreamTurn : 0,
      ...(typeof value.dreamId === "string" && value.dreamId ? { dreamId: value.dreamId } : {}),
    };
  }
  return {
    completedTurns: Number.isInteger(value.completedTurns) ? value.completedTurns : 0,
    dreams,
  };
}

function viewSessionState(value, taskType = "memory") {
  const record = normalizeSessionRecord(value);
  const dream = record.dreams[taskType] ?? {};
  return {
    completedTurns: record.completedTurns,
    lastDreamTurn: Number.isInteger(dream.lastDreamTurn) ? dream.lastDreamTurn : 0,
    ...(typeof dream.dreamId === "string" && dream.dreamId ? { dreamId: dream.dreamId } : {}),
    ...(typeof dream.status === "string" && dream.status ? { dreamStatus: dream.status } : {}),
    ...(typeof dream.lastError === "string" ? { dreamLastError: dream.lastError } : {}),
  };
}

export function getSessionState(dir, sessionId, taskType = "memory") {
  return viewSessionState(readJson(sessionsFile(dir))[sessionId], taskType);
}

export function updateSessionState(dir, sessionId, patch, taskType = "memory") {
  return withStateLock(dir, () => {
    const all = readJson(sessionsFile(dir));
    const record = normalizeSessionRecord(all[sessionId]);
    const currentDream = record.dreams[taskType] ?? { lastDreamTurn: 0 };
    record.completedTurns = Number.isInteger(patch.completedTurns)
      ? patch.completedTurns : record.completedTurns;
    record.dreams[taskType] = {
      ...currentDream,
      ...(Number.isInteger(patch.lastDreamTurn) ? { lastDreamTurn: patch.lastDreamTurn } : {}),
      ...(typeof patch.dreamId === "string" && patch.dreamId ? { dreamId: patch.dreamId } : {}),
      ...(typeof patch.dreamStatus === "string" ? { status: patch.dreamStatus } : {}),
      ...(typeof patch.dreamLastError === "string" ? { lastError: patch.dreamLastError } : {}),
    };
    all[sessionId] = record;
    writeJson(sessionsFile(dir), all);
    return viewSessionState(record, taskType);
  });
}
```

- [ ] **Step 6: Use the configured type in both automatic Dream hooks**

Replace the `runDream` imports in both Hook modules with `runSessionDream`. In both `src/hooks/writeback.mjs` branches and `src/hooks/consolidate.mjs`, define:

```js
const taskType = config.dream?.taskType ?? "memory";
```

Pass `taskType` to every `getSessionState` and `updateSessionState` call. Replace the manual `runDream` plus success-state update in the legacy branch with:

```js
const result = await runSessionDream(client, config, {
  scopes: [scope],
  dir,
  sessionId,
  taskType,
  completedRecords: completedTurns,
});
```

Replace the safe branch call with:

```js
const result = await runSessionDream(client, config, {
  scopes: [scope],
  dir,
  sessionId,
  taskType,
  completedRecords: uploadedRecords,
});
```

Replace the `runConsolidate` call with:

```js
const result = await runSessionDream(client, config, {
  scopes: [scope],
  dir,
  sessionId,
  taskType,
  completedRecords: sessionState.completedTurns,
});
```

Remove the three old success-only `updateSessionState` blocks because `runSessionDream` now records the per-type Dream ID, last-known status, error, and watermark around task creation.

The existing `completedTurns` state key remains for on-disk compatibility. In safe modes it means successfully uploaded records: one completed pair in `conversation`, or one uploaded final output in `assistant_output`.

Add this assertion to the first consolidate test after configuring `dream.taskType: "skill"`:

```js
assert.equal(body.taskType, "skill");
assert.equal("applyMode" in body, false);
assert.equal(getSessionState(dir, "s1", "skill").lastDreamTurn, 25);
```

In the existing `failed periodic Dream keeps its watermark retryable` writeback test, add:

```js
assert.equal(getSessionState(dir, "claude-s1", "memory").dreamStatus, "failed");
assert.match(getSessionState(dir, "claude-s1", "memory").dreamLastError, /dream unavailable/);
```

Append this test to `test/writeback.test.mjs`:

```js
test("assistant_output advances automatic Dream by uploaded output records", async () => {
  const dir = tmp();
  const cfg = {
    ...safeConfig("assistant_output"),
    dream: {
      enabled: true, taskType: "skill", instructions: "提取技能",
      applyMode: "safe_auto", confidence: 0.9,
    },
  };
  const client = makeFakeClient({
    getMemoryStore: {},
    addMemories: {},
    createMemoryDreamTask: { dreamId: "d-skill", status: "queued" },
  });
  for (let sequence = 1; sequence <= 20; sequence++) {
    registerPrompt(dir, "s1", `u${sequence}`, { tokenFactory: () => "t1" });
    await runWriteback(
      { session_id: "s1", last_assistant_message: `a${sequence}` },
      { client, config: cfg, stateDir: dir },
    );
  }
  const dreams = client.calls.filter((call) => call.name === "createMemoryDreamTask");
  assert.equal(dreams.length, 1);
  assert.equal(dreams[0].body.taskType, "skill");
  assert.equal(dreams[0].body.incremental, true);
  assert.equal(getSessionState(dir, "s1", "skill").completedTurns, 20);
});
```

- [ ] **Step 7: Run Dream and state tests and verify GREEN**

Run: `node --test test/dream.test.mjs test/state.test.mjs test/consolidate.test.mjs test/writeback.test.mjs`

Expected: all tests pass and each task type has an independent watermark.

- [ ] **Step 8: Commit Dream type support**

```bash
git add src/core/dream.mjs src/core/state.mjs src/hooks/writeback.mjs src/hooks/consolidate.mjs test/dream.test.mjs test/state.test.mjs test/consolidate.test.mjs test/writeback.test.mjs
git commit -m "feat: configure dream task type and instructions"
```

### Task 8: Add explicit Dream overrides to CLI and MCP

**Files:**
- Modify: `bin/cli.mjs:42-79`
- Modify: `src/mcp/server.mjs:41-101`
- Modify: `test/cli.test.mjs`
- Modify: `test/mcp.test.mjs`
- Modify: `commands/dream.md`

- [ ] **Step 1: Write failing CLI and MCP override tests**

Append to `test/cli.test.mjs`:

```js
test("cmdDream forwards task type and instructions overrides", async () => {
  const client = makeFakeClient({ createMemoryDreamTask: { dreamId: "d1", status: "queued" } });
  await cmdDream({
    uid: "alice",
    "task-type": "profile",
    instructions: "聚合稳定画像",
  }, { client, config });
  const body = client.calls.find((call) => call.name === "createMemoryDreamTask").body;
  assert.equal(body.taskType, "profile");
  assert.equal(body.instructions, "聚合稳定画像");
  assert.equal("applyMode" in body, false);
  assert.equal("incremental" in body, false);
});
```

Append to `test/mcp.test.mjs`:

```js
test("consolidate_memory forwards task type and instructions", async () => {
  const client = makeFakeClient({
    getMemoryStore: {},
    createMemoryDreamTask: { dreamId: "d1", status: "queued" },
  });
  const h = createToolHandlers({ client, config });
  await h.consolidate_memory({ taskType: "skill", instructions: "提取操作技能" });
  const body = client.calls.find((call) => call.name === "createMemoryDreamTask").body;
  assert.equal(body.taskType, "skill");
  assert.equal(body.instructions, "提取操作技能");
  assert.equal("applyMode" in body, false);
  assert.equal("incremental" in body, false);
});
```

- [ ] **Step 2: Run focused tests and verify RED**

Run: `node --test test/cli.test.mjs test/mcp.test.mjs`

Expected: FAIL because both call sites discard the new arguments.

- [ ] **Step 3: Forward CLI overrides**

Change `cmdDream`:

```js
export async function cmdDream(args, { client, config }) {
  await ensureMemoryStore(client, config);
  const tenantScope = readScope(config, { uid: args.uid });
  return runDream(client, config, {
    scopes: [tenantScope],
    taskType: args["task-type"],
    instructions: args.instructions,
    applyMode: args["apply-mode"],
    wait: !!args.wait,
  });
}
```

Add parse options:

```js
      "task-type": { type: "string" },
      instructions: { type: "string" },
```

Validate before creating the client:

```js
  if (values["task-type"] && !["memory", "profile", "skill"].includes(values["task-type"])) {
    process.stderr.write("dream --task-type must be memory, profile, or skill\n");
    process.exit(1);
  }
  if (values.instructions && Buffer.byteLength(values.instructions, "utf8") > 4000) {
    process.stderr.write("dream --instructions exceeds 4000 bytes\n");
    process.exit(1);
  }
```

- [ ] **Step 4: Forward MCP overrides and extend its schema**

Change the handler call:

```js
      const res = await runDream(client, config, {
        scopes: [scope],
        taskType: args.taskType,
        instructions: args.instructions,
        applyMode: args.applyMode,
        wait: !!args.wait,
      });
```

Extend `consolidate_memory` input schema:

```js
      taskType: z.enum(["memory", "profile", "skill"]).optional(),
      instructions: z.string().refine(
        (value) => Buffer.byteLength(value, "utf8") <= 4000,
        { message: "Dream instructions exceed 4000 UTF-8 bytes" },
      ).optional(),
```

Keep `applyMode` accepted for backwards compatibility; `runDream` ignores it when `taskType` is not `memory`.

- [ ] **Step 5: Update the slash-command argument hint**

Change `commands/dream.md` to:

```markdown
---
description: Run a Dream memory, profile, or skill task now
argument-hint: "[--uid <id>] [--task-type memory|profile|skill] [--instructions <text>] [--apply-mode proposal|safe_auto] [--wait]"
---
Trigger an offline Dream task. `--apply-mode` applies only to `memory` tasks.

!`node "${CLAUDE_PLUGIN_ROOT}/dist/cli.mjs" dream $ARGUMENTS`
```

- [ ] **Step 6: Run focused tests and verify GREEN**

Run: `node --test test/cli.test.mjs test/mcp.test.mjs`

Expected: all CLI and MCP tests pass.

- [ ] **Step 7: Commit explicit Dream overrides**

```bash
git add bin/cli.mjs src/mcp/server.mjs test/cli.test.mjs test/mcp.test.mjs commands/dream.md
git commit -m "feat: override dream type and prompt explicitly"
```

### Task 9: Expose pending-queue diagnostics

**Files:**
- Modify: `bin/cli.mjs:31-39`
- Modify: `test/cli.test.mjs`
- Modify: `commands/doctor.md`

- [ ] **Step 1: Write a failing doctor diagnostics test**

Add these imports and append the test to `test/cli.test.mjs`:

```js
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  registerPrompt,
  setMetadataByToken,
  enqueueRecord,
} from "../src/core/capture-state.mjs";
import { updateSessionState } from "../src/core/state.mjs";

test("cmdDoctor reports pending metadata state without values", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tsm-cli-"));
  const schema = { cluster: { description: "cluster", required: true } };
  registerPrompt(dir, "s1", "question", { tokenFactory: () => "token-1" });
  setMetadataByToken(dir, "token-1", { cluster: "secret-cluster" }, schema);
  enqueueRecord(dir, "s1", {
    id: "s1:1", sequence: 1, mode: "assistant_output", capturedAt: Date.now(),
    messages: [{ role: "assistant", content: "answer", messageId: "m1" }],
  }, { pendingMaxRecords: 1000, pendingMaxBytes: 10485760 });
  updateSessionState(dir, "s1", {
    completedTurns: 10,
    lastDreamTurn: 5,
    dreamId: "d-skill",
    dreamStatus: "queued",
    dreamLastError: "",
  }, "skill");
  const client = makeFakeClient({ getMemoryStore: {}, listMemories: { memories: [] } });
  const out = await cmdDoctor({}, {
    client,
    stateDir: dir,
    config: {
      ...config,
      endpoint: "https://i", instanceName: "i",
      writeback: {
        mode: "assistant_output", dynamicMetadata: schema, pendingRetentionHours: 168,
      },
      dream: { ...config.dream, taskType: "skill" },
    },
  });
  assert.equal(out.writebackMode, "assistant_output");
  assert.equal(out.dreamTaskType, "skill");
  assert.equal(out.dreamConfigError, "");
  assert.equal(out.capture.sessions[0].pendingRecords, 1);
  assert.equal(out.capture.sessions[0].uploadedBatches, 0);
  assert.deepEqual(out.capture.sessions[0].dream, {
    lastDreamRecord: 5,
    dreamId: "d-skill",
    status: "queued",
    lastError: "",
  });
  assert.deepEqual(out.capture.sessions[0].resolvedKeys, ["cluster"]);
  assert.doesNotMatch(JSON.stringify(out), /secret-cluster/);
});
```

- [ ] **Step 2: Run the focused test and verify RED**

Run: `node --test test/cli.test.mjs`

Expected: FAIL because `cmdDoctor` does not return `capture`.

- [ ] **Step 3: Add capture diagnostics to doctor**

Import:

```js
import { summarizeCaptureState } from "../src/core/capture-state.mjs";
import { stateDir as defaultStateDir, getSessionState } from "../src/core/state.mjs";
```

Change the function signature and result:

```js
export async function cmdDoctor(args, { client, config, stateDir = defaultStateDir() }) {
  const taskType = config.dream?.taskType ?? "memory";
  const capture = summarizeCaptureState(
    stateDir,
    config.writeback?.dynamicMetadata ?? {},
    { retentionHours: config.writeback?.pendingRetentionHours ?? 168 },
  );
  for (const session of capture.sessions) {
    const dream = getSessionState(stateDir, session.sessionId, taskType);
    session.dream = {
      lastDreamRecord: dream.lastDreamTurn,
      ...(dream.dreamId ? { dreamId: dream.dreamId } : {}),
      ...(dream.dreamStatus ? { status: dream.dreamStatus } : {}),
      lastError: dream.dreamLastError ?? "",
    };
  }
  const result = {
    ok: false,
    endpoint: config.endpoint,
    instanceName: config.instanceName,
    writebackMode: config.writeback?.mode ?? "legacy_transcript",
    dreamTaskType: taskType,
    dreamConfigError: config.dream?.configError ?? "",
    store: null,
    sample: [],
    capture,
  };
  await ensureMemoryStore(client, config);
  result.store = await client.getMemoryStore({ memoryStoreName: config.storeName });
  const scope = readScope(config, { uid: args.uid });
  const list = await client.listMemories({ memoryStoreName: config.storeName, scope, limit: 3 });
  result.sample = list?.memories ?? list?.results ?? [];
  result.ok = true;
  return result;
}
```

Update `commands/doctor.md` text to mention writeback mode, Dream task type/config error, each session's last-known Dream ID/status/error, pending record/byte count, uploaded batch count, unresolved required key names, expired records, capture pause status, and the last upload error.

- [ ] **Step 4: Run the focused test and verify GREEN**

Run: `node --test test/cli.test.mjs`

Expected: all CLI tests pass and diagnostics contain no metadata values.

- [ ] **Step 5: Commit diagnostics**

```bash
git add bin/cli.mjs test/cli.test.mjs commands/doctor.md
git commit -m "feat: report pending memory writeback state"
```

### Task 10: Document, build, and verify the complete plugin

**Files:**
- Modify: `README.md:74-129`
- Modify: `CHANGELOG.md`
- Modify: `dist/cli.mjs`
- Modify: `dist/hooks/retrieve.mjs`
- Modify: `dist/hooks/writeback.mjs`
- Modify: `dist/hooks/consolidate.mjs`
- Modify: `dist/mcp/server.mjs`

- [ ] **Step 1: Update user-facing configuration documentation**

Add these rows to the README option table:

```markdown
| `TABLESTORE_MEMORY_WRITEBACK_MODE` | `conversation` | `conversation` / `assistant_output` / `legacy_transcript` |
| `TABLESTORE_MEMORY_DYNAMIC_METADATA_JSON` | `{}` | Agent 需要从会话推断的写入 metadata schema；仅影响 AddMemories |
| `TABLESTORE_MEMORY_PENDING_MAX_RECORDS` | `1000` | 单 session 待写记录上限 |
| `TABLESTORE_MEMORY_PENDING_MAX_BYTES` | `10485760` | 单 session 待写 UTF-8 字节上限 |
| `TABLESTORE_MEMORY_PENDING_RETENTION_HOURS` | `168` | `/doctor` 标记待写记录过期的小时数；不会自动删除 |
| `TABLESTORE_MEMORY_PENDING_CLAIM_TTL_SECONDS` | `300` | 跨 Hook 进程上传 claim 的超时回收秒数 |
| `TABLESTORE_MEMORY_DREAM_TASK_TYPE` | `memory` | `memory` / `profile` / `skill` |
| `TABLESTORE_MEMORY_DREAM_INSTRUCTIONS` | 空 | Dream 自定义 instructions，最多 4000 UTF-8 字节 |
| `TABLESTORE_MEMORY_DREAM_INSTRUCTIONS_FILE` | 空 | Dream instructions 文件，与内联配置互斥 |
```

Add this example after the table:

```json
{
  "env": {
    "TABLESTORE_MEMORY_WRITEBACK_MODE": "assistant_output",
    "TABLESTORE_MEMORY_DYNAMIC_METADATA_JSON": "{\"cluster\":{\"description\":\"当前会话涉及的集群名称\",\"required\":true}}",
    "TABLESTORE_MEMORY_DREAM_TASK_TYPE": "memory",
    "TABLESTORE_MEMORY_DREAM_INSTRUCTIONS": "从诊断报告中提炼跨会话共性"
  }
}
```

Document these exact behaviors:

- safe modes use only Hook prompt/final-output fields and never parse transcript as fallback;
- required metadata queues locally until the Agent calls `set_memory_metadata`;
- optional metadata never delays upload;
- metadata is attached only to `AddMemories`, never `SearchMemories`;
- profile and skill extraction occur only through Dream;
- every request remains within 20 messages and 32000 UTF-8 bytes;
- `/doctor` is the diagnostic entry point for paused or expired queues; capture resumes after the required metadata or capacity condition is resolved.
- invalid Dream configuration disables automatic Dream and appears in `/doctor`; it does not disable writeback.

- [ ] **Step 2: Add a changelog entry**

Add under `## 0.1.0` in `CHANGELOG.md`:

```markdown
- Safe Hook-field writeback modes, including assistant-output-only capture.
- Agent-derived, session-fixed write metadata with durable required-field backlogs.
- Configurable memory/profile/skill Dream tasks and custom instructions.
```

- [ ] **Step 3: Run the entire source test suite**

Run: `npm test`

Expected: exit 0 with zero failed tests.

- [ ] **Step 4: Run syntax checks**

Run: `npm run check`

Expected: exit 0; every tracked source `.mjs` passes `node --check`.

- [ ] **Step 5: Rebuild committed distribution files**

Run: `npm run build`

Expected: exit 0 and `build complete -> dist/`; all five bundled entries are regenerated.

- [ ] **Step 6: Run tests again against the final source tree**

Run: `npm test`

Expected: exit 0 with zero failed tests after the build.

- [ ] **Step 7: Smoke-test bundled entry points**

Run:

```bash
node --check dist/cli.mjs
node --check dist/hooks/retrieve.mjs
node --check dist/hooks/writeback.mjs
node --check dist/hooks/consolidate.mjs
node --check dist/mcp/server.mjs
node dist/cli.mjs 2>&1 | head -1
```

Expected: all syntax checks exit 0; the final command prints the CLI usage line.

- [ ] **Step 8: Verify the implementation against the acceptance criteria**

Run:

```bash
node --test test/capture.test.mjs test/capture-state.test.mjs test/retrieve.test.mjs test/writeback.test.mjs test/dream.test.mjs test/mcp.test.mjs test/cli.test.mjs
git diff --check
git status --short
```

Expected: focused behavior tests pass; `git diff --check` prints nothing; status lists only the intended source, test, documentation, and regenerated `dist` changes.

- [ ] **Step 9: Commit documentation and distribution artifacts**

```bash
git add README.md CHANGELOG.md dist
git commit -m "docs: explain safe metadata-aware memory capture"
```

- [ ] **Step 10: Review the resulting commit series**

Run: `git log --oneline --decorate -10 && git status --short`

Expected: the feature commits are ordered by configuration, capture, state, Hook integration, Dream, diagnostics, and docs; the worktree is clean.

## Implementation checkpoints

Stop for review after these milestones:

1. Tasks 1-2: configuration and pure lossless capture primitives.
2. Tasks 3-6: Agent metadata state and safe delayed writeback.
3. Tasks 7-9: Dream configuration and operational diagnostics.
4. Task 10: final documentation, bundles, and verification.
