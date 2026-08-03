// test/add.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { chunkMessages, addMemories } from "../src/core/add.mjs";
import { makeFakeClient } from "./helpers/fake-client.mjs";

test("chunk by count (<=20)", () => {
  const msgs = Array.from({ length: 45 }, (_, i) => ({ role: "user", content: "x" + i }));
  const batches = chunkMessages(msgs, 20, 32000);
  assert.deepEqual(batches.map(b => b.length), [20, 20, 5]);
});

test("chunk by bytes", () => {
  const big = "a".repeat(20000);
  const msgs = [{ role: "user", content: big }, { role: "user", content: big }, { role: "user", content: big }];
  const batches = chunkMessages(msgs, 20, 32000);
  assert.equal(batches.length, 3);
});

test("single oversized message is split without UTF-8 loss", () => {
  const content = "中".repeat(22000);
  const saved = chunkMessages([{ role: "assistant", content }]).flat();

  assert.ok(saved.length > 1);
  assert.equal(saved.map((message) => message.content).join(""), content);
  assert.ok(saved.every((message) => Buffer.byteLength(message.content, "utf8") <= 32000));
  assert.ok(saved.every((message) => !message.content.includes("�")));
});

test("generic splitting preserves existing message metadata", () => {
  const content = "中".repeat(22000);
  const saved = chunkMessages([{
    role: "assistant",
    content,
    messageId: "original",
    metadata: { source: "cli" },
  }]).flat();

  assert.equal(saved.map((message) => message.content).join(""), content);
  assert.ok(saved.every((message) => message.metadata.source === "cli"));
  assert.deepEqual(saved.map((message) => message.messageId), [
    "original:0",
    "original:1",
    "original:2",
  ]);
});

test("independent generic splits use disjoint generated chunk IDs", () => {
  const message = { role: "assistant", content: "abcdefgh" };
  const firstIds = chunkMessages([message], 20, 4).flat().map(({ messageId }) => messageId);
  const secondIds = chunkMessages([message], 20, 4).flat().map(({ messageId }) => messageId);

  assert.ok(firstIds.every(Boolean));
  assert.ok(secondIds.every(Boolean));
  assert.equal(firstIds.some((messageId) => secondIds.includes(messageId)), false);
});

test("an unsplit generic message without a caller ID remains without one", () => {
  const saved = chunkMessages([{ role: "user", content: "small" }]).flat();

  assert.equal(saved.length, 1);
  assert.equal(Object.hasOwn(saved[0], "messageId"), false);
});

test("addMemories text writes with concrete scope and sync flag", async () => {
  const c = makeFakeClient({ addMemories: {} });
  const scope = { appId: "a", tenantId: "t", agentId: "g", runId: "r" };
  await addMemories(c, { storeName: "s" }, { text: "hi", scope, sync: true });
  const b = c.calls[0].body;
  assert.equal(b.memoryStoreName, "s");
  assert.equal(b.text, "hi");
  assert.equal(b.sync, true);
  assert.deepEqual(b.scope, scope);
});

test("addMemories messages chunked into multiple calls", async () => {
  const c = makeFakeClient({ addMemories: {} });
  const messages = Array.from({ length: 25 }, (_, i) => ({ role: "user", content: "m" + i }));
  const scope = { appId: "a", tenantId: "t", agentId: "g", runId: "r" };
  await addMemories(c, { storeName: "s" }, { messages, scope });
  assert.equal(c.calls.length, 2);
  assert.equal(c.calls[0].body.sync, false);
});

test("addMemories attaches write metadata to every message batch", async () => {
  const c = makeFakeClient({ addMemories: {} });
  const messages = Array.from({ length: 25 }, (_, i) => ({ role: "user", content: `m${i}` }));
  const scope = { appId: "a", tenantId: "t", agentId: "g", runId: "r" };
  const metadata = { cluster: "c1" };

  await addMemories(c, { storeName: "s" }, { messages, scope, metadata });

  assert.equal(c.calls.length, 2);
  assert.ok(c.calls.every((call) => call.body.metadata === metadata));
});

test("addMemories forwards metadata for text writes", async () => {
  const c = makeFakeClient({ addMemories: {} });
  const scope = { appId: "a", tenantId: "t", agentId: "g", runId: "r" };
  const metadata = { cluster: "c1" };

  await addMemories(c, { storeName: "s" }, { text: "hi", scope, metadata });

  assert.equal(c.calls[0].body.metadata, metadata);
});
