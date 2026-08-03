import { test } from "node:test";
import assert from "node:assert/strict";
import {
  MAX_ADD_BYTES,
  batchCapturedRecords,
  buildCapturedRecord,
  metadataInstruction,
  splitMessageForRecord,
} from "../src/core/capture.mjs";

test("conversation uses only the trusted prompt and final output", () => {
  const record = buildCapturedRecord({
    sessionId: "s1",
    sequence: 2,
    mode: "conversation",
    prompt: "real question",
    finalOutput: "final answer",
    capturedAt: 100,
  });

  assert.equal(record.id, "s1:2");
  assert.deepEqual(record.messages.map(({ role, content }) => ({ role, content })), [
    { role: "user", content: "real question" },
    { role: "assistant", content: "final answer" },
  ]);
});

test("assistant_output excludes the user prompt", () => {
  const record = buildCapturedRecord({
    sessionId: "s1",
    sequence: 3,
    mode: "assistant_output",
    prompt: "real question",
    finalOutput: "report",
    capturedAt: 100,
  });

  assert.deepEqual(record.messages.map(({ role, content }) => ({ role, content })), [
    { role: "assistant", content: "report" },
  ]);
});

test("max-size session IDs derive bounded stable record and message IDs", () => {
  const asciiCanary = "composite-id-secret-canary-";
  const sessionIds = [
    asciiCanary + "x".repeat(512 - Buffer.byteLength(asciiCanary, "utf8")),
    `秘密${"界".repeat(168)}ab`,
  ];
  assert.deepEqual(
    sessionIds.map((sessionId) => Buffer.byteLength(sessionId, "utf8")),
    [512, 512],
  );

  for (const [index, mode] of ["conversation", "assistant_output"].entries()) {
    const options = {
      sessionId: sessionIds[index],
      sequence: Number.MAX_SAFE_INTEGER,
      mode,
      prompt: "trusted prompt",
      finalOutput: "trusted answer",
      capturedAt: 100,
    };
    const first = buildCapturedRecord(options);
    const replay = buildCapturedRecord(options);

    assert.equal(first.id, replay.id);
    assert.ok(Buffer.byteLength(first.id, "utf8") <= 512);
    assert.equal(first.id.includes(asciiCanary), false);
    assert.deepEqual(
      first.messages.map(({ messageId }) => messageId),
      replay.messages.map(({ messageId }) => messageId),
    );
    assert.ok(first.messages.every(
      ({ messageId }) => Buffer.byteLength(messageId, "utf8") <= 512,
    ));
  }
});

test("capture rejects an unsupported mode", () => {
  assert.equal(buildCapturedRecord({
    sessionId: "s1",
    sequence: 1,
    mode: "legacy_transcript",
    prompt: "question",
    finalOutput: "answer",
  }), null);
});

test("capture rejects a positive but unsafe integer sequence", () => {
  assert.equal(buildCapturedRecord({
    sessionId: "s1",
    sequence: Number.MAX_SAFE_INTEGER + 1,
    mode: "assistant_output",
    finalOutput: "answer",
  }), null);
});

test("capture preserves trusted whitespace and rejects whitespace-only required content", () => {
  const record = buildCapturedRecord({
    sessionId: "s1",
    sequence: 4,
    mode: "conversation",
    prompt: "  question\n",
    finalOutput: "answer\n\n",
    capturedAt: 100,
  });

  assert.deepEqual(record.messages.map((message) => message.content), [
    "  question\n",
    "answer\n\n",
  ]);
  assert.equal(buildCapturedRecord({
    sessionId: "s1",
    sequence: 5,
    mode: "conversation",
    prompt: " \n\t",
    finalOutput: "answer",
  }), null);
  assert.equal(buildCapturedRecord({
    sessionId: "s1",
    sequence: 6,
    mode: "assistant_output",
    finalOutput: " \n\t",
  }), null);
});

test("oversized UTF-8 output is split without loss", () => {
  const content = `标题\n\n${"诊".repeat(22000)}`;
  const record = buildCapturedRecord({
    sessionId: "s1",
    sequence: 1,
    mode: "assistant_output",
    finalOutput: content,
    capturedAt: 100,
  });

  assert.ok(record.messages.length > 1);
  assert.equal(record.messages.map((message) => message.content).join(""), content);
  assert.ok(record.messages.every(
    (message) => Buffer.byteLength(message.content, "utf8") <= MAX_ADD_BYTES,
  ));
  assert.ok(record.messages.every((message) => !message.content.includes("�")));
});

test("large lossless splitting encodes the input at most once", () => {
  const content = "中".repeat(400000);
  const originalFrom = Buffer.from;
  let stringEncodes = 0;
  let messages;
  Buffer.from = function countedBufferFrom(...args) {
    if (typeof args[0] === "string") stringEncodes++;
    return Reflect.apply(originalFrom, Buffer, args);
  };
  try {
    messages = splitMessageForRecord({ role: "assistant", content }, "s1:large", 0);
  } finally {
    Buffer.from = originalFrom;
  }

  assert.equal(messages.map((message) => message.content).join(""), content);
  assert.ok(messages.every(
    (message) => Buffer.byteLength(message.content, "utf8") <= MAX_ADD_BYTES,
  ));
  assert.ok(stringEncodes <= 1);
});

test("split pieces carry stable message IDs and chunk metadata", () => {
  const input = { role: "assistant", content: "中".repeat(22000) };
  const first = splitMessageForRecord(input, "s1:7", 0);
  const second = splitMessageForRecord(input, "s1:7", 0);

  assert.deepEqual(first.map((message) => message.messageId), second.map((message) => message.messageId));
  assert.equal(new Set(first.map((message) => message.metadata.chunk_group_id)).size, 1);
  assert.deepEqual(
    first.map((message) => message.metadata.chunk_index),
    first.map((_, index) => String(index)),
  );
  assert.ok(first.every((message) => message.metadata.chunk_count === String(first.length)));
});

test("custom split limits remain UTF-8 safe and invalid limits fail clearly", () => {
  const pieces = splitMessageForRecord(
    { role: "assistant", content: "中a中" },
    "s1:8",
    0,
    4,
  );

  assert.equal(pieces.map((message) => message.content).join(""), "中a中");
  assert.ok(pieces.every((message) => Buffer.byteLength(message.content, "utf8") <= 4));
  assert.throws(
    () => splitMessageForRecord({ role: "assistant", content: "x" }, "s1:8", 0, 0),
    /maxBytes.*positive integer/i,
  );
  assert.throws(
    () => splitMessageForRecord({ role: "assistant", content: "中" }, "s1:8", 0, 1),
    /UTF-8 character.*limit/i,
  );
});

test("splitting rejects caller metadata that owns reserved chunk fields", () => {
  for (const key of ["chunk_group_id", "chunk_index", "chunk_count"]) {
    assert.throws(
      () => splitMessageForRecord({
        role: "assistant",
        content: "abcdefgh",
        metadata: { [key]: "caller-value" },
      }, "s1:reserved", 0, 4),
      new RegExp(`reserved chunk metadata.*${key}`, "i"),
    );
  }
});

test("batching keeps a complete pair together when it fits", () => {
  const records = Array.from({ length: 11 }, (_, index) => buildCapturedRecord({
    sessionId: "s1",
    sequence: index + 1,
    mode: "conversation",
    prompt: `u${index}`,
    finalOutput: `a${index}`,
    capturedAt: 100 + index,
  }));
  const batches = batchCapturedRecords(records);

  assert.deepEqual(batches.map((batch) => batch.messages.length), [20, 2]);
  assert.deepEqual(batches[1].recordIds, ["s1:11"]);
});

test("batching obeys aggregate UTF-8 byte and message limits", () => {
  const records = [1, 2, 3].map((sequence) => buildCapturedRecord({
    sessionId: "s1",
    sequence,
    mode: "assistant_output",
    finalOutput: "a".repeat(15000),
    capturedAt: 100 + sequence,
  }));
  const batches = batchCapturedRecords(records);

  assert.deepEqual(batches.map((batch) => batch.messages.length), [2, 1]);
  assert.ok(batches.every((batch) => batch.messages.length <= 20));
  assert.ok(batches.every((batch) => batch.messages.reduce(
    (total, message) => total + Buffer.byteLength(message.content, "utf8"),
    0,
  ) <= MAX_ADD_BYTES));
});

test("batching preserves pre-chunked messages exactly as persisted", () => {
  const messages = splitMessageForRecord({
    role: "assistant",
    content: "abcdefgh",
    messageId: "original",
  }, "s1:9", 0, 4);

  const batches = batchCapturedRecords([{ id: "s1:9", messages }], 20, 4);
  const saved = batches.flatMap((batch) => batch.messages);

  assert.deepEqual(saved.map((message) => message.messageId), ["original:0", "original:1"]);
  assert.equal(new Set(saved.map((message) => message.metadata.chunk_group_id)).size, 1);
  assert.equal(saved[0], messages[0]);
  assert.equal(saved[1], messages[1]);
});

test("batching rejects a persisted message that exceeds its byte limit", () => {
  const record = {
    id: "s1:10",
    messages: [{ role: "assistant", content: "abcde", messageId: "stored" }],
  };

  assert.throws(
    () => batchCapturedRecords([record], 20, 4),
    /message.*exceeds.*maxBytes.*split.*before persistence/i,
  );
});

test("metadata instruction names only unresolved configured fields", () => {
  const text = metadataInstruction({
    sessionToken: "opaque",
    schema: {
      cluster: { description: "current cluster", required: true },
      kind: { description: "diagnosis type", required: false },
      region: { description: "deployment region", required: false },
    },
    resolved: { kind: "capacity" },
  });

  assert.match(text, /hidden operational context/i);
  assert.match(text, /set_memory_metadata/);
  assert.match(text, /opaque/);
  assert.match(text, /cluster.*required.*current cluster/);
  assert.match(text, /region.*optional.*deployment region/);
  assert.doesNotMatch(text, /diagnosis type/);
  assert.match(text, /only when.*supported by this conversation/i);
  assert.match(text, /do not ask the user/i);
  assert.match(text, /do not invent/i);
});

test("metadata instruction is empty without a token or unresolved fields", () => {
  const schema = { cluster: { description: "current cluster", required: true } };

  assert.equal(metadataInstruction({ sessionToken: "", schema }), "");
  assert.equal(metadataInstruction({
    sessionToken: "opaque",
    schema,
    resolved: { cluster: "c1" },
  }), "");
});

test("metadata instruction treats prototype-named schema fields as unresolved", () => {
  const schema = Object.create(null);
  schema.__proto__ = { description: "literal special key", required: true };

  const text = metadataInstruction({ sessionToken: "opaque", schema, resolved: {} });

  assert.match(text, /__proto__.*literal special key/);
});

test("metadata instruction enforces a 12 KiB aggregate UTF-8 limit without truncation", () => {
  const maxBytes = 12 * 1024;
  const instructionFor = (description) => metadataInstruction({
    sessionToken: "opaque",
    schema: { cluster: { description, required: true } },
    resolved: {},
  });
  const fixedBytes = Buffer.byteLength(instructionFor(""), "utf8");
  const exact = instructionFor("x".repeat(maxBytes - fixedBytes));

  assert.equal(Buffer.byteLength(exact, "utf8"), maxBytes);
  assert.throws(
    () => instructionFor("x".repeat(maxBytes - fixedBytes + 1)),
    /metadata instruction exceeds 12288 UTF-8 bytes/i,
  );
});
